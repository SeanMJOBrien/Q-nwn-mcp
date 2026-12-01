/**
 * The engine's tile route (nwn-tileset-spec, docs/reference/nwn-tileset-spec/spec/pathnode.md and route.md).
 *
 * For a move whose straight line is blocked, the server does not search the walkmesh across the area. It plans over
 * (tile, region) states taken from a built-in path-node layout per tile, chosen by the tileset's `PathNode` letter and
 * `Orientation` (SET-FILE-010/012, SET-NODE-001). Two tiles connect only where both layouts have an exit at the same
 * point (SET-NODE-030); a route longer than the Manhattan distance + 22 tile steps fails (SET-ROUTE-021). Only then is
 * each tile of the route searched on its walkmesh. So walkmesh connectivity (util/walk-graph.ts) is necessary for a
 * creature to get somewhere, not sufficient.
 *
 * What this module models, and how closely:
 *  - layouts from `src/data/pathnodes.json` (the spec's CC0 table), in each tile's canonical frame, turned to the world
 *    by `Tile_Orientation` (SET-TILE-003);
 *  - a point's region as SET-NODE-011: the first walkable face of its tile under the point (SET-TILE-041), then a
 *    depth-first search over that tile's faces to the first face holding a node; else the nearest node. The neighbour
 *    order of that search follows our walk graph, not the .wok `a0 a1 a2` adjacency, so it can differ on tiles whose
 *    layout puts two nodes in one walkable component (SET-NODE-012);
 *  - the plan only: tiles with a layout but no walkable ground are part of it (SET-NODE-032); the engine fails them in
 *    the in-tile search and replans (SET-ROUTE-030), which we do not follow. So "ok" means a plan exists;
 *  - the route as the shortest number of tile steps (breadth-first). The engine runs a budgeted depth-first search with
 *    per-tile visited bytes and at most 8 successors (SET-ROUTE-022/023); the shortest route is the best case for it;
 *  - not modelled: the straight-line test (SET-ROUTE-001; `directLineLooksClear` is a rough stand-in), the 20 m grid
 *    fallback (SET-ROUTE-014), the in-tile search and its denials (SET-ROUTE-030), time slices, creature size.
 */

import fs from "node:fs";
import path from "node:path";
import { locatePoint, type WalkGraph } from "./walk-graph.js";
import { TILE_SIZE } from "./walkmesh.js";

/** One layout of the engine's table, canonical frame 0..10 m (SET-NODE-001). */
export interface PathNodeLayout {
  nodes: Array<[number, number]>;
  exits: Array<[number, number]>;
  /** Owning node of each exit. */
  exit_node: number[];
}

type LayoutTable = Record<string, Record<string, PathNodeLayout>>;
let table: LayoutTable | null = null;

/** The engine's layouts: letter -> path-node orientation "0".."3" -> layout. */
export function pathNodeLayouts(): LayoutTable {
  table ??= (
    JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "data", "pathnodes.json"), "utf8")) as {
      layouts: LayoutTable;
    }
  ).layouts;
  return table;
}

/** SET-FILE-010: the `.set` `Orientation` degrees as a path-node orientation; 4 is invalid (the server crashes). */
export function pathNodeOrientation(degrees: number): number {
  switch (degrees) {
    case 0:
    case 360:
    case -360:
      return 0;
    case 90:
    case -270:
      return 1;
    case 180:
    case -180:
      return 2;
    case 270:
    case -90:
      return 3;
    default:
      return 4;
  }
}

/** What the tile route needs from a tileset tile. */
export interface RouteTileInfo {
  pathNode: string;
  /** `.set` `Orientation` in degrees. */
  orientation: number;
}

/** SET-ROUTE-021: the last budget the iterative deepening tries is m + 22. */
export const ROUTE_EXTRA_STEPS = 22;
/** SET-ROUTE-014: within this distance the grid path runs when the tile route fails. */
export const GRID_FALLBACK_METRES = 20;

export interface TileProblem {
  tile: number;
  x: number;
  y: number;
  tileId: number;
  reason: "invalid_orientation" | "letter_without_layout" | "no_walkmesh";
  detail: string;
}

export interface TileRouteGraph {
  width: number;
  height: number;
  /** First state index of each tile, -1 when the tile has no layout. */
  stateBase: Int32Array;
  /** Node count of each tile's layout (0 without one). */
  nodeCount: Int32Array;
  /** Tile of each state. */
  stateTile: Int32Array;
  /** World position of each state's node. */
  stateX: Float64Array;
  stateY: Float64Array;
  /** Walk-graph face under each node (SET-TILE-041), -1 when the node is on no walkable face. */
  stateFace: Int32Array;
  adj: number[][];
  problems: TileProblem[];
}

/** SET-TILE-003 canonical -> real, then to world. */
function canonicalToWorld(cx: number, cy: number, o: number, tx: number, ty: number): [number, number] {
  let rx: number;
  let ry: number;
  switch (((o % 4) + 4) % 4) {
    case 1:
      [rx, ry] = [10 - cy, cx];
      break;
    case 2:
      [rx, ry] = [10 - cx, 10 - cy];
      break;
    case 3:
      [rx, ry] = [cy, 10 - cx];
      break;
    default:
      [rx, ry] = [cx, cy];
  }
  return [tx * TILE_SIZE + rx, ty * TILE_SIZE + ry];
}

/** SET-TILE-041: the first face of the tile (index order) whose three edge tests are all >= 0 at (x, y). */
function faceUnder(g: WalkGraph, tile: number, x: number, y: number): number {
  const eps = 1e-6;
  for (const f of g.facesByTile[tile] ?? []) {
    const o = f * 9;
    const ax = g.tri[o];
    const ay = g.tri[o + 1];
    const bx = g.tri[o + 3];
    const by = g.tri[o + 4];
    const cx = g.tri[o + 6];
    const cy = g.tri[o + 7];
    const e1 = (ay - by) * (x - ax) + (y - ay) * (bx - ax);
    const e2 = (by - cy) * (x - bx) + (cx - bx) * (y - by);
    const e3 = (ax - cx) * (y - cy) + (cy - ay) * (x - cx);
    if (e1 >= -eps && e2 >= -eps && e3 >= -eps) return f;
  }
  return -1;
}

/**
 * Build the (tile, region) graph of an area. `tiles[i]` is tileset tile i (by `Tile_ID`); `grid` is the area's tile
 * list with each tile's `Tile_Orientation`; `g` is the area's walk graph (for regions).
 */
export function buildTileRoute(
  grid: { width: number; height: number; tiles: Array<{ id: number; orientation: number }> },
  tiles: readonly RouteTileInfo[],
  g: WalkGraph,
  layouts: LayoutTable = pathNodeLayouts(),
): TileRouteGraph {
  const W = grid.width;
  const n = grid.tiles.length;
  const stateBase = new Int32Array(n).fill(-1);
  const nodeCount = new Int32Array(n);
  const tileLayouts: Array<{ exits: Array<[number, number]>; owner: number[] } | null> = [];
  const sTile: number[] = [];
  const sX: number[] = [];
  const sY: number[] = [];
  const sFace: number[] = [];
  const problems: TileProblem[] = [];
  const seenProblem = new Set<string>();
  const problem = (t: number, reason: TileProblem["reason"], detail: string) => {
    const tileId = grid.tiles[t].id;
    const key = `${t}:${reason}`;
    if (seenProblem.has(key)) return;
    seenProblem.add(key);
    problems.push({ tile: t, x: t % W, y: Math.floor(t / W), tileId, reason, detail });
  };

  for (let t = 0; t < n; t++) {
    const tx = t % W;
    const ty = Math.floor(t / W);
    const info = tiles[grid.tiles[t].id];
    tileLayouts.push(null);
    if (!info) continue;
    const po = pathNodeOrientation(info.orientation);
    if (po === 4) {
      problem(t, "invalid_orientation", `.set Orientation=${info.orientation}: the server crashes when it paths on this tile (SET-FILE-010)`);
      continue;
    }
    const lay = layouts[info.pathNode]?.[String(po)];
    if (!lay) {
      if ((g.facesByTile[t] ?? []).length > 0) {
        problem(t, "letter_without_layout", `PathNode=${JSON.stringify(info.pathNode)} has no layout; the tile is taken as impassable for routes (SET-FILE-012, unknown)`);
      }
      continue;
    }
    // A tile with a layout but no walkable ground stays in the plan: the route reads layouts only (SET-NODE-032) and
    // such a tile fails later, in the in-tile search.
    const o = grid.tiles[t].orientation;
    stateBase[t] = sTile.length;
    nodeCount[t] = lay.nodes.length;
    for (const [cx, cy] of lay.nodes) {
      const [wx, wy] = canonicalToWorld(cx, cy, o, tx, ty);
      sTile.push(t);
      sX.push(wx);
      sY.push(wy);
      sFace.push(faceUnder(g, t, wx, wy));
    }
    tileLayouts[t] = {
      exits: lay.exits.map(([cx, cy]) => {
        const [wx, wy] = canonicalToWorld(cx, cy, o, tx, ty);
        return [wx - tx * TILE_SIZE, wy - ty * TILE_SIZE] as [number, number];
      }),
      owner: lay.exit_node,
    };
  }

  const states = sTile.length;
  const adj: number[][] = Array.from({ length: states }, () => []);
  const near = (a: number, b: number) => Math.abs(a - b) <= 1e-3;
  for (let t = 0; t < n; t++) {
    const L = tileLayouts[t];
    if (!L) continue;
    const tx = t % W;
    const ty = Math.floor(t / W);
    L.exits.forEach(([ex, ey], e) => {
      // SET-NODE-030: wrap the coordinate across the edge and look for the same point among the neighbour's exits.
      let nx = tx;
      let ny = ty;
      let px = ex;
      let py = ey;
      if (near(ex, 0)) {
        nx--;
        px = 10;
      } else if (near(ex, 10)) {
        nx++;
        px = 0;
      } else if (near(ey, 0)) {
        ny--;
        py = 10;
      } else if (near(ey, 10)) {
        ny++;
        py = 0;
      } else return;
      if (nx < 0 || ny < 0 || nx >= W || ny >= grid.height) return;
      const nt = ny * W + nx;
      const NL = tileLayouts[nt];
      if (!NL) return;
      const k = NL.exits.findIndex(([qx, qy]) => near(qx, px) && near(qy, py));
      if (k < 0) return;
      adj[stateBase[t] + L.owner[e]].push(stateBase[nt] + NL.owner[k]);
    });
  }

  return {
    width: W,
    height: grid.height,
    stateBase,
    nodeCount,
    stateTile: Int32Array.from(sTile),
    stateX: Float64Array.from(sX),
    stateY: Float64Array.from(sY),
    stateFace: Int32Array.from(sFace),
    adj,
    problems,
  };
}

/** SET-NODE-011: the state (tile, region) of a world point; null when its tile has no layout. */
export function regionOf(tr: TileRouteGraph, g: WalkGraph, x: number, y: number): number | null {
  const tx = Math.min(tr.width - 1, Math.max(0, Math.floor(x / TILE_SIZE)));
  const ty = Math.min(tr.height - 1, Math.max(0, Math.floor(y / TILE_SIZE)));
  const t = ty * tr.width + tx;
  const base = tr.stateBase[t];
  if (base < 0) return null;
  const count = tr.nodeCount[t];
  if (count === 1) return base;
  const start = faceUnder(g, t, x, y);
  if (start < 0) return base; // step 3: on no walkable triangle -> region 0
  const nodeAt = new Map<number, number>();
  for (let r = count - 1; r >= 0; r--) if (tr.stateFace[base + r] >= 0) nodeAt.set(tr.stateFace[base + r], r);
  const own = new Set(g.facesByTile[t]);
  const seen = new Set<number>();
  const stack = [start];
  while (stack.length) {
    const f = stack.pop() as number;
    if (seen.has(f)) continue;
    const r = nodeAt.get(f);
    if (r !== undefined) return base + r;
    seen.add(f);
    const nbs = g.adj[f].filter((nb) => own.has(nb) && !seen.has(nb));
    for (let i = nbs.length - 1; i >= 0; i--) stack.push(nbs[i]);
  }
  let best = 0;
  let bestD = Infinity;
  for (let r = 0; r < count; r++) {
    const d = (tr.stateX[base + r] - x) ** 2 + (tr.stateY[base + r] - y) ** 2;
    if (d < bestD) {
      bestD = d;
      best = r;
    }
  }
  return base + best;
}

export type RouteStatus = "ok" | "no_route" | "over_budget" | "unknown";

export interface TileRouteVerdict {
  status: RouteStatus;
  /** Tile steps of the shortest tile route. */
  steps?: number;
  /** Manhattan distance in tiles, and the largest budget the engine tries (m + 22). */
  manhattan: number;
  budget: number;
  /** Straight-line metres between the two points. */
  metres: number;
  /** The grid path may still get there (target within 20 m, SET-ROUTE-014). */
  gridFallback: boolean;
  /**
   * Set only when the tile route fails: our rough straight-line test passed, so the engine would likely walk the line
   * and never need the tile route (SET-ROUTE-001).
   */
  directLine?: boolean;
  reason?: string;
}

/** Rough stand-in for SET-ROUTE-001's direct-line test: samples every 0.5 m stay on one walkable region, no steps. */
export function directLineLooksClear(g: WalkGraph, a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): boolean {
  const d = Math.hypot(b.x - a.x, b.y - a.y);
  const steps = Math.max(1, Math.ceil(d / 0.5));
  let prevZ = a.z;
  let comp: number | null = null;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const zHint = prevZ;
    const hit = locatePoint(g, a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, { zHint, snapRadius: 0 });
    if (!hit) return false;
    if (comp === null) comp = hit.component;
    else if (hit.component !== comp) return false;
    if (Math.abs(hit.z - prevZ) > 0.6) return false;
    prevZ = hit.z;
  }
  return true;
}

/** Shortest tile route between two located points, judged against the engine's budget. */
export function checkTileRoute(
  tr: TileRouteGraph,
  g: WalkGraph,
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
): TileRouteVerdict {
  const fx = Math.floor(from.x / TILE_SIZE);
  const fy = Math.floor(from.y / TILE_SIZE);
  const gx = Math.floor(to.x / TILE_SIZE);
  const gy = Math.floor(to.y / TILE_SIZE);
  const manhattan = Math.abs(fx - gx) + Math.abs(fy - gy);
  const metres = Math.round(Math.hypot(to.x - from.x, to.y - from.y) * 10) / 10;
  const base = { manhattan, budget: manhattan + ROUTE_EXTRA_STEPS, metres, gridFallback: metres < GRID_FALLBACK_METRES };
  // Only asked when the tile route fails (it samples the walk graph every 0.5 m).
  const line = () => ({ directLine: directLineLooksClear(g, from, to) });
  const s = regionOf(tr, g, from.x, from.y);
  const e = regionOf(tr, g, to.x, to.y);
  if (s === null || e === null) {
    const which = s === null ? "start" : "goal";
    return { status: "unknown", ...base, reason: `the ${which} tile has no path-node layout (see tileProblems)` };
  }
  if (s === e) return { status: "ok", steps: 0, ...base };
  const dist = new Int32Array(tr.adj.length).fill(-1);
  dist[s] = 0;
  const q = [s];
  for (let h = 0; h < q.length && dist[e] < 0; h++) {
    for (const d of tr.adj[q[h]]) {
      if (dist[d] < 0) {
        dist[d] = dist[q[h]] + 1;
        q.push(d);
      }
    }
  }
  if (dist[e] < 0) {
    return { status: "no_route", ...base, ...line(), reason: "no chain of matching path-node exits joins the two regions (SET-NODE-030/031)" };
  }
  if (dist[e] > base.budget) {
    return {
      status: "over_budget",
      steps: dist[e],
      ...base,
      ...line(),
      reason: `the shortest tile route takes ${dist[e]} tile steps; the engine gives up after ${base.budget} (Manhattan ${manhattan} + 22, SET-ROUTE-021)`,
    };
  }
  return { status: "ok", steps: dist[e], ...base };
}

/** True when the verdict means a single move order from one point to the other is likely to fail in the engine. */
export function routeLikelyFails(v: TileRouteVerdict): boolean {
  return (v.status === "no_route" || v.status === "over_budget") && v.directLine !== true && !v.gridFallback;
}

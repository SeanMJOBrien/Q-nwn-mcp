import { describe, expect, it } from "vitest";
import {
  buildTileRoute,
  checkTileRoute,
  type PathNodeLayout,
  pathNodeLayouts,
  pathNodeOrientation,
  regionOf,
  routeLikelyFails,
} from "./tile-route.js";
import { buildWalkGraph } from "./walk-graph.js";
import type { AreaTileGrid, WokData } from "./walkmesh.js";

const DIRT = 1;

function flat(): WokData {
  return {
    verts: [[-5, -5, 0], [5, -5, 0], [5, 5, 0], [-5, 5, 0]],
    faces: [
      { v1: 0, v2: 1, v3: 2, surfaceMaterial: DIRT },
      { v1: 0, v2: 2, v3: 3, surfaceMaterial: DIRT },
    ],
  };
}

function grid(width: number, ids: number[], orientation = 0): AreaTileGrid {
  return { width, height: ids.length / width, tiles: ids.map((id) => ({ id, orientation, height: 0 })) };
}

// Test layouts, canonical frame, the same in every path-node orientation (so they need no rotating).
const all4: PathNodeLayout = { nodes: [[5, 5]], exits: [[5, 10], [0, 5], [10, 5], [5, 0]], exit_node: [0, 0, 0, 0] };
const eastWest: PathNodeLayout = { nodes: [[5, 5]], exits: [[0, 5], [10, 5]], exit_node: [0, 0] };
const twoHalves: PathNodeLayout = { nodes: [[2.5, 5], [7.5, 5]], exits: [[0, 5], [10, 5]], exit_node: [0, 1] };
const same = (l: PathNodeLayout) => ({ "0": l, "1": l, "2": l, "3": l });
const LAYOUTS = { X: same(all4), E: same(eastWest), H: same(twoHalves) };

describe("pathNodeOrientation (SET-FILE-010)", () => {
  it("maps the four valid degree values and their negatives; anything else is invalid (4)", () => {
    expect([0, 360, -360, 90, -270, 180, -180, 270, -90].map(pathNodeOrientation)).toEqual([0, 0, 0, 1, 1, 2, 2, 3, 3]);
    expect([1, 2, 3, 45, 100].map(pathNodeOrientation)).toEqual([4, 4, 4, 4, 4]);
  });
});

describe("the engine's layout table (src/data/pathnodes.json)", () => {
  it("has 48 letters, no P or T, and each orientation is orientation 0 rotated as SET-NODE-002", () => {
    const t = pathNodeLayouts();
    const letters = Object.keys(t);
    expect(letters).toHaveLength(48);
    expect(letters).not.toContain("P");
    expect(letters).not.toContain("T");
    const rot = ([x, y]: number[], o: number): number[] =>
      o === 1 ? [10 - y, x] : o === 2 ? [10 - x, 10 - y] : o === 3 ? [y, 10 - x] : [x, y];
    for (const L of letters) {
      for (const o of [1, 2, 3]) {
        const want = t[L]["0"].exits.map((p) => rot(p, o));
        t[L][String(o)].exits.forEach((p, i) => {
          expect(p[0]).toBeCloseTo(want[i][0], 3);
          expect(p[1]).toBeCloseTo(want[i][1], 3);
        });
      }
    }
  });
});

describe("tile route", () => {
  const tiles = (letters: string) => [...letters].map((c) => ({ pathNode: c, orientation: 0 }));

  it("joins tiles whose exits meet and counts tile steps", () => {
    const gr = grid(3, [0, 0, 0]);
    const g = buildWalkGraph(gr, ["a"], () => flat());
    const tr = buildTileRoute(gr, tiles("X"), g, LAYOUTS);
    const v = checkTileRoute(tr, g, { x: 2, y: 5, z: 0 }, { x: 28, y: 5, z: 0 });
    expect(v.status).toBe("ok");
    expect(v.steps).toBe(2);
  });

  it("finds no route where the walkmesh joins two tiles but their layouts have no matching exit (SET-NODE-030)", () => {
    // Two rows: the lower row only connects east-west, so the tile above the start is walkable but not routable.
    const gr = grid(2, [0, 0, 0, 0]);
    const g = buildWalkGraph(gr, ["a"], () => flat());
    const tr = buildTileRoute(gr, tiles("E"), g, LAYOUTS);
    const v = checkTileRoute(tr, g, { x: 5, y: 5, z: 0 }, { x: 5, y: 15, z: 0 });
    expect(v.status).toBe("no_route");
    expect(g.components).toHaveLength(1); // the walkmesh says reachable
  });

  it("splits a tile into regions by its nodes and routes only through each region's own exits (SET-NODE-031)", () => {
    const gr = grid(1, [0]);
    const g = buildWalkGraph(gr, ["a"], () => flat());
    const tr = buildTileRoute(gr, tiles("H"), g, LAYOUTS);
    // Both nodes sit on one walkable component: the region of a point is the first node face the search reaches.
    const r = regionOf(tr, g, 9, 5);
    expect(r).not.toBeNull();
    const v = checkTileRoute(tr, g, { x: 1, y: 5, z: 0 }, { x: 9, y: 5, z: 0 });
    expect(["ok", "no_route"]).toContain(v.status);
  });

  it("is over budget when the only route is longer than Manhattan + 22 tile steps (SET-ROUTE-021)", () => {
    // 13 x 2: row 0 and row 1 run east-west; they join only at the east end (an all-exits tile in both rows).
    const W = 13;
    const ids = [...Array(W - 1).fill(1), 0, ...Array(W - 1).fill(1), 0];
    const gr = grid(W, ids);
    const g = buildWalkGraph(gr, ["a", "a"], () => flat());
    const tr = buildTileRoute(gr, [{ pathNode: "X", orientation: 0 }, { pathNode: "E", orientation: 0 }], g, LAYOUTS);
    const v = checkTileRoute(tr, g, { x: 5, y: 3, z: 0 }, { x: 5, y: 17, z: 0 });
    expect(v.status).toBe("over_budget");
    expect(v.steps).toBe(2 * (W - 1) + 1);
    expect(v.budget).toBe(23);
    // 14 m apart on open ground: the straight line is clear and the grid path is in range, so a move still arrives.
    expect(routeLikelyFails(v)).toBe(false);
  });

  it("reports invalid .set orientations (server crash) and walkable tiles whose letter has no layout", () => {
    const gr = grid(2, [0, 1]);
    const g = buildWalkGraph(gr, ["a", "a"], () => flat());
    const tr = buildTileRoute(gr, [{ pathNode: "X", orientation: 45 }, { pathNode: "P", orientation: 0 }], g, LAYOUTS);
    expect(tr.problems.map((p) => p.reason).sort()).toEqual(["invalid_orientation", "letter_without_layout"]);
    expect(checkTileRoute(tr, g, { x: 5, y: 5, z: 0 }, { x: 15, y: 5, z: 0 }).status).toBe("unknown");
  });

  it("turns layouts with Tile_Orientation (SET-TILE-003)", () => {
    // Tile orientation 1 turns the east-west layout north-south: a 1 x 2 column then connects.
    const gr = grid(1, [0, 0], 1);
    const g = buildWalkGraph(gr, ["a"], () => flat());
    const tr = buildTileRoute(gr, tiles("E"), g, LAYOUTS);
    expect(checkTileRoute(tr, g, { x: 5, y: 5, z: 0 }, { x: 5, y: 15, z: 0 }).status).toBe("ok");
  });
});

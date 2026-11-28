// Compare Q-nwn-mcp's walkmesh connectivity (buildWalkGraph) with the engine's tile route as nwn-tileset-spec
// describes it (SET-NODE-030/031, SET-ROUTE-021), over real areas.
// Usage: npx tsx route_vs_walk.ts <gamedata dir> <pathnodes.json> <are json dir> [out.json]
import fs from "node:fs";
import path from "node:path";
import { buildWalkGraph, locatePoint } from "../../src/util/walk-graph.ts";
import { parseWokFile, type WokData } from "../../src/util/walkmesh.ts";

const [gd, pnPath, areDir, outPath] = process.argv.slice(2);
const PN = JSON.parse(fs.readFileSync(pnPath, "utf8")).layouts as Record<
  string,
  Record<string, { nodes: number[][]; exits: number[][]; exit_node: number[] }>
>;

// surfacemat
const rows = new Map<number, Record<string, string>>();
for (const line of fs.readFileSync(path.join(gd, "surfacemat.2da"), "latin1").split(/\r?\n/).slice(3)) {
  const p = line.trim().split(/\s+/);
  if (p.length >= 3 && /^\d+$/.test(p[0])) rows.set(+p[0], { Label: p[1], Walk: p[2] });
}
const surfacemat = { columns: ["Label", "Walk"], rows };

interface SetTile { model: string; letter: string; po: number }
const setCache = new Map<string, { tiles: SetTile[]; transition: number }>();
function loadSet(ts: string) {
  let s = setCache.get(ts);
  if (s) return s;
  const secs: Record<string, Record<string, string>> = {};
  let cur = "";
  for (const raw of fs.readFileSync(path.join(gd, `${ts}.set`), "latin1").split(/\r?\n/)) {
    const line = raw.trim();
    const m = /^\[(.+)\]$/.exec(line);
    if (m) { cur = m[1].toUpperCase(); secs[cur] = {}; }
    else if (cur && line.includes("=")) { const i = line.indexOf("="); secs[cur][line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim(); }
  }
  const ori: Record<number, number> = { 0: 0, 360: 0, 90: 1, 180: 2, 270: 3, [-90]: 3, [-180]: 2, [-270]: 1 };
  const tiles: SetTile[] = [];
  for (let t = 0; t < +(secs.TILES?.count ?? 0); t++) {
    const sec = secs[`TILE${t}`] ?? {};
    tiles.push({ model: (sec.model ?? "").toLowerCase(), letter: sec.pathnode ?? "", po: ori[Math.trunc(+(sec.orientation ?? 0))] ?? 4 });
  }
  s = { tiles, transition: +(secs.GENERAL?.transition ?? 5) || 5 };
  setCache.set(ts, s);
  return s;
}
const wokCache = new Map<string, WokData | null>();
function getWok(model: string): WokData | null {
  const k = model.toLowerCase();
  if (!wokCache.has(k)) {
    const p = path.join(gd, `${k}.wok`);
    wokCache.set(k, fs.existsSync(p) ? parseWokFile(fs.readFileSync(p, "latin1")) : null);
  }
  return wokCache.get(k) ?? null;
}

// canonical (0..10) -> real (0..10) for area orientation o (SET-TILE-003)
function c2r(cx: number, cy: number, o: number): [number, number] {
  switch (o & 3) {
    case 0: return [cx, cy];
    case 1: return [10 - cy, cx];
    case 2: return [10 - cx, 10 - cy];
    default: return [cy, 10 - cx];
  }
}

const tot = { areas: 0, skipped: 0, states: 0, statesOnMesh: 0, walkPairs: 0, walkPairsRouteSplit: 0, routePairs: 0,
  routePairsWalkSplit: 0, routePairsOverBudget: 0, areasWithRouteSplit: 0, areasWithOverBudget: 0, asymEdges: 0, edges: 0 };
const worst: Array<{ area: string; ts: string; split: number; pairs: number }> = [];

for (const fn of fs.readdirSync(areDir).filter((f) => f.endsWith(".are.json")).sort()) {
  const are = JSON.parse(fs.readFileSync(path.join(areDir, fn), "utf8"));
  const ts = String(are.Tileset.value).toLowerCase();
  if (!fs.existsSync(path.join(gd, `${ts}.set`))) { tot.skipped++; continue; }
  const set = loadSet(ts);
  const W = are.Width.value as number, H = are.Height.value as number;
  const tl = are.Tile_List.value as Array<Record<string, { value: number }>>;
  const grid = { width: W, height: H, tiles: tl.map((t) => ({ id: t.Tile_ID.value, orientation: t.Tile_Orientation.value, height: t.Tile_Height.value })) };
  const models = set.tiles.map((t) => t.model);
  const g = buildWalkGraph(grid, models, getWok, surfacemat, set.transition);
  tot.areas++;

  // states
  const stateIdx = new Map<string, number>();
  const stateInfo: Array<{ t: number; r: number; walkComp: number }> = [];
  const layoutReal: Array<{ nodes: number[][]; exits: number[][]; owner: number[] } | null> = [];
  for (let t = 0; t < grid.tiles.length; t++) {
    const st = set.tiles[grid.tiles[t].id];
    const lay = st && st.po !== 4 ? PN[st.letter]?.[String(st.po)] : undefined;
    if (!lay || !getWok(st.model)) { layoutReal.push(null); continue; }
    const o = grid.tiles[t].orientation;
    const real = { nodes: lay.nodes.map(([x, y]) => c2r(x, y, o)), exits: lay.exits.map(([x, y]) => c2r(x, y, o)), owner: lay.exit_node };
    layoutReal.push(real);
    const tx = t % W, ty = Math.floor(t / W);
    const own = new Set(g.facesByTile[t]);
    real.nodes.forEach(([x, y], r) => {
      const lp = locatePoint(g, tx * 10 + x, ty * 10 + y, { snapRadius: 1.0 });
      const wc = lp && own.has(lp.face) ? lp.component : -1;
      stateIdx.set(`${t}:${r}`, stateInfo.length);
      stateInfo.push({ t, r, walkComp: wc });
    });
  }
  const n = stateInfo.length;
  const adj: number[][] = Array.from({ length: n }, () => []);
  const near = (a: number, b: number) => Math.abs(a - b) <= 1e-4;
  for (let s = 0; s < n; s++) {
    const { t, r } = stateInfo[s];
    const L = layoutReal[t]!;
    const tx = t % W, ty = Math.floor(t / W);
    L.exits.forEach(([ex, ey], e) => {
      if (L.owner[e] !== r) return;
      let nx = tx, ny = ty, px = ex, py = ey;
      if (near(ex, 0)) { nx--; px = 10; } else if (near(ex, 10)) { nx++; px = 0; }
      else if (near(ey, 0)) { ny--; py = 10; } else if (near(ey, 10)) { ny++; py = 0; } else return;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) return;
      const nt = ny * W + nx;
      const NL = layoutReal[nt];
      if (!NL) return;
      const k = NL.exits.findIndex(([qx, qy]) => near(qx, px) && near(qy, py));
      if (k < 0) return;
      const ns = stateIdx.get(`${nt}:${NL.owner[k]}`);
      if (ns !== undefined) { adj[s].push(ns); tot.edges++; }
    });
  }
  for (let s = 0; s < n; s++) for (const d of adj[s]) if (!adj[d].includes(s)) tot.asymEdges++;

  // pairwise: BFS from each on-mesh state (areas are small: <= 32x32 tiles)
  const onMesh = stateInfo.map((s, i) => (s.walkComp >= 0 ? i : -1)).filter((i) => i >= 0);
  tot.states += n; tot.statesOnMesh += onMesh.length;
  let split = 0, pairs = 0, over = 0;
  for (const a of onMesh) {
    const dist = new Int32Array(n).fill(-1);
    dist[a] = 0;
    const q = [a];
    for (let h = 0; h < q.length; h++) for (const d of adj[q[h]]) if (dist[d] < 0) { dist[d] = dist[q[h]] + 1; q.push(d); }
    for (const b of onMesh) {
      if (b <= a) continue;
      const sa = stateInfo[a], sb = stateInfo[b];
      const sameWalk = sa.walkComp === sb.walkComp;
      const routeOk = dist[b] >= 0;
      if (sameWalk) { tot.walkPairs++; pairs++; if (!routeOk) { tot.walkPairsRouteSplit++; split++; } }
      if (routeOk) {
        tot.routePairs++;
        if (!sameWalk) tot.routePairsWalkSplit++;
        const m = Math.abs((sa.t % W) - (sb.t % W)) + Math.abs(Math.floor(sa.t / W) - Math.floor(sb.t / W));
        if (dist[b] > m + 22) { tot.routePairsOverBudget++; over++; }
      }
    }
  }
  if (split) tot.areasWithRouteSplit++;
  if (over) tot.areasWithOverBudget++;
  worst.push({ area: fn.replace(".are.json", ""), ts, split, pairs, over, W, H } as any);
}
worst.sort((a, b) => b.split / Math.max(1, b.pairs) - a.split / Math.max(1, a.pairs));
console.log(JSON.stringify(tot, null, 1));
console.log("worst (route-split share of walk-connected node pairs):");
for (const w of worst.slice(0, 12)) console.log(`  ${w.area} ${w.ts} ${w.split}/${w.pairs} = ${((100 * w.split) / Math.max(1, w.pairs)).toFixed(1)}%`);
const byTs = new Map<string, { split: number; pairs: number }>();
for (const w of worst) { const b = byTs.get(w.ts) ?? { split: 0, pairs: 0 }; b.split += w.split; b.pairs += w.pairs; byTs.set(w.ts, b); }
console.log("by tileset:", [...byTs].sort((a, b) => b[1].pairs - a[1].pairs).map(([k, v]) => `${k} ${((100 * v.split) / Math.max(1, v.pairs)).toFixed(1)}%`).join(", "));
if (outPath) fs.writeFileSync(outPath, JSON.stringify({ tot, worst }, null, 1));
const ov = (worst as any[]).filter((w) => w.over > 0).sort((a, b) => b.over - a.over);
console.log("over-budget areas:", ov.length);
for (const w of ov.slice(0, 15)) console.log(`  ${w.area} ${w.ts} ${w.W}x${w.H} over=${w.over}`);
const sizes = ov.map((w) => w.W * w.H).sort((a, b) => a - b);
console.log("smallest over-budget area tiles:", sizes.slice(0, 5));

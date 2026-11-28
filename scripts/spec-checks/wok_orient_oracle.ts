// Does applying a .wok aabb node's `orientation` (SET-TILE-011) change how well real placed objects match the
// walkmesh? Compares probeTileLocal on the parsed walkmesh (orientation ignored, as Q-nwn-mcp does) with the same
// walkmesh rotated by the node's quaternion about its origin, for TFN creatures/waypoints/placeables on such tiles.
// Usage: npx tsx wok_orient_oracle.ts <gamedata> <tfn src dir>
import fs from "node:fs";
import path from "node:path";
import { parseWokFile, probeTileLocal, type WokData } from "../../src/util/walkmesh.ts";

const [gd, src] = process.argv.slice(2);
const rows = new Map<number, Record<string, string>>();
for (const line of fs.readFileSync(path.join(gd, "surfacemat.2da"), "latin1").split(/\r?\n/).slice(3)) {
  const p = line.trim().split(/\s+/);
  if (p.length >= 3 && /^\d+$/.test(p[0])) rows.set(+p[0], { Label: p[1], Walk: p[2] });
}
const surfacemat = { columns: ["Label", "Walk"], rows };

const sets = new Map<string, { models: string[]; transition: number }>();
function loadSet(ts: string) {
  if (sets.has(ts)) return sets.get(ts)!;
  const models: string[] = [];
  let transition = 5, cur = "";
  for (const raw of fs.readFileSync(path.join(gd, `${ts}.set`), "latin1").split(/\r?\n/)) {
    const l = raw.trim();
    const m = /^\[(.+)\]$/.exec(l);
    if (m) { cur = m[1].toUpperCase(); continue; }
    const t = /^TILE(\d+)$/.exec(cur);
    if (t && /^model=/i.test(l)) models[+t[1]] = l.split("=")[1].trim().toLowerCase();
    if (cur === "GENERAL" && /^transition=/i.test(l)) transition = +l.split("=")[1] || 5;
  }
  const s = { models, transition };
  sets.set(ts, s);
  return s;
}

const woks = new Map<string, { plain: WokData; rotated: WokData | null } | null>();
function getWoks(model: string) {
  if (woks.has(model)) return woks.get(model)!;
  const p = path.join(gd, `${model}.wok`);
  if (!fs.existsSync(p)) { woks.set(model, null); return null; }
  const text = fs.readFileSync(p, "latin1");
  const plain = parseWokFile(text);
  const o = /^\s*orientation\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/im.exec(text);
  let rotated: WokData | null = null;
  if (o) {
    let [ax, ay, az, ang] = o.slice(1, 5).map(Number);
    const len = Math.hypot(ax, ay, az);
    if (len > 0 && Math.abs(Math.sin(ang / 2)) > 1e-4) {
      ax /= len; ay /= len; az /= len;
      // Rodrigues rotation about the axis by `ang`, applied to the raw vertex (before the position offset).
      const c = Math.cos(ang), s = Math.sin(ang), k = 1 - c;
      const R = [
        [c + ax * ax * k, ax * ay * k - az * s, ax * az * k + ay * s],
        [ay * ax * k + az * s, c + ay * ay * k, ay * az * k - ax * s],
        [az * ax * k - ay * s, az * ay * k + ax * s, c + az * az * k],
      ];
      const off = plain.offset;
      rotated = {
        ...plain,
        verts: plain.verts.map(([x, y, z]) => {
          const r = [x - off[0], y - off[1], z - off[2]];
          return [0, 1, 2].map((i) => R[i][0] * r[0] + R[i][1] * r[1] + R[i][2] * r[2] + off[i]) as [number, number, number];
        }),
      };
    }
  }
  const v = { plain, rotated };
  woks.set(model, v);
  return v;
}

const res = { objects: 0, plainWalk: 0, rotWalk: 0, plainZ: 0, rotZ: 0, plainZcmp: 0, rotZcmp: 0 };
const perTs = new Map<string, typeof res>();
const lists: Array<[string, string]> = [["Creature List", "creature"], ["WaypointList", "waypoint"], ["Placeable List", "placeable"]];
for (const fn of fs.readdirSync(path.join(src, "are")).filter((f) => f.endsWith(".are.json"))) {
  const name = fn.replace(".are.json", "");
  const gitPath = path.join(src, "git", `${name}.git.json`);
  if (!fs.existsSync(gitPath)) continue;
  const are = JSON.parse(fs.readFileSync(path.join(src, "are", fn), "utf8"));
  const ts = String(are.Tileset.value).toLowerCase();
  if (!fs.existsSync(path.join(gd, `${ts}.set`))) continue;
  const set = loadSet(ts);
  const W = are.Width.value as number;
  const tiles = are.Tile_List.value as Array<Record<string, { value: number }>>;
  const git = JSON.parse(fs.readFileSync(gitPath, "utf8"));
  for (const [list] of lists) {
    for (const obj of git[list]?.value ?? []) {
      const x = (obj.XPosition ?? obj.X)?.value, y = (obj.YPosition ?? obj.Y)?.value, z = (obj.ZPosition ?? obj.Z)?.value;
      if (typeof x !== "number" || typeof y !== "number") continue;
      const tx = Math.floor(x / 10), ty = Math.floor(y / 10);
      const tile = tiles[ty * W + tx];
      if (!tile) continue;
      const w = getWoks(set.models[tile.Tile_ID.value]);
      if (!w?.rotated) continue;
      const lx = x - tx * 10 - 5, ly = y - ty * 10 - 5;
      const o = tile.Tile_Orientation.value, h = tile.Tile_Height.value;
      const a = probeTileLocal(w.plain, lx, ly, o, h, surfacemat, set.transition);
      const b = probeTileLocal(w.rotated, lx, ly, o, h, surfacemat, set.transition);
      const r = perTs.get(ts) ?? { objects: 0, plainWalk: 0, rotWalk: 0, plainZ: 0, rotZ: 0, plainZcmp: 0, rotZcmp: 0 };
      for (const t of [res, r]) {
        t.objects++;
        if (a.walkable) t.plainWalk++;
        if (b.walkable) t.rotWalk++;
        if (typeof z === "number") {
          if (a.z !== undefined) { t.plainZcmp++; if (Math.abs(a.z - z) <= 0.35) t.plainZ++; }
          if (b.z !== undefined) { t.rotZcmp++; if (Math.abs(b.z - z) <= 0.35) t.rotZ++; }
        }
      }
      perTs.set(ts, r);
    }
  }
}
const pct = (a: number, b: number) => `${b ? ((100 * a) / b).toFixed(1) : "-"}%`;
const line = (k: string, r: typeof res) =>
  `${k.padEnd(6)} n=${String(r.objects).padStart(5)}  walkable: ignored ${pct(r.plainWalk, r.objects)} applied ${pct(r.rotWalk, r.objects)}  z within 0.35 m: ignored ${pct(r.plainZ, r.plainZcmp)} applied ${pct(r.rotZ, r.rotZcmp)}`;
console.log(line("ALL", res));
for (const [k, r] of [...perTs].sort((p, q) => q[1].objects - p[1].objects)) console.log(line(k, r));

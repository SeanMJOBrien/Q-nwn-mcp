/**
 * Per area: between every two transitions (and the module entry point), does the server's tile route find a way where
 * the walkmesh joins them? A pair can be walkable and still fail for an NPC sent across in one move order
 * (util/tile-route.ts). Used by check_area_connectivity.
 */

import type { ResmanOptions } from "../nim-tools.js";
import type { GffObj } from "../types/gff.js";
import { getFieldNum, getFieldStr } from "../types/gff.js";
import type { ModuleIndex } from "../types/module.js";
import { areaTransitions, buildTagIndex, loadAreaTileRoute, locateObject } from "./area-walk-graph.js";
import { checkTileRoute, routeLikelyFails } from "./tile-route.js";
import { locatePoint } from "./walk-graph.js";

export interface EngineRoutePair {
  from: string;
  to: string;
  status: string;
  tileSteps?: number;
  budget: number;
  metres: number;
  reason?: string;
}

export interface AreaEngineRoutes {
  area: string;
  pairsChecked: number;
  likelyFail: EngineRoutePair[];
  invalidOrientationTiles: Array<{ x: number; y: number; tileId: number }>;
  walkableTilesWithoutLayout: number;
}

const MAX_POINTS = 30;

export async function checkAreaEngineRoutes(
  index: ModuleIndex,
  resmanOpts: ResmanOptions,
  area: string,
  tagIndex = buildTagIndex(index),
): Promise<AreaEngineRoutes | null> {
  const loaded = await loadAreaTileRoute(area, index, resmanOpts).catch(() => null);
  if (!loaded) return null;
  const { graph, route } = loaded;

  const points: Array<{ label: string; x: number; y: number; z: number; comp: number }> = [];
  const seen = new Set<string>();
  for (const t of areaTransitions(index, area, tagIndex)) {
    const key = `${t.from.x.toFixed(1)},${t.from.y.toFixed(1)}`;
    if (seen.has(key)) continue;
    const hit = locateObject(graph, t.from);
    if (!hit) continue;
    seen.add(key);
    points.push({ label: `${t.kind} "${t.from.tag}"`, x: t.from.x, y: t.from.y, z: hit.z, comp: hit.component });
  }
  const ifo = index.parsedGff.get("module.ifo") as GffObj | undefined;
  if (ifo && getFieldStr(ifo, "Mod_Entry_Area").toLowerCase() === area) {
    const x = getFieldNum(ifo, "Mod_Entry_X");
    const y = getFieldNum(ifo, "Mod_Entry_Y");
    const hit = locatePoint(graph, x, y, { zHint: getFieldNum(ifo, "Mod_Entry_Z"), snapRadius: 1.5 });
    if (hit) points.unshift({ label: "module entry point", x, y, z: hit.z, comp: hit.component });
  }
  const pts = points.slice(0, MAX_POINTS);

  const likelyFail: EngineRoutePair[] = [];
  let pairsChecked = 0;
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const a = pts[i];
      const b = pts[j];
      if (a.comp !== b.comp) continue; // not walkable at all: check_path explains those
      pairsChecked++;
      const v = checkTileRoute(route, graph, a, b);
      if (!routeLikelyFails(v)) continue;
      likelyFail.push({
        from: a.label,
        to: b.label,
        status: v.status,
        ...(v.steps !== undefined ? { tileSteps: v.steps } : {}),
        budget: v.budget,
        metres: v.metres,
        reason: v.reason,
      });
    }
  }
  return {
    area,
    pairsChecked,
    likelyFail,
    invalidOrientationTiles: route.problems
      .filter((p) => p.reason === "invalid_orientation")
      .map((p) => ({ x: p.x, y: p.y, tileId: p.tileId })),
    walkableTilesWithoutLayout: route.problems.filter((p) => p.reason === "letter_without_layout").length,
  };
}

import { DM_AREA_RESREF } from "../util/dm-books.js";
import { ENEMY_ROSTER, rosterKind } from "../util/enemy-roster.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { buildResmanOptions, currentScriptUsages, indexAreaCreatures, requireIndex } from "../module-loader.js";
import type { FlatDialogNode } from "../types/dialog.js";
import type { GffDocument, GffObj } from "../types/gff.js";
import { getFieldList, getFieldLocStr, getFieldNum, getFieldStr } from "../types/gff.js";
import type { CreatureRecord } from "../types/module.js";
import { flattenDialog } from "../util/dialog-walker.js";
import { bandDifficulty, clusterHostiles } from "../util/encounter-difficulty.js";
import { numParam, optNumParam, toF, toI } from "../util/params.js";
import { loadAreaWalkGrid } from "../util/walkgrid.js";
import { analyzeWalkmesh } from "../util/walkmesh-analysis.js";
import { checkAreaEngineRoutes } from "../util/area-engine-routes.js";
import { collectQuestVarAwards } from "../util/quest-vars.js";
import { isBaseGameResource, isBaseGameScript, loadScriptSources } from "../util/verify/common.js";
import { buildAreaTransitions, buildTagToAreaMap } from "./tileset-tools.js";
import type { ModuleIndex } from "../types/module.js";

/** Breadth-first reachability over door/trigger transitions from a start area. */
export function computeConnectivity(
  index: ModuleIndex,
  start: string,
): { graph: Record<string, string[]>; reachable: Set<string>; unreachable: string[]; byDesign: string[] } {
  const tagToArea = buildTagToAreaMap(index);
  const graph: Record<string, string[]> = {};
  for (const [areaResref] of index.areas) {
    const transitions = buildAreaTransitions(index, areaResref, tagToArea);
    graph[areaResref] = [...new Set(transitions.map((t) => t.targetArea))];
  }
  const reachable = new Set<string>([start]);
  const queue = [start];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const neighbor of graph[current] || []) {
      if (!reachable.has(neighbor)) {
        reachable.add(neighbor);
        queue.push(neighbor);
      }
    }
  }
  // The DM area is disconnected on purpose (the DM teleports there; no transition leads in or out): never a fault.
  const cutOff = [...index.areas.keys()].filter((a) => !reachable.has(a));
  return {
    graph,
    reachable,
    unreachable: cutOff.filter((a) => a !== DM_AREA_RESREF),
    byDesign: cutOff.filter((a) => a === DM_AREA_RESREF),
  };
}

export function registerAnalysisTools(server: McpServer): void {
  server.tool(
    "analyze_walkmesh",
    "Read-only walkmesh pathing diagnostic for an area: finds the small defects that make creatures snag at tile corners and edges. Reports (1) slivers - walkable triangles that are tiny (area) or needle-thin (shortest altitude), flagged nearCorner when within cornerRadius of a tile corner; (2) seams - runs along shared tile edges where one tile's walkmesh is walkable and its neighbour's is not, or the ground height steps; (3) corners - interior tile corners that are open on two adjacent quadrants at a creature-sized clearance but blocked or stepped at the edge point or corner between them. Heuristic geometry on the tile .wok files (not the engine pathfinder): a finding is a strong lead on where to look, e.g. with probe_ground. Coordinates are world metres, +X east, +Y north, 10 m per tile. Findings are capped by `limit` per category; counts are always the full totals.",
    {
      area: z.string().describe("Area resref"),
      minArea: optNumParam("Walkable triangles smaller than this many m^2 are slivers (default 0.1)"),
      minAltitude: optNumParam("Walkable triangles whose shortest altitude is below this many metres are slivers (default 0.05)"),
      cornerRadius: optNumParam("A sliver within this many metres of a tile corner is flagged nearCorner (default 1.5)"),
      clearance: optNumParam("Creature-sized radius in metres for the corner crossing probes (default 0.5)"),
      maxStep: optNumParam("Ground height difference in metres across a seam that counts as a step (default 0.15)"),
      seamStep: optNumParam("Sample spacing in metres along tile edges (default 0.1)"),
      limit: optNumParam("Max findings returned per category (default 50)"),
    },
    { readOnlyHint: true, idempotentHint: true },
    async ({ area, minArea, minAltitude, cornerRadius, clearance, maxStep, seamStep, limit }) => {
      const index = requireIndex();
      const resmanOpts = await buildResmanOptions(index);
      const loaded = await loadAreaWalkGrid(area.toLowerCase(), index, resmanOpts);
      if (!loaded) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `Area '${area}' not found in the loaded module` }) }] };
      }

      const opt = (v: string | undefined) => (v === undefined ? undefined : toF(v));
      const result = analyzeWalkmesh({ ...loaded, grid: loaded.tiles }, {
        minArea: opt(minArea), minAltitude: opt(minAltitude), cornerRadius: opt(cornerRadius),
        clearance: opt(clearance), maxStep: opt(maxStep), seamStep: opt(seamStep),
      });
      const cap = limit === undefined ? 50 : Math.max(1, toI(limit));
      const nearCorner = result.slivers.filter((s) => s.nearCorner).length;

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            area,
            summary: {
              tilesAnalyzed: result.tilesAnalyzed,
              tilesWithoutWalkmesh: result.tilesWithoutWalkmesh,
              walkableTriangles: result.walkableTriangles,
              slivers: result.slivers.length,
              slivers_nearCorner: nearCorner,
              seamIssues: result.seams.length,
              cornerIssues: result.corners.length,
            },
            slivers: result.slivers.slice(0, cap),
            seams: result.seams.slice(0, cap),
            corners: result.corners.slice(0, cap),
          }, null, 2),
        }],
      };
    },
  );

  server.tool(
    "get_dependency_graph",
    "Show resource dependency graph. Resources depend on other resources via script references, conversation assignments, etc.",
    {
      resource: z
        .string()
        .optional()
        .describe("Focus on a specific resource (e.g., 'forest.git'), or omit for full graph"),
    },
    { readOnlyHint: true, idempotentHint: true },
    async ({ resource }) => {
      const index = requireIndex();
      const edges: Array<{ from: string; to: string; relationship: string }> = [];

      // Build edges from script references
      for (const [scriptResref, usages] of currentScriptUsages(index)) {
        for (const usage of usages) {
          const toFile = `${scriptResref}.nss`;
          const hasSource = index.resources.has(toFile);
          const toCompiled = `${scriptResref}.ncs`;
          const target = hasSource ? toFile : index.resources.has(toCompiled) ? toCompiled : toFile;
          edges.push({
            from: usage.resourceFile,
            to: target,
            relationship: usage.usageType,
          });
        }
      }

      // Creature -> Dialog edges
      for (const creature of index.creatures) {
        if (creature.conversation) {
          const gitFile = `${creature.area}.git`;
          const dlgFile = `${creature.conversation}.dlg`;
          if (index.resources.has(dlgFile)) {
            edges.push({
              from: gitFile,
              to: dlgFile,
              relationship: `Conversation(${creature.tag})`,
            });
          }
        }
      }

      // Filter if specific resource requested
      let filtered = edges;
      if (resource) {
        const needle = resource.toLowerCase();
        filtered = edges.filter((e) => e.from.toLowerCase() === needle || e.to.toLowerCase() === needle);
      }

      // Build node set
      const nodes = new Set<string>();
      for (const edge of filtered) {
        nodes.add(edge.from);
        nodes.add(edge.to);
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ nodes: [...nodes], edges: filtered }, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "find_orphans",
    "Find resources that are never referenced by any other resource.",
    {},
    { readOnlyHint: true, idempotentHint: true },
    async () => {
      const index = requireIndex();

      // Collect all referenced resources
      const referenced = new Set<string>();

      // Scripts referenced in GFF
      for (const scriptResref of currentScriptUsages(index).keys()) {
        referenced.add(`${scriptResref}.nss`);
        referenced.add(`${scriptResref}.ncs`);
      }

      // Dialogs referenced by creatures
      for (const creature of index.creatures) {
        if (creature.conversation) {
          referenced.add(`${creature.conversation}.dlg`);
        }
      }

      // Areas referenced by module.ifo
      for (const areaResref of index.areas.keys()) {
        referenced.add(`${areaResref}.are`);
        referenced.add(`${areaResref}.git`);
        referenced.add(`${areaResref}.gic`);
      }

      // module.ifo is always referenced
      referenced.add("module.ifo");

      // Palette files are always referenced by the toolset
      for (const [key] of index.resources) {
        if (key.endsWith(".itp")) referenced.add(key);
        if (key.endsWith(".fac")) referenced.add(key);
      }

      // Find unreferenced resources
      const orphans: Array<{ resource: string; type: string; sizeBytes: number }> = [];
      for (const [key, entry] of index.resources) {
        if (!referenced.has(key)) {
          orphans.push({ resource: key, type: entry.extension, sizeBytes: entry.sizeBytes });
        }
      }

      return { content: [{ type: "text", text: JSON.stringify(orphans, null, 2) }] };
    },
  );

  server.tool(
    "get_balance_report",
    "Analyze creature difficulty and item values per area. Includes a per-area class-composition tally (caster presence, class counts) — informational only: a caster is not a hard requirement for a good encounter, just something that sometimes improves the mechanics/variety. Pass effectivePartySize to also see total CR per party member. Pass partyLevel to additionally get a real D&D 3.5 Encounter Level (EL) difficulty read on the area's Hostile-faction (1) creatures: they're grouped by CR into clusters (EL combination is only verified for same-CR groups — see docs/encounter-difficulty-findings.md), each cluster's EL is banded against partyLevel (trivial/easy/standard/hard/deadly, using this project's own documented EL=APL/EL=APL+4 anchors), and any creature with ChallengeRating unset (0) has its CR estimated from total character level (verified against 505 real creatures from ~/tfndev, flagged in the output as crEstimated rather than blended in silently).",
    {
      effectivePartySize: optNumParam(
        "Party size to divide each area's total CR by, for a rough per-member difficulty figure",
      ),
      partyLevel: optNumParam(
        "Average party level — adds a real EL-based difficulty read on each area's Hostile-faction creatures, clustered by CR (see tool description)",
      ),
    },
    { readOnlyHint: true, idempotentHint: true },
    async ({ effectivePartySize, partyLevel }) => {
      const index = requireIndex();
      const partySize = effectivePartySize !== undefined ? toI(effectivePartySize) : undefined;
      const apl = partyLevel !== undefined ? toI(partyLevel) : undefined;

      // Classes whose classes.2da SpellCaster column is "1" — used only for the
      // informational casterPresent flag below, never a pass/fail requirement.
      const casterClassIds = new Set<number>();
      for (const [rowIdx, row] of index.twodaTables.get("classes")?.rows ?? []) {
        if (row.SpellCaster === "1") casterClassIds.add(rowIdx);
      }

      const areaReports: Array<Record<string, unknown>> = [];

      for (const [areaResref, summary] of index.areas) {
        // Read live from parsedGff rather than the load-time index.creatures
        // snapshot — a creature placed after load_module (the normal case
        // mid-pipeline) would otherwise be invisible here, the same staleness
        // bug already fixed for get_area_creatures/list_creatures.
        const gitDoc = index.parsedGff.get(`${areaResref}.git`);
        const areaCreatures: CreatureRecord[] = [];
        if (gitDoc) indexAreaCreatures(areaResref, gitDoc, areaCreatures);

        const crs = areaCreatures.map((c) => c.cr);
        const hps = areaCreatures.map((c) => c.hp);
        const totalCR = crs.reduce((a, b) => a + b, 0);

        const classCounts: Record<number, number> = {};
        let casterPresent = false;
        for (const c of areaCreatures) {
          for (const cls of c.classes) {
            classCounts[cls.classId] = (classCounts[cls.classId] ?? 0) + 1;
            if (casterClassIds.has(cls.classId)) casterPresent = true;
          }
        }

        let difficulty: Record<string, unknown> | undefined;
        if (apl !== undefined) {
          const hostiles = areaCreatures.filter((c) => c.faction === 1);
          const clusters = clusterHostiles(hostiles);
          difficulty = {
            partyLevel: apl,
            hostileCount: hostiles.length,
            clusters: clusters.map((cl) => ({
              cr: cl.cr,
              count: cl.count,
              el: cl.el,
              band: bandDifficulty(cl.el, apl),
              crEstimated: cl.anyEstimatedCR,
              tags: cl.tags,
            })),
            note: "One EL per same-CR cluster, not a single collapsed area figure — mixed-CR combination isn't verified yet (docs/encounter-difficulty-findings.md). This is per-area, not per-fight: this pipeline places hostiles individually rather than via Encounter blueprints, so there's no formal grouping of which creatures are meant to fight together at once.",
          };
        }

        areaReports.push({
          area: areaResref,
          areaName: summary.name,
          creatureCount: areaCreatures.length,
          crStats:
            crs.length > 0
              ? {
                  min: Math.min(...crs),
                  max: Math.max(...crs),
                  average: crs.reduce((a, b) => a + b, 0) / crs.length,
                  total: totalCR,
                  ...(partySize ? { perPartyMember: totalCR / partySize } : {}),
                }
              : null,
          ...(difficulty ? { difficulty } : {}),
          hpStats:
            hps.length > 0
              ? {
                  min: Math.min(...hps),
                  max: Math.max(...hps),
                  average: hps.reduce((a, b) => a + b, 0) / hps.length,
                }
              : null,
          composition: {
            classCounts,
            casterPresent,
            note: "Informational only — a caster is not a hard requirement, but one often improves encounter mechanics/variety.",
          },
          creatures: areaCreatures.map((c) => ({
            tag: c.tag,
            name: `${c.firstName} ${c.lastName}`.trim(),
            cr: c.cr,
            hp: c.hp,
            classes: c.classes,
          })),
          encounterCount: summary.encounterCount,
        });
      }

      const itemReport = index.items.map((item) => ({
        tag: item.tag,
        name: item.name,
        baseItem: item.baseItem,
        cost: item.cost,
        source: item.source,
      }));

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ areas: areaReports, items: itemReport }, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "get_module_summary",
    "Get a high-level summary of the entire module.",
    {},
    { readOnlyHint: true, idempotentHint: true },
    async () => {
      const index = requireIndex();

      const scriptCount = [...index.resources.values()].filter((r) => r.extension === "nss").length;
      const compiledCount = [...index.resources.values()].filter((r) => r.extension === "ncs").length;

      // Find quest variables by scanning scripts
      const questVars = new Set<string>();
      for (const [_key, entry] of index.resources) {
        if (entry.extension !== "nss") continue;
        try {
          const { readTextFile } = await import("../nim-tools.js");
          const source = await readTextFile(entry.filePath);
          const regex = /(?:Get|Set|Delete)Local(?:Int|String)\s*\([^,]+,\s*"([^"]+)"/g;
          for (const match of source.matchAll(regex)) {
            questVars.add(match[1]);
          }
        } catch {
          /* skip */
        }
      }

      const summary = {
        moduleName: index.moduleName,
        modPath: index.modPath,
        totalResources: index.resources.size,
        areas: [...index.areas.values()].map((a) => ({
          resref: a.resref,
          name: a.name,
          size: `${a.width}x${a.height}`,
          creatures: a.creatureCount,
          placeables: a.placeableCount,
          doors: a.doorCount,
        })),
        totalCreatures: index.creatures.length,
        totalItems: index.items.length,
        dialogs: [...index.dialogs.values()].map((d) => ({
          resref: d.resref,
          entries: d.entryCount,
          replies: d.replyCount,
          usedBy: d.usedByCreatures,
        })),
        scripts: { sourceFiles: scriptCount, compiledFiles: compiledCount },
        questVariables: [...questVars],
        uniqueTags: index.tags.size,
        scriptReferences: index.scripts.size,
        loadWarnings: index.loadWarnings,
      };

      return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
    },
  );

  server.tool(
    "validate_module",
    "Check for broken references across the module (missing scripts, dialogs, items, door links).",
    {},
    { readOnlyHint: true, idempotentHint: true },
    async () => {
      const index = requireIndex();
      const errors: Array<{ type: string; message: string; resource?: string }> = [];
      const warnings: Array<{ type: string; message: string; resource?: string }> = [];

      // Check script references: verify .nss or .ncs exists.
      // Base-game scripts resolve from the game's own data at runtime and are
      // never module resources — reporting them is a false positive. A freshly
      // created module references ~10 of them from its own template, so without
      // this filter validate_module fails every module it has just built.
      for (const [scriptResref, usages] of currentScriptUsages(index)) {
        if (isBaseGameScript(scriptResref)) continue;
        const hasSource = index.resources.has(`${scriptResref}.nss`);
        const hasCompiled = index.resources.has(`${scriptResref}.ncs`);
        if (!hasSource && !hasCompiled) {
          for (const usage of usages) {
            errors.push({
              type: "missing_script",
              message: `Script "${scriptResref}" referenced in ${usage.resourceFile} (${usage.usageType}) but not found in module`,
              resource: usage.resourceFile,
            });
          }
        } else if (hasSource && !hasCompiled) {
          warnings.push({
            type: "uncompiled_script",
            message: `Script "${scriptResref}" has source but no compiled .ncs`,
          });
        }
      }

      // Check dialog references: verify .dlg exists for each creature conversation
      for (const creature of index.creatures) {
        if (creature.conversation) {
          const dlgKey = `${creature.conversation}.dlg`;
          if (!index.resources.has(dlgKey)) {
            errors.push({
              type: "missing_dialog",
              message: `Creature "${creature.tag}" references dialog "${creature.conversation}" but ${dlgKey} not found`,
              resource: `${creature.area}.git`,
            });
          }
        }
      }

      // Check door links: verify linked areas/tags exist
      for (const [areaResref] of index.areas) {
        const gitDoc = index.parsedGff.get(`${areaResref}.git`);
        if (!gitDoc) continue;
        const doors = getFieldList(gitDoc as GffObj, "Door List");
        for (const door of doors) {
          const linkedTo = getFieldStr(door, "LinkedTo");
          if (linkedTo) {
            // LinkedTo can reference a waypoint tag or door tag in another area
            const linkedToFlags = (door as GffObj).LinkedToFlags as { value?: number } | undefined;
            const flags = linkedToFlags?.value ?? 0;
            if (flags === 2) {
              // Links to an area
              if (!index.areas.has(linkedTo)) {
                errors.push({
                  type: "broken_door_link",
                  message: `Door "${getFieldStr(door, "Tag")}" in ${areaResref} links to area "${linkedTo}" which doesn't exist`,
                  resource: `${areaResref}.git`,
                });
              }
            } else if (flags === 1) {
              // Links to a door tag — check if any door has that tag
              const tagLocations = index.tags.get(linkedTo);
              if (!tagLocations || tagLocations.length === 0) {
                warnings.push({
                  type: "unresolved_door_link",
                  message: `Door "${getFieldStr(door, "Tag")}" in ${areaResref} links to tag "${linkedTo}" which wasn't found`,
                  resource: `${areaResref}.git`,
                });
              }
            }
          }
        }
      }

      // Check equipped item resrefs on creatures
      for (const [areaResref] of index.areas) {
        const gitDoc = index.parsedGff.get(`${areaResref}.git`);
        if (!gitDoc) continue;
        const creatures = getFieldList(gitDoc as GffObj, "Creature List");
        for (const creature of creatures) {
          const tag = getFieldStr(creature, "Tag");
          const equipItems = getFieldList(creature, "Equip_ItemList");
          for (const item of equipItems) {
            const resref = getFieldStr(item, "TemplateResRef");
            // Stock equipment carried along by a cloned creature resolves at
            // runtime; flagging it produces two false warnings per creature.
            if (resref && !isBaseGameResource(resref) && !index.resources.has(`${resref}.uti`)) {
              warnings.push({
                type: "missing_equipped_item",
                message: `Creature "${tag}" in ${areaResref} has equipped item "${resref}" but no matching .uti blueprint in module`,
                resource: `${areaResref}.git`,
              });
            }
          }
        }
      }

      // Cross-area appearance consistency: the same named NPC placed in more
      // than one area (same Tag — the normal way a story character stays
      // addressable by scripts/dialog across areas) should render the same
      // way everywhere, absent a plot reason for a disguise/transformation.
      // Real bug this catches: a "Grosh Ironjaw"-style creature built once
      // per area independently, ending up with two different
      // Race/Appearance_Type/primary-class combinations for what's meant to
      // be one character.
      {
        interface Identity {
          area: string;
          race: number;
          appearance: number;
          primaryClass: number | undefined;
        }
        const byTag = new Map<string, Identity[]>();
        for (const [areaResref] of index.areas) {
          const gitDoc = index.parsedGff.get(`${areaResref}.git`);
          if (!gitDoc) continue;
          const creatures = getFieldList(gitDoc as GffObj, "Creature List");
          for (const creature of creatures) {
            const tag = getFieldStr(creature, "Tag");
            if (!tag) continue;
            const classList = getFieldList(creature, "ClassList");
            const identity: Identity = {
              area: areaResref,
              race: getFieldNum(creature, "Race"),
              appearance: getFieldNum(creature, "Appearance_Type"),
              primaryClass: classList.length > 0 ? getFieldNum(classList[0], "Class") : undefined,
            };
            const list = byTag.get(tag) ?? [];
            list.push(identity);
            byTag.set(tag, list);
          }
        }
        for (const [tag, instances] of byTag) {
          if (instances.length < 2) continue;
          const first = instances[0];
          const inconsistent = instances.some(
            (i) => i.race !== first.race || i.appearance !== first.appearance || i.primaryClass !== first.primaryClass,
          );
          if (inconsistent) {
            warnings.push({
              type: "cross_area_appearance_mismatch",
              message:
                `Creature tag "${tag}" is placed in ${instances.length} areas (${instances.map((i) => i.area).join(", ")}) ` +
                `with differing Race/Appearance_Type/primary class — likely meant to be the same character rendering ` +
                `inconsistently, unless the plot specifically calls for a disguise or transformation`,
            });
          }
        }
      }

      // Weather-variance plausibility: a transition explicitly marked "short"
      // travel time (adventure_create_transition's travelTime param) implies
      // the two areas' weather should stay roughly consistent — flag a large
      // ChanceRain/ChanceSnow/ChanceLightning gap between them. A transition
      // with no travelTime set (the default, and every transition built
      // before this feature existed) or marked "long" is never checked —
      // this project's "skip rather than guess" convention, and the concrete
      // fix for an earlier design (see CLAUDE.md) that was rejected for
      // flagging any adjacent-area weather difference regardless of signal.
      {
        const WEATHER_VARIANCE_THRESHOLD = 30; // percentage points
        const tagToArea = buildTagToAreaMap(index);
        const reportedPairs = new Set<string>();
        for (const [areaResref] of index.areas) {
          const transitions = buildAreaTransitions(index, areaResref, tagToArea);
          for (const t of transitions) {
            if (t.travelTime !== "short") continue;
            const pairKey = [areaResref, t.targetArea].sort().join("|");
            if (reportedPairs.has(pairKey)) continue;

            const areaA = index.parsedGff.get(`${areaResref}.are`) as GffObj | undefined;
            const areaB = index.parsedGff.get(`${t.targetArea}.are`) as GffObj | undefined;
            if (!areaA || !areaB) continue;

            const fields: Array<"ChanceRain" | "ChanceSnow" | "ChanceLightning"> = [
              "ChanceRain",
              "ChanceSnow",
              "ChanceLightning",
            ];
            const diffs = fields
              .map((f) => ({ field: f, a: getFieldNum(areaA, f), b: getFieldNum(areaB, f) }))
              .filter((d) => Math.abs(d.a - d.b) > WEATHER_VARIANCE_THRESHOLD);

            if (diffs.length > 0) {
              reportedPairs.add(pairKey);
              warnings.push({
                type: "weather_variance_implausible",
                message:
                  `${areaResref} and ${t.targetArea} are linked by a transition marked "short" travel time, but ` +
                  `differ sharply in ${diffs.map((d) => `${d.field} (${d.a} vs ${d.b})`).join(", ")} — implausible ` +
                  `for a quick crossing`,
                resource: `${areaResref}.are`,
              });
            }
          }
        }
      }

      // OnSpawn lootable/droppable override scanner: a creature's Lootable=1
      // GFF flag (or an equipped/inventory item's Dropable=1) only sets the
      // *default* engine behavior — an OnSpawn script calling the legacy
      // native SetLootable(oCreature, FALSE) / SetDroppableFlag(oItem, FALSE)
      // silently overrides it at runtime, invisible from the GFF alone. See
      // the "Dropable/Lootable can be silently overridden at runtime" pitfall
      // in CLAUDE.md — this closes that detection gap. Static analysis only
      // (regex over the script's own source); it cannot trace ExecuteScript()
      // call chains into a different script.
      //
      // Legitimate-exception path: the user may deliberately want a specific
      // creature to have no drops (a mook with nothing worth taking, a boss
      // whose real reward is scripted rather than a corpse drop) — the same
      // SetLootable(..., FALSE)/SetDroppableFlag(..., FALSE) call that's a bug
      // everywhere else is expected, deliberate behavior here. A placed
      // instance carrying a LOOT_INTENTIONAL local variable in its VarTable
      // (create_creature_blueprint's varTable param — same mechanism as
      // HENCH_LEVEL/SPEC_* — merged into the blueprint before placement, so
      // it's present on the placed instance the same way, per the "VarTable is
      // a separate copy" pitfall in CLAUDE.md) marks the override as intended;
      // the checker skips the warning for that creature instead of flagging it.
      {
        const scriptSources = await loadScriptSources(index);
        const setLootableFalse = /SetLootable\s*\([^,]+,\s*(FALSE|0)\s*\)/i;
        const setDroppableFalse = /SetDroppableFlag\s*\([^,]+,\s*(FALSE|0)\s*\)/i;

        const hasIntentionalLootFlag = (creature: GffObj): boolean =>
          getFieldList(creature, "VarTable").some((v) => getFieldStr(v, "Name").toUpperCase() === "LOOT_INTENTIONAL");

        for (const [areaResref] of index.areas) {
          const gitDoc = index.parsedGff.get(`${areaResref}.git`);
          if (!gitDoc) continue;
          const creatures = getFieldList(gitDoc as GffObj, "Creature List");
          for (const creature of creatures) {
            const tag = getFieldStr(creature, "Tag");
            const spawnScript = getFieldStr(creature, "ScriptSpawn");
            if (!spawnScript) continue;
            const source = scriptSources.get(spawnScript.toLowerCase());
            if (!source) continue;
            if (hasIntentionalLootFlag(creature)) continue;

            if (getFieldNum(creature, "Lootable") === 1 && setLootableFalse.test(source)) {
              warnings.push({
                type: "onspawn_overrides_lootable",
                message: `Creature "${tag}" in ${areaResref} has Lootable=1 but its OnSpawn script "${spawnScript}" calls SetLootable(..., FALSE) — this silently overrides the flag at runtime and nothing will drop. If this is deliberate (e.g. a mook with nothing worth taking), add a LOOT_INTENTIONAL local variable via create_creature_blueprint's varTable param to silence this warning.`,
                resource: `${areaResref}.git`,
              });
            }

            const equipList = getFieldList(creature, "Equip_ItemList");
            const invList = getFieldList(creature, "ItemList");
            const hasDropableItem = [...equipList, ...invList].some((it) => getFieldNum(it, "Dropable") === 1);
            if (hasDropableItem && setDroppableFalse.test(source)) {
              warnings.push({
                type: "onspawn_overrides_droppable",
                message: `Creature "${tag}" in ${areaResref} carries at least one Dropable=1 item but its OnSpawn script "${spawnScript}" calls SetDroppableFlag(..., FALSE) — this silently overrides the flag at runtime for whatever item(s) it targets. If this is deliberate, add a LOOT_INTENTIONAL local variable via create_creature_blueprint's varTable param to silence this warning.`,
                resource: `${areaResref}.git`,
              });
            }
          }
        }

        // Journal-advances-on-area-entry scanner: a real, confirmed bug
        // found by a user playtesting a module generated by this pipeline —
        // an area's OnEnter script advanced the quest journal the instant
        // the party walked in, before anything in the area had actually
        // been discovered or done. An OnEnter script is the wrong place for
        // a journal/quest-state advance whenever the area holds more than
        // one thing to find — the journal text ends up describing something
        // the player hasn't actually learned yet. Static analysis only
        // (regex over the OnEnter script's own source, same scanning
        // approach as the loot checker above); it cannot judge whether a
        // SPECIFIC area genuinely has nothing else to discover (a single-
        // purpose transition area where "you arrived" and "you know this
        // now" really are the same moment) — advisory, not an error.
        for (const [areaResref] of index.areas) {
          const areDoc = index.parsedGff.get(`${areaResref}.are`);
          if (!areDoc) continue;
          const onEnter = getFieldStr(areDoc as GffObj, "OnEnter");
          if (!onEnter) continue;
          const source = scriptSources.get(onEnter.toLowerCase());
          if (!source) continue;
          if (/AddJournalQuestEntry\s*\(/i.test(source)) {
            warnings.push({
              type: "journal_advanced_on_area_enter",
              message: `${areaResref}'s OnEnter script "${onEnter}" calls AddJournalQuestEntry() directly on area entry — if this area has anything left to investigate, fight, or find, the journal will describe it as already known before the player has actually done so. Consider gating the advance on the specific discovery/dialog/combat event instead (see Hollow Communion's a_clue_rug/a_clue_seal for a worked example: the advance moved from miller_house's OnEnter into each investigation challenge's own success branch).`,
              resource: `${areaResref}.are`,
            });
          }
        }
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                errorCount: errors.length,
                warningCount: warnings.length,
                errors,
                warnings,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // ─── suggest_encounter ────────────────────────────────────────────────

  /** NWN CR→XP table (CR 1-20 for single creature vs party of 1) */
  const CR_XP: Record<number, number> = {
    1: 50,
    2: 100,
    3: 150,
    4: 200,
    5: 250,
    6: 300,
    7: 350,
    8: 400,
    9: 450,
    10: 500,
    11: 550,
    12: 600,
    13: 650,
    14: 700,
    15: 750,
    16: 800,
    17: 850,
    18: 900,
    19: 950,
    20: 1000,
  };

  const DIFFICULTY_MULT: Record<string, number> = {
    easy: 0.5,
    medium: 1.0,
    hard: 1.5,
    deadly: 2.0,
  };

  server.tool(
    "suggest_encounter",
    "Advisory tool: suggest creature compositions for a given party level and size, from the module's hostile blueprints and the base game's creatures by kind (bandit, skeleton, goblin, orc, ...). Read-only. To place a group in one call use build_enemy_group(area, kind).",
    {
      partyLevel: numParam("Average party level (1-40)"),
      partySize: optNumParam("Number of party members (default 1)"),
      difficulty: z.string().optional().describe("Difficulty: 'easy', 'medium', 'hard', 'deadly' (default 'medium')"),
      theme: z.string().optional().describe("Creature theme filter (substring match on tag/name)"),
    },
    { readOnlyHint: true, idempotentHint: true },
    async ({ partyLevel, partySize, difficulty, theme }) => {
      const level = toI(partyLevel);
      const size = toI(partySize, 1);
      const mult = DIFFICULTY_MULT[(difficulty || "medium").toLowerCase()] ?? 1.0;
      const index = requireIndex();

      // XP budget
      const xpBudget = Math.round(level * 100 * size * mult);

      // Gather creature blueprints from module
      const creatures: Array<{ resref: string; tag: string; name: string; cr: number }> = [];
      for (const [key, doc] of index.parsedGff) {
        if (!key.endsWith(".utc")) continue;
        const obj = doc as GffObj;
        const tag = getFieldStr(obj, "Tag");
        const name = getFieldLocStr(obj, "FirstName") || tag;
        const cr = getFieldNum(obj, "ChallengeRating");
        if (cr <= 0) continue;
        if (obj.FactionID !== undefined && getFieldNum(obj, "FactionID") !== 1) continue; // only enemies: the quest giver is no encounter

        if (theme) {
          const themeLower = theme.toLowerCase();
          if (!tag.toLowerCase().includes(themeLower) && !name.toLowerCase().includes(themeLower)) continue;
        }

        creatures.push({ resref: key.replace(".utc", ""), tag, name, cr });
      }

      // The base game's hostile creatures by kind (util/enemy-roster.ts): a module has few of its own, and a small
      // model then placed its one boss as a common enemy everywhere.
      // With a theme, its kind; without one, every kind only when the module has no enemies of its own.
      const kinds = theme ? [rosterKind(theme)].filter((k): k is string => !!k) : creatures.length ? [] : Object.keys(ENEMY_ROSTER);
      for (const k of kinds) {
        for (const c of ENEMY_ROSTER[k]) {
          if (!creatures.some((x) => x.resref === c.resref)) creatures.push({ resref: c.resref, tag: c.resref, name: `${k} (base game)`, cr: c.cr });
        }
      }

      if (creatures.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  xpBudget,
                  note: theme
                    ? `No creature blueprints matching theme "${theme}"`
                    : "No creature blueprints found in module",
                  suggestions: [],
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      // Group by CR
      const byCR = new Map<number, typeof creatures>();
      for (const c of creatures) {
        const arr = byCR.get(c.cr) || [];
        arr.push(c);
        byCR.set(c.cr, arr);
      }

      const suggestions: Array<{
        type: string;
        creatures: Array<{ resref: string; name: string; cr: number }>;
        totalXP: number;
      }> = [];

      const getXP = (cr: number) => CR_XP[Math.round(cr)] || Math.round(cr * 50);

      // Boss suggestion: single high-CR creature
      const bossTargetCR = level + Math.ceil(mult);
      for (const cr of [bossTargetCR, bossTargetCR - 1, bossTargetCR + 1]) {
        const available = byCR.get(cr);
        if (available && available.length > 0) {
          const pick = available[0];
          suggestions.push({
            type: "Boss (single)",
            creatures: [{ resref: pick.resref, name: pick.name, cr: pick.cr }],
            totalXP: getXP(pick.cr) * size,
          });
          break;
        }
      }

      // Squad suggestion: 3-4 creatures at party level or below
      const squadCR = Math.max(1, level - 1);
      const squadPool = byCR.get(squadCR) || byCR.get(level) || [];
      if (squadPool.length > 0) {
        const count = Math.min(3 + Math.floor(mult), squadPool.length);
        const picks = squadPool.slice(0, count);
        suggestions.push({
          type: `Squad (${count}x)`,
          creatures: picks.map((p) => ({ resref: p.resref, name: p.name, cr: p.cr })),
          totalXP: picks.reduce((sum, p) => sum + getXP(p.cr), 0) * size,
        });
      }

      // Swarm: 5+ low-CR creatures
      const swarmCR = Math.max(1, level - 3);
      const swarmPool = byCR.get(swarmCR) || byCR.get(Math.max(1, level - 2)) || [];
      if (swarmPool.length > 0) {
        const count = Math.min(5 + Math.floor(mult * 2), 8);
        const pick = swarmPool[0];
        const swarmCreatures = Array.from({ length: count }, () => ({
          resref: pick.resref,
          name: pick.name,
          cr: pick.cr,
        }));
        suggestions.push({
          type: `Swarm (${count}x)`,
          creatures: swarmCreatures,
          totalXP: count * getXP(pick.cr) * size,
        });
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                partyLevel: level,
                partySize: size,
                difficulty: difficulty || "medium",
                xpBudget,
                availableCreatures: creatures.length,
                suggestions,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // ─── check_area_connectivity ──────────────────────────────────────────

  server.tool(
    "check_area_connectivity",
    "Check if all areas are reachable from the module start area via door/trigger transitions. Returns reachable/unreachable areas and the transition graph. " +
      "With game data it also checks, inside each reachable area, that the server's tile route joins every two transitions (and the entry point) " +
      "that the walkmesh joins: engineRoutes lists pairs an NPC sent across in one ActionMoveTo* order would likely fail or stop short on " +
      "(path-node layouts give no route, or it needs more than Manhattan + 22 tiles), and tiles whose .set Orientation crashes the server.",
    {
      startArea: z.string().optional().describe("Start area resref (defaults to module entry area from IFO)"),
      engineRoutes: z.boolean().optional().describe("Check the server's tile route between transitions in each area (default true; needs game data)"),
    },
    { readOnlyHint: true, idempotentHint: true },
    async ({ startArea, engineRoutes }) => {
      const index = requireIndex();

      // Determine start area
      let start = startArea?.toLowerCase();
      if (!start) {
        const ifoDoc = index.parsedGff.get("module.ifo");
        if (ifoDoc) {
          start = getFieldStr(ifoDoc as GffObj, "Mod_Entry_Area");
        }
      }
      if (!start || !index.areas.has(start)) {
        return { isError: true, content: [{ type: "text", text: `Start area "${start || "(none)"}" not found in module.` }] };
      }

      const { graph, reachable, unreachable, byDesign } = computeConnectivity(index, start);

      const routeOut: Record<string, unknown> = {};
      if (engineRoutes !== false) {
        const resmanOpts = await buildResmanOptions(index);
        const findings: Array<Record<string, unknown>> = [];
        let checked = 0;
        let pairs = 0;
        for (const area of reachable) {
          if (area === DM_AREA_RESREF) continue;
          const r = await checkAreaEngineRoutes(index, resmanOpts, area).catch(() => null);
          if (!r) continue;
          checked++;
          pairs += r.pairsChecked;
          if (r.likelyFail.length || r.invalidOrientationTiles.length || r.walkableTilesWithoutLayout) {
            findings.push({
              area,
              ...(r.likelyFail.length ? { likelyFail: r.likelyFail.slice(0, 10), likelyFailCount: r.likelyFail.length } : {}),
              ...(r.invalidOrientationTiles.length ? { invalidOrientationTiles: r.invalidOrientationTiles.slice(0, 10), crash: "the server crashes when it paths on these tiles (.set Orientation not 0/90/180/270)" } : {}),
              ...(r.walkableTilesWithoutLayout ? { walkableTilesWithoutLayout: r.walkableTilesWithoutLayout } : {}),
            });
          }
        }
        routeOut.engineRoutes =
          checked === 0
            ? { skipped: "no walkmesh data (set NWN_FOLDER_DATA and NIM_FOLDER_NWTOOLS)" }
            : {
                areasChecked: checked,
                pairsChecked: pairs,
                findings,
                note:
                  "Pairs the walkmesh joins but the server's tile route (path-node layouts, nwn-tileset-spec SET-NODE-030, SET-ROUTE-021) likely does not. " +
                  "Players clicking a few metres at a time are not affected; NPC walks between them need waypoints in between. check_path shows one route in detail.",
              };
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                startArea: start,
                reachable: [...reachable],
                unreachable,
                graph,
                ...(byDesign.length ? { disconnectedOnPurpose: byDesign, note: "The DM area has no transitions by design; it is not a fault." } : {}),
                fullyConnected: unreachable.length === 0,
                ...routeOut,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // ─── verify_quest_completability ──────────────────────────────────────

  server.tool(
    "verify_quest_completability",
    "Verify that all quests in the journal are mechanically completable. Traces from quest-start dialog through condition/action scripts to the journal end entry. Checks area reachability for quest objectives.",
    {},
    { readOnlyHint: true, idempotentHint: true },
    async () => {
      const index = requireIndex();

      // Find JRL
      let jrlDoc: GffDocument | null = null;
      for (const [key, doc] of index.parsedGff) {
        if (key.endsWith(".jrl")) {
          jrlDoc = doc;
          break;
        }
      }
      if (!jrlDoc) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "No journal (.jrl) found in module" }) }] };
      }

      const categories = getFieldList(jrlDoc as GffObj, "Categories");
      if (categories.length === 0) {
        return { content: [{ type: "text", text: JSON.stringify({ quests: [], message: "No quests defined" }) }] };
      }

      // Build area reachability
      const tagToArea = buildTagToAreaMap(index);
      const allAreas = [...index.areas.keys()];
      const ifoDoc = index.parsedGff.get("module.ifo");
      const startArea = ifoDoc ? getFieldStr(ifoDoc as GffObj, "Mod_Entry_Area") || allAreas[0] : allAreas[0];

      const reachable = new Set<string>();
      const queue = [startArea];
      reachable.add(startArea);
      while (queue.length > 0) {
        const current = queue.shift()!;
        const transitions = buildAreaTransitions(index, current, tagToArea);
        for (const t of transitions) {
          if (!reachable.has(t.targetArea)) {
            reachable.add(t.targetArea);
            queue.push(t.targetArea);
          }
        }
      }

      // Read all scripts source for AddJournalQuestEntry detection
      const scriptSources = new Map<string, string>();
      for (const [key, entry] of index.resources) {
        if (key.endsWith(".nss") && entry.filePath) {
          try {
            const { readFile } = await import("fs/promises");
            const src = await readFile(entry.filePath, "utf-8");
            scriptSources.set(entry.resref, src);
          } catch {
            /* skip unreadable */
          }
        }
      }

      // Collect all dialog trees
      const dialogTrees = new Map<string, FlatDialogNode[]>();
      for (const [key, doc] of index.parsedGff) {
        if (key.endsWith(".dlg")) {
          try {
            const tree = flattenDialog(doc, 15);
            dialogTrees.set(key.replace(".dlg", ""), tree);
          } catch {
            /* skip broken dialogs */
          }
        }
      }

      const questVarAwards = collectQuestVarAwards(index);

      // Find which scripts reference which quest tags
      function findScriptsForQuest(questTag: string): {
        startScripts: string[];
        endScripts: string[];
        stageScripts: Map<number, string[]>;
      } {
        const startScripts: string[] = [];
        const endScripts: string[] = [];
        const stageScripts = new Map<number, string[]>();

        for (const [resref, src] of scriptSources) {
          const regex = new RegExp(`AddJournalQuestEntry\\s*\\(\\s*"${questTag}"\\s*,\\s*(\\d+)`, "g");
          let match: RegExpExecArray | null;
          while ((match = regex.exec(src)) !== null) {
            const entryId = parseInt(match[1], 10);
            const existing = stageScripts.get(entryId) || [];
            existing.push(resref);
            stageScripts.set(entryId, existing);
          }
        }

        // Native Quest/QuestEntry dialog fields advance a stage with no script call
        // at all (confirmed via nwscript-docs/AddJournalQuestEntry.md — the toolset's
        // own "Other Actions" tab). Union this in as a second, independent source: a
        // stage covered only by a native field would otherwise read as "no script
        // found" and false-positive quest_never_awarded — the same class of false
        // positive already documented for PQJ-wrapped quests, except here the data is
        // a plain GFF field, not buried behind a wrapper chain, so it's directly
        // readable instead of needing a tracer. Recorded as a "native:<dlg>" sentinel
        // so findDialogWithScript below can resolve it straight to that dialog.
        for (const [dlgResref, tree] of dialogTrees) {
          function scanForNativeField(node: FlatDialogNode): void {
            if (node.quest === questTag && typeof node.questEntry === "number") {
              const existing = stageScripts.get(node.questEntry) || [];
              existing.push(`native:${dlgResref}`);
              stageScripts.set(node.questEntry, existing);
            }
            for (const child of node.children) scanForNativeField(child);
          }
          for (const root of tree) scanForNativeField(root);
        }

        // The parameter-driven quest system (build_quest) advances through questK = "<stage>_<tag>" variables on the
        // objects involved; a creature with a conversation is recorded as "dlg:<resref>".
        for (const [stage, sources] of questVarAwards.get(questTag.toLowerCase()) ?? []) {
          const existing = stageScripts.get(stage) || [];
          existing.push(...sources);
          stageScripts.set(stage, existing);
        }

        return { startScripts, endScripts, stageScripts };
      }

      // Find which dialog has a script reference — or, for a native-field stage,
      // the dialog findScriptsForQuest's sentinel already names directly.
      function findDialogWithScript(scriptResref: string): string | null {
        if (scriptResref.startsWith("native:")) return scriptResref.slice("native:".length);
        if (scriptResref.startsWith("dlg:")) return scriptResref.slice("dlg:".length);
        for (const [dlgResref, tree] of dialogTrees) {
          function searchNode(node: FlatDialogNode): boolean {
            if (node.script === scriptResref) return true;
            for (const child of node.children) {
              if (searchNode(child)) return true;
            }
            return false;
          }
          for (const root of tree) {
            if (searchNode(root)) return dlgResref;
          }
        }
        return null;
      }

      // Find which area a creature with a given dialog is in
      function findNpcArea(dlgResref: string): string | null {
        for (const [areaResref] of index.areas) {
          const gitDoc = index.parsedGff.get(`${areaResref}.git`);
          if (!gitDoc) continue;
          const creatures = getFieldList(gitDoc as GffObj, "Creature List");
          for (const c of creatures) {
            const conv = getFieldStr(c, "Conversation");
            if (conv === dlgResref) return areaResref;
          }
        }
        return null;
      }

      const questResults: Array<Record<string, unknown>> = [];

      for (const quest of categories) {
        const questTag = getFieldStr(quest, "Tag") || "";
        const questName = getFieldLocStr(quest, "Name") || questTag;
        const entries = getFieldList(quest, "EntryList");
        const gaps: string[] = [];

        // Find journal entries and which are end entries
        const journalEntries: Array<{ id: number; text: string; end: boolean }> = [];
        for (const entry of entries) {
          const id = getFieldNum(entry, "ID") ?? 0;
          const text = getFieldLocStr(entry, "Text") || "";
          const end = (getFieldNum(entry, "End") ?? 0) === 1;
          journalEntries.push({ id, text, end });
        }

        if (journalEntries.length === 0) {
          gaps.push("Quest has no journal entries");
        }

        // Check for end entry
        const hasEndEntry = journalEntries.some((e) => e.end);
        if (!hasEndEntry) {
          gaps.push("No journal entry marked as 'end' — quest can never complete");
        }

        // Find scripts that advance this quest
        const { stageScripts } = findScriptsForQuest(questTag);

        // Check each journal entry has a script that sets it
        for (const je of journalEntries) {
          const scripts = stageScripts.get(je.id);
          if (!scripts || scripts.length === 0) {
            gaps.push(
              `Journal entry ${je.id} ("${je.text.substring(0, 40)}...") has no script calling AddJournalQuestEntry("${questTag}", ${je.id}) and no dialog node with native Quest/QuestEntry fields set to it`,
            );
          }
        }

        // Find the quest-giver dialog (first script that sets any stage)
        let questGiverDialog: string | null = null;
        let questGiverArea: string | null = null;
        for (const [, scripts] of stageScripts) {
          for (const s of scripts) {
            const dlg = findDialogWithScript(s);
            if (dlg) {
              questGiverDialog = dlg;
              questGiverArea = findNpcArea(dlg);
              break;
            }
          }
          if (questGiverDialog) break;
        }

        if (!questGiverDialog) {
          gaps.push("Could not find a dialog that triggers this quest — no NPC offers it");
        }

        if (questGiverArea && !reachable.has(questGiverArea)) {
          gaps.push(`Quest-giver NPC is in unreachable area '${questGiverArea}'`);
        }

        questResults.push({
          tag: questTag,
          name: questName,
          stages: journalEntries.length,
          hasEndEntry,
          scriptsFound: stageScripts.size,
          questGiver: questGiverDialog ? { dialog: questGiverDialog, area: questGiverArea } : null,
          completable: gaps.length === 0,
          gaps: gaps.length > 0 ? gaps : undefined,
        });
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                questCount: questResults.length,
                allCompletable: questResults.every((q) => q.completable),
                quests: questResults,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}

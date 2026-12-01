# Tileset and MDL specs vs Q-nwn-mcp — what they confirm, what we got wrong, what we don't model

Written 2026-11-27, against [nwn-tileset-spec v1.0.0](reference/nwn-tileset-spec/README.md) and
[nwn-mdl-spec v1.0.0](reference/nwn-mdl-spec/README.md) (engine build 89.8193.37-17). Rule IDs (`SET-TILE-011`,
`MDL-ASCII-010`) point into those folders. Data:
- the 27 stock tilesets in `~/git/Q-tfn-content-studio/.studio/gamedata`: 11,044 tiles, 10,608 `.wok`;
- the 504 human-built areas of The Frozen North (`~/git/Q-the-frozen-north/src`).

Scripts: [scripts/spec-checks/](../scripts/spec-checks/README.md).

## Summary

1. **Bug (fixed 2026-11-27): `parseWokFile` ignored the walkmesh node's `orientation`.** The engine applies it (SET-TILE-011). About 270 stock
   walkmeshes in 18 tilesets are rotated 90°, 180° or 60° about Z. Most are in tic01 (65), tni02 (70), ttr01 (37) and
   tts01 (35). On those tiles, 3,118 hand-placed TFN objects:

   | | walkable | height within 0.35 m |
   |---|---|---|
   | orientation ignored (before the fix) | 63.8 % | 62.3 % |
   | orientation applied (now) | 95.6 % | 92.3 % |

   tic01 alone has 2,176 objects. tib01 goes from 3.9 % to 80.6 %. The bug reaches every tool that probes a walkmesh:
   placement checks, `probe_ground`, `fix_object_heights`, `check_path`, `check_area_connectivity`, `analyze_walkmesh`. Our
   oracle's 97 % / 99 % headline hid it, because these tiles are about 2.5 % of all walkmeshes. The live oracle now has a
   test for these tiles: 95.6 % walkable, 95.0 % of those within 0.35 m. Its general sample rose to 99.15 % / 99.85 %.
2. **Model gap: the engine plans routes on path-node layouts, not on walkmesh connectivity.** Our walk graph is a
   necessary condition for reaching a point, not a sufficient one. Since 2026-11-30 `check_path` and
   `check_area_connectivity` report the tile route as well (`src/util/tile-route.ts`). In TFN, 81 of 504 areas contain node pairs that the
   walkmesh joins but no tile route does. In 109 areas, some pairs need a route longer than the engine's budget
   (Manhattan distance + 22 tiles).
3. **Confirmed:** our rotation convention, node offset, `Tile_Height × Transition`, the "walkmesh = `<Model>.wok`" rule
   and the 32 × 32 limit. On two of these points the spec only infers what our oracle has measured.
4. **Docs corrected (2026-11-30):** the `.set` `Orientation=` field is not only a solver hint. It rotates the tile's path-node layout,
   and any value other than 0/90/180/270 crashes the server.
5. **MDL:** we don't compile or decompile models. Our one MDL reader is the ASCII walkmesh parser. Apart from (1), its gaps
   against the ASCII grammar don't occur in stock data.

## 1. What the specs confirm

| Our convention (where) | Spec | Note |
|---|---|---|
| `Tile_Orientation` n = n × 90° anticlockwise; point to tile frame for n = 1 is `(x, y) → (y, −x)` (`rotateForOrientation`, `object-placement-and-tilesets.md` §2) | SET-TILE-003: o = 1 real → canonical `(y, 10 − x)` in the 0..10 frame, which is the same map in our centred frame | The spec's route corpus has no rotated tiles ("No recorded route crosses a rotated tile"). Our 504-area oracle (99.99 % corner agreement) is the rotated-tile evidence it lacks. |
| `.wok` vertices are relative to the node `position` (`parseWokFile`) | SET-TILE-010: offset `(px + 5, py + 5, pz)` | Same thing in a 0..10 frame. |
| Ground z = mesh z + `Tile_Height × Transition` (`tileHeightStep`) | SET-TILE-050 / unknown.md: **inferred** (the store wasn't read) | Our evidence: tcn01 93.9 % vs 3.5 %, tno01 92.6 % vs 0 % with a flat 5 m. Worth sending upstream. |
| The `.set` `WalkMesh=` key isn't the walkmesh; the file is `<Model>.wok` | unknown.md: **inferred** | 10,605 of the 10,608 stock `.wok` are named after a `Model` (each holds one aabb node). Worth sending upstream. |
| Walkable = `surfacemat.2da` `Walk` (`isMaterialWalkable`) | SET-TILE-020 | A missing row differs: we fall back to a built-in table, the engine keeps the previous face's value (unknown.md, untested). |
| 32 × 32 area limit (`survey-areas-notes.md`) | `CNWSArea::MAX_X_TILES` / `MAX_Y_TILES` = 32 (`tables/constants.yaml`) | |
| Creature width not modelled in reachability (`walk-graph.ts` header) | SET-INTRA-062: for radius ≤ 0.65 m the in-tile search tests a **0.1 m** corridor | Our omission is accurate for walking. Not for spawning: see §3. |

## 2. Bug: walkmesh node orientation (fixed)

SET-TILE-011: the walkmesh's `orientation ax ay az angle` is applied as a quaternion **before** the position offset.
`parseWokFile` reads `position` and skips `orientation`.

Values seen in the stock files (`orientation` lines, all node kinds):

| `orientation` | count | meaning |
|---|---|---|
| `1 0 0 0`, `0 0 0 0`, `0 0 1 0` | 10,316 | identity |
| `0 0 -1 -3.14159` | 128 | 180° about Z |
| `0 0 -1 -1.5708` | 111 | +90° (anticlockwise) about Z |
| `0 0 1 -1.5708` | 26 | −90° about Z |
| `0 0 -1 -1.0472`, `0 0 1 -3.14159`, `1 0 0 -6.28319` | 6 | +60°, 180°, identity |
| `0 0 0 ±2e-7` | 9 | identity (the angle is noise) |

`wok_orient_oracle.ts` applies the rotation (Rodrigues formula about the node origin, then the offset) and probes TFN's
creatures, waypoints and placeables with our own `probeTileLocal`. The result is the table in the summary.

**Fix (done):** `parseWokFile` rotates each raw vertex by the node orientation before adding `position`. A zero axis, a
zero angle or angle noise means identity. `WokData.rotation` records the orientation when one was applied. Unit tests are
in `walkmesh.test.ts`; the real-data check is in `tile-oracle.live.test.ts` ("objects on tiles whose walkmesh node is
rotated").

Cross-spec note: MDL-ASCII-032 says the **model compiler** turns a zero axis into (1, 0, 0), so `orientation 0 0 0 1`
rotates 1 rad about X. SET-TILE-011 says the **server's walkmesh loader** treats a zero axis as identity. Both can be true
(different code), but a walkmesh writer should never emit a zero axis with a non-zero angle.

## 3. Model gap: tile route vs walk graph

What the engine does (pathnode.md, route.md):
- A move first tests the straight line (SET-ROUTE-001). If the line is clear, the creature walks it and nothing else
  matters.
- Otherwise the **tile route** searches (tile, region) states. Regions and exits come from a built-in layout chosen by the
  tile's `.set` `PathNode` letter and `Orientation` ([tables/pathnodes.json](reference/nwn-tileset-spec/tables/pathnodes.json),
  48 letters × 4 orientations). Two tiles connect only where both layouts have an exit at the same point (SET-NODE-030).
  Walkable ground that no exit pair joins is invisible to the route (SET-NODE-031).
- The search is iterative deepening with budgets m … m + 22, where m is the Manhattan distance in tiles. A route needing
  more than m + 22 tile steps fails (SET-ROUTE-021).
- The route is then walked tile by tile with an in-tile search over the walkmesh. A failed tile is denied for the rest of
  the request and the route is replanned (SET-ROUTE-030/031).
- For targets within 20 m there is a grid-path fallback (SET-ROUTE-014). There is also a bisection fallback that walks as
  far as a straight line allows (SET-ROUTE-013).

What we do: `buildWalkGraph` joins walkable faces that share an edge, plus border segments within 0.3 m of height.
`findPath` is A* over that graph, with no layout and no budget.

`route_vs_walk.ts` builds both over every TFN area with our actual `buildWalkGraph`. Each node-to-node pair is a proxy
for a long move:

| | |
|---|---|
| Layout nodes (states); on walkable ground within 1 m | 65,659; 49,794 |
| Walk-connected pairs with **no tile route** | 226,764 of 4,974,188 (4.6 %), in **81 areas** |
| Route-connected pairs needing **more than m + 22** tiles | 184,011, in **109 areas** (smallest such area: 8 × 8) |
| Route-split share by tileset | tss13 85.7 % (ship tiles, 3 pairs each), tno01 19.6 %, tcm02 15.3 %, trm02 5.9 %, tid01 4.1 %, trs02 3.8 %, ttr01 3.4 %; tdm01, tdc01, tin01, tic01 about 0 % |
| Worst areas | `ud_obelisk` 74.7 %, `river_mirar` 54.5 %, `coast_souls` 47.7 %, `helm1` 29.6 %, `nw_sgate` 25.5 %, `pl_southroad` 23.8 % |
| Largest over-budget counts | `helm1`, `nwood_charwood`, the `ooo…saoo` sewers (tii01), `maze` (tdc01), `castlemooredu001`, `ud_north`, `luskan_sewers` |

How to read it:
- A **route-split pair** is reachable by our `check_path` but not by the engine's tile route. A creature still gets there
  if the straight line is clear or the target is within 20 m. Otherwise the move fails or stops short. This is what an
  `ActionMoveToObject` across such an area meets, not what a player clicking a few metres at a time meets.
- An **over-budget pair** fails outright for a single move order, whatever the walkmesh says. Long switchback and maze
  areas are hit hardest. It matches the familiar NWN "can't get there from here" on long clicks in dungeons.
- **Caveats.** Measured after the §2 fix. Before it, the misread walkmeshes also split the walk graph: route-connected
  pairs that the walk graph called disconnected fell from 231,029 to 167,918. Off-mesh nodes (below) were left out. A state's region is the node's own triangle; the engine finds
  a point's region by a depth-first search (SET-NODE-011).

### Stock layouts are loose

`pathnode_survey.py` checks every stock tile's layout against its own walkmesh (welded as SET-TILE-013, lookup as
SET-TILE-041):

| | tiles |
|---|---|
| Checked (valid letter and orientation, has walkable faces) | 10,228 |
| Fully consistent (every node on walkable ground, one node per component, exits joined to their owner, no border ground without a node) | 5,440 (53 %) |
| A node on no walkable triangle | 4,169; 36 % of all nodes, mostly within 1.5 m of ground (props in the middle of the tile) |
| Two nodes in one walkable component (SET-NODE-012: region depends on triangle order; crashed the server on generated tiles) | 237 |
| An exit on ground not joined to its owning node | 434 |
| Letter with no layout: `T` 401, `P` 41, and one `Iq` | 443. 390 have no walkable faces; 51 do, and what the engine does with those is unknown. TFN places these tiles 15,165 times in 416 areas, nearly all solid wall tiles. |
| Layout with more than 6 regions (`r`, `s`; the visited table holds 6, unknown.md) | 0 |

The spec's "74–84 % consistent" (Landscaper, with exits snapped up to 1.25 m) is the looser version of the same
measurement. Either way, stock tiles often rely on the engine's fallbacks (nearest node, grid path).

### Other behaviour we don't model

- **No height test at tile crossings.** The crossing point is chosen on the leaving tile only, and the next tile starts
  at the same x, y (SET-INTRA-050). Region lookup is 2-D. Our seam join needs heights within 0.3 m (`SEAM_Z_TOLERANCE`).
  Ours is stricter, and that is the safer error.
- **Spawning moves creatures.** `CreateObject` checks the full creature radius and searches up to 20 m on square rings
  for a safe point (SET-ROUTE-050). A creature asked for within about 0.4 m of non-walkable ground was moved. Our
  placement check uses a fixed 1 m buffer. A live check comparing a spawned position with the asked one should allow
  this move.
- **Overlapping walkable faces.** The engine takes the first walkable triangle in file order (SET-TILE-041). We take the
  highest. They differ only where walkable faces overlap (bridges). The spec doesn't say which face sets a placed object's
  z, and toolset data can't settle it: only 37 stock walkmeshes have walkable ground stacked 1 m or more apart, and only
  21 of 38,533 TFN objects stand where walkable faces overlap (2026-11-30). Our rule is now labelled as a choice.
- **Placeable and door walkmeshes** block line tests (`NoNonWalkPolys`), but the spec leaves them out, as we do.

## 4. Docs to correct (done 2026-11-30)

- `object-placement-and-tilesets.md` §2 says the `.set` `Orientation=` is "only a preference hint for the solver, never a
  transform". Correct for the corner and crosser fields and the walkmesh. But it **rotates the path-node layout**
  (SET-FILE-011), and a value other than 0/90/180/270 converts to an invalid orientation and the server crashes when it
  paths on the tile (SET-FILE-010).
- `walk-graph.ts` header: "The engine's pathfinder walks across walkmesh triangles that share an edge" is true of the
  in-tile search only. Between tiles it follows layouts (§3).
- `parseWokFile` comment: the face row is `v1 v2 v3 smoothgroup t1 t2 t3 material` (MDL-ASCII-052). The middle three are
  tvert indices, not adjacency. Both specs agree they are ignored for walkmeshes.

## 5. MDL

Q-nwn-mcp reads no `.mdl`. Its one MDL-family reader is `parseWokFile`, which reads the ASCII walkmesh: an `aabb` node.
Against nwn-mdl-spec's ASCII grammar, besides the orientation bug:

| Engine rule | `parseWokFile` | Seen in stock `.wok`? |
|---|---|---|
| Keywords case-insensitive (MDL-ASCII-010) | `startsWith("verts ")` / `"faces "`, case-sensitive | no |
| Spaces or tabs separate words (MDL-ASCII-001) | needs a space after the keyword | no |
| Truly empty lines skipped inside a counted list (MDL-ASCII-050) | counted as rows | no |
| A list with no count reads to `endlist` (MDL-ASCII-050) | not supported | no |
| A second `verts` replaces the first; a second `faces` is ignored (MDL-ASCII-054) | first of each wins | no (0 files with two lists) |

These only matter for custom hak tilesets written by hand or by other tools. Cheap to fix with the orientation change.

Tools we wrap: the conformance report for Moonglow `e0ed4c4`
([conformance/reports/](reference/nwn-mdl-spec/conformance/reports/moonglow-e0ed4c4.txt)) shows its compiler failing the
aabb probes: 6 vertices instead of 8, because walkmesh vertex merging differs (MDL-MESH-012), and plane 1 instead of 32
(MDL-MESH-052). We only run Moonglow plugins on modules (`moonglow-tools.ts`), not its model compiler. Re-check this
before we ever compile walkmeshes or placeables with it.

## 6. Recommendations

1. ~~Fix the node orientation in `parseWokFile`~~: done (§2).
2. ~~Give `check_path` and `check_area_connectivity` a second verdict from the tile route~~: done 2026-11-30.
   `src/data/pathnodes.json` (CC0), `src/util/tile-route.ts` (states, SET-NODE-011 regions, shortest route against m + 22,
   a rough straight-line test), `src/util/area-engine-routes.ts`. `check_path` hops carry `engineRoute`;
   `check_area_connectivity` lists `engineRoutes` between transitions and tiles with an invalid `.set` `Orientation`. On
   the four worst TFN areas it reproduces `route_vs_walk.ts` exactly (74.7 %, 54.5 %, 47.7 %, 29.5 %); the live oracle
   pins it. Matters for NPCs sent far in one move order (messengers, quest NPCs walking to a waypoint); following NPCs and
   players clicking a few metres at a time are not affected. Not yet used by the layout generator.
3. ~~Correct the docs~~ in §4: done 2026-11-30, with the memory `domain/spatial`, `adventure-tooling-reference.md` §17
   and the skills that call these tools.
4. **Harden `parseWokFile`** against the MDL-ASCII rules in §5 (low priority).
5. **Send upstream:** our measured evidence for `Tile_Height × Transition` and "walkmesh = `<Model>.wok`" (both inferred
   in the spec's unknown.md), and 504 areas with rotated tiles, which their route corpus lacks.

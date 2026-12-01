---
name: area-connections
description: Connect areas to each other — doors first, trigger volumes second, light-shaft portals last. Includes LinkedTo wiring, trigger geometry rules, and the walkmesh height verification that keeps transitions reachable.
allowed-tools: Bash(echo *), Read, Grep, Glob
---

# Connecting areas


**Portals without coordinates:** `adventure_create_transition(areaA, areaB)` with no `aX/aY/bX/bY` uses open ground with 2 m clear in each area, and with no `tag` makes a unique one from the two names. A tag already in use is refused with a free suggestion.
## What real modules do

Measured across 12,507 hand-built areas in `~/git`:

| Connection style | Areas | Share |
|---|---|---|
| **Doors only** | 6,144 | **79%** |
| Triggers only | 984 | 13% |
| Both | 688 | 9% |

38,281 doors against 10,629 triggers — and of those triggers only **475 are `Type 1`** (area
transition). The rest are traps (7,080, `Type 2`) and generic script volumes (3,074, `Type 0`).

**Doors are how areas connect.** Trigger volumes are a distant second, used where there is no wall
to hang a door on. Free-standing light-shaft portals are a fallback, not a default.

## The order of preference

### 1. Doors — the default

Use whenever the two areas meet at a wall, gate, stair or building face. Every interior tileset
ships matching door groups (`DoorInn01`, `DoorJail01`, `BigDoor01`…) — paint the door group into
the tile, then place the door.

**A door-to-door transition needs no script.** Set `LinkedTo` on each door to the *tag* of its
partner and `LinkedToFlags` to the door kind. The engine does the rest. Attaching an OnUsed script
to a linked door **breaks** the built-in transition — this is the most common way to make a door
that visibly opens and does nothing.

Stock door blueprints, by corpus frequency — use these rather than inventing:

| Blueprint | Uses | Fits |
|---|---|---|
| `door_normal001` | 14,311 | the default for almost everything |
| `door_oth002` | 3,924 | |
| `nw_door_normal` | 3,707 | base-game generic |
| `x3_door_oth001` | 1,031 | |
| `nw_door_fancy` | 989 | keeps, temples, feature rooms |
| `door_001`, `door_fancy001` | 716 / 665 | |
| `nw_door_ttr_11`, `nw_door_ttr_29` | 581 / 394 | Rural — tileset-matched |
| `x3_door_stn002` | 492 | stone/dungeon |
| `nw_door_jeweled`, `nw_door_grate` | 474 / 469 | treasure rooms, cells |

Verify each with `verify_door` after linking.

### 2. Trigger volumes — where there is no wall

Use for open terrain: the edge of a forest, a road leaving a rural area, a desert pass.

- **Geometry: median 5 vertices, minimum 3.** A trigger with fewer than 3 verts is invisible to
  both the engine and the toolset — it silently never fires.
- Set `Type` to 1 for an area transition. (Type 2 is a trap, type 0 a script volume — verified
  against `the-frozen-north`: of 313 Type-1 triggers, 309 carry `LinkedTo`; all 113 Type-2 triggers
  carry `TrapFlag=1`; all 91 Type-0 triggers carry neither.) This matches `create_area_transition`'s
  own output (`Type=1`, `LinkedToFlags=2`).
- Place it *across* the route, not on it, and make it wide enough that a running player cannot
  clip past a corner.
- **Size it so players can walk into it and see it on mouse-over.** Measured across all 313
  area-transition (`Type 1`) triggers in `the-frozen-north` (511 areas), as a rectangle laid across
  the route:

  | | 10th pct | 25th | **median** | 75th | 90th |
  |---|---|---|---|---|---|
  | Long side (across the route), m | 1.9 | 2.7 | **4.7** | 6.4 | 10.0 |
  | Short side (along the route), m | 1.0 | 1.3 | **2.0** | 3.2 | 4.5 |
  | Area, m² | 2.1 | 4.1 | **6.9** | 16.7 | 39.5 |

  Aim for the middle of that range: **about 4-6 m across and 2-3 m deep** for a path, doorway or
  cave mouth, and as wide as the road itself (10-20 m) for an open road leaving the area (the
  largest real ones are 19-60 m long). Don't go below about 2 × 1 m — the handful of real triggers
  smaller than that (0.4 × 0.4 m) are hard to find and easy to walk past. Vertices: 4-5.
  Pass the size to `create_area_transition`: `width` (across the route), `depth` (along it) and
  `rotation` (the compass direction the route runs, 0 = north, 90 = east). For example, a road
  leaving east: `width: "12", depth: "3", rotation: "90"`. Without them it builds a 4 × 4 m square
  (or keeps the blueprint's own geometry), which suits a path but is too narrow for a road edge.
  It warns below 2 × 1 m. Only the trigger's centre has to be walkable; its ends may run into
  the walls or trees either side of the route.

### 3. Light-shaft portals — last resort

`adventure_create_transition` places a useable `plc_solblue` shaft plus a landing waypoint on both
sides in a single call, guaranteeing the light and waypoint share coordinates. It is reliable and
fully scripted, which is why the generation pipeline has leaned on it — but it is not what
hand-built modules look like. Reserve it for:

- open terrain where a trigger would be ambiguous,
- a magical transition that *should* look magical,
- cases where door linking has already failed verification.

Tag limit is **11 characters** (resrefs become `a_at_<tag>` / `a_rt_<tag>`, max 16). Call it once
per pair — it builds both directions.

## Tool sequence

**Door to door (two areas share a wall, gate or building face):**

1. `place_tile_doors(area, dryRun: true)` lists every door a painted tile owns; run it without `dryRun` to place them (add `genericDoor` for `ttr01`-style type-0 doors, e.g. `x3_door_wood001`). Or `place_door(area, blueprint, x, y, bearing)` by hand.
2. `link_doors(area1, door1Tag, area2, door2Tag)` sets `LinkedTo` and `LinkedToFlags` on both doors. Do not add a script.
3. `verify_door` on both doors, then `check_area_connectivity`.

**Open terrain (no wall):** `create_area_transition(sourceArea, sourceX, sourceY, targetArea, targetX, targetY, tag, width, depth, rotation)` is one-way: a trigger in the source, a waypoint in the target. Call it twice with source and target swapped for a two-way link. `place_trigger` alone places only the trigger, with no destination.

**Magical or ambiguous crossings:** `adventure_create_transition` builds both directions in one call (tag up to 11 characters).

**Always last:** `probe_ground` at each landing point, `fix_object_heights` (dry run first), `verify_trigger`, and `check_area_connectivity` for the whole module.

## Transition height — the check that matters

A transition the player cannot reach is worse than no transition. Creatures are snapped to the
ground by the engine at runtime; **placeables are not** — a placeable renders at exactly its stored
Z. So a light-shaft or door placed below the true ground sinks into the terrain and becomes
unusable, while creatures at the same coordinates look fine.

**Do not trust a single height sample.** A tile's walkable surface is not one height:
`tno01_p01_01` spans 0.00–1.12 m across its own footprint. Sampling only tile centres — where the
surface is usually flat — hides all intra-tile variation and produces a false all-clear.

Verification, in increasing order of confidence:

1. `fix_object_heights` — snaps every placed object in an area to the server's walkmesh model. Cheap; run it with `dryRun: true`
   first (it also lowers deliberately raised props — `onlyBuried: true` only raises objects below the ground).
   `probe_ground(area, x, y)` answers the same question for one spot: walkable?, exact ground Z, and whether it passes the placement check.
2. `adventure_find_walkable` at the exact transition coordinates. **Note it refuses areas smaller
   than its edge buffer** — a 2×2 area returns "region too small" for every query.
3. **Ground truth**: parse the tile's `.wok` from the game data and interpolate the walkmesh
   triangle at the object's exact `(x, y)`. This is independent of the server's model and is the
   only check that catches a wrong height model:
   - map tile ID → model via the tileset's `.set` (`[TILEn] Model=`),
   - extract `<model>.wok` with `nwn_resman_extract`,
   - convert world → tile-local coords, apply the tile's `Tile_Orientation` rotation,
   - find the covering triangle, interpolate Z, add the walkmesh node `position` Z offset (57% of walkmeshes have one) and
     `Tile_Height × Transition` (the tileset's `[GENERAL] Transition=`: 5 for most outdoor sets, **4 for tcn01, 2 for tno01** — not a constant 5),
   - reject any object whose covering face is a non-walkable surface
     (`Undefined`, `Obscuring`, `Nonwalk`, `Transparent`, `Lava`, `BottomlessPit`, `DeepWater`).

Run this after **any** change to `Tile_Height`, and always in the elevation-heavy biomes —
Rural Winter (79%), Frozen Wastes (64%), Rural (37%), Underdark (36%), Castle Exterior (34%).

## Verification checklist

- `verify_door` on every linked door; `verify_trigger` on every trigger.
- `check_area_connectivity` per area — hazard terrain (`Chasm`, `Pit`, `Water`, `Cliff`) is the
  most common cause of a zone the player can see but not reach.
- Confirm both halves of every transition exist and point at each other. A one-way link strands
  the player.
- Confirm the landing point is walkable **and** that a path exists from it to the rest of the area: `check_path(fromTag: <landing waypoint>, toTag: <next transition or NPC>)`. If an NPC will be sent along that path in one move order, its `engineRoute` must not say "likely fails or stops short". Do not judge this from heights: a portal on a castle wall-top is walkable but cut off (Salt Gate, 2026-11-17). `verify_all` reports `object_unreachable` / `area_unreachable` for the whole module.
- **Map pin at every transition** (user rule 2026-11-17): a waypoint with `mapNote` 1-2 m in front of each door, trigger or portal on the walkable side, text = where it leads ("To the Keep", "Keep Door"). A door into a large structure (keep, gatehouse, tower) always gets one: its door is easy to miss on the map.

## Pitfalls

- **Never script a linked door.** The `LinkedTo` transition is engine-level; a script on top of it
  breaks it.
- **A trigger with <3 vertices does not exist.**
- **Tag length ≤ 11 characters** for `adventure_create_transition`.
- **Both directions.** Doors need `LinkedTo` set on each side; the portal tool does both for you.
- **Placed instances are GIT snapshots.** Editing a door or trigger *blueprint* after placement
  changes nothing the player sees — edit the placed instance.

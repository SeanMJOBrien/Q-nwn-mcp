# Notes for nwn-tileset-spec (v1.0.0): data from stock tilesets and 504 hand-built areas

For the author of [nwn-tileset-spec](https://github.com/plenarius/nwn-tileset-spec). Ready to post as an issue, or split
into one issue per section. Rule and `T` numbers are the spec's own. Written 2026-11-28.

## Where this comes from

We maintain an MCP server that edits NWN:EE modules. It has its own walkmesh reader, tile rotation and reachability
check, and we checked them against your spec. Two data sets:

- **Stock tilesets:** the 27 base-game `.set` files, 11,044 tiles and 10,608 ASCII `.wok` files, extracted from an EE
  install. We did not record the game build of that extract.
- **The Frozen North (TFN):** 504 areas built by hand in the toolset (<https://github.com/SeanMJOBrien/the-frozen-north>,
  `src/are` and `src/git` as nwn_gff JSON). It is AGPL-3.0, so it can only be pointed to, not copied into a CC0 repo.

**Status of this evidence, in your terms.** Nothing here comes from the server binary, gdb or a recorded server route.
It is game data, plus objects that the toolset placed. Their position and z are what the toolset judged to be ground,
measured against our implementation of your rules. At best it is independent support for items that are **inferred**.
It does not make anything **confirmed**.

The scripts are CC0-compatible and we can share them: a Python survey of stock tiles against `pathnodes.json`, a
TypeScript tile-route-vs-walkmesh comparison, and a node-orientation check.

## 1. Rotated tiles (unknown.md, "Rotated tiles")

You note that every corpus tile has `Tile_Orientation` 0, and that settling this needs areas with rotated tiles.

- 496 of TFN's 504 areas have rotated tiles: 54,449 of 73,895 tiles have `Tile_Orientation` 1, 2 or 3.
- We place each object with SET-TILE-003's rotation and the offset of SET-TILE-010/011, then compare it with the walkmesh
  of the tile it stands on. In a sample of the toolset-placed creatures, waypoints and placeables, 99.15 % stand on
  walkable ground and 99.85 % of those are within 0.35 m of the probed z.
- We read the corner and edge terrain the same way: 99.99 % of tile corners agree with their neighbours. That checks the
  rotation direction separately from any walkmesh.

This supports SET-TILE-003 for the toolset and client. It does not test your open question: whether the server's exit
round trips (SET-INTRA-002) are compared with `==` anywhere. TFN could be a source of rotated-tile route cases, if you
regenerate or reference them rather than copy them.

## 2. Tile z = `Tile_Height × Transition` (unknown.md, T12)

Toolset-placed objects agree with this base and not with a flat value. We probed the walkmesh at each object's (x, y),
added the tile base, and checked whether the result was within 0.35 m of the object's z:

| Tileset (`Transition`) | Base = `Tile_Height × Transition` | Base = `Tile_Height × 5` |
|---|---|---|
| tcn01 | 93.9 % | 3.5 % |
| tno01 | 92.6 % | 0 % |

This is the toolset's base, not the server's line-test base (+0x10). It is still independent support for the inferred
item.

## 3. The `WalkMesh` key (unknown.md)

Stock data agrees with your inference:

- Every one of the 10,608 stock `.wok` files is named after some tile's `Model`.
- The stock `.set` files write only five `WalkMesh` names: `msb01` (10,487 tiles), `dude` (303), `rina` (97), `jasa`
  (79) and `jurf` (69). Nine tiles leave it empty. None of these names exists as a `.wok`.

So the stock game cannot be loading walkmeshes by the `WalkMesh` key. This is still not the trace of `SetWalkMesh` that
your "Settle" asks for.

## 4. SET-TILE-011 in stock data, and an implementer warning

We had missed SET-TILE-011: our reader skipped the node `orientation`. The stock data shows why it matters.

- 274 stock `.wok` files have a non-identity node orientation, across 19 tilesets: tni02 70, tic01 65, ttr01 37,
  tts01 35, ttu01 12, tcn01 11, and fewer elsewhere.
- Values seen:
  - `0 0 -1 -3.14159` (180°);
  - `0 0 -1 -1.5708` (+90°);
  - `0 0 1 -1.5708` (−90°);
  - two files at **60°**, `0 0 -1 -1.0472` (`tall_a01_01`, `tno01_all_01`);
  - nine files with `0 0 0 ±2e-7`, a zero axis with angle noise, which is the identity under your rule.
- TFN has 3,118 toolset-placed objects on these tiles. With the orientation ignored, 63.8 % are on walkable ground and
  62.3 % at the right height. With it applied, 95.6 % and 95.0 % (tib01: 3.9 % → 80.6 %).

**Suggestion:** in `tile.md`, say next to SET-TILE-011 that stock walkmeshes do rotate. Most `.wok` files are identity,
so an implementation that skips the orientation still passes most checks. Our overall agreement hid the bug at about
97 %.

**Cross-spec point (also for nwn-mdl-spec):**
- MDL-ASCII-032 says the model compiler turns a zero axis into (1, 0, 0), so `orientation 0 0 0 1` turns 1 rad about X.
- SET-TILE-011 says the server's walkmesh loader treats a zero axis as the identity.

Both can be true, since they are different code. A cross-reference in each spec, plus a writer rule ("never write a zero
axis with a non-zero angle"), would stop a tool that shares one quaternion routine from getting one of them wrong.

## 5. Letters without a layout (unknown.md, T15)

Stock tiles that use a letter with no layout:

| Letter | Tiles |
|---|---|
| `T` | 401 |
| `P` | 41 |
| `Iq` | 1 (`tno01` tile 164) |

`Iq` is a two-character value; how SET-FILE-012 reads it is worth one line in `set.md`. 390 of these tiles have no
walkable faces. 51 do, and those are candidates for your "Settle: a tileset with one `P` tile and routes across it" test.
The walkable face count is in brackets:

- **`P` (15):** `tbw01_f17_01` (14), `tbw01_f19_01` (14), `tbw01_f31_01` (11), `tbw01_f33_01` (10), `tni02_r19_01` (3,
  in tic01 and tni02), `tni01_r23_02` (3), `tni01_a20_01` (16), `tni01_k20_01/02/03` (20 each), `tni01_r23_05` (3),
  `tno01_v05_04` (17), `tno01_v08_01` (10), `tno01_u12_01` (1).
- **`T` (35):**
  - tcm02: `tcm02_d25_01` (4), `tcm02_b88_01` (10), `tcm02_t05_05` (26);
  - tcn01, ttr01, ttd01 and tts01: `tcn01_x10_01` (14, also in ttr01), `ttd01_x10_01` (14), `tts01_x10_01` (14);
  - tib01: `tib01_n02_01` (2), `tib01_n04_01` (3);
  - tid01: `tid01_j08_01` (2), `tid01_l08_01` (2);
  - tno01: `tno01_b91_01` (10), `tno01_v82_04` (7);
  - trm02 and trs02: the `m42`, `m44` and `m11_03` families (5 to 30), and `d25_01` and `b88_01`;
  - ttd01: `ttd01_o08_01` (18);
  - ttr01: `ttr01_c15_01` (4).
- **`Iq` (1):** `tno01_a42_02` (14).

TFN places tiles with these letters 15,165 times in 416 areas. Nearly all are solid wall tiles.

## 6. More than six regions (unknown.md, T20)

No stock tile uses layout `r` or `s`: 0 of the 10,228 tiles that have a valid letter, a valid orientation and walkable
faces. The 6-byte visited-table hazard therefore concerns generated or custom tilesets only.

## 7. How well stock tiles fit the layout model (unknown.md, "How well stock tiles fit")

Our version of the measurement uses exact points: no snapping, and SET-TILE-041 for the lookup. Walkmeshes are loaded as
SET-TILE-010 to 013, including the node orientation.

| | tiles |
|---|---|
| Checked (valid letter and orientation, walkable faces) | 10,228 |
| Fully consistent | 5,440 (53 %) |
| A node on no walkable triangle | 4,169 tiles (about 36 % of all nodes). Mostly within 1.5 m of ground, under props in the middle of the tile |
| Two nodes in one walkable component (SET-NODE-012) | 237, e.g. `tbw01_a05_13` d2, `tcm02_a03_04` B3, `tcm02_b66_01` d2, `tcm02_i11_01` C0 |
| An exit on walkable ground not in its owning node's component | 434, e.g. `tcm02_a01_05` F0, `tcm02_b09_04` H2, `tcm02_g02_06` A0 |
| Border-reaching walkable ground with no node in its component (SET-NODE-031) | 4,308 |

Fully consistent means all four of these hold: every node is on walkable ground, there is one node per component, every
exit is joined to its owner, and no border ground lacks a node.

This is the strict form of Landscaper's 74–84 %. It agrees that stock tiles lean on the fallbacks: SET-NODE-011 step 5,
the nearest node, and the grid path. The 237 tiles may interest you because of T19: the stock game ships tiles that break
SET-NODE-012's SHOULD. If they don't crash the server (we have not tested it), the T19 crash needs more than two nodes in
one component.

## 8. Clockwise walkable faces and SET-TILE-041

After the node transform, 545 walkable stock faces in 246 files are clockwise in the x-y plane. 402,012 are
anticlockwise. SET-TILE-041 accepts a triangle only when all three edge tests are >= 0, which holds inside an
anticlockwise triangle. So a point inside a clockwise face never finds that face.

- Most of these faces are slivers: median 0.0015 m².
- 40 are larger than 0.1 m². The largest are two faces in `tdt01_p11_01` (12.4 m² and 5.8 m²), then `tdr01_p45_01`
  (1.4 m²) and `tdm01_h10_02` (1.3 m²).
- The most affected files are `ttr01_u08_01` and `tts01_u08_01` (13 each), and `tdc01_s15_01` and `tdc01_t15_01`
  (12 each).

**Question:** is this the intended reading, that these faces are invisible to the point lookup and so to region lookup
and placement? If so, a note that stock data contains clockwise walkable faces would help implementers. A lenient
implementation that accepts both windings, as our first survey did, gets a different triangle there.

## 9. The m + 22 budget on real areas (SET-ROUTE-021)

These are predictions from your rules, not server runs. We built (tile, region) states from `pathnodes.json` for every
TFN area and ran breadth-first search between all node pairs:

- In 109 of 504 areas, some node pairs need more than m + 22 tile steps. The smallest such area is 8 × 8.
- In 81 areas, some pairs that our walkmesh graph joins have no tile route at all. That is 226,764 of 4,974,188 pairs
  (4.6 %), led by tno01 19.6 % and tcm02 15.3 %.
- The worst areas: `ud_obelisk`, `river_mirar`, `coast_souls`, `helm1`; for the budget, `helm1` and `nwood_charwood`.

If you want route cases that exercise the budget or SET-NODE-031 on stock tiles, these areas are where to look. Our
checks ignore the straight-line and grid fallbacks (SET-ROUTE-001/014), so a server run would decide each case.

## 10. Small things

- **Missing `surfacemat.2da` rows:** every face of every stock `.wok` uses a material that has a row (0 to 30). The
  "inherit the previous face's Walk" path is never reached by stock data.
- **Two `verts` or `faces` lists in one aabb node (MDL-ASCII-054):** none in stock data.

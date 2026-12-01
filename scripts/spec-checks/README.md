# spec-checks — Q-nwn-mcp against docs/reference/ (nwn-tileset-spec, nwn-mdl-spec)

Scripts behind [docs/tileset-and-mdl-spec-analysis.md](../../docs/tileset-and-mdl-spec-analysis.md). They read a folder
holding the stock `.set`, `.wok` and `surfacemat.2da` files (e.g. `~/git/Q-tfn-content-studio/.studio/gamedata`) and
area JSON from a nasher source tree (e.g. `~/git/Q-the-frozen-north/src`). Run from the repo root:

```sh
GD=~/git/Q-tfn-content-studio/.studio/gamedata
PN=docs/reference/nwn-tileset-spec/tables/pathnodes.json
python3 -I scripts/spec-checks/pathnode_survey.py "$GD" "$PN"                         # stock tiles vs SET-NODE rules
npx tsx scripts/spec-checks/route_vs_walk.ts "$GD" "$PN" ~/git/Q-the-frozen-north/src/are  # walk graph vs tile route
npx tsx scripts/spec-checks/wok_orient_oracle.ts "$GD" ~/git/Q-the-frozen-north/src       # .wok node orientation
```

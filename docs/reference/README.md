# docs/reference/ — vendored third-party specifications

Unmodified copies of release source archives, kept for reading. Do not edit files here; to update, download the newer
release archive and replace the folder.

| Folder | Source | Release | Commit | Licence |
|---|---|---|---|---|
| [nwn-tileset-spec/](nwn-tileset-spec/README.md) | <https://github.com/plenarius/nwn-tileset-spec> | v1.0.0 (2026-11-23) | `1e3be8c0c2af` | text CC BY 4.0, data CC0 |
| [nwn-mdl-spec/](nwn-mdl-spec/README.md) | <https://github.com/plenarius/nwn-mdl-spec> | v1.0.0 (2026-11-23) | `291e2bd85d17` | text CC BY 4.0, data CC0 |

- **nwn-tileset-spec**: the `.set` file, tiles and walkmeshes, path-node layouts, tile routing and in-tile pathfinding
  as the engine does it (build 89.8193.37-17), with a 1,000-route conformance corpus. Start at `spec/README.md`;
  engine findings in `engine/behaviour.md`; tables in `tables/`.
- **nwn-mdl-spec**: the `.mdl` model format (ASCII and binary), nodes, meshes, controllers and skins, with engine
  goldens and a conformance runner. Start at `spec/README.md`; tables in `tables/`.

Removed from the mdl-spec archive: `.github/` (its CI workflow) and `.gitignore`.

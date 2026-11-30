# RFC-79 — Phylogenies

| Field | Value |
|---|---|
| Status | accepted |
| Category | workspace |
| Supersedes | — |

## Context

The owner draws, in R, circular phylogenies at family level: one figure per trait (a bar per family, its length the share of the family's species with data, split among the trait's states or coloured by the family median) and one coverage figure per trait category (a ring per trait, each family coloured by the share of its species with data). Since release v1 update 2 (2026-11-26) they replace the earlier per-species figures (issue #462). The figures change only when the owner makes a new data release and regenerates them, so the platform displays delivered images; it does not draw them. Design: `docs/specs/2026-11-14-phylogenies.md` (issue #439).

The figures are not in the repository and sit behind login, like the private maps of 2026-09 (RFC-76 history).

## Rules

- **R1** Files. A platform's figures are in `<PHYLOGENIES_DIR>/<platform>/` (`treerepro`, `plantrepro`): `shares_<key>_family.png` per trait, `<key>` being the trait's dictionary key (`traits.key`), and `coverage_<category>_family.png` per trait category, `<category>` being its key (`trait_categories.key`); each has a display copy `display/<same name>.jpg` (JPEG, longest side 1600 px). A figure's key is its file name without the extension. `PHYLOGENIES_DIR` defaults to `apps/api/phylogenies` (gitignored except its README) and is mounted read-only at `/phylogenies` from `/srv/phylogenies` in production. A missing directory means no figures.
- **R2** `GET /api/phylogenies` (`dataset.read`, resolves the viewer's `Visibility`) answers `{ data: [{ key, traitId, categoryKey, version }] }` for the request's platform: first the coverage figures of existing categories (`categoryKey` set, `traitId` null), in dictionary category order, then, by trait key, the figures of every trait visible to the viewer (`traitId` set, `categoryKey` null), each only when its PNG and display copy exist. A PNG whose name is neither of R1's forms with a known key, or that has no display copy, is left out. `version` is the PNG's modification time in milliseconds, as a string.
- **R3** `GET /api/phylogenies/files/:key?size=display|full[&v=]` (`dataset.read`, resolves `Visibility`) answers the display copy (`image/jpeg`) or the PNG (`image/png`) of a figure R2 lists to this viewer, with `Cache-Control: private, no-cache` and an `ETag`, so the browser revalidates every use (an unchanged figure answers 304) and never shows a figure from its cache once the session is gone (the web adds `v`, so a new figure is a new URL), and 404 `PHYLOGENY_NOT_FOUND` otherwise. `key` matches `^[A-Za-z0-9_]+$` (400 `VALIDATION_FAILED` otherwise) and is looked up in R2's list, never joined into a path on its own.
- **R4** Visibility. An inactive trait's figure is listed and served only with `dataset.read_inactive` (RFC-33 R2). The plot restriction does not filter figures: every viewer with `dataset.read` sees every figure of the platform, as with the maps (RFC-76 R5) (owner's decision, 2026-11-14). A category's coverage figure is the owner's drawing and is served to every viewer.
- **R5** `check:phylogenies --dir <platform dir>` checks a directory against the database's trait dictionary and prints: unknown names (a PNG that is not `shares_<trait>_family.png` or `coverage_<category>_family.png` with an existing trait or category key), PNGs without a display copy, and active traits without a figure. It exits 1 on either of the first two; traits without a figure are a report only.
- **R6** Web: a **Phylogenies** sidebar entry in the Data section right after Maps (`dataset.read`). `/app/phylogenies` shows one tab per dictionary category with a figure, in dictionary order (`?category=<key>`, the first tab by default). A tab's buttons are **Coverage** (the category's coverage figure, when it has one, selected by default) and then one per trait with a figure (`?trait=<key>`; a trait alone selects its category; an unknown key falls back to the first tab); the selected figure is headed by the trait's name, or by "<category> coverage". Tabs and buttons move with the arrow keys (RFC-76 R7). A figure is shown from its display copy; a click opens the full-size viewer: the PNG (the display copy until it loads, and kept if it fails), zoom 1× to 4× by ×1.5 steps with the wheel, pinch, **+** / **−** and **0** to reset, drag to pan while zoomed, Left/Right to the previous/next figure of the tab (wrapping, zoom reset), Escape to close. With no figures on the platform, the page shows "Phylogenies are not available on {platform} yet." (RFC-13 R14).
- **R7** Trait page and cards. The trait page `/app/traits/$id` section of RFC-76 R8 shows when the trait has maps or a figure: titled **Maps and phylogeny** with both, **Maps** or **Phylogeny** with one, the figure beside the map thumbnail (stacked below 768 px), drawn whole inside a frame the map thumbnail's size and ratio so neither outweighs the other (owner's decision, 2026-11-16), opening R6's viewer, with **See on Phylogenies →** to `/app/phylogenies?trait=<key>`. When the platform has no figures at all, R6's sentence takes the figure's place beside the map. On the species page, a trait card's help popover gains a **Phylogeny** link to the same address when the trait has a figure (beside RFC-76 R8's **Maps**).
- **R8** Publishing. `scripts/phylogenies/publish.sh <source dir> <platform>` takes the `shares_*_family.png` and `coverage_*_family.png` files of the source directory (the owner's `phylogeny_figures/<Platform>/shares/`; genus-level figures and tables are left out), makes the display copies (`sips`, macOS), copies the files to `/srv/phylogenies-staging/<platform>/`, runs R5 there against the production database, and only if it passes replaces `/srv/phylogenies/<platform>/` with them: a full copy beside it, then two renames, so a reader sees the old set or the new one. Procedure: `docs/gotchas/infra.md` "Phylogeny figures (private)".

## Open questions

None.

## Changelog

- 2026-11-14 — created and accepted (issue #439).
- 2026-11-30 — family-level figures of release v1 update 2: `shares_<trait>_family.png` and one `coverage_<category>_family.png` per category replace `trait_<key>.png` and `trait_coverage.png`; R2 gains `categoryKey`; the page's **All traits** tab gives way to a **Coverage** button in each category (R1–R6, R8; issue #462).

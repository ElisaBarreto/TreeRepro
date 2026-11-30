# Dataset import

## `COPY` inside a Drizzle transaction throws
**Symptom:** Calling `tx.execute(sql\`copy … from stdin …\`)` inside a `db.transaction()` callback fails or never streams.
**Cause:** `COPY … FROM STDIN` needs the raw postgres.js connection object (its `.writable()` stream) held for the whole transfer; Drizzle's `db.transaction()` wraps queries one at a time and has no way to hand back that raw connection.
**Fix:** Reach for the underlying client with `db.$client` and open the transaction yourself with `sql.begin(async (tx) => { … })` (postgres.js), then call `` tx`copy … from stdin with (...)`.writable() `` on that `tx`. See `apps/api/src/dataset/import.ts` and `seed.ts`.

## Unquoted empty CSV fields become `NULL`, not `''`
**Symptom:** A lookup column built from a CSV field that is present but empty (e.g. `wcvp_species` for a row with no accepted name) is `NULL` where the code expected an empty string, breaking `coalesce` chains and `<>` comparisons.
**Cause:** With `format csv`, Postgres's `COPY` follows the CSV convention: an unquoted empty field is `NULL`, only `""` (an explicitly quoted empty string) is `''`. The compiled dataset never quotes empty fields.
**Fix:** Normalise with `nullif(trim(x), '')` before using a column in `coalesce()` or building JSON (`jsonb_build_object(..., coalesce(s.field, ''))` for the reject payload) — never assume `''` survived the trip through `COPY`.

## `CREATE TABLE` fails for the app role — but temporary tables don't
**Symptom:** `permission denied for schema public` when the importer tries to stage rows in a normal table under the `treerepro_app` role.
**Cause:** `infra/postgres/init/01-roles.sh` (RFC-10 R7, RFC-41 R9) grants `treerepro_app` default privileges of `SELECT, INSERT, UPDATE, DELETE` on the application tables but not `CREATE` in `public` (that's `treerepro_migrator`'s job). Session-local temporary tables are exempt — they live in `pg_temp`, which every role can create in.
**Fix:** Stage with `create temporary table import_staging (...) on commit drop`, inside the same `sql.begin` transaction as the `COPY` and the inserts that follow. `on commit drop` means no cleanup step is needed even on error.

## `ON CONFLICT DO NOTHING`'s row count *is* the duplicate counter
**Symptom:** The temptation to add `RETURNING id` to the `trait_records` insert "to know what happened" to each row.
**Cause:** postgres.js's tagged-template result exposes `.count`, the number of rows the statement actually affected — for `INSERT … ON CONFLICT DO NOTHING`, that is already exactly the number of rows inserted (conflicting rows are silently skipped and never counted). `duplicate = total - rejected - inserted` falls out of that count for free.
**Fix:** Never add `RETURNING` to the batch insert. Read `.count` off the query result directly; adding `RETURNING` forces Postgres to build and hand back a result set for 14,533+ rows for no reason, and tempts you to compute the duplicate count by counting returned rows instead (which conflicting rows never appear in).

## `NULLS NOT DISTINCT` is what makes the claim key work without a secondary reference
**Symptom:** Two import rows that share species, trait, value and primary reference — but both have no secondary reference — insert as two separate `trait_records` instead of one being caught as a duplicate on re-import.
**Cause:** Ordinary Postgres unique constraints treat every `NULL` as distinct from every other `NULL`, so `(species_id, trait_id, value_text, raw_value, primary_reference_id, secondary_reference_id)` with `secondary_reference_id IS NULL` never conflicts with itself.
**Fix:** `trait_records_claim_key` is declared `UNIQUE NULLS NOT DISTINCT (...)` (migration `0011_dataset_records.sql`), so two rows that are `NULL` in the same column are treated as equal for the constraint — exactly the rows the claim key needs to dedupe.

## `pg_trgm` GIN indexes need the extension created first, in an earlier migration
**Symptom:** `drizzle-kit generate` (or replaying migrations on a fresh database) fails with `operator class "gin_trgm_ops" does not exist for access method "gin"` on `CREATE INDEX ... USING gin (... gin_trgm_ops)`.
**Cause:** `gin_trgm_ops` is provided by the `pg_trgm` extension, which must exist in the database before any migration creates an index that uses it. Drizzle's generated migration only contains the `CREATE INDEX` statement, not the extension.
**Fix:** Keep `0009_pg_trgm.sql` (`CREATE EXTENSION IF NOT EXISTS pg_trgm`) as its own migration, numbered ahead of `0010_dataset_catalogs.sql`, which builds the trigram indexes on `bibliographic_references.citation_key`, `species.canonical_name` and `species_names.name` (RFC-10 R14). Migration order is filename order — don't fold the extension into the same file as the indexes it enables, or a future regeneration could reorder the statements.

## JS template strings need `'\\s+'` for Postgres to see `\s+`
**Symptom:** `regexp_replace(wcvp_species, '\s+', ' ', 'g')` written directly in a *cooked* JS template literal never reaches Postgres as `\s+`: a single `\s` is not a recognised JS escape, so the engine drops the backslash and Postgres receives the literal letter `s` — `regexp_replace(x, 's+', ' ', 'g')` would collapse runs of the letter `s`, not whitespace.
**Cause:** In a normal (non-raw) JS string/template literal, `\` followed by a character with no defined escape meaning is silently discarded, keeping only the character; the safe, unambiguous way to send a literal backslash to Postgres from a JS template string is to write it twice.
**Fix:** Write `'\\s+'` in the tagged-template SQL (`tx\`... regexp_replace(wcvp_species, '\\s+', ' ', 'g') ...\``) so the string that actually reaches Postgres contains `\s+`. `apps/api/src/dataset/import.ts` does this for every `regexp_replace` call that normalises whitespace in species, genus and family names.

## postgres.js 3.x could hang forever on a bad `COPY` row
**Symptom:** The importer never returns and never throws when the CSV has a row that violates the `COPY` format (wrong column count, bad encoding) — no error, no timeout, no CPU activity; the process just sits there.
**Cause:** Verified directly against the driver, outside Drizzle: `.writable()` runs `COPY` over the simple query protocol. When the server rejects a row, it answers `ErrorResponse` + `ReadyForQuery`, but the client's writable only resolves from its `CommandComplete` handler — the same and only place that invokes the `final()` callback stored when `.end()` sends `CopyDone`. `CommandComplete` never arrives on the error path, so if `.end()` is called before the driver has processed the server's error, `connection.js`'s `final()` has already nulled `stream` and the writable neither errors nor finishes. The pipeline hangs silently on both ends.
**Fix:** Nothing pipes directly into the writable; every COPY (the importer, the dictionary seed) wraps the transfer in `pipelineWithIdleGuard` (`apps/api/src/db/copy.ts`), which aborts (`.destroy()`, sending `CopyFail`) once the destination has gone `idleTimeoutMs` (60 s by default, injectable for tests) without accepting a new chunk — not once the whole transfer has taken too long, since a real multi-million-row file can legitimately run for minutes. If the real Postgres error arrives first, it is kept and the abort path never fires. Upstream: the hang reproduces with postgres.js 3.4.9 alone and no longer with 4.1.0, whose rewritten connection rejects the `.writable()` with the server's error (`22P04`) — checked 2026-11-17 with a malformed row piped straight into the writable, no guard. The guard stays as a second line of defence against a stalled destination (a COPY that stops accepting chunks for any reason), so a new COPY call site still goes through it. `copy.test.ts` pins the abort with a stalled destination; `seed.integration.test.ts` and `import.integration.test.ts` check that a malformed row fails fast, through the driver's error or the guard.

## `ON DELETE RESTRICT` raises SQLSTATE `23001`, not `23503`
**Symptom:** Deleting a referenced catalog row (a species, a trait, a reference) that still has dependent `trait_records` throws, but `isForeignKeyViolation(err)` returns `false` for that error.
**Cause:** Postgres distinguishes the two sides of a foreign key violation: inserting/updating a row whose FK value doesn't exist in the referenced table is `23503` (`foreign_key_violation`); deleting/updating a *referenced* row that a `RESTRICT` (or `NO ACTION`) constraint still points at is `23001` (`restrict_violation`) — a different code in the same class. `apps/api/src/db/errors.ts`'s `isForeignKeyViolation` only checks `23503`.
**Fix:** Every dataset FK is declared `ON DELETE restrict`, so code that deletes catalog rows and wants to detect "still referenced" must check for `23001` explicitly (or extend `isForeignKeyViolation`, deliberately, if the two cases should ever be handled the same way) — don't assume `isForeignKeyViolation` covers it.

## `now()` inside a transaction is frozen at `BEGIN`
**Symptom:** `import_batches.finished_at` equals `started_at` (or predates it) even though the import ran for over a second.
**Cause:** Postgres's `now()` (and `current_timestamp`, `transaction_timestamp()`) returns the time the *transaction* started, not the current statement — the same value on every call for the whole `sql.begin` block, no matter how long the transaction runs.
**Fix:** Use `clock_timestamp()` for any timestamp that must reflect when a statement actually executed, not when the transaction began. The batch's final `UPDATE … SET finished_at = clock_timestamp()` in `importRecords` relies on this.

## `user_plots` stages the file untouched and hashes the distinct e-mails in Node
**Symptom:** Temptation to write a pre-processed or sanitized copy of the `user_plots` CSV to disk before loading.
**Cause:** GDPR applies strictly to user data. The `user_plots` import file contains raw emails (PII).
**Fix:** `user_plots` stages the file untouched and hashes the distinct e-mails in Node inside the transaction (`update … from (values …)`); never write a temporary copy of a file with PII.

## Replacing the imported data with the ID-carrying file (spec 2026-09-25 §5)

**Symptom:** After the record-schema migration (0035 at the time of writing; check `apps/api/drizzle/`) every existing record has a `record_code` of `EB_LEGACY_<n>`, and the owner has the new source file, `sample_data.csv`, whose header is quoted, starts with an unnamed column (`""`, R's row numbers) and ends in `"ID"`. That was the historic 17-column file of the first run; the importer now refuses it (`header_mismatch`, RFC-64 R2), so a total replace today loads a 36-column release, `ID` first ("The 36-column file (issues #256, #281)" below).

**Cause:** The `ID` column did not exist when the data was loaded; the migration only makes `record_code NOT NULL` possible. The owner decided to replace everything earlier imports loaded with the new file (RFC-64 R12). `--replace` is refused in production twice — by `isReplaceAllowed` and by the missing migrator secret in the `api` container — and this procedure is the one sanctioned exception (RFC-64 R12). While the platform is in its test phase, its platform data — manual (`TR_`) records, annotations, contests, `record_references` — is test data: the replace runs with `--discard-platform` and discards it with everything earlier imports loaded (owner, 2026-10-06; issue #259). The backup of step 1 is the only copy left of it.

**Fix:** Run on the production host, from the checkout, with the release v1 observation table at `/srv/imports/observation_level_trait_values.parquet` (its `.csv` twin works too) and the supplementary files beside it. There is no shell check of its columns: the import reads them by name and refuses a file missing one (`header_mismatch`, naming each missing column) before any batch row exists and before the wipe, so a refused run changes nothing and `docker compose up -d api` brings the service back (RFC-64 R2). Phase 1 loads the tree species only: `--trees-only` (epic #286).

1. **Back up** (a `pg_dump` by the read-only `treerepro_backup` role, `age`-encrypted into the `backups` volume):
   ```sh
   docker compose run --rm --no-deps --entrypoint /usr/local/bin/backup.sh backup
   ```
   It prints `backup written: /backups/treerepro-<stamp>.sql.gz.age`. Restoring it is "Restoring a backup" in `docs/gotchas/infra.md`.
2. **Stop the API**, then deploy and migrate (a running `api` would keep writing through the old trigger functions — see "Stop `api` before applying migration 0022" in `docs/gotchas/postgres.md`; the record-schema migration (0035 at the time of writing; check `apps/api/drizzle/`) rewrites all ~9.3M `trait_records` rows under an `ACCESS EXCLUSIVE` lock, then builds a unique index on `record_code` and validates four `CHECK` constraints — this takes minutes on the full dataset and the API stays down for all of it: let it finish). The rewrite needs free disk of roughly the size of `trait_records` plus its indexes; check first with `select pg_size_pretty(pg_total_relation_size('trait_records'))`:
   ```sh
   docker compose stop api
   git pull && docker compose build
   docker compose run --rm migrate
   ```
3. **Back up first; platform data will be discarded.** Do not continue without step 1's `backup written:` line. Note what `--discard-platform` will discard (manual records, annotations, contests, `record_references`), for the owner:
   ```sh
   docker compose exec -T postgres psql -U postgres -d treerepro -v ON_ERROR_STOP=1 -At -F ' ' -c \
     "select (select count(*) from trait_records where origin = 'manual'), (select count(*) from record_annotations), (select count(*) from contests), (select count(*) from record_references)"
   ```
   Note, for step 6, what the replace will also empty:
   ```sh
   docker compose exec -T postgres psql -U postgres -d treerepro -At -F ' ' -c \
     "select (select count(*) from plots), (select count(*) from plot_species), (select count(*) from user_plots), (select count(*) from species_names where name_type <> 'gbif'), (select count(*) from species where not active)"
   ```
4. **Replace.** A one-off container of the `api` image, with the migrator secret mounted and `NODE_ENV` overridden for this run only (the CLI then connects as `treerepro_migrator`, which may disable the RFC-63 R4 append-only triggers inside the import's own transaction and restores them there):
   ```sh
   docker compose run --rm --no-deps \
     -e NODE_ENV=development \
     -v "$PWD/infra/secrets/db_migrator_password:/run/secrets/db_migrator_password:ro" \
     -v /srv/imports:/imports:ro \
     api node dist/cli/import-records.js --file /imports/observation_level_trait_values.parquet --trees-only --replace --discard-platform --sync-dictionary --run-by <owner e-mail>
   ```
   `--sync-dictionary` makes the trait dictionary equal to the image's `apps/api/seed/trait-dictionary.csv` right after the wipe (RFC-62 R9): renamed, retyped and dropped traits and levels follow the file, which a plain `seed:traits` never does. Pass it whenever the release ships a new dictionary (v1 renames nine traits and makes `flowering_start`, `flowering_end`, `fruiting_start` and `fruiting_end` categorical); the report then reads `Dictionary: synced to the versioned file, <n> traits, <m> levels`. Trait and level ids change, so keep the API stopped until step 8: cached dictionary entries expire within 10 minutes.
   Without `--discard-platform` the run is refused (`platform_records_exist`) as soon as one manual record, annotation or contest exists. The report must read `Mode: replace (… platform data discarded)` and `completed`, and `Rows left out (not trees): <n>` counts the non-tree rows (about 5.1 M of the 7.0 M in release v1). Its `Rows already imported: <n>` line (RFC-64 R14) must read `Rows already imported: 0` on this total replace — `--replace` empties `trait_records` itself, inside this same transaction (`resetDataset`, `apps/api/src/dataset/reset.ts`, called from `importRecords` before the file is staged), not in step 2; anything else means that wipe did not run (check the report's `Mode:` line really reads `replace`, not `append`). `invalid_record_id` and `duplicate_record_id` in `Rejections:` are rows of the file with a missing or malformed `ID`, or one an earlier row already used; they are listed on the batch page (`/app/imports/<batch id>` in the workspace) and are not loaded. A failure rolls everything back and the previous data stays.
5. **Check the triggers are back on** (`O` = enabled):
   ```sh
   docker compose exec -T postgres psql -U postgres -d treerepro -At -c \
     "select tgname, tgenabled from pg_trigger where tgname in ('trait_records_append_only', 'trait_records_no_truncate', 'record_annotations_append_only', 'record_annotations_no_truncate') order by 1"
   ```
6. **Reload what the replace emptied** (CLAUDE.md commands, same files as the first load, in this order). Plots, plot species, user plots, synonyms and references are generated from the owner's raw exports (`PIs_per_plot_filtered.csv`, `Species_per_plot_filtered.csv`, `refs_with_citations_filtered.csv`, …) the same way as any other load, through `prepare:imports` (CLAUDE.md):
   ```sh
   pnpm --filter @treerepro/api prepare:imports --source <dir> --out <dir>
   ```
   which writes the `import:*` files, including the `user_email,plot_id` user-plots file — check `apps/api/src/cli/prepare-imports.ts` for the current output names before copying anything into `/srv/imports` (at the time of writing: `plots.import.csv`, `plot-species.import.csv`, `user-plots.import.csv`, `synonyms.import.csv`, `references.import.csv`). `species-status.csv` is not produced by `prepare:imports`; the owner maintains it directly. Copy all six files into `/srv/imports` next to `observation_level_trait_values.parquet`, then:
   ```sh
   docker compose run --rm --no-deps -v /srv/imports:/imports:ro api node dist/cli/import-species-status.js --file /imports/species-status.csv
   docker compose run --rm --no-deps -v /srv/imports:/imports:ro api node dist/cli/import-plots.js --file /imports/plots.import.csv
   docker compose run --rm --no-deps -v /srv/imports:/imports:ro api node dist/cli/import-plot-species.js --file /imports/plot-species.import.csv
   docker compose run --rm --no-deps -v /srv/imports:/imports:ro api node dist/cli/import-user-plots.js --file /imports/user-plots.import.csv
   docker compose run --rm --no-deps -v /srv/imports:/imports:ro api node dist/cli/import-synonyms.js --file /imports/synonyms.import.csv
   docker compose run --rm --no-deps -v /srv/imports:/imports:ro api node dist/cli/import-references.js --file /imports/references.import.csv
   ```
   Re-run the second query of step 3 and compare. Taxonomy proposals (`species_proposals`) are rebuilt by their own job.
6b. **Rebuild the region snapshot** (RFC-78 R12) so the maps follow the new records at once instead of at the next weekly run. It reads only and the API runs it weekly itself, so it may run after step 8 instead, with users already back (the maps show the previous snapshot until it ends):
   ```sh
   docker compose run --rm --no-deps api node dist/cli/build-snapshot.js
   ```
6c. **Invalidate the cached aggregates** (RFC-33 R12), since the import CLIs do not: `docker compose exec -T redis sh -c 'REDISCLI_AUTH="$(cat /run/secrets/redis_password)" redis-cli --no-auth-warning incr cache:epoch'` (see "An import that changes visibility does not invalidate the cached aggregates").
7. **Verify:**
   ```sh
   docker compose exec -T postgres psql -U postgres -d treerepro -At -F ' ' -c \
     "select (select count(*) from import_batches where kind = 'records'), (select count(*) from trait_records), (select count(*) from trait_records where record_code like 'EB_LEGACY_%'), (select count(*) from trait_records where record_code !~ '^EB_[0-9]+([a-z]+)?\$'), (select coalesce(sum(primary_count), 0) from bibliographic_references) = (select count(*) from trait_records where primary_reference_id is not null and counts_as_evidence)"
   ```
   Expected: `1 <N> 0 0 t`, where `<N>` equals `inserted` in step 4's `Rows:` line. The usage counters skip a copy of evidence another dataset gives (`counts_as_evidence` false, RFC-63 R17), so the comparison must skip it too.
8. **Start the API:** `docker compose up -d api`, then `docker compose ps` shows it healthy.

After this test phase, reimports use `--replace-imported` (plan 13k) instead of a total `--replace`, and `--discard-platform` is never passed again: once any platform data exists — a `TR_` record, an annotation or a contest created after this reimport — the total `--replace` without it is refused (RFC-64 R12).

## Replacing the imported records while keeping the platform (`--replace-imported`, RFC-64 R15)

**Symptom:** A corrected compilation of the source file arrives after users have started working. The file keeps the `ID` column (`EB_<n>`) and may change, drop or add rows. `--replace` is out of the question: it deletes every platform record, and RFC-64 R12 refuses it anyway once one exists.

**Cause:** Imported records are append-only (RFC-63 R4), and users' validations, withdrawals, contests and harmonisations point at them by id. Swapping the file means deleting the `EB_` rows and re-attaching all of that to the new rows by `record_code`. RFC-64 R15 does this in one transaction, as `treerepro_migrator`.

**Fix:** Run it on the production host, from the checkout. Put the new release at `/srv/imports/observation_level_trait_values.parquet`, and its `.csv` twin beside it for the ID check of step 4 (a shell cannot read Parquet). The import reads the columns by name and refuses a file missing one before anything is written (RFC-64 R2).

1. **Sheet directory.** The sheet names users (personal data), so the directory is private to the `api` image's user (`node`, uid 1000):
   ```sh
   sudo install -d -m 700 -o 1000 -g 1000 /srv/imports/replace-sheets
   ```
2. **Back up**, as in the section above:
   ```sh
   docker compose run --rm --no-deps --entrypoint /usr/local/bin/backup.sh backup
   ```
   It prints `backup written: /backups/treerepro-<stamp>.sql.gz.age`. Note the stamp. Restoring it is "Restoring a backup" in `docs/gotchas/infra.md`.
3. **Stop the API.** The run locks `trait_records` and `record_annotations` for its whole length (minutes on the full dataset), and nobody should be working meanwhile:
   ```sh
   docker compose stop api
   ```
4. **Dry checks.** Note the eight numbers: platform records, their annotations, annotations of imported records, responses to imported records, harmonisations of imported records, and the three contest tables (untouched by R15; step 6 checks they stay that way):
   ```sh
   docker compose exec -T postgres psql -U postgres -d treerepro -v ON_ERROR_STOP=1 -At -F ' ' -c \
     "select (select count(*) from trait_records where origin = 'manual'),
             (select count(*) from record_annotations a join trait_records r on r.id = a.record_id where r.origin = 'manual'),
             (select count(*) from record_annotations a join trait_records r on r.id = a.record_id where r.origin = 'import'),
             (select count(*) from trait_records k join trait_records t on t.id = k.responds_to_record_id where t.origin = 'import'),
             (select count(*) from trait_records k join trait_records t on t.id = k.supersedes_record_id where t.origin = 'import'),
             (select count(*) from contests), (select count(*) from contest_records), (select count(*) from contest_events)"
   ```
   The sheet will have (3rd + 4th + 5th) rows. Then list the harmonisations that have no primary reference of their own. The run refuses to orphan one of those, so each code this prints must be an `ID` of the new file:
   ```sh
   docker compose exec -T postgres psql -U postgres -d treerepro -At -c \
     "select distinct regexp_replace(t.record_code, '[a-z]+$', '') from trait_records k join trait_records t on t.id = k.supersedes_record_id
      where t.origin = 'import' and k.primary_reference_id is null order by 1" > /tmp/needed-ids.txt
   awk -F, 'NR>1 { v=$1; gsub(/["\r]/, "", v); print v }' \
     /srv/imports/observation_level_trait_values.csv | sort -u > /tmp/file-ids.txt
   sort -u /tmp/needed-ids.txt | comm -23 - /tmp/file-ids.txt   # must print nothing
   ```
   `ID` is the release's first column and never holds a comma, while the fields after it may be quoted and hold one, which reading only the first field tolerates. The run re-links by `record_code` alone (RFC-64 R15 step 4): a code missing from the file is an orphan. If the check prints codes, stop: bring the API back (`docker compose up -d api`) and take the codes to the owner. The run would roll back anyway, naming them.
5. **Replace.** A one-off container of the `api` image, with the migrator secret mounted, the files read-only and the sheet directory writable. `NODE_ENV` stays `production`: RFC-64 R15 is allowed there, and the migrator secret is its gate.
   ```sh
   docker compose run --rm --no-deps \
     -v "$PWD/infra/secrets/db_migrator_password:/run/secrets/db_migrator_password:ro" \
     -v /srv/imports:/imports:ro \
     -v /srv/imports/replace-sheets:/sheets \
     api node dist/cli/import-records.js --file /imports/observation_level_trait_values.parquet \
       --trees-only --replace-imported --annotation-sheet /sheets --run-by <owner e-mail>
   ```
   The report must read `Mode: replace-imported …`, `Batch <id> completed …` and `Annotation sheet: /sheets/replace-<id>-annotations.csv`.

   The sheet is written at that final name first (every row `pending`), and the run's own final version is renamed over it only after COMMIT. If that rename fails, the batch is still committed (nothing is rolled back for it): the CLI then prints `batch <id> committed; final sheet left at <path>.tmp — rename it by hand` to stderr and still exits 0. Rename `/sheets/replace-<id>-annotations.csv.tmp` over the pending file by hand and continue at step 6 — do not re-run the import.

   On an actual failure the command exits 1 with `Import failed: …`, and nothing in the database changed; the sheet directory then holds the pre-wipe copy, every row `pending`. Before retrying anything, check the batch's real status — a `0` exit is not the only way to tell a completed run from a failed one, and the CLI's own exit code is what a wrapping script sees, not what the database recorded:
   ```sh
   docker compose exec -T postgres psql -U postgres -d treerepro -At -c \
     "select status, error from import_batches order by started_at desc limit 1"
   ```
   Retry only a batch this shows `failed`; a `completed` one (even with a leftover `.tmp`) must not be re-run — go to step 7 and then step 9 instead.
6. **Post-checks.**
   - Re-run the first query of step 4. Its first two numbers (platform records, their annotations) and the three contest-table counts (6th–8th) must be unchanged.
   - The sheet: no `pending` row and no `.tmp` file; the row count as expected; how many rows were re-linked and how many orphaned:
     ```sh
     ls /srv/imports/replace-sheets
     f=/srv/imports/replace-sheets/replace-<id>-annotations.csv
     grep -c ',pending'$'\r''$' "$f"                              # → 0
     tail -n +2 "$f" | wc -l                                       # → 3rd + 4th + 5th number of step 4
     grep -c ',relinked'$'\r''$' "$f"; grep -c ',orphan'$'\r''$' "$f"
     ```
     If the orphan count is not what the owner accepts, restore the step 2 backup now, before step 9 starts the API: nobody has worked since, so nothing is lost.
   - The codes and the counters. The expected answer is `0 t`:
     ```sh
     docker compose exec -T postgres psql -U postgres -d treerepro -At -F ' ' -c \
       "select (select count(*) from trait_records where origin = 'import' and record_code !~ '^EB_[0-9]+([a-z]+)?\$'),
               (select coalesce(sum(primary_count), 0) from bibliographic_references) =
               (select count(*) from trait_records r where r.primary_reference_id is not null and r.counts_as_evidence
                  and not exists (select 1 from record_annotations w where w.record_id = r.id and w.kind = 'withdraw'))
               + (select count(*) from record_references rr join trait_records r on r.id = rr.record_id
                  where r.counts_as_evidence and not exists (select 1 from record_annotations w where w.record_id = r.id and w.kind = 'withdraw'))"
     ```
7. **Check the triggers are back on** (`O` = enabled):
   ```sh
   docker compose exec -T postgres psql -U postgres -d treerepro -At -c \
     "select tgname, tgenabled from pg_trigger where tgname in ('trait_records_append_only', 'trait_records_no_truncate', 'record_annotations_append_only', 'record_annotations_no_truncate') order by 1"
   ```
8. **Reclaim the space** the deleted rows left. This runs outside any transaction, and a few minutes is normal:
   ```sh
   docker compose exec -T postgres psql -U postgres -d treerepro -c 'vacuum (analyze) trait_records, record_annotations'
   ```
9. **Start the API:** run `docker compose up -d api`, then `docker compose ps` shows it healthy. Then invalidate the cached aggregates (RFC-33 R12): `docker compose exec -T redis sh -c 'REDISCLI_AUTH="$(cat /run/secrets/redis_password)" redis-cli --no-auth-warning incr cache:epoch'`.
10. **The sheet.** Hand it to the owner. The `orphan` rows are the work whose record the new file dropped:
    - validations and withdrawals: removed;
    - contests: now independent records;
    - harmonisations: now records of their own.

    It names users, so it stays in the `700` directory and is deleted once the owner has reviewed it.

Nothing else needs reloading: species, taxa, references, plots, plot species, user plots, synonyms and proposals were never touched, and the file adds whatever is missing.

## Disk: an import holds everything until COMMIT (issue #462)

**Symptom:** A full reload fails with `could not extend file "base/…": No space left on device` and rolls back. On 2026-11-30 the 7 M-row release used up 16 GB and then 29 GB free.
**Cause:** The import is one transaction, so PostgreSQL keeps every row version it writes until COMMIT. Three costs add up. First, the old records: `--replace` truncates them, but their files stay until COMMIT so a failure can roll back (6 GB for 6.4 M records). Second, the staging table: it was filled by two full-table `UPDATE`s, each leaving a dead copy of every row, so it held about five times the raw file (16 GB). Third, the new records with their indexes and WAL. The 2026-11-12 load fitted because it replaced only 1.9 M trees.
**Fix:**
- The staging columns are now computed in one `CREATE TEMP TABLE … AS SELECT` from `import_raw`. `import_raw` is then truncated in place, which frees its files at once because the table was created in the same transaction. Do not add a full-table `UPDATE` of `import_staging`; an `UPDATE` that touches only a few rows is fine.
- Watch `df -h /` once a minute during a reload. Local backups (`treerepro_backups` volume, kept 30 days) take about 0.45 GB a day; each dump is also in R2.
- Pre-wiping the old data before the import is acceptable only when the owner says it needs no rollback (2026-11-30, test data).

## A release that renumbers its IDs (release v1 update 2, issue #462)

**Symptom:** The owner's release restarts `ID` and `evidence_id` at `EB_1` (update 2 of 2026-11-26, "final numbering"; from then on IDs stay stable). `--replace-imported` would run, and would be wrong: it re-links platform work by `record_code` (RFC-64 R15), so a validation of the old `EB_5` would land on whatever the new `EB_5` is.
**Cause:** A code means a row only within one numbering. Re-linking across a renumbering needs the rows' identifying columns, not the code (#224, not built).
**Fix:** Reload with the total replace, "Replacing the imported data with the ID-carrying file" above, steps 1–8, with `--replace --discard-platform --sync-dictionary` (the owner's decision of 2026-11-30 to discard the platform data; step 1's backup is its only copy). Since this release PlantRepro holds every species, so the import runs **without `--trees-only`**: a species whose `is_tree_species` is false is created `not_tree`/`reviewed` and shows on PlantRepro only (RFC-64 R5); `Rows left out (not trees)` then reads 0, and `verify:summaries` runs without `--trees-only` as well. Publish the phylogenies after the reload (`docs/gotchas/infra.md`), since their names are checked against the new dictionary.

## The release v1 observation table (issue #288)

**Symptom:** An older export — `sample_data.csv` in any of its layouts (36 columns of 2026-10-19, 35 of 2026-10-05, 30 of 2026-09-29, 28, 17 or 16 columns) — is refused with `header_mismatch` naming `species` and `primary_source_species_name`. A v1 row whose `outlier_flag` is `species_disagreement` or `both` lands in the batch report as `invalid_measurement`.
**Cause:** RFC-64 R2 now reads the owner's release v1 table (`TABLE_LAYOUT.md`, 2026-10-27, 53 columns) by column name, from `observation_level_trait_values.parquet` or its `.csv` twin: the 41 columns it uses must all be there, in any order, and the other twelve are ignored. The four evidence columns (`counts_as_evidence`, `evidence_id`, `also_reported_by`, `dispersal_phase`, RFC-63 R17) are new on 2026-10-27, so the 49-column file of 2026-10-22 is refused (`header_mismatch`). `species` is the owner's resolved name and comes first in the resolution (RFC-64 R5); `original_species_name` is now `primary_source_species_name`. `outlier_flag` takes `unit_factor`, `trait_extreme` or `unit_factor;trait_extreme`, and `unit_harmonisation_status` gains `not_numeric` (RFC-64 R7). `--trees-only` needs `is_tree_species`. The rest of the row rules are as before: `harmonised_value` is an observed measurement and nothing else, `statistic` is only checked, the statistics fill their own fields on a quantitative trait, the provenance columns are stored on every record of the row, and a malformed combination is `invalid_measurement`.
**Fix:** Import only a release v1 table; an old export is not converted. Read the `invalid_measurement` rows in the batch report (Import page, or `import_rejects.raw_row`, which holds the 41 columns the import reads) and fix them upstream. **The Parquet file of 2026-10-22 has no `is_tree_species`**, so `--trees-only` refuses it: use the regenerated file (epic #286, decision 1).

**Migration `0048_v1_import` and the old flags.** It rewrites the `outlier_flag` check as `NOT VALID`, so records loaded before v1 keep `species_disagreement` or `both` until the reload replaces them, and the API answers with values outside its contract in the meantime. Migrate and reload in the same stop (steps 2–4 above), and start the API only afterwards.

**Existing records do not pick up a new provenance column (issue #281).** Records are append-only, and an incremental import skips every `EB_n` already stored (RFC-64 R14), so sending the 36-column file again adds the new IDs and leaves the stored records with `outlier_flag` null. To flag the records already loaded, reload the imported records: `--replace-imported` ("Replacing the imported records while keeping the platform" above), or the total `--replace --discard-platform` while the platform is still in its test phase.

## Loading a WCVP release (`import:wcvp`, RFC-78)

**When:** once per WCVP release (v15 today), before the weekly snapshot (#292) first runs, and again whenever Kew publishes a new release. The snapshot reads `wcvp_species`, `wcvp_regions`, `wcvp_distribution` and the view `wcvp_species_match`; it never reads Kew's files.
**How:** place `wcvp_names.csv` and `wcvp_distribution.csv`, exactly as Kew distributes them, in `/srv/imports` on the server, then run `docker compose run --rm --no-deps -v /srv/imports:/imports:ro api node dist/cli/import-wcvp.js --names /imports/wcvp_names.csv --distribution /imports/wcvp_distribution.csv`. One transaction replaces the previous load, so the API can keep running; readers of the three tables wait for the commit (the load holds them under `TRUNCATE`'s lock). On v15 it takes under a minute and printed `362739 accepted species (57935 trees), 368 regions, 1210021 distribution rows` before issue #77; the distribution count is now higher, since introduced occurrences are kept too. The files are private: never commit them. Then rebuild the region snapshot so the maps use the new load at once: `docker compose run --rm --no-deps api node dist/cli/build-snapshot.js` (RFC-78 R12).
**After migration `0060_wcvp_introduced_levels` (issue #77), load again.** The migration adds `wcvp_distribution.introduced` (false on the existing rows, which were all native) and the level-1 / level-2 columns of `wcvp_regions` (null on the existing rows). Until `import:wcvp` runs again, the maps are unchanged but the species search's continent and region filters match nothing, and no introduced occurrence exists. Run the import and then `build-snapshot` as above once on every environment that loaded WCVP before the migration.
**Pitfalls:** Kew's files are not CSV in Postgres's sense. They are pipe-separated with CRLF endings and contain bare `"` inside fields (`Bol. Mus. Paraense "Emilio Goeldi," …`), which CSV mode would read as an opening quote and then swallow lines. The import sets `QUOTE E'\x01'`, a byte absent from both files, which turns quoting off. If a future release ever contains `\x01`, the COPY will fail on that row and the previous load stays. v15 has 375 distinct raw `area_code_l3` values: one is blank (1,318 rows, dropped) and six are lower-case twins of real codes (`nep`, `ger`, `cnt`, `grb`, `rho`, `wau`), which are upper-cased, so 368 regions remain (RFC-78 R4, R5).

## PlantRepro migrations: rehearsal and go (plan 15a, spec 2026-11-11 §8)

**When:** before merging any branch whose migrations touch production data (the PlantRepro epic's gated plans 15c, 15d and 15f, and any later one). Every merge to `main` deploys, and the data is real.
**How:** `scripts/rehearsal/run.sh <branch-sha>` from a checkout with `pnpm install` done, the `.env` holding `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and `BACKUP_AGE_IDENTITY` (`REHEARSAL_ENV=<file>` points at another one; `R2_BUCKET` defaults to `treereprobackups`). It does steps 1–5 and cleans up after itself:
1. Downloads the newest `daily/` dump from R2 (the off-site copy, `infra.md`) and decrypts it with the `age` identity, streamed straight into `psql`, so no decrypted dump is written to disk.
2. Restores it as `treerepro_migrator` (`infra.md`, "Restoring a backup") into the postgres of a throwaway Compose project, `treerepro-rehearsal`, with secrets generated into a temp directory. Never the dev stack's volume.
3. Runs `scripts/rehearsal/checks.sql` (read-only: counts of users by status, roles by role and platform, the roles with their system flag, each role's grant count and a checksum of every grant, species by `active`, `tree_flag`, plant type and status, records by origin, annotations, contests, unrevoked API keys and audit entries, rows of the four `region_*` snapshot tables (by platform once they have one), the active users holding no role by id, and a checksum of the columns `records.csv` exports today) and saves the output to `before.txt`.
4. Applies the branch's migrations (its `apps/api/drizzle` at that commit) with the checkout's migrator.
5. Runs the checks again into `after.txt` and prints the diff. The only allowed differences are the new columns and their backfilled values, for example a `user_roles.role_platform` or `species.plant_type` section appearing. A changed count, `roles` line, `role_permissions` count or checksum, or `export.records` checksum stops the merge. A new section must hold exactly the backfill the plan specifies, and nothing else:
   - `species.plant_type`: one line, `tree/reviewed`, whose count equals the sum of the `species.active` lines. Any other type or status would hide those species from TreeRepro while every count and the checksum stay the same.
   - `user_roles.role_platform`: only `<role>/treerepro` lines, plus `admin/plantrepro` only if 15c chooses that, and per role the lines sum to that role's `user_roles.role` count.
   - `region_*.platform`: only `treerepro` lines, each equal to its table's `rows` count.
   Anything else stops the merge. On a branch that carries a migration the diff must also show the `drizzle.migrations` count growing and the new columns' sections; an empty diff there means the migration never applied, and is a failure too.

Then, by hand:

6. Post on the plan's issue that the restore worked and what the diff shows, as section names and allowed or not. Never post user ids, and never post counts small enough to point at people. If `users.active_without_role` lists anyone, ask the owner what to do for each user before 15c merges (spec §2). Wait for the owner's explicit go before merging.
7. The script has already dropped the Compose project and its volume and deleted the encrypted dump and the identity. Delete the output directory it printed, because `before.txt` and `after.txt` hold user ids.

**Pitfalls:** always call Compose with `-p treerepro-rehearsal`. A bare `docker compose down -v` falls back to `name: treerepro` and removes the dev stack's volume. A dry run on `main` only runs the checks' "column absent" branches. The others were exercised on an empty database with the columns added by hand when the checks were written. Run one rehearsal at a time: two runs share the project name, and either one's cleanup removes the other's database.

## An import that changes visibility does not invalidate the cached aggregates
**Symptom:** After `import:species-status` or `import:records` (with or without `--sync-dictionary`), a restricted viewer still reads a species, trait or level that the run deactivated or took out of the platform's scope in the dictionary counts, a trait's distribution, the coverage numbers or the dashboard's dataset counts.
**Cause:** Those aggregates are cached with stale-while-revalidate (RFC-10 R15) and are invalidated by the cache epoch, which the API's routes raise (RFC-33 R12). The CLI commands hold no Redis connection, so they raise nothing, and a stored entry is answered however old it is.
**Fix:** Raise the epoch by hand once the run has finished: `docker compose exec -T redis sh -c 'REDISCLI_AUTH="$(cat /run/secrets/redis_password)" redis-cli --no-auth-warning incr cache:epoch'`. A deploy has the same effect, since `scripts/deploy.sh` deletes these entries.

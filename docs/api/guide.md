openapi-sha256: cc90067af266b77f0feb6c2a323a8fe0df05f62008c04c096057e6ae9a1eda03

# TreeRepro API guide

## What this is

The external API is not a separate surface: it is the same `/api/*` routes the TreeRepro workspace itself calls, reached with a personal API key instead of a session cookie. Every validation, permission check and authorship rule applies exactly as it does in the browser. It exists so admins can pull the pending records, fix them locally with R or Python, and send the corrections back (RFC-82).

Only a user holding the `admin` system role can create or use a key (RFC-82 R2), so this guide is written for that audience.

- Most `/api/*` routes, including every one described below and `GET /api/docs/openapi.json`, take and answer JSON, wrapped in the same envelope the workspace uses (RFC-11 R2, R3): a success answers `{ "data": ... }` (a list also carries `"meta": { "nextCursor": ... }`); a failure answers `{ "error": { "code": "...", "message": "...", "details": [...] } }`, `details` present only for `VALIDATION_FAILED`. This does not hold for every route: `GET /api/health` and `GET /api/health/ready` answer a plain body with no envelope, `GET /api/export/dataset.zip` streams a ZIP file, and `GET /api/docs` itself answers Markdown.
- The full machine-readable reference — every route, its schemas and its guard — is generated from the running code at `GET /api/docs/openapi.json`. This guide is served at `GET /api/docs`. Both need a key (RFC-82 R20).
- Without a key at hand, **Settings › API keys** in the workspace lists every route a key reaches, with its summary and the permission it needs (RFC-82 R22).

## Two hosts

The same API answers on two hosts, one per platform (RFC-14): `https://treerepro.elisabarreto.com.br/api/...` acts on TreeRepro and `https://plantrepro.elisabarreto.com.br/api/...` on PlantRepro. Every route, rule and shape is the same on both. A key is not bound to either: send it to the host of the platform you mean, and the request — every operation of a `POST /api/batch` included — acts on that platform (RFC-14 R6). Any other host, an IP address included, answers 421 `UNKNOWN_HOST`. Until PlantRepro opens, its host answers 421 too.

Roles are held per platform (RFC-31 R16), and a request is checked against the permissions its owner holds on the platform of its host. The `admin` system role, the only one that can hold a key, is held on both platforms, so a key reaches the same routes on either host.

## Authentication and the key lifecycle

Create a key from the workspace, not from a script: **Settings › API keys**, which asks for your current password and a current TOTP code (TOTP must already be enabled on your account) before issuing it. The secret is shown once — copy it immediately, TreeRepro never stores or displays it again.

Send it on every request as:

```
Authorization: Bearer tr_live_<the rest of the key>
```

Never send a session cookie alongside it: a request carrying both a cookie and a Bearer header answers 401, and so does a Bearer header that fails to authenticate — for any reason, without saying why (RFC-82 R3, R4).

A key expires 90 days after creation. There is no renewal endpoint: create a new key before the old one expires and update your script's configuration.

A key is also revoked outright, before its 90 days are up, the moment any of these happens to its owner (RFC-82 R3):

- their password is reset or changed,
- TOTP is disabled (re-enrolling always disables the old factor first, which already revokes every key),
- they sign out everywhere,
- their account is suspended,
- an administrator revokes all of their sessions, or
- a role change takes the `admin` system role away from them.

A revoked key stays revoked forever — reactivating the account or granting the admin role back does not bring it back. Create a fresh key instead.

**A script must stop on 401, never retry.** A failing Bearer header is counted against the IP's own `global:ip` budget before it answers 401 (RFC-82 R3, RFC-24 R4), so a loop that keeps hammering a dead key can exhaust that budget and answer 429 instead — for every request from that address, not just yours. Treat 401 as fatal: log it and exit.

## What a key cannot do

A key reaches every permission-guarded route with its owner's full permissions, and the API-key-only routes (`POST /api/batch`, `GET /api/docs`, `GET /api/docs/openapi.json`), but nothing else (RFC-82 R6):

- Every self-service and account-management route — the profile, password, TOTP, sessions, key management itself, `GET /api/auth/me`, the help pages — answers 401 `AUTH_UNAUTHENTICATED` to a key. These need a session, so a key cannot even create another key.
- `users.invite`, `users.update`, `users.suspend`, `users.delete`, `roles.manage` and `sessions.revoke` answer 403 `PERMISSION_DENIED` to a key-authenticated request, even though the key's owner is an admin holding those permissions through a session. This also applies to an operation sent inside a batch: a batch cannot mint an account, change a role or sign anyone out either.

## Fixing pending records

An imported value that could not be harmonised automatically — an unrecognised level, several values in one cell, a non-numeric value where a number was expected — sits in the pending queue until a human maps it. Three routes cover the whole workflow, all needing `records.review` (which the `admin` role already holds):

**1. `GET /api/records/pending/traits`** — every trait that currently has pending values in your visibility scope, with how many.

Response:

```json
{
  "data": [
    {
      "trait": {
        "id": "3f1b2c3d-4e5f-4a6b-8c7d-1234567890ab",
        "key": "leaf_habit",
        "valueType": "categorical",
        "unit": null
      },
      "count": 42
    }
  ]
}
```

**2. `GET /api/records/pending?traitId=<id>`** — the distinct raw values pending for one trait, grouped and counted. Query parameters (`pendingGroupsQuerySchema`):

| Parameter | Required | Meaning |
|---|---|---|
| `traitId` | yes | The trait's id, from step 1. |
| `cursor` | no | The `meta.nextCursor` of a previous page. |
| `limit` | no | Page size, 1–200, default 50. |

Response:

```json
{
  "data": [
    {
      "valueText": "evergreen ",
      "harmonisation": "unknown_level",
      "count": 12,
      "sampleRecordId": "9c2e1a4b-6d3f-4c8a-9e1b-abcdef012345"
    },
    {
      "valueText": "12,5",
      "harmonisation": "not_numeric",
      "count": 3,
      "sampleRecordId": "a1b2c3d4-5e6f-4a7b-8c9d-0123456789ab"
    }
  ],
  "meta": { "nextCursor": null }
}
```

`harmonisation` is why the group needs a decision: `unknown_level` (a categorical trait, the text matches no active level), `multi_value` or `not_numeric` (a quantitative trait). A trait's levels — their `id` and `key` — are listed under `data.levels` of `GET /api/traits/:id`, which you will need to build the mapping below.

**3. `POST /api/records/pending/map`** — map one raw value to real levels (categorical) or a real number (quantitative), creating a record for every record that carried it (`mapPendingBodySchema`). Mapping an already-mapped value again creates nothing (RFC-82 R15).

Categorical example:

```json
{
  "traitId": "3f1b2c3d-4e5f-4a6b-8c7d-1234567890ab",
  "valueText": "evergreen ",
  "value": { "levelIds": ["b2c3d4e5-f6a7-4b8c-9d0e-1234567890cd"] }
}
```

Quantitative example, with a note explaining the fix:

```json
{
  "traitId": "5a6b7c8d-9e0f-4a1b-8c2d-3456789012ef",
  "valueText": "12,5",
  "value": { "numeric": 12.5 },
  "note": "Comma used as decimal separator in the source spreadsheet"
}
```

`value` is a categorical mapping (1–20 distinct level ids) or a quantitative one (`numeric` is one finite number — unlike a manual measurement, a mapped value is always a single point, never a range or a summary statistic). `note` is optional free text, 1–2000 characters.

Response, either way:

```json
{ "data": { "created": 12, "skipped": 0 } }
```

`created` is the number of records made; `skipped` counts records that already had an equivalent, current value.

## Reading records

A record of `GET /api/records` and `GET /api/records/:id` (RFC-63 R8) carries, beside its value:

- `quantitative: { single, min, max, mean, median, sd, se, n } | null` — each key present only when set; null for a categorical record. Each quantity has its own field and the platform never derives one from another: a mean is `mean`, a median `median`, never `single` (RFC-63 R15). `sd` and `se` are spreads (standard deviation, standard error), never values of the trait: do not average them with the others. `median` and `se` are filled only by the import; a manual record never has them.
- `unitStatus` — how the import handled the unit: `converted_or_already_target`, `unit_missing` (the unit was assumed), `needs_unit_check` (the conversion is not confirmed), `not_applicable` or `not_numeric` (the source's value was not a number); null when absent. Treat a `needs_unit_check` value with care: the trait summaries leave it out (RFC-63 R10).
- `unit` — the unit the record's numbers are in, as its source row gave it (it may equal `trait.unit`); null when the row gave none, which means the trait's standard unit. Read a value in `unit ?? trait.unit`: some traits (the colour scales) carry per-record units that cannot be converted into each other (RFC-63 R1).
- `outlierFlag` — why the owner's outlier audit flagged the value: `unit_factor` (it differs from the species' other values by almost exactly ×10, ×100, ×1000 or ×25.4, the mark of a unit slip), `trait_extreme` (it lies outside the trait's 0.1–99.9 percentile), `unit_factor;trait_extreme`, or `bounds_inverted` (the source's minimum exceeded its maximum, so both bounds were left out); null when the value was not flagged. A flag is a warning, not a verdict: the value stays in the dataset and in every summary. `GET /api/species?outliers=true` lists the species with at least one flagged record you can see (RFC-63 R1, RFC-60 R6).
- `alsoReportedBy` — the references of the other datasets that report the same evidence (the owner's `also_reported_by`); null when no other dataset does (RFC-63 R17).
- `dispersalPhase` — on a dispersal trait, `primary`, `secondary` or `unspecified` (the source does not say); null on every other trait (RFC-63 R17).

One piece of evidence is one record. When another dataset repeats evidence the table already holds (TRY's copy of LEDA, GIFT's copy of PalmTraits…), the copy stays in the database and in `records.csv` (`counts_as_evidence` false, `evidence_id` naming the row that counts) but no route lists, counts or summarises it (RFC-63 R17). `GET /api/records?speciesId=&traitId=` also takes `levelId` (one level's records) and `dispersalPhase` (one phase's); either without `speciesId` and `traitId` answers 400 `VALIDATION_FAILED` on that parameter (RFC-63 R9). It also takes `secondaryReferenceId`: a reference id, or `none` for the records that came straight from their study. `GET /api/records?referenceId=` also takes `traitId` (that trait's records within the reference) and `q` (2–100 characters, species whose canonical name contains it). `sort` is any of `code` (the record ID — `EB_`, `PR_` or `TR_` and a number — `EB_9` before `EB_10`), `species`, `trait`, `value`, `references`, `secondary`, `origin`, `harmonisation`, `counts` (validations, then contests) or `added`, the same in `GET /api/me/contributions?kind=records`.

`GET /api/records/groups?speciesId=&traitId=[&dispersalPhase=]` (`dataset.read`, paged) groups the same records by level × secondary reference, the way the species page shows a categorical trait (RFC-63 R18): `{ level, secondaryReference, nRecords, nReferences, validationCount, contestCount, contested, record }`, `record` being the group's record when it holds one and null otherwise. A record with no level (pending harmonisation) is a group of its own. A group's records are `GET /api/records` with its `levelId` and `secondaryReferenceId` (`none` when `secondaryReference` is null). A group also carries `recordCode` (its first record's code), `origin` and `harmonisation` (null when its records differ) and `createdAt` (its newest record's). Without `sort`, groups come leveled first, levels by distinct references, then most references first within a level; `sort=code|value|references|secondary|origin|harmonisation|counts|added` with `order=asc|desc` (default `asc`) orders them otherwise, and a cursor is tied to the sort and order it was minted under.

Two kinds of quantitative summary coexist. `GET /api/species/:id/traits` gives the owner's species summaries (RFC-77, computed live for the species, RFC-63 R10): `continuous: { median, summaryBasis, mean, meanBasis, sd, min, max, nRecords, nSources, outlierFlags, unit }` — the median of per-source medians (each source has one vote; a platform record's source is its reference, or the contributor for a personal observation), falling back to the midpoint of the median bounds (`range_midpoint`) or a single bound (`single_bound`), with the sample-size-weighted mean and sd beside it — and, for a categorical trait, `categorical: { mainStates, share, majority, states, nReferences }`, every level carrying `nReferences`, `nSources` and `shareOfReferences`. A categorical trait is counted in references, never in records: a reference (the dataset with its primary reference, else its secondary one; a platform record's own reference) counts once for each state it states. `outlierFlags` lists `unit_factor`, `trait_extreme` and `bounds_inverted`. The trait page keeps per-field means: each is a mean of one field (`single`, `mean`, `median`, `min`, `max`), `null` when no record holds it, over the records whose `unitStatus` is not `needs_unit_check`; `sd`, `se` and `n` never enter. Within a species, `mean`, `median`, `min` and `max` count each distinct (primary reference, secondary reference, value) once, so a study's summary repeated on each of its measurement records counts once; `single` counts every record. Each of these per-field summaries is grouped by effective unit — the record's `unit`, else `trait.unit` — and holds one entry per unit, so numbers in different units (the colour scales `rgb_0_255` and `proportion_0_1`, say) are never averaged together; a study's summary counts once per unit. `GET /api/traits/:id/species` gives each listed species' RFC-77 summary, `summary: { continuous }` (RFC-62 R8). `GET /api/traits/:id` gives `distribution.numeric: [{ unit, means, speciesCount }]` (RFC-62 R7), each mean taken per species first within its unit so every species weighs the same: a species with single values 1 and 3 and another with 10 give a `single` of 6, not 4.67; a species with records in two units counts in both. Entries come most records (or species) first, then by unit; a trait with no data in other units has a single entry, whose `unit` is `trait.unit`.

The detail (`GET /api/records/:id`) adds the import provenance, each null when absent: `sourceFolder`, `sourceFile`, `taxonomicStatus` (how the row's species name matched: exact match, resolved synonym, fuzzy match…), `gbifGenus` and `gbifFamily` (the genus and family the GBIF backbone accepts) and `taxonOrder` (the order the source reported), `summarySource` (`reported_by_study`, `derived_from_records` or `reported_and_derived`: whether the record's statistics were reported by its study or computed from the study's measurements) and `recordsBehindRow` (how many harmonised source records the imported row stands for; not a sample size, that is `quantitative.n`). The platform's own taxonomy stays the one of RFC-60.

A species' `family` on `GET /api/species/:id` carries its `order` (null when unknown); the list items of `GET /api/species` do not (RFC-60 R7).

Every species carries `treeFlag`, the evidence on which the owner's release counts it as a tree: `bgci_and_wcvp_tree`, `bgci_and_wcvp_mixed_form`, `bgci_wcvp_not_tree` (BGCI GlobalTreeSearch lists it, WCVP's lifeform says e.g. shrub), `bgci_no_wcvp_lifeform`, `wcvp_tree`, `wcvp_mixed_form` (WCVP's lifeform alone), `growth_form_unanimous` or `growth_form_majority` (neither covers it; the other sources' growth form decides), or null. `GET /api/species?treeFlag=wcvp_tree,bgci_and_wcvp_tree` keeps the species whose flag is any of the comma-separated ones (RFC-60 R1, R6). `GET /api/species/tree-flags` answers how many species you can see carry each flag, `{ data: [{ treeFlag, speciesCount }] }`, every flag listed; it takes the filters of `GET /api/species/count` except `treeFlag` and counts among the species they keep (RFC-60 R11). `GET /api/species/count` takes the filters of `GET /api/species` (not `sort`, `order`, `cursor` or `limit`) and answers `{ data: { count } }`, the number of species the list pages through (RFC-60 R12).

Every species also carries `plantType` (`tree` or `not_tree`) and `plantTypeStatus` (`proposed` until a holder of `records.review` reviews it, then `reviewed`) (RFC-60 R1). `GET /api/species?plantType=not_tree` keeps the species of that type, whatever their status, and `sort=plantType` orders by it; `GET /api/species/count` takes the same filter. `POST /api/species`, `POST /api/species/proposals` and `POST /api/species/proposals/:id/approve` take `plantType`: on TreeRepro it is always `tree`, so you may leave it out, and any other value answers 400 `VALIDATION_FAILED` with path `plantType`; on PlantRepro it is required. The species starts `reviewed` when the person creating it (or approving the proposal) holds `records.review`, else `proposed`. An approval without `plantType` keeps the type the proposal states (`plantType` on the proposal; null on a proposal made before the field existed). `POST /api/species/:id/plant-type { plantType }` (`records.review`) sets the type and marks it `reviewed` (RFC-65 R18, R19). `records.csv` in `GET /api/export/dataset.zip` carries `plant_type` and `plant_type_status` after `name_source` (RFC-66 R2).
Geography comes from WCVP's distribution (Kew's World Checklist of Vascular Plants), at its three levels: `GET /api/species?continent=8` (level-1 continent codes), `?region=84,40` (level-2 region codes) or `?area=BZN,NEP` (level-3 botanical country codes, any case), each a comma-separated list of up to 100 codes, keeps the species that occur in any chosen place. The most specific choice in each branch is the place: `continent=8&region=84` is Brazil, `continent=4&area=BZN` is Asia-Tropical and Brazil North. Only native occurrences count unless you add `introduced=true`. A species whose name has no WCVP match is never kept by these filters, and a malformed code answers 400 `VALIDATION_FAILED` with its path. `GET /api/species/regions` lists every botanical country, `{ data: [{ code, name, regionCode, region, continentCode, continent }] }`, ordered by continent and region (RFC-60 R6, R14; RFC-78).

**What each host shows** (RFC-33 R2). TreeRepro shows only reviewed trees (`plantType` `tree` and `plantTypeStatus` `reviewed`); PlantRepro shows every species. On TreeRepro a not-tree or proposed species, its records, contests and annotations are absent from every list, count, coverage figure, summary and export, its detail answers 404 `SPECIES_NOT_FOUND`, and so does every write that names it (records, annotations, level and contest actions, `PATCH /api/species/:id`, `POST /api/species/:id/names`, `POST /api/species/:id/plant-type`, `POST /api/plots/:id/species`). A record written on one host to a species both show appears on the other. On TreeRepro a name such a hidden species holds cannot be registered again: `POST /api/species`, `POST /api/species/:id/names`, `POST /api/species/proposals` and its approval answer 409 `SPECIES_NAME_TAKEN` without `details`, its message saying the species exists but is not classified as a tree there (RFC-60 R13). A species created or approved by someone without `records.review` starts `proposed`, so on TreeRepro it is hidden until reviewed.

**Plant-type review queue** (`records.review`, RFC-65 R20). `GET /api/curation/plant-types?cursor=&limit=` lists the species whose type is `proposed`, oldest first, on both hosts alike: `{ id, canonicalName, genus, family, plantType, createdBy, createdAt, note }`. `POST /api/species/:id/plant-type/confirm { plantType? }` confirms the stated type, or changes it when `plantType` is given, marks it `reviewed`, and answers `{ data: { id, plantType, plantTypeStatus } }`. On a proposed species both work on either host; on a reviewed species the confirmation follows the host's scope, as `POST /api/species/:id/plant-type` does.

## Batch

`POST /api/batch` runs several operations as one call — the natural way to map a whole page of pending groups at once. It needs a key: a cookie session, or no credential, answers 401 (RFC-82 R10).

Request body:

```json
{
  "ops": [
    { "ref": "row-1", "method": "POST", "path": "/api/records/pending/map", "body": { "...": "..." } },
    { "ref": "row-2", "method": "PATCH", "path": "/api/me", "body": { "name": "New name" } }
  ]
}
```

- 1 to 500 operations per batch; the whole request body is bounded at 1 MiB, like any other request.
- `ref` (optional, 1–200 characters) is yours to set and is echoed back unchanged — use it to line up each result with the operation that produced it.
- `method` is one of `GET`, `POST`, `PUT`, `PATCH`, `DELETE`; `path` is 1–2048 characters and must start with `/api/`.
- Operations run **in the order you sent them**, one at a time, and **each commits on its own**: a failing operation does not stop, undo or roll back any other.

Response:

```json
{
  "data": {
    "summary": { "ok": 1, "failed": 1 },
    "results": [
      { "ref": "row-1", "status": 200, "body": { "data": { "created": 1, "skipped": 0 } } },
      { "ref": "row-2", "status": 400, "body": { "error": { "code": "VALIDATION_FAILED", "message": "Account routes need a session" } } }
    ]
  }
}
```

One result per operation, in the same order as the request, `null` in place of `ref` where you did not send one. `status` and `body` are exactly what that route would have answered on its own, errors included; a response that is not JSON gives `body: null`; an operation whose answer could not be read at all gives `status: 500`, `INTERNAL_ERROR`, and the batch still continues. `ok` counts the 2xx results, `failed` everything else.

An operation is refused with `status: 400` and a `VALIDATION_FAILED` body, without ever running, when its `path`:

- does not start with `/api/`,
- has a malformed percent-escape (an invalid `%` sequence), so it cannot even be decoded,
- resolves (dot segments and percent-decoding applied, the same normalisation the operation would run at) to a pathname that no longer starts with `/api/`,
- is `/api/batch` itself, normalised, or anything under it (a batch cannot contain a batch),
- targets a self-service route (the same ones listed above), or
- is a `GET` carrying a `body`.

Every operation's `body` is fixed when you send the batch, so there is no way to feed the id one operation just created into a later operation of the same batch — you only learn what was created when the whole response comes back. If a later write needs an id an earlier one creates, send two batches and read the first one's `results` before building the second. Re-sending an entire batch is safe: mapping an already-mapped pending group creates nothing, and a catalog create that collides answers the same duplicate error a single call would (for example 409 `FAMILY_NAME_TAKEN`) (RFC-82 R15).

### A batch that takes too long

The batch answers only once its last operation has run. Requests reach the API through a proxy (Cloudflare) that gives up on an answer that has not started within about 100 seconds and replies **524** itself: an HTML page, not the JSON envelope. The API does not see that. It keeps running the remaining operations, and each one still commits; you only lose the list of results.

So:

- Keep batches of writes small: at most **100 operations**. The 500 cap is what the API accepts, not what a slow write can finish in time.
- Treat any answer that is not JSON (a 524, a 502, a gateway error page) as "unknown": some, all or none of the operations ran. Do not resend the same batch blindly. Re-read the state first (for pending groups, list them again: a group the lost batch mapped no longer appears, and mapping one of its leftovers again creates nothing, RFC-82 R15), then send only what is still left. A catalog create that then answers a duplicate error (for example 409 `FAMILY_NAME_TAKEN`) was done by the lost batch.

## Limits

Every key has its own budget, independent of everyone else's: 3000 units per 10 minutes (RFC-24 R3). A single request costs 1 unit; a batch of `n` operations costs `n` units, charged before any operation runs.

When a batch would not fit in what is left of the current window, it answers 429 `RATE_LIMITED` with a `Retry-After` header (seconds) and **runs nothing at all** — not even the operations that would individually have fit (RFC-82 R14). Honour `Retry-After`: wait that long, then resend the identical batch.

## Errors

Every error follows the same envelope: `{ "error": { "code", "message", "details"? } }`. A script should branch on the HTTP status first, then on `code` — never on `message`. The codes an external caller is most likely to meet:

| Code | HTTP status | Meaning |
|---|---|---|
| `AUTH_UNAUTHENTICATED` | 401 | No key, an unrecognised, expired or revoked key, or a cookie sent alongside one. Stop; do not retry. |
| `PERMISSION_DENIED` | 403 | The key's owner lacks the route's permission, or the route is off-limits to a key at all (identity, role and session management). |
| `VALIDATION_FAILED` | 400 | The request failed schema validation. `details` is an array of `{ path, message }`, one per failing field (`details[0].path`, for example). |
| `VALIDATION_INVALID_JSON` | 400 | The request body is not valid JSON. |
| `REQUEST_TOO_LARGE` | 413 | The request body exceeds 1 MiB. |
| `UNKNOWN_HOST` | 421 | The request was sent to a host that is neither platform's (see Two hosts). Fix the base URL. |
| `PLATFORM_ACCESS_DENIED` | 403 | Sign-in only: the account holds no role on the host's platform. A key never meets it. |
| `NOT_FOUND` | 404 | An unknown route, or an id-based lookup whose route has no more specific not-found code. |
| `RATE_LIMITED` | 429 | Too many requests for this key; see Limits above. |
| `INTERNAL_ERROR` | 500 | Unexpected failure on the server; safe to retry later, not immediately. |

A missing resource usually answers a code specific to it instead of the generic `NOT_FOUND` above — `SPECIES_NOT_FOUND`, `TRAIT_NOT_FOUND`, `RECORD_NOT_FOUND`, `MAP_NOT_FOUND`, and so on; check `packages/contracts/src/error-codes.ts` for the full list, or the HTTP status alone (every one of these is 404). Every other code is one of the domain-specific ones catalogued in RFC-12 (`docs/rfc/10-platform/12-error-codes.md`, mirrored by that same file) — for instance `FAMILY_NAME_TAKEN` (409) when a catalog create collides with an existing name.

## Examples

Both examples read the key from the environment (never hard-code it), list the pending traits, fetch one trait's pending groups, map them in batches of 100, print whatever failed, and treat 401 as fatal. An answer that is not JSON (a 524 from the proxy, see "A batch that takes too long") stops the script: running it again is the recovery, since it lists what is still pending before mapping. On 429 they sleep for `Retry-After` and resend the same batch — safe, because a 429 batch ran nothing (RFC-82 R14). Base URL: `https://treerepro.elisabarreto.com.br`.

### R (httr2)

```r
library(httr2)

base_url <- "https://treerepro.elisabarreto.com.br"
api_key <- Sys.getenv("TREEREPRO_API_KEY")
if (identical(api_key, "")) stop("Set TREEREPRO_API_KEY")

call_api <- function(method, path, query = NULL, body = NULL) {
  req <- request(paste0(base_url, path)) |>
    req_method(method) |>
    req_headers(Authorization = paste("Bearer", api_key)) |>
    req_error(is_error = function(resp) FALSE) # read every status ourselves
  if (!is.null(query)) req <- req_url_query(req, !!!query)
  if (!is.null(body)) req <- req_body_json(req, body)
  resp <- req_perform(req)
  if (resp_status(resp) == 401) stop("API key rejected (401) - stopping, never retrying")
  if (resp_status(resp) == 429) {
    retry_after <- as.numeric(resp_header(resp, "Retry-After"))
    message("Rate limited, sleeping ", retry_after, "s")
    Sys.sleep(retry_after)
    return(call_api(method, path, query, body)) # nothing ran (RFC-82 R14): safe to resend
  }
  if (!grepl("^application/json", resp_content_type(resp))) {
    # A 524 from the proxy: operations may have run. Re-running the script
    # re-reads what is still pending, so never resend blindly here.
    stop("No JSON answer (", resp_status(resp), ") - some operations may have run; run the script again")
  }
  resp_body_json(resp)
}

# 1. List pending traits, take the first categorical one (levelIds mapping
# below needs a categorical trait; a quantitative one maps to a plain number
# instead, see "Fixing pending records" above)
traits <- call_api("GET", "/api/records/pending/traits")$data
categorical <- Filter(function(t) t$trait$valueType == "categorical", traits)
if (length(categorical) == 0) {
  message("No pending categorical traits right now")
  quit(save = "no", status = 0)
}
trait_id <- categorical[[1]]$trait$id

# 2. Pick a real, active level to map every group to (a real script maps each
# valueText to the level it actually means; this picks one just to demonstrate the call)
levels <- call_api("GET", paste0("/api/traits/", trait_id))$data$levels
active_levels <- Filter(function(l) l$active, levels)
if (length(active_levels) == 0) stop("Trait has no active level to map to")
level_id <- active_levels[[1]]$id

# 3. Fetch every page of that trait's pending groups
groups <- list()
cursor <- NULL
repeat {
  query <- list(traitId = trait_id)
  if (!is.null(cursor)) query$cursor <- cursor
  page <- call_api("GET", "/api/records/pending", query = query)
  groups <- c(groups, page$data)
  cursor <- page$meta$nextCursor
  if (is.null(cursor)) break
}
if (length(groups) == 0) {
  message("No pending groups for this trait")
  quit(save = "no", status = 0)
}

# 4. Map every group to that level, 100 operations per batch
ops <- lapply(groups, function(g) {
  list(
    ref = g$sampleRecordId,
    method = "POST",
    path = "/api/records/pending/map",
    body = list(
      traitId = trait_id,
      valueText = g$valueText,
      value = list(levelIds = list(level_id))
    )
  )
})
for (chunk in split(ops, ceiling(seq_along(ops) / 100))) {
  result <- call_api("POST", "/api/batch", body = list(ops = unname(chunk)))

  # 5. Print every failed operation
  for (r in result$data$results) {
    if (r$status < 200 || r$status >= 300) {
      msg <- if (!is.null(r$body$error$message)) r$body$error$message else "<no body>"
      cat(sprintf("%s: %s %s\n", r$ref, r$status, msg))
    }
  }
}
```

### Python (requests)

```python
import os
import sys
import time

import requests

BASE_URL = "https://treerepro.elisabarreto.com.br"
API_KEY = os.environ["TREEREPRO_API_KEY"]
HEADERS = {"Authorization": f"Bearer {API_KEY}"}


def call(method, path, **kwargs):
    resp = requests.request(method, f"{BASE_URL}{path}", headers=HEADERS, **kwargs)
    if resp.status_code == 401:
        sys.exit("API key rejected (401) - stopping, never retrying")
    if resp.status_code == 429:
        retry_after = int(resp.headers.get("Retry-After", "1"))
        print(f"Rate limited, sleeping {retry_after}s", file=sys.stderr)
        time.sleep(retry_after)
        return call(method, path, **kwargs)  # nothing ran (RFC-82 R14): safe to resend
    if not resp.headers.get("Content-Type", "").startswith("application/json"):
        # A 524 from the proxy: operations may have run. Re-running the script
        # re-reads what is still pending, so never resend blindly here.
        sys.exit(f"No JSON answer ({resp.status_code}) - some operations may have run; run the script again")
    return resp


# 1. List pending traits, take the first categorical one (levelIds mapping
# below needs a categorical trait; a quantitative one maps to a plain number
# instead, see "Fixing pending records" above)
traits = call("GET", "/api/records/pending/traits").json()["data"]
categorical = [t for t in traits if t["trait"]["valueType"] == "categorical"]
if not categorical:
    sys.exit("No pending categorical traits right now")
trait_id = categorical[0]["trait"]["id"]

# 2. Pick a real, active level to map every group to (a real script maps each
# valueText to the level it actually means; this picks one just to demonstrate the call)
levels = call("GET", f"/api/traits/{trait_id}").json()["data"]["levels"]
active_levels = [level for level in levels if level["active"]]
if not active_levels:
    sys.exit("Trait has no active level to map to")
level_id = active_levels[0]["id"]

# 3. Fetch every page of that trait's pending groups
groups = []
cursor = None
while True:
    params = {"traitId": trait_id, **({"cursor": cursor} if cursor else {})}
    page = call("GET", "/api/records/pending", params=params).json()
    groups.extend(page["data"])
    cursor = page["meta"]["nextCursor"]
    if not cursor:
        break
if not groups:
    sys.exit("No pending groups for this trait")

# 4. Map every group to that level, 100 operations per batch
ops = [
    {
        "ref": g["sampleRecordId"],
        "method": "POST",
        "path": "/api/records/pending/map",
        "body": {
            "traitId": trait_id,
            "valueText": g["valueText"],
            "value": {"levelIds": [level_id]},
        },
    }
    for g in groups
]
for start in range(0, len(ops), 100):
    result = call("POST", "/api/batch", json={"ops": ops[start : start + 100]}).json()

    # 5. Print every failed operation
    for r in result["data"]["results"]:
        if not (200 <= r["status"] < 300):
            message = (r["body"] or {}).get("error", {}).get("message", "<no body>")
            print(f"{r['ref']}: {r['status']} {message}")
```

## Changelog

- 2026-11-30 — Release v1 update 2 (issue #462). Data: every record ID is renumbered from `EB_1` and every record, trait id and level id changes with the reload; read `GET /api/traits` again and do not keep record codes from before 2026-11-30. `sexual_system` is gone, replaced by `flower_sexual_system`, `whole_plant_sexual_system` and `whole_plant_sexual_system_simplified`; `fruit_color_contrast` is new; `flower_color`, `fruit_color`, `seed_color` and `diaspore_color` take basic colour classes (`black_dark_purple`, `red`, …); every trait description is rewritten. PlantRepro now holds every species (TreeRepro still the trees). Phylogenies (RFC-79): `GET /api/phylogenies` items gain `categoryKey`; a figure's `key` is now its file name — `coverage_<category>_family` (one per category, `categoryKey` set, listed first) or `shares_<trait>_family` (`traitId` set) — and the single `coverage` figure is gone; use that `key` with `GET /api/phylogenies/files/:key`. (openapi cc90067af266)
- 2026-11-25 — Freshness of cached summaries (RFC-10 R15, RFC-33 R12; issues #457, #458): `computedAt` on `GET /api/traits/:id`, `GET /api/coverage` without filters, `GET /api/coverage/top` and the dashboard's dataset counts may now be older than the 10 minutes (1 hour for the dataset counts) it used to be bounded by: past that window the stored summary is answered at once and recomputed in the background. A change of what you may see (a species, trait or level activated or deactivated, a plant type changed) is never served stale. `GET /api/maps` is cached for 10 minutes per snapshot, so a trait deactivated in that time may still be listed while its `values` already answer 404. No shape changes. (openapi c2c4acd445f7)
- 2026-11-15 — `GET /api/phylogenies/files/:key` takes a key with capitals, as trait keys may have (`fruit_color_RGB`); such a trait's figure is now listed by `GET /api/phylogenies` (RFC-79 R3; issue #441). (openapi c2c4acd445f7)
- 2026-11-14 — Phylogeny figures (RFC-79; issue #439): new `GET /api/phylogenies` answers `[{ key, traitId, version }]`, the figures of the platform of the host the request is sent to — `coverage` first (`traitId` null), then each visible trait by key; an empty list where the platform has none. `GET /api/phylogenies/files/:key?size=display|full` answers the figure's display copy (`image/jpeg`) or full PNG (`image/png`), with an `ETag` (`Cache-Control: private, no-cache`); 404 `PHYLOGENY_NOT_FOUND` for a key the list does not give you. Both need `dataset.read`. (openapi f33790d6de89)
- 2026-11-12 — Record codes per platform (RFC-63 R12; issue #425): a record created on PlantRepro — an entry, a contest or complement, a validator's record, a harmonisation, a `POST /api/batch` operation — is coded `PR_<n>`; on TreeRepro it stays `TR_<n>`, imported records `EB_<n>`. Both prefixes share one sequence, so a number is never used twice; existing codes never change. No shape changes. (openapi f0ca7a7311bc)
- 2026-11-12 — `continent`, `region` and `area` on `GET /api/species`, `/count` and `/tree-flags` take comma-separated lists (up to 100 distinct codes each); a species occurring in any chosen place is kept, the most specific choice in each branch being the place, so a continent and an area outside it no longer exclude each other (RFC-60 R6; issue #419). (openapi f0ca7a7311bc)
- 2026-11-12 — `GET /api/species`, `GET /api/species/count` and `GET /api/species/tree-flags` take `continent`, `region` and `area`, WCVP's level-1, level-2 and level-3 codes, and `introduced=true` to count introduced occurrences besides native ones. New `GET /api/species/regions` (`dataset.read`): every level-3 botanical country with its region and continent (RFC-60 R6, R12, R14; issue #77). (openapi b2e2bc46efe0)
- 2026-11-12 — Maps per platform (RFC-76 R1, R3, R5, RFC-78 R7–R12; issue #400): `GET /api/maps`, `GET /api/maps/values` and `GET /api/maps/trait-values` read the snapshot of the platform of the host they are sent to. On TreeRepro they answer as before; on PlantRepro the maps count every species, and completeness divides by every WCVP species of the region rather than its tree species. Until PlantRepro's first snapshot is built, `GET /api/maps` answers an empty list there. No shape changes. (openapi df4d5ac40e65)
- 2026-11-12 — Visibility per platform (RFC-33 R2, R5, R11, RFC-60 R13, RFC-65 R20; issue #399): TreeRepro shows only reviewed trees, PlantRepro every species, so on TreeRepro a not-tree or proposed species leaves every list, count and export, its detail and every write naming it (removing it from a plot included) answer 404 `SPECIES_NOT_FOUND`, and a name it holds is refused with 409 `SPECIES_NAME_TAKEN` without `details`; `GET /api/families` and `GET /api/genera` omit there, for every viewer, a family or genus whose species are all hidden (one with no species at all stays listed for an admin). Every species existing today is a reviewed tree, so TreeRepro answers as before. New `GET /api/curation/plant-types` and `POST /api/species/:id/plant-type/confirm` (`records.review`); `GET /api/me/dashboard` gains `curation.queues.plantTypes`. (openapi df4d5ac40e65)
- 2026-11-12 — Plant type (RFC-60 R1, RFC-65 R18, R19, RFC-66 R2; issue #398): species items of `GET /api/species`, `GET /api/species/:id` and `GET /api/traits/:id/species` gain `plantType` and `plantTypeStatus`, every existing species being `tree` / `reviewed`; `GET /api/species` and `GET /api/species/count` take `plantType`, and `GET /api/species` takes `sort=plantType`; `POST /api/species`, `POST /api/species/proposals` and `POST /api/species/proposals/:id/approve` take an optional `plantType` (on TreeRepro only `tree`, so a request that leaves it out works as before; required on PlantRepro), and a proposal gains `plantType`; new `POST /api/species/:id/plant-type` (`records.review`); `records.csv` gains `plant_type` and `plant_type_status` after `name_source`, every other column unchanged. (openapi cb8fb7e6cd06)
- 2026-11-12 — Roles per platform (RFC-31 R16, RFC-32 R1; issue #397): a role is held on TreeRepro or PlantRepro, and permissions are those held on the platform of the host the request is sent to. `admin` is held on both, so a key keeps working on both hosts. In `GET /api/admin/users*` every entry of a user's `roles` gains `platform`, and `admin` appears once per platform. `GET /api/admin/users` takes `platform=` (the users holding a role there). `POST /api/admin/users` takes an optional `platform`; it defaults to the request's, and the invitation links to that platform. `PATCH /api/admin/users/:id` takes an optional `platform`, the platform whose roles `roles` replaces, also defaulting to the request's; these three stay unreachable with a key. Signing in on a platform where the account holds no role answers 403 `PLATFORM_ACCESS_DENIED`, a new error code. (openapi 1a1453757998)
- 2026-11-12 — PlantRepro branding (RFC-13 R14, RFC-82 R17; issue #401): the generated reference (`GET /api/docs/openapi.json`) is titled `TreeRepro / PlantRepro API`, one document for both hosts. On the PlantRepro host, `POST /api/auth/totp/setup` answers an `otpauthUri` whose issuer is `PlantRepro` (RFC-23 R1), and the invitation and password-reset e-mails name PlantRepro. No route or shape changes. (openapi 0c95d8fb4e4b)
- 2026-11-12 — Two hosts (RFC-14; issue #396): the API also answers on the PlantRepro host, acting on PlantRepro, with the same routes and shapes; a key works on both. A request to any other host answers 421 `UNKNOWN_HOST`, a new error code. No route changes. (openapi 6961dc167d88)
- 2026-11-12 — `POST /api/records`: a categorical level that matches existing records is created as your record too, besides validating them. Your own matching record is reported in `duplicates`, and nothing is created, only when it has the same first source (primary reference); under another source the level is created. An identical claim held by a record the same level validated is named once, in `validated`. A contest's levels that already have records are created as contest records too (RFC-70 R3, RFC-63 R14; issue #411). (openapi 99bb9bd5e45e)
- 2026-11-06 — A validation (`POST /api/records/:id/annotations` with `confirm`, `POST /api/species/:id/traits/:traitId/levels/:levelId/validate`) also adds the validator's record. It has the same level, or the same quantitative fields, under the supporting reference, or the validator's personal observation without one. It is a complement responding to the validated record, at most once per validator × value × reference, and counts in references, sources and summaries. Response shapes are unchanged (RFC-65 R17; issue #388). (openapi 99bb9bd5e45e)
- 2026-11-06 — A source of `POST /api/records` and the `referenceSource` of a validation (`POST /api/records/:id/annotations`, `POST /api/species/:id/traits/:traitId/levels/:levelId/validate`) may be a website, `{ url, citation }`: an absolute http or https URL (at most 500 characters) and its citation. It resolves to the reference keyed `url:<normalised URL>`, created on first use and never fetched (RFC-61 R11; issue #386). (openapi 99bb9bd5e45e)
- 2026-11-05 — `GET /api/species/:id`: `plots` lists only the plots you are assigned to, also when you hold `plots.manage` (it used to list every plot holding the species) (RFC-60 R7, RFC-67 R8; issue #384). (openapi 7768bb91340d)
- 2026-11-05 — `GET /api/species?q=`: when no canonical name equals `q`, the substring match ignores case, accents, spaces, hyphens and other punctuation (`pau brasil` finds *Pau-brasil*, `ipe` finds *Ipê*), and so does `matchedName`. A common name in `names` may have `language: null` (RFC-60 R1, R6; issue #382). (openapi 7768bb91340d)
- 2026-11-05 — `GET /api/species/tree-flags` takes the search's filters (those of `GET /api/species/count`, `treeFlag` excepted, which it refuses) and counts each flag among the species they keep; without a filter it answers as before (RFC-60 R11; issue #380). (openapi 7768bb91340d)
- 2026-11-05 — New `GET /api/species/count` (`dataset.read`): the filters of `GET /api/species`, without its paging or order, answering `{ data: { count } }` (RFC-60 R12; issue #378). (openapi d59ab1f28739)
- 2026-11-05 — New `GET /api/species/tree-flags` (`dataset.read`): `{ data: [{ treeFlag, speciesCount }] }`, the number of species visible to you per tree flag, every flag listed in a fixed order (RFC-60 R11; issue #376). (openapi f38ca35914eb)
- 2026-11-05 — `GET /api/species` takes `sort=treeBasis`: by the meaning of the tree flag ("BGCI + WCVP says “tree”", "Fallback, every source says tree", …), a species with none first ascending, in `order` (RFC-60 R1, R6; issue #372). (openapi 5cdf29375498)
- 2026-11-05 — Tree basis (RFC-60 R1, R6; issue #372): species items of `GET /api/species`, `GET /api/species/:id` and `GET /api/traits/:id/species` gain `treeFlag`, and `GET /api/species` takes `treeFlag`, a comma-separated list of flags, keeping the species whose flag is any of them. The import requires the release's `tree_flag` column (RFC-64 R2). (openapi adeb0bea2b44)
- 2026-11-04 — The owner's release v1 of 2026-11-04 renames the trait `maturation_size` to `maturation_diameter` (trunk diameter at reproductive maturity, in m) and adds tree species; the dataset is reloaded with it, so every record and its `ID`, and the trait and level ids, change: read `GET /api/traits` again rather than keeping ids (RFC-62 R9, RFC-64 R12; issue #368). No route or shape changes. (openapi 3a3543ee9c13)
- 2026-10-28 — A trait's maps in one request (RFC-76 R9; issue #361): new `GET /api/maps/trait-values?traitId=` answers `{ maps: [{ kind, levelId, regions, legend }], computedAt }`, every map `GET /api/maps` lists for that trait, in its order, each as `GET /api/maps/values` would answer it; 404 `MAP_NOT_FOUND` when the trait has none. `GET /api/maps/values` is unchanged. (openapi 3a3543ee9c13)

- 2026-10-28 — Every records column sorts (RFC-63 R9, R18; issue #351): `GET /api/records` and `GET /api/me/contributions?kind=records` take `sort=code|species|trait|secondary|harmonisation|counts` beside `value|references|origin|added`; `GET /api/records?referenceId=` takes `traitId` and `q`; `GET /api/records/groups` takes `sort` and `order`, its cursor now names them (one minted before answers 400 `VALIDATION_FAILED` on `cursor`), and a group gains `recordCode`, `origin`, `harmonisation` and `createdAt`. A reference's records list answers in under a second for its first page, filtered or not; sorting all of a very large reference (a compiled dataset's 100,000+ records) by another column takes a few seconds. (openapi 5f79444c619a)

- 2026-10-28 — Records grouped by secondary article (RFC-63 R18; issue #349): new `GET /api/records/groups?speciesId=&traitId=[&dispersalPhase=]`, one group per level × secondary reference; `GET /api/records` takes `secondaryReferenceId` (an id, or `none`) with `speciesId` and `traitId` (RFC-63 R9). (openapi 09eee4321331)

- 2026-10-27 — Evidence counted once (RFC-63 R17, RFC-77 R6; issue #345). A copy of evidence another dataset already gives is no longer listed, counted or summarised; `records.csv` keeps it and gains `counts_as_evidence`, `evidence_id`, `also_reported_by` and `dispersal_phase` after `outlier_flag` — read it by header name, not by position (RFC-66 R2). Records carry `alsoReportedBy` and `dispersalPhase` (RFC-63 R8). `GET /api/records` takes `levelId` and `dispersalPhase` with `speciesId` and `traitId` (RFC-63 R9). In `GET /api/species/:id/traits`, a level's `count` and `shareOfRecords` become `nReferences` and `shareOfReferences`, `categorical.nRecords` becomes `nReferences`, levels come most references first, and `continuous.outlierFlags` may hold `bounds_inverted` (RFC-63 R10). The import requires the owner's four evidence columns (RFC-64 R2). (openapi 1708f168661a)

- 2026-10-26 — Sorted contributions and genera (RFC-11 R10; issue #323): `GET /api/me/contributions` and `GET /api/admin/users/:id/contributions` take `sort` and `order` — `kind=records` sorts as `GET /api/records` (`added|value|references|origin`, default newest first), `kind=annotations` by date only (`sort` absent or `added`; any other answers 400 on `sort`), its cursor now `[added:order, id]` (one minted before this change, or under the other order, answers 400 `VALIDATION_FAILED` on `cursor`); the genera cursor changes the same way; `GET /api/genera` takes `sort=name|family` and `order`. (openapi 6fb8675791ec)
- 2026-10-23 — Sorted admin lists (RFC-11 R10; issue #322): `GET /api/admin/users` takes `sort=created|name|status` and `order` (default: newest first; `name` is decrypted and sorted in the process); `GET /api/plots` takes `sort=code|name|country|biome|species` and `order` (default: by code); `GET /api/plots/:id/species` takes `sort=name|family` and `order`; `GET /api/plots/:id/users` takes `sort=name|status` and `order` (its cursor is no longer a bare user id); `GET /api/admin/audit` takes `sort=at|action` and `order` (default: newest first). Each of these cursors is `[sort:order, key, id]`: one minted before this change, or under another sort or order, answers 400 `VALIDATION_FAILED` on `cursor`. (openapi cd6597bce518)
- 2026-10-23 — Sorted curation lists (RFC-11 R10; issue #321): `GET /api/records/pending` takes `sort=count|value|kind` and `order` (default: most records first, then value); `GET /api/records/disputed` takes `sort=date|species|trait` and `order` (default: newest first); `GET /api/species/proposals` and `GET /api/me/proposals` take `sort=proposed|name|status` and `order` (default: newest first). (openapi 3394396069e6)
- 2026-10-23 — Sorted lists (RFC-11 R10; epic #318, issue #320): `GET /api/species` takes `sort=family|genus|traits|records` (beside `name` and `completeness`; `records` needs `traitId`) and `order=asc|desc`; `GET /api/references` takes `sort=usage|reference|primary|secondary|year` and `order` (default: most used first); `GET /api/imports` takes `sort=started|file|kind|status|total|inserted|duplicate|alreadyImported|rejected|pending` and `order` (default: newest first); `GET /api/imports/:id/rejects` takes `sort=row|reason` and `order`. A cursor carries the sort and order it was minted under and is refused under another. (openapi 24b6766cee4d)
- 2026-10-23 — `GET /api/traits/:id/species` (RFC-62 R8; issue #316): for a quantitative trait, `summary` is `{ continuous: { median, summaryBasis, mean, meanBasis, sd, min, max, nRecords, nSources, outlierFlags, unit } }` — the RFC-77 species summary, the same object as `continuous` in `GET /api/species/:id/traits` — instead of `{ numeric: [{ unit, means }] }`. New `sort=name|family|records` and `order=asc|desc`; a cursor is tied to the sort and order it was minted under. (openapi b49939b168de)
- 2026-10-23 — `GET /api/traits/:id/species` accepts `levelId` (with `mode=with` on a categorical trait): only the species with a harmonised, live record of that level, the records `distribution.levels` counts; a level of another trait or invisible to the viewer, `mode=missing` or a quantitative trait answers 400 `VALIDATION_FAILED` on `levelId` (RFC-62 R8; issue #309). (openapi fe22dcd06e53)
- 2026-10-23 — Trait maps are computed by the platform from the weekly region snapshot (RFC-76, RFC-78; issue #293): `GET /api/maps` answers `[{ traitId, kind, levelId, regions, computedAt }]` (no `file`, no `dataVersion`), kinds gain `median` and `cv`, and `GET /api/maps/values?traitId=&kind=&levelId=` answers one map's `regions: [{ code, name, value, nSpecies, fill }]` (TDWG level-3 codes, `value` null below 3 species) and `legend: { stops, limits, log, percent, label, unit }`. `GET /api/maps/files/:name` is gone. (openapi f3ddf9dbb4e3)
- 2026-10-23 — `GET /api/species/:id/traits` answers the owner's species summaries (RFC-77, live) instead of per-field means: `numeric` is gone; a quantitative trait carries `continuous: { median, summaryBasis, mean, meanBasis, sd, min, max, nRecords, nSources, outlierFlags, unit }`, a categorical one `categorical: { mainStates, share, majority, states, nRecords }`, and every level gains `nSources` and `shareOfRecords` (RFC-63 R10; issue #290). (openapi 4c584d112a14)
- 2026-10-23 — `outlierFlag` (and `outlier_flag` in `records.csv`) may be `bounds_inverted`: the source's minimum exceeded its maximum, and the owner's pipeline left both bounds out (RFC-63 R1, RFC-64 R7; issue #303). (openapi ca93dfc17f50)
- 2026-10-22 — The owner's updated v1 dictionary drops seven traits that release v1 holds no record for: `dispersal_mode_raw`, `disperser_group`, `pollination_raw`, `seed_size`, `flower_color_brightness`, `flower_color_hue` and `flower_color_saturation`; the reload removes them (RFC-62 R9). No route or shape changes. (openapi 485208efd99f)
- 2026-10-22 — Every imported row is a record of its own (RFC-63 R3; issue #299): two rows of the owner's file stating the same value from the same reference are two observations, so expect more records per species and trait after the reload, and `rowsDuplicate` near zero on import batches. `POST /api/records/pending/map` no longer skips a pending record whose harmonised claim already exists as an imported record (RFC-65 R9). No route or shape changes. (openapi 485208efd99f)
- 2026-10-22 — Release v1 vocabularies (RFC-63 R1, RFC-64 R7; issue #288): `outlierFlag` is `unit_factor`, `trait_extreme`, `unit_factor;trait_extreme` or null — `species_disagreement` and `both` are gone once the dataset is reloaded — and `unitStatus` gains `not_numeric`; the same values appear in `outlier_flag` and `unit_status` of `records.csv`. Import batches (`GET /api/imports`) gain `rowsFiltered`, the rows `--trees-only` left out (RFC-64 R11). The dataset now holds tree species only (phase 1 of epic #286). (openapi 485208efd99f)
- 2026-10-22 — The trait dictionary is the owner's release v1 once the dataset is reloaded (RFC-62 R2, R9; issue #287): nine trait keys are gone, most renamed (`diaspore_dry_weight` → `diaspore_dry_mass`, `diaspore_thickness_heigth` → `diaspore_thickness_height`, `fruit_color_RBG` → `fruit_color_RGB`, `dispersal_broad_mode` → `dispersal_mode`, `lifespan` → `annual_perennial`, …), twelve are new, `flowering_start`, `flowering_end`, `fruiting_start` and `fruiting_end` become categorical (month names), and seventeen traits change levels. Trait and level ids change with the reload: read `GET /api/traits` again rather than keeping ids. No route or shape changes. (openapi 045ef57ee1ab)
- 2026-10-19 — Records carry `outlierFlag` (`species_disagreement`, `trait_extreme`, `both` or null), the owner's outlier-audit reason (RFC-63 R1, R8); `GET /api/species` takes `outliers=true`, which keeps the species with a visible flagged record (RFC-60 R6); `records.csv` of `GET /api/export/dataset.zip` gains `outlier_flag` after `records_behind_row` (RFC-66 R2) — read it by header name, not by position. The import reads the 36-column layout, `outlier_flag` last (RFC-64 R2; issue #281). (openapi 045ef57ee1ab)
- 2026-10-06 — Numeric summaries are one entry per unit, never averaged across units: `GET /api/species/:id/traits` answers `numeric: [{ unit, means, count }]` instead of `{ means, count }`, `GET /api/traits/:id` `distribution.numeric: [{ unit, means, speciesCount }]` instead of `{ means, speciesCount }`, and `GET /api/traits/:id/species` `summary.numeric: [{ unit, means }]` instead of `{ means }`; `unit` is the records' own unit, else the trait's, and entries come most records (or species) first, then by unit (RFC-63 R10, RFC-62 R7, R8; issue #258). (openapi f2d0f146cb3e)
- 2026-10-06 — Records carry `unit`, the record's own unit as imported (null when the source gave none, meaning the trait's); the record detail gains `summarySource` and `recordsBehindRow` (RFC-63 R1, R8). In `records.csv` of `GET /api/export/dataset.zip`, `unit` is the record's unit, falling back to the trait's, and `summary_source`, `records_behind_row` follow `taxon_order` (RFC-66 R2) — read it by header name, not by position. The import reads the owner's 35-column layout, where `mean` and `median` have their own columns (RFC-64 R2; issue #256). (openapi 388204365167)
- 2026-10-06 — A study summary repeated on several records counts once: in `GET /api/species/:id/traits`, `GET /api/traits/:id` and `GET /api/traits/:id/species`, a species' `means.mean`, `means.median`, `means.min` and `means.max` average the distinct (primary reference, secondary reference, value) of their field; `means.single` and every count are unchanged, and so is the response shape (RFC-63 R10, RFC-62 R7, R8, issue #257). (openapi 3fcd29503338)
- 2026-10-05 — `GET /api/species/:id/traits` takes `missingOnly=true` and answers only the traits with no visible record for the species (empty summaries, categories without one left out); the previous `includeMissing`, which added them to the traits with records, is gone and now answers 400 (RFC-70 R7, issue #248). (openapi 3fcd29503338)
- 2026-09-29 — Every quantitative summary is a mean per field (`means: { single, mean, median, min, max }`), never pooled: `GET /api/traits/:id` answers `distribution.numeric: { means, speciesCount }`, averaged per species first, instead of `{ min, median, max, speciesCount }`; `GET /api/traits/:id/species` answers `summary.numeric: { means }` instead of `{ min, max }`; `GET /api/species/:id/traits` answers `numeric: { means, count }` instead of `{ min, max, mean, count }` (issue #234). (openapi b251c2842ec6)
- 2026-09-29 — One field per quantity (RFC-63 R15): records lose `statistic` and gain `quantitative.median` — a mean or a median is no longer a labelled `single`; the record detail loses `foldedRecordCodes` and gains `gbifGenus`, `gbifFamily` and `taxonOrder`; the `value` sort, the species' trait summaries and the trait page count the median. `records.csv` in `GET /api/export/dataset.zip` changes columns (RFC-66 R2): the value columns reorder to `value_single, value_mean, value_median, value_min, value_max, value_sd, value_se, value_n` (`value_median` is new), `statistic` and `folded_record_codes` are gone, and `gbif_genus`, `gbif_family`, `taxon_order` follow `taxonomic_status` — read it by header name, not by position (issue #232). (openapi c7d4f8ea30f0)
- 2026-09-29 — `POST /api/records`: a quantitative value is never matched to an existing record. It creates a record unless the claim key already holds it — the same value, `rawValue`, first source (the primary reference) and `secondaryReferenceId`; further sources do not count (reported in `duplicates`), and a quantitative contest always creates the record it contests with; `validated` is filled only by categorical levels. Confirm a quantitative record with a `confirm` annotation (issue #233). (openapi 18ecf9f3175b)
- 2026-09-27 — The trait page's median is null when no record of the trait holds a central value (issue #225). (openapi 18ecf9f3175b)
- 2026-09-27 — Records carry `statistic`, `unitStatus`, `quantitative.se` and their import provenance; a species' family carries its `order`. `records.csv` in `GET /api/export/dataset.zip` changes columns (RFC-66 R2): `order` before `family`, `value_se` after `value_sd`, `statistic` and `unit_status` after `value_n`, and `source_folder`, `source_file`, `taxonomic_status`, `folded_record_codes` before `created_at` — a script reading it by position must read it by header name instead (issue #223). (openapi 69a604fefeb1)
- 2026-09-27 — `import_rejects.reason` gains `invalid_measurement` (a compiled-dataset row with a malformed statistic, spread or unit status; issue #223). (openapi 21e694d59a67)
- 2026-09-26 — `GET /api/me/api-keys/endpoints` (session only, admin system role): the routes a key reaches, shown in Settings › API keys (issue #221). (openapi d52998a814de)
- 2026-09-26 — "A batch that takes too long": a batch outliving the proxy timeout answers 524 while its operations keep committing; batches of writes stay at 100 operations, and a script re-reads the state instead of resending. The examples map in batches of 100 and stop on an answer that is not JSON (issue #219). (openapi 03bc32d24279)
- 2026-09-26 — First version: API keys (14a), batch (14b), this guide and the generated reference (14c). (openapi 03bc32d24279)

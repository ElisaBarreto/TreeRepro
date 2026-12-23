# GitHub security automation

What runs, where it is configured, and what only a repository admin can change.

## Where each control lives

| Control | File / place | Trigger |
|---|---|---|
| Lint, typecheck, RFC links, build, tests, `pnpm audit` | `.github/workflows/ci.yml` (`Verify`) | PR, push main, weekly |
| Image build + Trivy vulnerability scan (api, web) | `.github/workflows/ci.yml` (`Images`) | PR, push main, weekly |
| End-to-end suite against the production images (`scripts/e2e.sh`) | `.github/workflows/ci.yml` (`E2E`) | PR, push main, weekly |
| CodeQL (`javascript-typescript`, `actions`) | `.github/workflows/codeql.yml` | PR, push main, weekly |
| Dependency review (new vulnerable deps in a PR) | `.github/workflows/security.yml` (`Dependency review`) | PR |
| Gitleaks (secrets in git history) | `.github/workflows/security.yml` (`Gitleaks`) | PR, push main, weekly |
| zizmor (workflow security lint) | `.github/workflows/security.yml` (`Zizmor`) | PR, push main, weekly |
| Trivy config (Dockerfile / Compose misconfiguration) | `.github/workflows/security.yml` (`Trivy config`) | PR, push main, weekly |
| OpenSSF Scorecard | `.github/workflows/scorecard.yml` | push main, weekly |
| Dependabot version updates (npm, actions, docker, compose) | `.github/dependabot.yml` | weekly, 7-day cooldown |
| Dependabot auto-merge (minor/patch, after every required check) | `.github/workflows/dependabot-auto-merge.yml` | Dependabot PR |
| pnpm release-age guard | `pnpm-workspace.yaml` (`minimumReleaseAge`) | every `pnpm install` |
| Vulnerability reporting policy | `SECURITY.md` | — |

All actions are pinned to a commit SHA with the version in a trailing comment. Dependabot updates the SHA and the comment together.

## Ruleset on `main` (admin only)

Source of truth: `infra/github/ruleset-main.json`, applied by `scripts/github-admin.sh` (creates or updates the ruleset named `main`); `./scripts/github-admin.sh --check` compares the live ruleset with the file and reports `matches` or `DRIFT: …` (edits made in the GitHub UI show up here; re-run the script to restore the file's state). `integration_id` 15368 is the GitHub Actions app, so only Actions can satisfy a required check. Rules:

- Pull request required; no direct pushes, no force-push, no branch deletion.
- Required status checks (the branch need not be up to date with `main`, see "Branches need not be up to date to merge" below): `Verify`, `Images`, `E2E`, `CodeQL (javascript-typescript)`, `CodeQL (actions)`, `Dependency review`, `Gitleaks`, `Zizmor`, `Trivy config`.
- Code scanning merge protection: CodeQL and zizmor alerts of severity high or higher (and any "error" level alert) block the merge. Trivy is not in this rule: its jobs already fail on HIGH/CRITICAL, and the `web` image carries unfixable-by-us findings inside the caddy binary.
- No review count required — CodeRabbit reviews every PR; a second human is not mandatory.

## Settings only an admin can change

The repository belongs to a personal account, so collaborators cannot be admins: only the owner can change these. `scripts/github-admin.sh`, run by the owner after `gh auth login`, applies everything below and the ruleset, idempotently; `--check` prints the live state without changing anything. Expected on:

- Dependency graph — without it `Dependency review` fails with "Dependency review is not supported on this repository".
- Dependabot alerts and Dependabot security updates (grouped).
- Secret scanning with push protection.
- Private vulnerability reporting.
- Automatically delete head branches after merge (Settings → General).
- Allow auto-merge (Settings → General) — without it `Dependabot auto-merge` fails with `Pull request auto merge is not allowed for this repository` and Dependabot PRs wait for a manual merge. After the first auto-merged PR, confirm the `push` workflows (CI, CodeQL, Gitleaks, Scorecard) ran on `main` for the merge commit: GitHub performs the merge outside the workflow, so they should; if they did not, the workflow needs a GitHub App token instead of `GITHUB_TOKEN`.

CodeQL uses the **advanced setup** (the workflow file). Do not turn on "default setup": GitHub refuses SARIF from the workflow while default setup is active.

## Scorecard findings that code cannot fix
**Symptom:** Code scanning lists Scorecard alerts with "no file associated": `Maintained`, `Code-Review`, `Branch-Protection`, `CII-Best-Practices`.
**Cause:** These checks grade repository activity and settings, not files:
- `Maintained` scores 0 for any repository younger than 90 days, whatever its activity. It resolves itself after 2026-12-11 (repository created 2026-09-12) as long as `main` keeps receiving commits.
- `Code-Review` counts approved pull request reviews from a human other than the author on recent commits. CodeRabbit comments do not count. It scores only when the owner and the maintainer approve each other's PRs.
- `Branch-Protection` wants `required_approving_review_count` ≥ 1, `dismiss_stale_reviews_on_push`, `require_code_owner_review` (needs a `CODEOWNERS` file) and `require_last_push_approval` in the `main` ruleset (`infra/github/ruleset-main.json`, applied by the owner). The ruleset keeps all four off on purpose: a required human approval blocks every PR until the second person is available. Turning them on is the owner's call.
- `CII-Best-Practices` looks for an OpenSSF Best Practices badge (https://www.bestpractices.dev). Registering the project there (any collaborator with push access can) scores 2 while "in progress", 5 once "passing".
**Fix:** `Branch-Protection` is the only one with a file behind it: set the four options in `infra/github/ruleset-main.json`, add `.github/CODEOWNERS`, and have the owner run `scripts/github-admin.sh`; `Code-Review` then follows once PRs are approved by the other person. `Maintained` needs time and `CII-Best-Practices` needs the registration. For a finding the project chooses not to act on, dismiss the alert as "won't fix" with that reason; a dismissed Scorecard alert stays dismissed on later runs. Decision of 2026-09-13: `Branch-Protection`, `Code-Review` and `CII-Best-Practices` dismissed; `Maintained` left open to close on its own. `Pinned-Dependencies` and `Fuzzing` are code-level and are satisfied (`infra/docker/install-pnpm.sh` pins pnpm by hash, `fast-check` property tests in `apps/api`).

## Required check never reports
**Symptom:** A PR stays blocked on a required check that shows as "Expected — waiting for status".
**Cause:** The check's job name changed, or the job has an `if:` that skipped it on this PR. Ruleset entries match check names literally.
**Fix:** Keep every required job unconditional on `pull_request` (except `Dependency review`, which only exists on PRs) and update the ruleset in the same PR whenever a job `name:` changes.

## Branches need not be up to date to merge
**Symptom:** Two PRs, each green on its own, are merged one after the other and the CI run on the push to `main` fails; `Deploy` does not run.
**Cause:** Decision of 2026-10-26: the `main` ruleset sets `strict_required_status_checks_policy: false`. With it `true`, every PR had to be rebased on `main` and re-run the full CI (10–15 min) right before merging, so N green PRs took N sequential CI runs. GitHub's merge queue, which removes that wait without the risk, is offered only on organization-owned repositories, and this one belongs to a personal account. Accepted cost: a PR's checks prove it against the `main` its CI ran on, not the `main` it merges into, so two changes that never conflict textually (a signature and a call site in another file, two migrations with the same number) can break `main` together. Production is not exposed: `Deploy` needs `Verify`, `Images` and `E2E` from the push-to-main run of the same commit, so it stays on the last good SHA. Scorecard `Branch-Protection` loses its "up-to-date branches" credit (4/10 before the change).
**Fix:** Open a fix PR straight away: until `main` is green again no merge deploys and new branches start from a broken base. Rebasing on `main` before pushing is still the practice; the ruleset just no longer enforces it. Turning the policy back on is a one-line change in `infra/github/ruleset-main.json` applied by the owner with `scripts/github-admin.sh`; adopt the merge queue instead if the repository moves to an organization.

## Trivy fails on a base-image CVE
**Symptom:** `Images` fails on a HIGH/CRITICAL finding in an OS package of `treerepro-api` or `treerepro-web`.
**Cause:** Trivy runs with `ignore-unfixed: true`, so a fix exists in Alpine. Both runtime stages run `apk upgrade --no-cache` at build time, so this means the fix landed in an Alpine release the pinned base image does not track yet.
**Fix:** Merge the Dependabot docker PR that bumps the digest, or bump `FROM` in `infra/docker/*.Dockerfile` by hand. For a true false positive add a `vulnerabilities:` entry to `.trivyignore.yaml` with the CVE id, a statement and an expiry.

## CVEs inside the caddy binary are not gated
**Symptom:** `trivy image treerepro-web` locally lists HIGH findings in `usr/bin/caddy` (Go stdlib, x/net, grpc) but `Images` is green.
**Cause:** The `web` scan uses `vuln-type: os`. Go-binary findings need a new upstream caddy build; even the newest `caddy:alpine` tag carries several until its next release.
**Fix:** Nothing locally. Merge the Dependabot docker PR when a new caddy tag appears; check the binary's state with `trivy image --pkg-types library treerepro-web`.

## Dependabot npm updates fail on every run
**Symptom:** The `Dependabot Updates` run for `npm_and_yarn` fails and no npm PRs appear; Docker, Compose and GitHub Actions updates work. Two failures have been seen, in this order:
- `Could not download the pnpm 12.4.1 binary: Could not reach https://registry.npmjs.org/@pnpm/exe.linux-x64/12.4.1: fetch failed`.
- `ERR_PNPM_STRICT_MIN_RELEASE_AGE_REQUIRES_SAVE` — `minimumReleaseAgeStrict cannot be combined with --no-save`.

**Cause:** The first is the pnpm 12 launcher downloading its native `@pnpm/exe` binary with a plain `fetch()` that ignores Dependabot's proxy; fixed upstream by https://github.com/dependabot/dependabot-core/pull/16170 (merged 2026-09-15, confirmed live by the 2026-09-21 run). The second: since pnpm 12.3, `minimumReleaseAgeStrict` defaults to `true` whenever `minimumReleaseAge` is set explicitly (ours is, in `pnpm-workspace.yaml`), and pnpm 12.3–12.4.1 refuse `pnpm update --no-save` — the command Dependabot runs — under strict mode even when every pick is mature (https://github.com/pnpm/pnpm/issues/14835, fixed in 12.4.2). pnpm 12.4.2 still refuses it when a pick is younger than the window; Dependabot's 7-day cooldown equals ours, so direct picks are mature, and the remaining case (Dependabot not passing `minimum-release-age-strict=false` itself) is https://github.com/dependabot/dependabot-core/issues/16375. Dependabot security updates for npm hit the same path.
**Fix:** Keep pnpm at 12.10.0 or later (12.4.2 fixed this, 12.10.0 fixes GHSA-jg5c-8mvg-5wph) (`packageManager`, `infra/docker/install-pnpm.sh`, `ci.yml`). Do not set `minimumReleaseAgeStrict: false`: in non-strict mode pnpm falls back to a version younger than `minimumReleaseAge` when no mature one satisfies the range, which defeats the guard. Reproduce locally with `pnpm update <dep>@<version> --lockfile-only --no-save -r`. While the weekly run keeps failing, detection still works — `pnpm audit` in `Verify` and `Dependency review` flag vulnerable npm dependencies, CodeQL scans our own source — but nothing opens remediation PRs, so once a week run `pnpm outdated -r` and `pnpm audit`, bump what they list with `pnpm update -r --latest '!@types/node'` (exact pins, `minimumReleaseAge` applies) and open the PR by hand. A Dependabot compose PR that bumps the `postgres` or `redis` digest also moves the testcontainers images, which `apps/api/test/global-setup.ts` reads from `compose.yml` (`docker.md`, "Base images are pinned by tag and digest"). The Docker, Compose and Actions PRs that do open are merged by `Dependabot auto-merge` once every required check is green (minor/patch only; a group carrying a major bump stays manual).

## Dependabot proposes a major base-image bump
**Symptom:** A PR like "bump node from 24.21.0-alpine to 26.8-alpine" shows up and its checks are green.
**Cause:** Docker tags have no "engines" field; Dependabot cannot know which Node major is the pinned runtime.
**Fix:** `.github/dependabot.yml` ignores `version-update:semver-major` for the `docker` and `docker-compose` ecosystems and for `@types/node`, whose major follows the runtime (types for a newer Node would accept APIs the runtime lacks). A major runtime bump is a deliberate PR that also updates CLAUDE.md "Stack", RFC-10 R8, `package.json` engines, `.node-version`, `.tool-versions`, the `FROM node:` lines of `infra/docker/{api,web,dev}.Dockerfile` and `@types/node` in every package that declares it. Close the Dependabot PR with `@dependabot ignore this major version` so it is not reopened. That ignore covers every version of the major (Dependabot answers "I won't notify you about version 26.x.x again"), so once the runtime moves to that major, comment `@dependabot unignore @types/node` on any Dependabot PR (`@dependabot show @types/node ignore conditions` lists them); otherwise its minor and patch updates never arrive.

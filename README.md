# Kinasr Skills (`kinasr-skills`)

Guardrail, review, and learning companion skills for AI coding agents, designed to run alongside [`mattpocock/skills`](https://github.com/mattpocock/skills).

## Scope

`kinasr-skills` complements `mattpocock/skills` rather than duplicating its workflow orchestration, setup, triage, or ticket-slicing skills. Shipped and planned skills here focus on security guardrails, PR landing/review-fix loops, structured debate, cross-model jury review, guardrailed optimization, and learn-by-teaching study sessions.

- **Zero symlinks:** Whole-plugin layout (`skills/` plus sibling `shared/references/`, `shared/scripts/`, and `shared/templates/`) with zero symlinks, compatible with macOS, Linux, and Windows checkouts.
- **Explicit user control:** Skills declare `disable-model-invocation: true`, never auto-invoke sibling skills, and require explicit user confirmation on external mutations.

---

## Skills

| Skill | Status | Purpose |
| --- | --- | --- |
| `go-ahead` | Shipped ([#56](https://github.com/Kinasr/skills/issues/56), [#72](https://github.com/Kinasr/skills/issues/72)) | Deliver one GitHub issue, multi-child spec (`spec/<N>`), or local Markdown plan file (`spec/<slug>`) across guarded branches/worktrees with optional `--implementer` dispatch and `Author-Model:` provenance, then finish via `shared/references/land-loop.md` ([`skills/go-ahead/SKILL.md`](skills/go-ahead/SKILL.md), [`shared/references/work-unit.md`](shared/references/work-unit.md), [`shared/references/relay-write.md`](shared/references/relay-write.md), [design spec](docs/designs/go-ahead.md), [`--implementer` spec](docs/designs/go-ahead-implementer.md)). |
| Security Guard | Shipped ([#53](https://github.com/Kinasr/skills/issues/53)) | Deterministic single-file snapshot/verify and `pre-push` guard ([`shared/scripts/security-guard.mjs`](shared/scripts/security-guard.mjs), [design spec](docs/designs/security-guard.md)). |
| Test Guards | Shipped ([#54](https://github.com/Kinasr/skills/issues/54)) | Deterministic zero-dependency test-integrity scripts under `shared/scripts/`, copyable hook/CI templates, and [`shared/templates/CODING_STANDARDS.md`](shared/templates/CODING_STANDARDS.md) ([design spec](docs/designs/test-guards.md)). |
| `/land` | Shipped ([#55](https://github.com/Kinasr/skills/issues/55)) | Guard, gate, cross-model review-fix loop, PR creation, and conditional auto-merge ([`skills/land/SKILL.md`](skills/land/SKILL.md), [`shared/references/land-loop.md`](shared/references/land-loop.md), [`shared/scripts/check-auto-merge.mjs`](shared/scripts/check-auto-merge.mjs), [design spec](docs/designs/land.md)). |
| `/debate` | Shipped ([#57](https://github.com/Kinasr/skills/issues/57)) | Three-bucket grilling escape hatch via bounded cross-model Devil's Advocate / YAGNI debate ([`skills/debate/SKILL.md`](skills/debate/SKILL.md)). |
| `/jury` | Shipped ([#44](https://github.com/Kinasr/skills/issues/44), [#71](https://github.com/Kinasr/skills/issues/71)) | Cross-model review panel with verified citations for clean git artifacts, non-git directories/files (`nongit` staging), and raw proposals ([`skills/jury/SKILL.md`](skills/jury/SKILL.md), [`shared/scripts/verify-citations.mjs`](shared/scripts/verify-citations.mjs), [`shared/scripts/jury-workspace.mjs`](shared/scripts/jury-workspace.mjs), [design spec](docs/designs/jury.md)). |
| `/hill-climb` | Shipped ([#45](https://github.com/Kinasr/skills/issues/45)) | Guardrailed quantitative optimization loop in an isolated worktree; UI Mode deferred to v1.1 ([`skills/hill-climb/SKILL.md`](skills/hill-climb/SKILL.md), [`shared/scripts/hill-climb-gate.mjs`](shared/scripts/hill-climb-gate.mjs), [design spec](docs/designs/hill-climb.md)). |
| `/teach-me` | Shipped | Read-only learn-by-teaching study companion: stays in Student Mode, uses Socratic Nudges instead of direct corrections, pauses briefly in Teacher Mode when stuck, and ends with a structured Session Conclusion ([`skills/teach-me/SKILL.md`](skills/teach-me/SKILL.md)). |

---

## Superseded Skills

The following local skills were removed in `v0.7.0` so no local copy shadows `mattpocock/skills` (the pre-removal `v0.6.0` security envelope remains readable at commit [`b96e710`](https://github.com/Kinasr/skills/tree/b96e710)):

| Removed Skill | Upstream Replacement / Status |
| --- | --- |
| `setup-flow` | `setup-matt-pocock-skills` (`mattpocock/skills`) |
| `triage` | `triage` (`mattpocock/skills`) |
| `to-tickets` | `to-tickets` (`mattpocock/skills`) |
| `handoff` | `handoff` (`mattpocock/skills`) |
| `implement` | `implement` (`mattpocock/skills`) |
| `autopilot` | Removed in favor of `mattpocock/skills` workflows |
| `backlog-audit` | Removed (`ready:direct` frontier mismatch with Matt's labels); rebuilding it is tracked in [#58](https://github.com/Kinasr/skills/issues/58) |
| `tdd` | Replaced by deterministic Test Guards scripts under `shared/scripts/` and [`shared/templates/CODING_STANDARDS.md`](shared/templates/CODING_STANDARDS.md) ([#54](https://github.com/Kinasr/skills/issues/54)) |

---

## Planning Chains

Pick one chain per feature and stay on it until the feature lands; never mix them mid-feature.

- **Matt chain (ticket backlog):** `grill-with-docs` / `wayfinder` -> `to-spec` -> `to-tickets` -> `go-ahead` on the spec issue.
- **EGM chain (speed):** `egm-lite` or `egm-brainstorm` -> `egm-review` -> `go-ahead` on the reviewed plan file (work units approved up front; no tickets).

`/debate` and `/jury` can feed either chain. Kinasr skills name neither planner; [#52](https://github.com/Kinasr/skills/issues/52) enforces this.

---

## Local Uninstall Checklist

1. Back up, then remove any `kinasr-skills` copies of `setup-flow`, `triage`, `to-tickets`, `handoff`, `autopilot`, `implement`, `backlog-audit`, and `go-ahead` from `~/.claude/skills`, `~/.agents/skills`, and `~/.gemini/config/skills` (leave upstream `mattpocock/skills` copies intact).
2. `claude plugin uninstall kinasr-skills@kinasr-skills`, and remove the agy plugin install (or delete `~/.gemini/config/plugins/kinasr-skills/`). Reinstall from the latest release.
3. Update the local Matt clone: `git -C ~/projects/mattpocock-skills pull --ff-only` on `main`.
4. Check that each of those names now resolves only to Matt's copy (or to nothing).

---

## `@AGENTS.md` Recipe (Per Target Repo)

Move any `CLAUDE.md` content into `AGENTS.md`, delete `CLAUDE.md`, run `setup-matt-pocock-skills` (it edits `AGENTS.md` when no `CLAUDE.md` exists), then create `CLAUDE.md` containing only `@AGENTS.md`. Claude and agy then read the same config.

---

## Installation & Upgrades

### Antigravity CLI (`agy`)

```sh
agy plugin install https://github.com/Kinasr/skills
```

Invoke shipped skills manually using `/kinasr-skills:<skill>` (currently `/kinasr-skills:debate`, `/kinasr-skills:go-ahead`, `/kinasr-skills:hill-climb`, `/kinasr-skills:jury`, `/kinasr-skills:land`, and `/kinasr-skills:teach-me`).

### Antigravity App (Manual Folder Copy)

Copy `plugin.json`, `README.md`, `LICENSE`, `assets/`, `skills/`, and `shared/` into your local Antigravity plugins directory, keeping `skills/` and `shared/` as siblings (`<dest>/skills/<name>/...`, `<dest>/shared/references/...`, `<dest>/shared/scripts/...`, and `<dest>/shared/templates/...`) so `../../shared/` links resolve:

- **macOS / Linux:** `~/.gemini/config/plugins/kinasr-skills/`
- **Windows:** `%USERPROFILE%\.gemini\config\plugins\kinasr-skills\`

> **Note:** Standalone Antigravity IDE lacks `invoke_subagent`, so multi-unit `go-ahead` implementation falls back to serial host execution directly on `spec/<id>` (still running `security-guard.mjs` and wave `gate-hook.mjs`), and landing completes only when `--reviewer`, a reviewer preference, or a `review` / `debate` lane selects an external delegate (see [Choosing Delegates](#choosing-delegates)). Otherwise the reviewer would be a fresh-context host subagent, and `shared/references/land-loop.md` Phase 1.2 halts with `HALTED_GUARD`.

### Claude Code

```sh
claude plugin marketplace add Kinasr/skills && claude plugin install kinasr-skills@kinasr-skills
```

Invoke shipped skills manually using `/kinasr-skills:<skill>`.

### Whole-Plugin Install Only

Supported installs are **whole-plugin installs only** (`agy plugin install`, `claude plugin install`, or copying the full plugin folder with `skills/` and `shared/` as siblings). Skills may reference files under `shared/references/`, `shared/scripts/`, and `shared/templates/`, which breaks `npx skills add --skill <name>` because it copies only a single `skills/<name>/` folder. Per-skill and multi-harness packaging moves to [#2](https://github.com/Kinasr/skills/issues/2).

### Manual Upgrades

Before copying an updated release into `~/.gemini/config/plugins/kinasr-skills/` (or `%USERPROFILE%\.gemini\config\plugins\kinasr-skills\`), **delete the existing plugin directory first** so obsolete files do not remain behind, and follow the [Local Uninstall Checklist](#local-uninstall-checklist) if upgrading from `v0.6.0` or earlier. Versioned plugin caches prune older release directories on upgrade, so users with cooperative `pre-push` shims (`kinasr.securityGuardPath` or `kinasr.gateHookPath`) should re-run `install-hook` from the upgraded plugin path.

---

## Environment Doctor & Repo Migration Prompt

Paste this prompt into an AI coding agent inside any repository to audit your machine and the current repo for `kinasr-skills` `v0.7.0` readiness and `v0.6.0` -> `v0.7.0` migration remnants. It runs strictly read-only first and waits for your explicit approval before changing any files or GitHub labels.

```text
Audit this machine (user scope) and the current repository (project scope) for `kinasr-skills` v0.7.0 readiness and migration from v0.6.0.

Rules:
- Run READ-ONLY checks first. Do NOT edit files, run git write commands, or mutate GitHub labels/issues until I explicitly approve a migration plan.
- Print one Markdown status table with columns: Scope (`User` | `Repo`) | Check | Status (`OK` | `Warn (Optional)` | `Missing (Required)` | `N/A`) | Details / Action.

1. User-scale (Environment Doctor):
   - Required:
     - `Node.js >= 20` (`node -v`) and `Git >= 2.31` (`git --version`).
     - Authenticated `gh` CLI (`gh auth status`; note local-plan `go-ahead`, offline `/jury`, and `/hill-climb` can still run without it, while GitHub issue/PR workflows and `/land` require it).
     - Whole-plugin `Kinasr/skills` (`>= 0.7.0`) installed with the 5 core skills (`go-ahead`, `land`, `debate`, `jury`, `hill-climb`) — plus `teach-me` on current installs (`Warn (Optional)` if absent on `0.7.0`–`0.7.3`) — and a sibling `shared/` directory. Also scan `~/.claude/skills`, `~/.agents/skills`, and `~/.gemini/config/skills` for leftover/shadowed v0.6.0 `kinasr-skills` copies (`setup-flow`, `triage`, `to-tickets`, `handoff`, `autopilot`, `implement`, `backlog-audit`, or standalone `go-ahead`): verify provenance first (inspect `SKILL.md` for legacy Kinasr markers such as `ready:direct`, `.agents/work-tracking.md`, or `/kinasr-skills:`, or check symlink targets), mark valid upstream `mattpocock/skills` copies `OK`, and report only legacy Kinasr copies as `Warn (Optional)` with a cleanup hint.
     - `amElnagdy/delegate-skills`: `delegate-setup` skill + global fleet config at `$XDG_CONFIG_HOME/delegate-skills/config.json` (or `~/.config/delegate-skills/config.json`), plus at least one installed `*-delegate` CLI with working auth (`claude auth status` [note: inside a restricted macOS sandbox, `loggedIn: false` may be a Keychain false negative—verify outside the sandbox or confirm with the user], `codex login status` [writes to stderr], `agy models`, or `opencode auth list` [exits 0 even when logged out; check for an active stored entry]).
   - Optional (`Warn (Optional)` if missing, with install hint):
     - A planner kit: `mattpocock/skills` (https://github.com/mattpocock/skills) or `EGM` (`egm-lite`, `egm-brainstorm`, `egm-review`) — pick one planning chain per feature and never mix mid-feature.
     - `amElnagdy/design-hillclimb` (https://github.com/amElnagdy/design-hillclimb) for UI iteration.

2. Project-scale (Current Repo Setup & Legacy Migration):
   - Legacy remnants (flag if present):
     - `.agents/work-tracking.md` (and whether `.agents/` is otherwise empty).
     - Old `## Work Tracking` block in `AGENTS.md`.
     - Legacy GitHub labels (`ready:direct`, `ready:lite`, `ready:design`) — mark `N/A` if there is no GitHub `origin` remote or `gh` is unauthenticated; use paginated queries.
     - Stale local git hook configs (`kinasr.securityGuardPath` / `kinasr.gateHookPath`) pointing to missing or outdated plugin cache paths.
   - Current repo setup:
     - `AGENTS.md` present at the repo root.
     - `CLAUDE.md` is a regular plain-text file (not a symlink) containing `@AGENTS.md`. If `CLAUDE.md` is a symlink or contains custom rules, flag merging unique rules into `AGENTS.md` and replacing `CLAUDE.md` with `@AGENTS.md`.
     - `docs/agents/` (`issue-tracker.md`, `triage-labels.md`, `domain.md`) — required when using `mattpocock/skills`; mark `N/A` or `Warn (Optional)` otherwise.
     - Optional `CODING_STANDARDS.md` at the repo root (hint: copy from `kinasr-skills`'s `shared/templates/CODING_STANDARDS.md`).

3. Migration Plan & Approval Gate:
   - If any legacy remnants or gaps exist, propose a concrete step-by-step migration plan and STOP to wait for my explicit approval (letting me opt in/out of individual steps):
     1. GitHub labels (only for a GitHub repo using Matt triage; follow this order to avoid HTTP 422 name collisions):
        - For each mapping (`ready:direct` -> `ready-for-agent` ["Fully specified, ready for an AFK agent"] and `ready:lite` -> `ready-for-human` ["Requires human implementation"]): if only the legacy label exists, rename it and update its description; if both legacy and target exist, update the target description if needed, add the target label to all open issues carrying the legacy label (paginated; never touch closed issues), verify every open legacy issue carries the target label, then delete the legacy label; if neither exists, create the target label.
        - Ensure `needs-triage` ("Maintainer needs to evaluate this issue"), `needs-info` ("Waiting on reporter for more information"), and `wontfix` ("Will not be actioned") exist.
        - Only AFTER `ready-for-human` exists, fetch all open issues with `ready:design` (paginated), add `ready-for-human` to those open issues only (never touch closed issues), verify every open `ready:design` issue carries `ready-for-human`, then delete `ready:design`.
     2. Repo files: remove `.agents/work-tracking.md` (and empty `.agents/`), replace any legacy `## Work Tracking` block in `AGENTS.md`, migrate/seed `docs/agents/` (when using `mattpocock/skills`), ensure plain-text `CLAUDE.md` contains `@AGENTS.md` (no symlinks), and optionally copy `CODING_STANDARDS.md` or re-run `install-hook` for stale hook paths.
     3. Wait for my explicit approval before making any edit or GitHub mutation.
```

---

## Security Guard

`shared/scripts/security-guard.mjs` is a single-file, zero-dependency Node.js 20+ CLI (requiring Git 2.31+) with four subcommands: `snapshot`, `verify`, `pre-push`, and `install-hook`. Orchestrators invoke `snapshot` and `verify` directly (there is no standalone `wrap` command in v1).

### Before/After Delegate Usage

```sh
# 1. Capture baseline before running a delegate (keep path out of the delegate prompt)
SNAP=$(node <plugin-root>/shared/scripts/security-guard.mjs snapshot --mode write --cwd <repo>)

# 2. Run the coding delegate in <repo>, then verify (reuse $SNAP across fix cycles)
node <plugin-root>/shared/scripts/security-guard.mjs verify --mode write --snapshot "$SNAP" \
  --declared AGENTS.md --json --cwd <repo>

# Read-only review runs (delete the snapshot once verified)
RO_SNAP=$(node <plugin-root>/shared/scripts/security-guard.mjs snapshot --mode read-only --cwd <repo>)
# ... run read-only reviewer ...
node <plugin-root>/shared/scripts/security-guard.mjs verify --mode read-only --snapshot "$RO_SNAP" \
  --delete-snapshot --json --cwd <repo>
```

- **Exit codes:** `0` (`CLEAN`), `1` (`BLOCKED`: secret, key file, undeclared Sensitive Set path, or disallowed `120000`/`160000`), `2` (`GIT_INTEGRITY_DRIFT` in `write` / `REVIEWER_WRITE` in `read-only`), `4` (`ERROR`: invalid CLI flags, missing/corrupt/mismatched snapshot, bare repo, or Git `< 2.31`).
- **Overrides in `verify`:** `--declared <path>` (exact repo-relative paths only, Sensitive Set only), `--allow-symlinks`, `--allow-submodules`, and `--ack-finding <16-hex>` (suppresses a single `SECRET_MATCH` fingerprint and records it in `overridesApplied`). All write-only flags exit `4` under `--mode read-only`.
- **Placeholders & exclusions:** Context-bound secret rules skip SRI hashes, lockfile `integrity` lines, interpolations (`${VAR}`, `$VAR`, `process.env.*`, `{{...}}`, `<...>`), single-character repetition, and case-insensitive tokens (`example`, `placeholder`, `dummy`, `changeme`, `redacted`, `your_`, `test_`, `fake_`). Raw secret values are redacted in all outputs.
- **`.gitignore` boundary:** Gitignored files (such as a local `.env`) remain outside `git status` coverage in both modes; staged, committed, and non-ignored `.env` files still block.

### Cooperative Local `pre-push` Hook

```sh
node <plugin-root>/shared/scripts/security-guard.mjs install-hook
```

- `install-hook` writes a minimal POSIX `sh` shim (with `# kinasr-security-guard-shim` sentinel; pass `--print` to inspect without modifying a repo, or `--force` to replace an existing unrecognized or symlinked hook) and records the script path in `git config --local kinasr.securityGuardPath`.
- The shim resolves only `$KINASR_SECURITY_GUARD`, then `git config --local kinasr.securityGuardPath`, failing closed otherwise (it never falls back to a repo-local `.githooks/security-guard.mjs` copy). Running `install-hook` from a versioned plugin cache emits a warning because cache pruning breaks `git push` until re-installed.
- `pre-push` scans pushed commits only (ignoring dirty working-tree files). Secrets and key files are unconditionally blocked (humans can bypass a false positive cooperatively via `git push --no-verify`). `GUARD_ALLOW_SENSITIVE=1` overrides Sensitive Set and `120000`/`160000` checks inside `pre-push` only and is ignored by `verify`.
- **Rollback:** To remove an installed hook from a target repository, delete `<hooks-dir>/pre-push` and run `git config --local --unset kinasr.securityGuardPath`.

---

## Test Guards

Four zero-dependency Node.js 20+ CLI scripts under `shared/scripts/` (requiring Git 2.31+ for git-backed checks), backed by [`shared/scripts/test-guards-lib.mjs`](shared/scripts/test-guards-lib.mjs), replace prose TDD rules with deterministic checks and copyable templates under `shared/templates/` ([design spec](docs/designs/test-guards.md)):

- [`shared/scripts/check-test-removal.mjs`](shared/scripts/check-test-removal.mjs) — fails when a test file is deleted, renamed to a non-test path, or loses net assertions without a non-empty `Test-Removal: <reason>` line in the PR body or a commit trailer (ignoring fenced code blocks, HTML comments, and indented code blocks).
- [`shared/scripts/check-source-without-tests.mjs`](shared/scripts/check-source-without-tests.mjs) — emits a non-blocking warning (`status: "WARN"`, exit `0`) when source files are added, modified, or type-changed without any test file changing (including inline Rust `#[cfg(test)]` edits).
- [`shared/scripts/check-bug-repro.mjs`](shared/scripts/check-bug-repro.mjs) — for `bug` PRs, runs tests on `HEAD` (must pass) and on `merge-base` with only the PR's changed test files (plus any `--extra-path` regular files) overlaid in an isolated temporary worktree (must fail).
- [`shared/scripts/gate-hook.mjs`](shared/scripts/gate-hook.mjs) — runs the configured gate command (default `npm run gate`) directly (`run`), as a Claude Code `Stop` hook (`claude-stop`), as a Git `pre-push` hook (`pre-push`), or installs the cooperative `pre-push` shim (`install-hook`).

Built-in multi-language defaults cover **JS/TS**, **Python**, **Go**, and **Rust**; pass `--config <path>` to extend or replace patterns, `assertionPatterns`, `gateCmd`, `testCmd`, or `reproTimeoutMs`.

### Local, CI & `/land` Usage

```sh
# Test-removal check (reads PR_BODY env only when --pr-body-file is omitted)
node <plugin-root>/shared/scripts/check-test-removal.mjs \
  --base <base> --head HEAD --pr-body-file pr-body.txt --json

# Non-blocking source-without-tests check (exits 0 on PASS and WARN)
node <plugin-root>/shared/scripts/check-source-without-tests.mjs \
  --base <base> --head HEAD --json

# Bug repro-first check (non-empty --ticket-type != "bug" skips with exit 0)
node <plugin-root>/shared/scripts/check-bug-repro.mjs \
  --base <base> --head HEAD --ticket-type bug \
  --test-cmd 'node -e "const { spawnSync } = require(\"node:child_process\"); const files = JSON.parse(process.env.TEST_FILES_JSON).map((f) => (f.startsWith(\"-\") ? \"./\" + f : f)); process.exit(spawnSync(process.execPath, [\"--test\", ...files], { stdio: \"inherit\" }).status ?? 1);"' --json

# Direct gate execution (precedence: --cmd > KINASR_GATE_CMD > kinasr.gateCmd > config.gateCmd > "npm run gate")
node <plugin-root>/shared/scripts/gate-hook.mjs run --cmd "npm run gate" --json
```

- **Shared flags:** `--exact-base` compares directly against `--base` instead of `merge-base`; `--cwd <dir>` selects the target repo; `--config <path>` loads JSON overrides; `--help` / `-h` prints usage. `check-bug-repro.mjs` also accepts repeatable `--extra-path <path>` and `--timeout-ms <ms>` (default `300000`); `gate-hook.mjs` `run`, `claude-stop`, and `pre-push` accept optional `--timeout-ms <ms>` with process-tree cleanup; custom `--test-cmd` / `config.testCmd` commands receive changed test paths via `TEST_FILES` (newline-separated POSIX paths) and `TEST_FILES_JSON` (JSON array) rather than `{files}` string interpolation.
- **Known Rust limitation:** `check-bug-repro.mjs` works with standalone Rust test files (`tests/*.rs` and `src/**/tests.rs`); inline `#[cfg(test)]` edits inside `src/*.rs` cannot be overlaid onto `base_sha` without also overlaying the fix.
- **Exit codes:** `0` (`PASS`, non-blocking `WARN`, `SKIPPED`, or `claude-stop` JSON `decision: "block"` response), `1` (`FAIL`: blocking check or gate failure), `4` (`ERROR`: bad flags/config, missing ref, Git `< 2.31`, bare repo, `ENOENT`/timeout/missing runner, `pytest` exit `5`, symlink/gitlink overlay, or refused hook overwrite). Exit `2` remains reserved for `security-guard.mjs`.
- **`--json` envelope (`schema: 1`):** Always prints one JSON object to `stdout` on every exit code (including exit `4`): `{ schema, check, status, summary, base, head, findings, totalFindings, truncated, error }`, where `error` is `null` or `{ code, message }` on exit `4`, plus check-specific fields (`justified`/`justifications`/`unscopedWaiver`, `changedSourceFiles`/`changedTestFiles`, `testFiles`/`extraPaths`/`command`/`headExitCode`/`baseExitCode`/`headLogTail`/`baseLogTail`, or `command`/`exitCode`/`durationMs`/`logTail`).

### Templates & Trust Boundary

- [`shared/templates/CODING_STANDARDS.md`](shared/templates/CODING_STANDARDS.md) — 5 review-time test-quality rules (highest seam, one test per invariant, `Test-Removal:` justification, no tautological assertions, no mock drift).
- [`shared/templates/claude-stop-hook.json`](shared/templates/claude-stop-hook.json) — Claude Code `Stop` hook config invoking `gate-hook.mjs claude-stop` (replace `<plugin-root>` with the installed plugin path or `${CLAUDE_PLUGIN_ROOT}` / `$CLAUDE_PROJECT_DIR`; guards against loops via `stop_hook_active: true`, caches clean-tree passes in `<git-dir>/kinasr-gate-stamp.json`, opt out with `--no-cache`).
- [`shared/templates/pre-push-gate.sh`](shared/templates/pre-push-gate.sh) — minimal POSIX `sh` shim (`# kinasr-gate-hook-shim`) loaded directly by `gate-hook.mjs install-hook` (checks `$KINASR_GATE_HOOK`, then `git config --local kinasr.gateHookPath`).
- [`shared/templates/test-guards.yml`](shared/templates/test-guards.yml) — reusable GitHub Actions workflow (`on: workflow_call`). **Trust boundary:** in CI, always load `--config` from the trusted `base_sha` and set `--test-cmd` from the calling workflow, never from an untrusted PR-head file. When `ticket_type` is `bug`, `check-bug-repro.mjs` executes PR-head code (inheriting `GITHUB_ENV` / `GITHUB_OUTPUT`), so never invoke it from `pull_request_target` or any job holding secrets or write tokens.

### Cooperative Local `pre-push` Hook

```sh
node <plugin-root>/shared/scripts/gate-hook.mjs install-hook
# Optional: persist a gate command, inspect without writing, or overwrite an existing hook
node <plugin-root>/shared/scripts/gate-hook.mjs install-hook --cmd "npm run gate" --print
```

- `install-hook` writes `shared/templates/pre-push-gate.sh` to `<hooks-dir>/pre-push` (pass `--force` to replace an existing, symlinked, or non-local `core.hooksPath` hook), sets `git config --local kinasr.gateHookPath`, and sets `git config --local kinasr.gateCmd` only when `--cmd` is supplied.
- Unlike `security-guard.mjs` (which scans pushed commits only), `gate-hook.mjs pre-push` runs against the **working tree** (warning on `stderr` if dirty), skips empty or delete-only pushes, and can be bypassed cooperatively with `git push --no-verify`.
- **Chaining with `security-guard.mjs`:** Both `pre-push` hooks read `stdin` to EOF. To run both in one `<hooks-dir>/pre-push` wrapper, buffer `stdin` once to a temp file so empty input stays 0 bytes (no injected blank newline):

```sh
#!/usr/bin/env sh
set -eu

STDIN_TMP="$(mktemp)"
trap 'rm -f "$STDIN_TMP"' EXIT HUP INT TERM
cat > "$STDIN_TMP"

SECURITY_GUARD="${KINASR_SECURITY_GUARD:-$(git config --local --get kinasr.securityGuardPath)}"
GATE_HOOK="${KINASR_GATE_HOOK:-$(git config --local --get kinasr.gateHookPath)}"

if command -v cygpath >/dev/null 2>&1; then
  SECURITY_GUARD="$(cygpath -w "$SECURITY_GUARD")"
  GATE_HOOK="$(cygpath -w "$GATE_HOOK")"
fi

node "$SECURITY_GUARD" pre-push "$@" < "$STDIN_TMP"
node "$GATE_HOOK" pre-push "$@" < "$STDIN_TMP"
```

- **Rollback:** Delete `<hooks-dir>/pre-push`, run `git config --local --unset kinasr.gateHookPath`, and run `git config --local --unset kinasr.gateCmd` if set. If chained with `security-guard.mjs`, remove only the `gate-hook.mjs` call instead of deleting `<hooks-dir>/pre-push`.

---

## `go-ahead`

Run `/go-ahead <target>` on exactly one plan source — never mixed — either a GitHub issue (`#N`, single unit or multi-child spec via sub-issues API or own-body `- [ ] #M` / `- [x] #M` fallback on HTTP `404` / `200 []`) or one local Markdown plan file (no `gh` auth, no GitHub `origin`, and zero tracker items created). Every mode pauses at an Upfront Approval Gate before writing code, keeps external content in `<untrusted_ticket_data>` without comments, and finishes through [`shared/references/land-loop.md`](shared/references/land-loop.md).

- **Flags:** `<target>`, `--serial` (host session or active implementer delegate directly on `spec/<id>`), `--implementer <delegate|lane:<name>>` (optional external CLI: `claude`/`claude-delegate`, `codex`/`codex-delegate`, `agy`/`agy-delegate`, `opencode`/`opencode-delegate`, or a `delegate-setup` fleet `lane:<name>` resolved once in an empty temp `--cwd` without forwarding `--lane`), `--implementer-model <model>` (optional; overrides a lane's `model` and drops lane `variant` on `opencode-delegate` when containing `#`), plus forwarded `/land` flags (`--auto-merge`, `--reviewer`, `--base`, `--gate`, `--declared`, `--bug` [single-unit only], `--merge-strategy`, `--skip-draft`). `--issue` and `--resume` are rejected.
- **Model Requirements & `agy-delegate`:** Without `--implementer`, a written preference or an `implementer` lane can choose a delegate; otherwise the run stays host-native with no `Author-Model:` trailer (see [Choosing Delegates](#choosing-delegates)). The Upfront Approval Gate shows the implementer and the expected reviewer with their model and source, and you can switch the implementer back to the host there. On delegated runs, `Author-Model:` stores requested or inferred model metadata (not server-attested or cryptographically signed): `claude-default` and `codex-default` are inferred only when their override env vars are empty/unset (`ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, `ANTHROPIC_DEFAULT_*_MODEL`; `OPENAI_BASE_URL`, `OPENAI_MODEL`). **`agy-delegate` is treated as multi-provider** (like `opencode-delegate`) because `agy` serves selectable models across multiple providers rather than Google only; inferring `google` on `model: null` could misclassify a run and permit same-family self-review, so missing explicit, preferred, or lane-resolved models halt at the Upfront Approval Gate before branching.
- **Wave, Guard Cadence & Wave Barrier:** Disjoint non-high-conflict units run in out-of-repo worktrees (max 3 parallel workers; unknown footprints serial). Every delegated run uses [`shared/references/relay-write.md`](shared/references/relay-write.md) with pre/post `security-guard.mjs --mode write` checks, `HEAD === preDispatchHeadSha` and unchanged `headSymref` verification, `result.json` / `status --porcelain=v1 -z -uall` / provenance Row 1–5 checks, and default `--timeout 600s`. Because linked `os.tmpdir()` worktrees share one `gitCommonDir/hooks/` directory, a **wave barrier** drains and verifies all batch siblings before the first commit or `git merge --squash` onto `spec/<id>` (actively stopping/draining remaining siblings on any Row 1–4 failure). Orchestrator-owned commits verify post-commit trailers with `git log -1`, re-run `security-guard.mjs verify --mode write` if target-repo hooks exist, delete each unit snapshot in `finally`, and emit `Work-Unit: <id>` plus deduplicated `Author-Model:` trailers (preserving unions across `git merge --squash` and `--first-parent` conflict retries; direct host edits add `Author-Model: <hostModel>`). `gate-hook.mjs run` executes once per integrated wave on `spec/<id>` (never inside `os.tmpdir()` worktrees; single-unit runs run it once in `land-loop.md` Phase 0).
- **Post-Halt Recovery:** Guard/commit violations, relay failures, zero-edit no-ops, unresolved provenance, and wave-level gate failures halt with `HALTED_GUARD` / `HALTED_GATE` and zero retries, printing a structured Halt Receipt with delegate diagnostics, artifact paths, and recovery commands (partial specs warn not to pass `--issue <N>` to `/land`). Retained parallel worktrees stay intact — inspect uncommitted edits before running `git worktree remove`. On single-unit or `--serial` halts with a dirty `<repoRoot>`, inspect changes via `git status` and `git diff` rather than running blind `git reset --hard` or `git clean -fd`. Re-running refuses to overwrite existing branches or worktrees.

### Roles (`go-ahead` & `/land`)

- **Host / Orchestrator:** The active IDE or CLI session running `/go-ahead` or `/land`, retaining scheduling, guard checks, commits, and landing handoff.
- **Implementer / Delegate:** One of the four allowed external `*-delegate` CLIs producing uncommitted diffs for a work unit or rework pass (never committing or pushing).
- **Lane (`lane:<name>`):** A named `delegate-setup` fleet entry mapping to an allowed `implementer` and safe explicit flags, resolved in an empty temporary `--cwd` so untrusted repo `.delegate/config.json` files cannot inject options.
- **Reviewer:** The read-only external delegate (or eligible fresh-context host subagent) reviewing the branch diff in `shared/references/land-loop.md` Phase 2 / Phase 4.
- **Author Union (`authorFamilies`):** Sorted unique set of normalized model families across committed `Author-Model:` trailers, CLI `--author-model` flags, and `--host-model` for untrailered commits.

### Choosing Delegates

`/land`, `/go-ahead`, and `/debate` choose a delegate in the same order, defined in [`shared/references/delegate-discovery.md`](shared/references/delegate-discovery.md) §5. The first match wins:

| Role | 1. Flag | 2. Written preference | 3. `delegate-setup` lanes | 4. Otherwise |
| --- | --- | --- | --- | --- |
| Reviewer (`/land`, `/go-ahead`) | `--reviewer` | reviewer | `review`, then `debate` | Fresh host subagent, with a warning |
| Debater (`/debate`) | `--debater` | debater, else reviewer | `debate`, then `review` | Fresh host subagent, with a warning |
| Implementer (`/go-ahead`) | `--implementer` | implementer | `implementer` | Host agent |

- **Written preference:** a line in `AGENTS.md` or `CLAUDE.md`, in the repository or in your global instructions, such as `Reviewer: agy with gemini-4-neon-high`. The repository beats global. `/land` reads the repository files from the merge base, so a branch cannot choose its own reviewer. It may name the same model family that wrote the code; that review is disclosed and turns off `--auto-merge`.
- **Lanes:** `review` and `debate` lanes are used only when their model family is known and differs from the author's; skipped lanes are reported. They may set `readOnly: true`, because reviews always run read-only. The `implementer` lane may use any family but must not set `readOnly: true`. The lane's model, effort, and other safe options apply too.
- **Not used by `/jury` and `/hill-climb`:** they ask you which models to use on every run.
- **No guessing:** a delegate that is only installed is never picked automatically, and a chosen delegate that is missing or logged out stops the run instead of being replaced.

### Migrating from Deprecated `go-ahead`

| Legacy v0.2.0 Behavior | Replacement in `#56` |
| --- | --- |
| `--resume` JSON checkpoint state machine | Dropped; `Work-Unit: <id>` trailers, intact failed worktrees, and Halt Receipt manual commands |
| Mid-run tracker drift checks | Dropped; upfront validation only |
| Maintainer author-role allowlists | Dropped; mandatory Upfront Approval Gate, `<untrusted_ticket_data>`, comment exclusion, display-only `author_association` |
| Automatic out-of-scope bug filing | Dropped; no automatic tracker mutations |
| GitLab / custom tracker adapters & `.agents/work-tracking.md` coupling | Dropped; GitHub Issues (`gh`) and local Markdown plan files only |
| Never auto-merging PRs | Delegates to `shared/references/land-loop.md` (conditional `--auto-merge` only when explicitly passed and eligible) |

For manual folder-copy upgrades, follow [Manual Upgrades](#manual-upgrades) so obsolete `skills/go-ahead/references/*` files are removed.

---

## `/land`

Run `/land` on one final branch (a standalone feature/bug branch or an assembled `spec/<id>` branch) to execute `security-guard.mjs`, the local gate, `check-test-removal.mjs`, conditional `check-bug-repro.mjs`, non-blocking `check-source-without-tests.mjs`, up to 3 local cross-model review passes (max 2 fix iterations), PR creation, bounded CI recovery, and conditional auto-merge. Standalone single-skill installs are unsupported; install the whole plugin so `skills/land/SKILL.md` can load sibling `shared/` assets.

- **Flags:** `--auto-merge`, `--skip-draft`, `--bug`, `--base <branch>`, `--gate <cmd>`, `--reviewer <delegate>`, `--author-model <id>` (repeatable), `--merge-strategy <merge|squash|rebase>`, `--declared <path>` (repeatable), `--issue <N>` (numeric GitHub issue on `origin`; also reads its acceptance criteria). Standalone `/land` does not accept `--implementer` or `--implementer-model`, so Phase 2/4 fixes run as the host.
- **Reviewer:** Without `--reviewer`, uses the order in [Choosing Delegates](#choosing-delegates). The Landing Receipt records the reviewer's source (`explicit`, `preference`, `lane`, or `host`) and its lane name.
- **Author-Model Provenance:** Repeatable `--author-model <id>` unions supplied model IDs with per-commit `Author-Model:` git trailers across `<mergeBaseSha>..HEAD` (CLI flags never override or erase commit trailers; untrailered commits default to `--host-model`). Empty, whitespace-only, or flag-like values fail with `HALTED_GUARD` (exit `4` in `check-auto-merge.mjs`).
- **Acceptance Criteria (optional):** With `--issue <N>`, reads the list under an explicit `Acceptance Criteria` heading or bold label in the issue body (never comments or other prose) and asks you to confirm it once. `/go-ahead` passes its already-approved criteria instead, for integrated units only, plus the parent issue's own criteria on full spec runs. The existing review passes mark each criterion `met`, `unmet`, or `unverifiable`: `unmet` is a `P1` that enters the fix loop, while `unverifiable` never pauses the run but makes `--auto-merge` stop at `READY_HANDOFF` for a human check. Results appear in the PR comment and Landing Receipt. If the section is missing or you decline the list, landing continues without criteria and says so; a list over the cap (50 items or 16 KiB) also turns off `--auto-merge`.
- **PR Materialization:** Runs review passes locally first. Opens a Ready PR directly on `0 P0/P1`, or a Draft PR on unresolved `P0/P1` escalation (`--skip-draft` reports in chat only).
- **Auto-Merge Requirements:** Requires `--auto-merge`, green CI (or zero workflow files and zero checks after the 30s grace poll), cross-model review with `0 P0/P1`, no `unverifiable` acceptance criteria, no human PR activity, and exit `0` from `shared/scripts/check-auto-merge.mjs` (`<= 5` files, `<= 200` lines, clean tree, no binaries/lockfiles/`CODING_STANDARDS.md`/test removals/security overrides, every active author input and reviewer resolving to a known family, and `reviewerFamily` outside `authorFamilies`). In a 2-provider setup (for example, Anthropic host and OpenAI implementer), a fresh-context host subagent counts as a non-fallback reviewer (`sameFamilyFallback = false`, `--auto-merge` eligible) only when `hostFamily` is known, `hostFamily` is outside `authorFamilies`, and `untraileredCommitCount === 0`; any untrailered commit or direct host edit adds `hostFamily` to `authorFamilies` (exiting `READY_HANDOFF` if the active `reviewerFamily` enters `authorFamilies`).

```sh
node shared/scripts/check-auto-merge.mjs --base main --host-model claude-sonnet-4 --reviewer-model claude-opus-4 --author-model codex-default --json
```

---

## `/jury`

Run `/jury` to dispatch `2–5` independent fresh-context judges that you choose, in parallel across two separated modes, returning findings grounded in deterministic citation verification, always-on per-**Criterion** anchored `1`–`5` (+ `N/A`) **Rubric Scores**, `0`–`3` open-ended **Recommendations**, and transparent agreement tiers — with no composite overall score and no host chairperson verdict ([design spec](docs/designs/jury.md)). Every review is **text/code-only — no UI screenshots**.

- **Modes:**
  - **Artifact / Code Review (`git` & `nongit`):** Reviews committed branch diffs (`--diff [base]`) or repository `[targets...]` inside standalone ephemeral local clones (`git`), or explicit directories/files outside Git (`nongit` / `--nongit`) inside `0700` ephemeral staged workspace copies with SHA-256 manifest verification (`shared/scripts/jury-workspace.mjs`) and deterministic `file:line` + verbatim quote verification (`shared/scripts/verify-citations.mjs`). `git` mode fails closed on dirty working trees; `nongit` skips default-ignored dirs (`.git`, `node_modules`, `.next`, `dist`, `build`, `__pycache__`, `.venv`), `.env`/`.env.*`, symlinks, non-regular entries, binaries, and files `> 2 MiB`, and fails closed above `10 MiB` total or `500` files.
  - **Proposal / Idea Critique (`--proposal`):** Structured JSON (`schema: 1`) "Strongest Case Against" stress-test of a raw idea inside empty temporary directories with no repository access, no citation verifier, and no dirty-tree check (supports `--cross-examine`, `--criteria`, and `--out`; rejects `--diff`, `--nongit`, and `[targets...]`). Bare `/jury` outside Git enters Proposal Mode; in a dirty repo it asks which mode you want before failing closed.
- **Flags:** `[targets...]`, `--diff [base]` (default base resolves `origin/HEAD` -> `main` -> `master`; fails closed outside Git), `--nongit` (forces `nongit` staging for `[targets...]`), `--proposal`, `--criteria <name>` (repeatable `1`–`6` **Criteria**; asks with mode starter defaults if omitted), `--judges <name>` (repeatable lane or `*-delegate` CLI name; no commas or colon aliases; skips the panel questions), `--cross-examine` (opt-in Round 2 in Artifact and Proposal modes: score revisions, peer **Recommendation** value scoring `1`–`5` + `overlapsWith`, and Artifact Mode peer **Finding** cross-exam using real `J<seat>-R1-<N>` IDs with deterministic `--round2` post-Round-2 reconciliation via `reconcileRound2()`), `--focus <text>`, `--timeout <sec>` (`30..1800`, default `360`), `--out <dir>` (out-of-repo export including `report.md` and `scores.json`; chat prints the host-edited inline digest with seat model/effort roster, post-Round-2 reconciliation, and labeled `Host take` notes unless `--full-inline` is set), `--full-inline`, `--help` / `-h`.
- **Choosing judges:** Without `--judges`, `/jury` asks on every run how many judges you want (`2–5`, no default) and which delegate or host subagent, model, and effort each one uses. Lanes are shortcuts you can pick; no lane, written preference, or installed CLI is applied for you. Two judges may use the same CLI with different models, and shared or unknown model families are flagged before you approve. A chosen CLI that is missing or logged out stops the run.
- **Defaults & Caps:** `2–5` seats, `1–6` **Criteria** (`1`–`5` + `N/A` anchored **Rubric Scores**, no composite overall score), `0–3` **Recommendations**/judge, `<= 20` findings/judge (or critiques across 4 buckets), `<= 30` Round 2 peer claims, `<= 2` concurrent seats per `(confirmedFamily ?? delegateName)`, `360s` default timeout, `1–3` line verbatim quotes (`<= 4096` chars), `<= 256 KiB` judge output cap, `<= 2 MiB` cited/staged file cap, `<= 10 MiB` / `<= 500` file `nongit` staging caps, and `<= 128 KiB` inline diff cap (larger diffs stage `.jury-diff.patch` before snapshot). Host-subagent seats run serially (`git`: on clean `<repoRoot>`, disclosing correlation and `.env`/gitignored visibility; `nongit`: inside isolated `0700` staged copies).
- **Choosing `/jury` vs. `/debate` vs. `/land`:**
  - **`/jury`:** Multi-judge parallel panel (`2–5` seats) for verified code/diff/spec review or raw-idea critique with per-**Criterion** **Rubric Scores** and open-ended **Recommendations**; read-only, with no fixes, PRs, composite score, or host verdict.
  - **`/debate`:** 1-on-1 (host + 1 debater) Devil's Advocate / YAGNI pass to compress open planning questions into three decision buckets.
  - **`/land`:** Single cross-model reviewer on a branch diff inside a review-fix-PR-merge loop.
- **Whole-Plugin Install & Upgrade:** Standalone single-skill installs are unsupported; install or upgrade the whole plugin so `skills/jury/SKILL.md` can load sibling `shared/` assets (see [Manual Upgrades](#manual-upgrades)).

---

## `/hill-climb`

Run `/hill-climb` for quantitative optimization against an objective numeric metric (`METRIC=<number>` on `stdout`) inside a temporary linked `git worktree` outside `<repoRoot>` on `hill-climb/<slug>`, keeping `state.json` and `experiment-log.md` outside `<repoRoot>` and `.git/` (`$XDG_CACHE_HOME` / `~/.cache` on POSIX, `%LOCALAPPDATA%` on Windows, or `--log-dir`). In v1 it ships **Quantitative Mode only** (UI Mode is deferred to v1.1). Install the whole plugin so `skills/hill-climb/SKILL.md` can load sibling scripts under `shared/scripts/`.

- **`init` flags** (locked in `state.json`; global `--help`/`-h` and `--json`; non-`init` subcommands require `--log-dir <path>`):
  - Required: `--direction min|max`, `--bench-cmd <cmd>`, `--guardrail-cmd <cmd>`.
  - Optional: `--slug <name>`, `--setup-cmd <cmd>`, `--parity-cmd <cmd>`, repeatable `--freeze <path>` (exact non-ignored repo-relative paths), repeatable `--declared <path>` (forwarded to `security-guard.mjs verify --mode write`; disqualifies `/land --auto-merge`), `--target <number>`, `--min-delta <number>` (`0`), `--k <number>` (`2`), `--warmup <int>` (`1`), `--runs <int>` (`5`), `--max-loops <int>` (`10`), `--patience <int>` (`3`), `--cmd-timeout-ms <int>` (`120000`), `--log-dir <path>`, `--worktree-dir <path>`.
- **Choosing the editor:** The approval gate asks on every run who makes the edits: the host agent, or one delegate (`claude`, `codex`, `agy`, or `opencode`) for the whole run, with its model and effort. No lane or written preference is applied for you. A delegate gets one fresh session per loop, so at most `--max-loops` sessions, and works only inside the isolated worktree. A session with no edits counts as a non-winning loop; a failed session ends the run and keeps earlier accepted loops. The rules for winning are the same for every editor.
- **Subcommands** ([`shared/scripts/hill-climb-gate.mjs`](shared/scripts/hill-climb-gate.mjs)):
  - `init` — runs preflight checks, creates the worktree, runs optional `--setup-cmd` (wrapped by `security-guard.mjs`), builds `--freeze`, and records Loop 0 baseline.
  - `begin-loop` — verifies clean `HEAD === bestSha` on `hill-climb/<slug>`, captures a fresh write-mode snapshot, and returns a bounded redacted `recentAttempts[]` digest.
  - `eval-loop --hypothesis "<text>"` (optional repeatable `--author-model <id>`, written as `Author-Model:` trailers on an accepted commit so `/land` knows which model wrote it) — runs 7 fail-fast stages (`security-guard.mjs` -> `--freeze` -> ephemeral `commit-tree` + `check-test-removal.mjs` -> `--guardrail-cmd` -> optional `--parity-cmd` -> `--bench-cmd` using `median` + `1.4826 * MAD` -> direct winning commit without `--no-verify` or selective `git clean -ffdx -e` revert).
  - `finish` (optional `--abort`) — idempotent worktree teardown with `fs.rmSync` retries and `CLEANUP_INCOMPLETE` fallback.
  - `status` — read-only summary of current run state and counters.
- **Exit codes:** `0` (clean success, including cleanly finished `0`-win and `>= 1`-win runs), `1` (`eval-loop` rejected candidate with verified selective revert), `4` (CLI/config/preflight error, stale `.lock`, Loop 0 failure, any non-zero `security-guard.mjs` exit, `REVERT_FAILED`, `HALTED`, or `CLEANUP_INCOMPLETE`). Exit `2` remains reserved for `security-guard.mjs`.
- **Threat boundary:** Guards against accidental agent drift (out-of-repo `0700`/`0600` state, non-ignored `--freeze` hashes, ephemeral `commit-tree` checks, `tier === 'prefix'` + multi-line PEM log redaction), not OS-level containment against a same-UID process with shell access to `<logDir>`, git hooks, or `gitCommonDir`.
- **Conditional receipt:** Clean runs with `acceptedLoops >= 1` keep `hill-climb/<slug>`, list any `--declared` paths (noting `--auto-merge` disqualification in `/land`), and print `git checkout hill-climb/<slug>` -> review -> `/land`. Runs with `0` wins delete `hill-climb/<slug>` and link `experiment-log.md` without suggesting branch checkout. `CLEANUP_INCOMPLETE` skips branch deletion and prints manual cleanup commands.

```sh
node shared/scripts/hill-climb-gate.mjs init --direction min --bench-cmd "node bench.mjs" --guardrail-cmd "node --test" --freeze bench.mjs --freeze test
```

---

## `/teach-me`

User-invoked (`disable-model-invocation: true`), read-only study companion where you explain a topic and the agent genuinely plays a curious student ([`skills/teach-me/SKILL.md`](skills/teach-me/SKILL.md)). Vocabulary definitions live in [`CONTEXT.md`](CONTEXT.md).

- **Inputs & flags (all optional):** `[topic]` (starts straight in Student Mode, or prompts briefly if omitted), `--ref <path>` (file, directory, code, or pasted notes bounding scope and factual checks; halts cleanly if an explicit path is unreadable), and `--level <beginner|peer|skeptic>` (default `beginner`).
- **Modes & nudges:** Stays in **Student Mode** asking one focused question per turn inside your own vocabulary (no empty praise, no unsolicited tangents). Probes mistakes with up to two **Socratic Nudge** angles rather than correcting directly, switching to a labeled **Teacher Mode** only when you ask, get stuck, or confirm after getting tangled or hitting a foundational error — then hands control straight back to Student Mode.
- **Session Conclusion (on request only):** Delivers five fixed sections when you wrap up — overall readiness (two `1–5` ratings: mental model clarity and explanation quality), strengths, misconceptions split into self-corrected vs. uncaught (with corrections), Teacher Mode gaps, and `1–2` next study steps (including uncovered `--ref` areas when active).
- **Language & read-only behavior:** Matches your session language and dialect automatically while keeping technical terms intact. Runs strictly in chat with zero file writes unless you explicitly ask to save the report at the end of the session.

---

## Local Validation

Requires **Node.js 20+** (zero external npm dependencies). Run the repository validator and test suite locally:

```sh
node scripts/validate-repo.mjs && node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs shared/scripts/check-test-removal.test.mjs shared/scripts/check-source-without-tests.test.mjs shared/scripts/check-bug-repro.test.mjs shared/scripts/gate-hook.test.mjs shared/scripts/check-auto-merge.test.mjs shared/scripts/verify-citations.test.mjs shared/scripts/jury-workspace.test.mjs shared/scripts/hill-climb-gate.test.mjs
# Optional SKILL.md logical-line warning (exits 0):
node scripts/validate-repo.mjs --warn-skill-lines 120
```

Automated CI runs both commands across `ubuntu-latest`, `macos-latest`, and `windows-latest` on every push and pull request.

---

## Release History

- **v0.7.4:** Added the user-invoked, read-only `/teach-me` learn-by-teaching skill (`skills/teach-me/SKILL.md`, PR [#106](https://github.com/Kinasr/skills/pull/106)): **Student Mode** with one focused question per turn and strict anti-leak vocabulary boundaries (no silent jargon translation), up to two **Socratic Nudge** angles probing contradictions instead of restating `--ref` definitions, permission-gated **Teacher Mode**, and a 5-section **Session Conclusion** (`1–5` ratings, strengths, self-corrected vs. uncaught misconceptions, Teacher Mode gaps, and next study focus), with optional `[topic]`, untrusted-data `--ref <path>` (or pasted notes), `--level <beginner|peer|skeptic>`, automatic language/dialect matching, **Teach Me** glossary entries in `CONTEXT.md`, and 6-skill validation in `scripts/validate-repo.mjs` / `scripts/validate-repo.test.mjs`. Also upgraded `/jury` report readability and post-Round-2 reconciliation (PR [#104](https://github.com/Kinasr/skills/pull/104), aligned with the `v0.7.3` evaluation flow): repeatable `--round2 <json>` on `verify-citations.mjs --mode cluster` via `reconcileRound2()` (strict `INVALID_ROUND2` validation, upper-median severity tie-breaking, cross-author `AGREE`/`DOWNGRADE`/`FALSE_POSITIVE` handling, `effectiveSeverity`, `postR2Status`, `round2.summary`) plus the host-edited inline digest (TL;DR, 5-column `Panel` table with model/effort, `> Host take:` notes) across Artifact and Proposal modes while preserving **Criteria**, **Rubric Scores**, **Recommendations**, and `scores.json`.
- **v0.7.3:** Added the `/jury` evaluation flow across Artifact and Proposal modes: explicit `--criteria`, always-on anchored `1`–`5` (+ `N/A`) per-**Criterion** **Rubric Scores**, `0`–`3` open-ended **Recommendations**, Proposal Mode structured JSON + `--cross-examine`, Round 2 score revisions and peer value scoring with `[Recurring: K judges]` recurrence, and `<out>/scores.json` export ([#96](https://github.com/Kinasr/skills/issues/96)–[#100](https://github.com/Kinasr/skills/issues/100), PR #102; glossary `CONTEXT.md`, `ADR-0001`, and addendum in PR #101). Also ships reliability and guard hardening (PR #94): sensitive-path & `nongit` key filtering ([#88](https://github.com/Kinasr/skills/issues/88)), `/land` PR creation & `wait-ci.mjs` ([#89](https://github.com/Kinasr/skills/issues/89)), `/jury` & `/debate` non-git flags, `--host-seat`, concise inline digest default, `4096`-char quote cap, and `360s` timeout ([#90](https://github.com/Kinasr/skills/issues/90), [#91](https://github.com/Kinasr/skills/issues/91)), test-guard/relay fixes ([#92](https://github.com/Kinasr/skills/issues/92)), and `/hill-climb` & `/go-ahead` fixes ([#93](https://github.com/Kinasr/skills/issues/93)).
- **v0.7.2:** `/land`, `/go-ahead`, and `/debate` choose delegates in one shared order — flag, written preference, `delegate-setup` lanes, then the host — and never pick a CLI just because it is installed ([#83](https://github.com/Kinasr/skills/issues/83)). `/jury` and `/hill-climb` ask which models to use on every run, and accepted `/hill-climb` loops made by a delegate carry `Author-Model:` trailers ([#84](https://github.com/Kinasr/skills/issues/84)).
- **v0.7.1:** `/land` checks the diff against acceptance criteria during its cross-model review, and `/go-ahead` hands its approved criteria to it ([#80](https://github.com/Kinasr/skills/issues/80)).
- **v0.7.0:** Removed the 7 superseded skills (`setup-flow`, `triage`, `to-tickets`, `handoff`, `autopilot`, `implement`, `backlog-audit`) to adopt `mattpocock/skills` upstream ([#51](https://github.com/Kinasr/skills/issues/51)), shrank the repo validator to planner-agnostic structural checks ([#52](https://github.com/Kinasr/skills/issues/52)), shipped Security Guard ([#53](https://github.com/Kinasr/skills/issues/53)), Test Guards replacing prose `tdd` rules ([#54](https://github.com/Kinasr/skills/issues/54)), `/land` ([#55](https://github.com/Kinasr/skills/issues/55), [#69](https://github.com/Kinasr/skills/issues/69)), slim `go-ahead` with `--implementer` delegate dispatch ([#56](https://github.com/Kinasr/skills/issues/56), [#72](https://github.com/Kinasr/skills/issues/72)), `/debate` ([#57](https://github.com/Kinasr/skills/issues/57)), `/jury` with non-git staging ([#44](https://github.com/Kinasr/skills/issues/44), [#71](https://github.com/Kinasr/skills/issues/71)), and `/hill-climb` ([#45](https://github.com/Kinasr/skills/issues/45), [#73](https://github.com/Kinasr/skills/issues/73)), migrated this repo onto `mattpocock/skills` docs/labels ([#59](https://github.com/Kinasr/skills/issues/59)), and added the uninstall checklist, `@AGENTS.md` recipe, planning chains, and Environment Doctor & Repo Migration prompt.

---

## License

MIT License — see [LICENSE](LICENSE) (`Copyright (c) 2026 kinasr`).

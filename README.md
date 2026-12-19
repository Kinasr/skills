# Kinasr Skills (`kinasr-skills`)

Guardrail and review companion skills for AI coding agents, designed to run alongside [`mattpocock/skills`](https://github.com/mattpocock/skills).

## Scope

`kinasr-skills` complements `mattpocock/skills` rather than duplicating its workflow orchestration, setup, triage, or ticket-slicing skills. Shipped and planned skills here focus on security guardrails, PR landing/review-fix loops, structured debate, cross-model jury review, and guardrailed optimization.

- **Zero symlinks:** Whole-plugin layout (`skills/` plus sibling `shared/references/` and `shared/scripts/`) with zero symlinks, compatible with macOS, Linux, and Windows checkouts.
- **Explicit user control:** Skills declare `disable-model-invocation: true`, never auto-invoke sibling skills, and require explicit user confirmation on external mutations.

---

## Skills

| Skill | Status | Purpose |
| --- | --- | --- |
| `go-ahead` | Shipped (**Deprecated**) | Orchestrate unblocked `ready:direct` ticket waves across isolated worktrees, run one Adversarial PR Review pass, and open one combined PR (`Closing Rule`, never auto-merging). Deprecated until [#56](https://github.com/Kinasr/skills/issues/56) replaces it; requires `.agents/work-tracking.md` (see the `Schema: 1` config format at commit [`b96e710`](https://github.com/Kinasr/skills/tree/b96e710#on-demand-skill-configuration-agentswork-trackingmd-or-claudework-trackingmd) or [design spec](docs/designs/go-ahead.md)). |
| Security Guard | Shipped ([#53](https://github.com/Kinasr/skills/issues/53)) | Deterministic single-file snapshot/verify and `pre-push` guard ([`shared/scripts/security-guard.mjs`](shared/scripts/security-guard.mjs), [design spec](docs/designs/security-guard.md)). |
| `/land` | Planned ([#55](https://github.com/Kinasr/skills/issues/55)) | Guard, gate, cross-model review-fix loop, PR creation, and conditional auto-merge. |
| `/debate` | Planned ([#57](https://github.com/Kinasr/skills/issues/57)) | Three-bucket grilling escape hatch. |
| `/jury` | Planned ([#44](https://github.com/Kinasr/skills/issues/44)) | Cross-model review panel with verified citations. |
| `/hill-climb` | Planned ([#45](https://github.com/Kinasr/skills/issues/45)) | Guardrailed optimization loop (quantitative + UI modes). |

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

---

## Planning Chains

Pick one chain per feature and stay on it until the feature lands; never mix them mid-feature.

- **Matt chain (ticket backlog):** `grill-with-docs` / `wayfinder` -> `to-spec` -> `to-tickets` -> `go-ahead` on the spec issue.
- **EGM chain (speed):** `egm-lite` or `egm-brainstorm` -> `egm-review` -> `go-ahead` on the reviewed plan file (work units approved up front; no tickets).

`/debate` and `/jury` can feed either chain. Kinasr skills name neither planner; [#52](https://github.com/Kinasr/skills/issues/52) enforces this.

> **Note:** The `go-ahead` steps in both chains describe its replacement tracked in [#56](https://github.com/Kinasr/skills/issues/56); today's deprecated `go-ahead` only runs `ready:direct` ticket waves.

---

## Local Uninstall Checklist

1. Back up, then remove the names `setup-flow`, `triage`, `to-tickets`, `handoff`, `autopilot`, `implement`, `backlog-audit`, `go-ahead` from `~/.claude/skills`, `~/.agents/skills` and `~/.gemini/config/skills`.
2. `claude plugin uninstall kinasr-skills@kinasr-skills`, and remove the agy plugin install (or delete `~/.gemini/config/plugins/kinasr-skills/`). Reinstall from the `0.7.0` release.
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

Invoke shipped skills manually using `/kinasr-skills:<skill>` (currently `/kinasr-skills:go-ahead`, deprecated).

### Antigravity App (Manual Folder Copy)

Copy `plugin.json`, `README.md`, `LICENSE`, `skills/`, and `shared/` into your local Antigravity plugins directory, keeping `skills/` and `shared/` as siblings (`<dest>/skills/<name>/...`, `<dest>/shared/references/...`, and `<dest>/shared/scripts/...`) so `../../shared/` links resolve:

- **macOS / Linux:** `~/.gemini/config/plugins/kinasr-skills/`
- **Windows:** `%USERPROFILE%\.gemini\config\plugins\kinasr-skills\`

> **Note:** Standalone Antigravity IDE lacks `invoke_subagent`, so `go-ahead` names the top-ranked unblocked `ready:direct` ticket and halts.

### Claude Code

```sh
claude plugin marketplace add Kinasr/skills && claude plugin install kinasr-skills@kinasr-skills
```

Invoke shipped skills manually using `/kinasr-skills:<skill>`.

### Whole-Plugin Install Only

Supported installs are **whole-plugin installs only** (`agy plugin install`, `claude plugin install`, or copying the full plugin folder with `skills/` and `shared/` as siblings). Skills may reference files under `shared/references/` and `shared/scripts/`, which breaks `npx skills add --skill <name>` because it copies only a single `skills/<name>/` folder. Per-skill and multi-harness packaging moves to [#2](https://github.com/Kinasr/skills/issues/2).

### Manual Upgrades

Before copying an updated release into `~/.gemini/config/plugins/kinasr-skills/` (or `%USERPROFILE%\.gemini\config\plugins\kinasr-skills\`), **delete the existing plugin directory first** so obsolete files do not remain behind, and follow the [Local Uninstall Checklist](#local-uninstall-checklist) if upgrading from `v0.6.0` or earlier.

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

## Local Validation

Requires **Node.js 20+** (zero external npm dependencies). Run the repository validator and test suite locally:

```sh
node scripts/validate-repo.mjs && node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs
# Optional SKILL.md logical-line warning (exits 0):
node scripts/validate-repo.mjs --warn-skill-lines 120
```

Automated CI runs both commands across `ubuntu-latest`, `macos-latest`, and `windows-latest` on every push and pull request.

---

## Release History

- **v0.7.0:** Removed the 7 superseded skills and their design records to adopt `mattpocock/skills` upstream, marked `go-ahead` deprecated pending [#56](https://github.com/Kinasr/skills/issues/56), shrank validator checks to `go-ahead`, and added the uninstall checklist, `@AGENTS.md` recipe, and both planning chains.

---

## License

MIT License — see [LICENSE](LICENSE) (`Copyright (c) 2026 kinasr`).

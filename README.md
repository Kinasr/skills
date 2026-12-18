# Kinasr Skills (`kinasr-skills`)

Guardrail and review companion skills for AI coding agents, designed to run alongside [`mattpocock/skills`](https://github.com/mattpocock/skills).

## Scope

`kinasr-skills` complements `mattpocock/skills` rather than duplicating its workflow orchestration, setup, triage, or ticket-slicing skills. Shipped and planned skills here focus on security guardrails, PR landing/review-fix loops, structured debate, cross-model jury review, and guardrailed optimization.

- **Zero symlinks:** Whole-plugin layout (`skills/` plus sibling `shared/references/`) with zero symlinks, compatible with macOS, Linux, and Windows checkouts.
- **Explicit user control:** Skills declare `disable-model-invocation: true`, never auto-invoke sibling skills, and require explicit user confirmation on external mutations.

---

## Skills

| Skill | Status | Purpose |
| --- | --- | --- |
| `go-ahead` | Shipped (**Deprecated**) | Orchestrate unblocked `ready:direct` ticket waves across isolated worktrees, run one Adversarial PR Review pass, and open one combined PR (`Closing Rule`, never auto-merging). Deprecated until [#56](https://github.com/Kinasr/skills/issues/56) replaces it; requires `.agents/work-tracking.md` (see the `Schema: 1` config format at commit [`b96e710`](https://github.com/Kinasr/skills/tree/b96e710#on-demand-skill-configuration-agentswork-trackingmd-or-claudework-trackingmd) or [design spec](docs/designs/go-ahead.md)). |
| Security Guard | Planned ([#53](https://github.com/Kinasr/skills/issues/53)) | Deterministic snapshot/verify security-envelope script and hooks. |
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

Copy `plugin.json`, `README.md`, `LICENSE`, `skills/`, and `shared/` into your local Antigravity plugins directory, keeping `skills/` and `shared/` as siblings (`<dest>/skills/<name>/...` and `<dest>/shared/references/...`) so `../../shared/references/` links resolve:

- **macOS / Linux:** `~/.gemini/config/plugins/kinasr-skills/`
- **Windows:** `%USERPROFILE%\.gemini\config\plugins\kinasr-skills\`

> **Note:** Standalone Antigravity IDE lacks `invoke_subagent`, so `go-ahead` names the top-ranked unblocked `ready:direct` ticket and halts.

### Claude Code

```sh
claude plugin marketplace add Kinasr/skills && claude plugin install kinasr-skills@kinasr-skills
```

Invoke shipped skills manually using `/kinasr-skills:<skill>`.

### Whole-Plugin Install Only

Supported installs are **whole-plugin installs only** (`agy plugin install`, `claude plugin install`, or copying the full plugin folder with `skills/` and `shared/` as siblings). Skills may reference files under `shared/references/`, which breaks `npx skills add --skill <name>` because it copies only a single `skills/<name>/` folder. Per-skill and multi-harness packaging moves to [#2](https://github.com/Kinasr/skills/issues/2).

### Manual Upgrades

Before copying an updated release into `~/.gemini/config/plugins/kinasr-skills/` (or `%USERPROFILE%\.gemini\config\plugins\kinasr-skills\`), **delete the existing plugin directory first** so obsolete files do not remain behind, and follow the [Local Uninstall Checklist](#local-uninstall-checklist) if upgrading from `v0.6.0` or earlier.

---

## Local Validation

Requires **Node.js 20+** (zero external npm dependencies). Run the repository validator and test suite locally:

```sh
node scripts/validate-repo.mjs && node --test scripts/validate-repo.test.mjs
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

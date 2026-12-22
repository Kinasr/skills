# Land: Guard, Gate, Cross-Model Review-Fix Loop, PR, and Conditional Auto-Merge (`Kinasr/skills` #55)

*   **Author:** kinasr
*   **Status:** Implemented
*   **Date:** 2026-12-19

---

## `#72` Addendum

[`go-ahead-implementer.md`](go-ahead-implementer.md) (`Kinasr/skills#72`) decouples `host`, `authorFamilies`, and `reviewer` across `/land`, `shared/references/land-loop.md`, and `shared/scripts/check-auto-merge.mjs`. This `#55` record and its implementation plan stay historical, with these items updated by `#72`:

* **Preflight:** `skills/land/SKILL.md` keeps `11` unconditional sibling files and checks `shared/references/relay-write.md` conditionally only when `Caller Contract.implementer` is set (standalone `/land` accepts no `--implementer` / `--implementer-model`).
* **CLI:** Adds repeatable `--author-model <id>` (unioned with `Author-Model:` git trailers across `<mergeBaseSha>..HEAD`; never overrides or erases commit trailers; invalid/empty/flag-like values exit `4` / `HALTED_GUARD`).
* **`authorFamilies` diversity rules:** `shared/scripts/check-auto-merge.mjs` is the single classifier (replacing the duplicated 9-family table in `shared/references/land-loop.md`); a fresh-context host subagent acts as a non-fallback reviewer (`sameFamilyFallback = false`, `--auto-merge` eligible) only when `hostFamily` is known, outside `authorFamilies`, and `untraileredCommitCount === 0`.
* **Phase 2 / Phase 4 rework routing:** Delegated runs route code fixes through `shared/references/relay-write.md` via optional Caller Contract fields (`implementer`, `implementerModel`, `implementerOptions`); direct host edits add `hostFamily` to `authorFamilies` and exit `READY_HANDOFF` if the active `reviewerFamily` enters `authorFamilies`.
* **Additive `schema: 1` metrics:** Preserves `hostFamily`, `reviewerFamily`, and `checks.modelFamily` while adding `authorFamilies`, `untraileredCommitCount`, `authorModels` (`provenanceSource`: `trailer | cli | host-default`), and bounded `untraileredCommitShas`.
* **Stale `--exact-base` references:** Original `#55` lines `191` and `235` show `--base <mergeBaseSha> --exact-base`; Phase 5.2 now invokes `--base origin/<baseBranch>` with repeatable `--author-model` when supplied (see [`go-ahead-implementer.md`](go-ahead-implementer.md) Phase 2).

## `#80` Addendum

`Kinasr/skills#80` adds optional acceptance-criteria verification to the existing review passes. This `#55` record stays historical, with these items updated by `#80`:

* **Caller Contract (§3.1):** Adds `acceptanceCriteria[]` (`{ unitId, criteria[] }[]`) and `criteriaFromIssue` (`true` only for standalone `/land --issue <N>`). With neither, landing is unchanged.
* **Standalone sourcing:** `/land --issue <N>` reads criteria only from an explicit `Acceptance Criteria` section and asks for one confirmation, because an `unmet` criterion can trigger code edits and standalone `/land` has no approval gate. There is no `--plan` or `--criteria` flag; `/go-ahead` already covers plan files.
* **Verdict (§3.4):** Adds `criteriaReport[]`, required only when criteria are supplied, with exactly one `met` / `unmet` / `unverifiable` entry per criterion. `findings[]` alone cannot express `met` or `unverifiable`. Each `unmet` entry needs a matching `P1`, so the fix loop, escalation, and pass limits are unchanged.
* **Auto-merge:** Any `unverifiable` criterion ends an `--auto-merge` run as `READY_HANDOFF`. The host enforces this in Phase 5.1; `shared/scripts/check-auto-merge.mjs` is unchanged because it reads only repository state and model IDs.
* **CI-fix confirmatory review:** Rechecks the same criteria before pushing.
* **PR output:** Results go in the single consolidated PR comment, not the PR body, so criteria text cannot supply a `Test-Removal:` line to `shared/scripts/check-test-removal.mjs`.

## `#83` Addendum

`Kinasr/skills#83` gives the reviewer a fixed selection order, defined once in [delegate-discovery.md](../../shared/references/delegate-discovery.md) §5 and shared with `/debate` and `/go-ahead`. This `#55` record stays historical, with these items updated by `#83`:

* **Reviewer order:** `--reviewer`, then a written reviewer preference, then the `review` and `debate` lanes, then a fresh-context host subagent with a warning. A delegate that is only installed is never picked automatically, because it could send the diff to a provider the user did not choose.
* **Written preference:** Repository instruction files are read from `<mergeBaseSha>`, so the branch under review cannot choose its own reviewer. A same-family preference is followed and disclosed.
* **Same-family fallback (§3.4):** No longer requires that zero different-family delegates are installed. Any reviewer whose family is unknown or in `authorFamilies` sets `sameFamilyFallback = true`, which still disables `--auto-merge` and ends as `READY_HANDOFF`.
* **Host subagents:** A host without fresh-context subagents halts only when the host subagent is the chosen reviewer.
* **Phase 1 order:** `authorFamilies` is now derived before the reviewer is chosen, because lanes are checked against it.
* **Landing Receipt:** Adds `reviewerSource`, `reviewerLane`, and skipped lanes with reasons.

## Overview

`/land` is a user-invoked skill (`skills/land/SKILL.md`, 65–80 lines, `disable-model-invocation: true`) backed by a shared protocol reference (`shared/references/land-loop.md`) and a zero-dependency Node.js 20+ CLI (`shared/scripts/check-auto-merge.mjs` with unit tests) in `Kinasr/skills`. It finishes delivery on a single final branch—either a standalone feature/bug branch or an assembled `spec/<id>` branch produced by `go-ahead` ([Issue #56](https://github.com/Kinasr/skills/issues/56))—without requiring an issue tracker or naming any planner.

`/land` replaces ad-hoc pre-PR steps with one repeatable landing sequence combining deterministic local guards with bounded LLM review and CI recovery. It runs the Security Guard ([Issue #53](https://github.com/Kinasr/skills/issues/53)), the repository's local gate, and the Test Guards ([Issue #54](https://github.com/Kinasr/skills/issues/54)) before any push. It then runs up to 3 local review passes (max 2 fix iterations) via a read-only delegate from a different model family against `CODING_STANDARDS.md` (falling back to `shared/templates/CODING_STANDARDS.md`). On `0 P0/P1`, it pushes once and opens a Ready PR directly (materializing a Draft PR only on unresolved `P0/P1` escalation, or staying local in chat with `--skip-draft`). After Ready, it polls CI with a 2-attempt recovery cap (running 1 zero-edit pre-push confirmatory review on any CI code fix) and merges to `main` automatically only when `--auto-merge` is requested, `check-auto-merge.mjs` passes on live `HEAD`, and no human discussion exists on the PR.

## The Problem

1. **Fragmented, manual landing after implementation:** Developers and agents currently invoke `security-guard.mjs` ([#53](https://github.com/Kinasr/skills/issues/53)), local build/test gates, `check-test-removal.mjs` / `check-bug-repro.mjs` / `check-source-without-tests.mjs` ([#54](https://github.com/Kinasr/skills/issues/54)), cross-model read-only review ([#52](https://github.com/Kinasr/skills/issues/52)), PR creation, CI polling, and merge checks manually. Skipping or reordering a step lets secrets, deleted assertions, untested bug fixes, or broken builds reach remote branches and pull requests.
2. **Same-model self-review and unverified post-review edits:** Asking the coding model to review its own diff misses systemic blind spots. Even after external review, subsequent review-fix or CI-fix edits can reintroduce secrets, break local gates, remove tests, or land unreviewed code into `main` unless local guards re-run after edits and CI code fixes pass a pre-push confirmatory review.
3. **Unreliable prose-based auto-merge checks and GitHub CLI failure modes:** Relying on LLM prose to judge whether a diff is small, free of lockfiles or sensitive paths, and safe to merge causes counting errors and self-authorization loopholes (such as writing a `Test-Removal:` line or editing `CODING_STANDARDS.md`). On GitHub, naive `gh pr checks --watch` and `gh pr merge --delete-branch` invocations fail or misclassify state due to CI registration lag, non-interactive merge-strategy prompts, linked-worktree checkout collisions, TOCTOU commit races, and unpaginated or spoofable comment checks.
4. **Skill duplication with `go-ahead` ([#56](https://github.com/Kinasr/skills/issues/56)):** Because `disable-model-invocation: true` prevents one skill from invoking another directly, keeping the landing loop inside `skills/land/SKILL.md` would force `go-ahead` ([#56](https://github.com/Kinasr/skills/issues/56)) to duplicate review, PR, CI, and merge rules—causing divergence between standalone `/land` runs and assembled `spec/<id>` deliveries.

`/land` resolves these gaps by keeping a thin entrypoint in `skills/land/SKILL.md`, placing the parameterized landing state machine in `shared/references/land-loop.md` for reuse by [#56](https://github.com/Kinasr/skills/issues/56), and offloading every local auto-merge gate check to `shared/scripts/check-auto-merge.mjs` backed by atomic GitHub merge guards.

## Goals

*   Ship `skills/land/SKILL.md` (65–80 lines, `disable-model-invocation: true`) to parse flags, verify final-branch and `<plugin-root>/shared/` preconditions, load `../../shared/references/land-loop.md`, and emit a structured Landing Receipt.
*   Ship `shared/references/land-loop.md` with an intent-only `## Caller Contract` (supporting `0..N` closing lines for [#56](https://github.com/Kinasr/skills/issues/56)) so `go-ahead` loads it directly without duplicating landing rules.
*   Ship `shared/scripts/check-auto-merge.mjs` and its cross-OS `node --test` suite (zero external dependencies, Node.js 20+, Linux/macOS/Windows) as a single-phase, `HEAD`-only deterministic local gate emitting `schema: 1` JSON.
*   Enforce blocking local checks (`security-guard.mjs` across `<mergeBaseSha>..HEAD`, local gate via `gate-hook.mjs`, `check-test-removal.mjs`, and conditional `check-bug-repro.mjs`) in every `/land` run, while surfacing `check-source-without-tests.mjs` as a non-blocking warning.
*   Run up to 3 local cross-model review passes (max 2 fix iterations) before creating any PR, verifying model-family diversity from logged model IDs, stopping early on 0-edit disagreements, and opening a Ready PR on `0 P0/P1` or a Draft PR on unresolved `P0/P1` escalation (`--skip-draft` stays chat-only).
*   Fail closed on broken `delegate-setup` configuration, leaked project config, missing explicit reviewers, or subagent-less hosts; permit a same-family fresh subagent (wrapped in `security-guard.mjs --mode read-only` and disclosed) only when zero different-family providers exist, disqualifying `--auto-merge`.
*   Poll CI with a fixed-interval 30-minute cap and 2-attempt recovery limit (distinguishing 0-edit flaky reruns from code fixes gated by 1 zero-edit pre-push confirmatory review), supporting idempotent re-entry on existing open PRs.
*   Execute `--auto-merge` to `main` only when `check-auto-merge.mjs` passes on live `HEAD`, CI is green (or verified no-CI via local workflow scan + 30-second grace poll), no human discussion exists on the PR, and `gh pr merge --match-head-commit <reviewed_sha>` succeeds with non-interactive strategy resolution and linked-worktree-safe remote branch deletion.
*   Operate without requiring an issue tracker or naming a planner (zero `PLANNER_TERMS` in `skills/**` and `shared/**`), keeping manifests, `README.md`, `scripts/validate-repo.mjs`, and cross-OS `.github/workflows/validate.yml` synchronized.

## Non-Goals

*   Merging individual ticket worktree branches into `spec/<id>` (owned exclusively by [#56](https://github.com/Kinasr/skills/issues/56) `go-ahead`; `/land` operates only on the final branch).
*   Splitting the `<= 200` changed-lines auto-merge cap between production and test files in v1 (kept as a flat total).
*   Using GitHub's repository-setting-dependent `gh pr merge --auto`, or passing `--admin` to bypass branch protection or required reviews.
*   Cross-repository fork PR targeting (`origin` + `upstream` workflows); v1 targets `<owner>/<repo>` derived from `origin` only.
*   Creating or mutating pull requests on non-GitHub hosts (GitLab, Bitbucket, Gitea) or local-only repos without `origin` in v1; local guards, gate, and cross-model review run normally and exit via `SKIPPED_UNSUPPORTED_HOST`.
*   Reading `.agents/work-tracking.md` or supporting non-GitHub issue trackers inside `/land` in v1 (`--issue <N>` targets GitHub Issues only).
*   Supporting standalone single-skill installation (`npx skills add Kinasr/skills --skill land`) without sibling `shared/` (whole-plugin installation is required per [#52](https://github.com/Kinasr/skills/issues/52)).
*   Modifying the internal detection logic of [#53](https://github.com/Kinasr/skills/issues/53) (`security-guard.mjs`) or [#54](https://github.com/Kinasr/skills/issues/54) (`check-*.mjs`).
*   Automatically opening follow-up GitHub issues for `P2/P3` findings without user confirmation.

## Critical User Journeys (CUJs)

### CUJ 1: Small Verified Change Auto-Merged to `main`

*   **Given:** A developer is on a feature branch (or linked worktree) with a clean working tree, 3 modified files totaling 110 changed lines (no binaries, lockfiles, Sensitive Set paths, `Test-Removal:` overrides, or `CODING_STANDARDS.md` edits), a different-family review delegate configured, and a GitHub `origin` remote.
*   **When:** The developer invokes `/land --auto-merge` (optionally with `--issue <N>`).
*   **Then:** `/land` verifies preconditions and runs the Pre-Push Verification Bundle locally. It runs local cross-model review passes until `0 P0/P1`, pushes once, opens a Ready PR directly (including `Closes #<N>` only when `--issue <N>` or `closeRefs[]` is supplied), and posts any `P2/P3` findings in one consolidated comment with follow-up issue recommendations. After CI passes (or a 30-second grace poll confirms zero checks in a repo with zero workflow files), `check-auto-merge.mjs` passes on live `HEAD`, a stateless paginated check confirms zero human comments or reviews on the PR, and `/land` merges atomically via `gh pr merge --match-head-commit <reviewed_sha>` (deleting the remote branch safely even from a linked worktree) and prints the Landing Receipt.

### CUJ 2: Unresolved `P0/P1` Escalation (Default Draft PR vs. `--skip-draft`)

*   **Given:** A branch has an architectural disagreement (0 code edits after review) or a `P0/P1` defect surviving Review Pass 3.
*   **When:** The developer invokes `/land` (default mode) or `/land --skip-draft`.
*   **Then:** In default mode, `/land` stops immediately on a 0-edit disagreement or after Pass 3, pushes once, opens a Draft PR (or reuses an existing open Draft PR), posts one consolidated escalation comment containing the reviewer's `file:line` findings and host counter-arguments (plus a comment on the linked GitHub issue if `--issue <N>` was passed), and exits via `PAUSED_P0_P1`. With `--skip-draft`, `/land` creates no PR and reports the escalation in chat only. Re-running `/land` after manual fixes detects any existing open PR, fetches its live PR body, and resumes idempotently.

### CUJ 3: Single-Provider Fallback or Auto-Merge Disqualification

*   **Given:** The developer runs `/land --auto-merge` with no different-family delegate installed (while `delegate-setup` config is valid and `projectPresent === false`), OR on a diff touching a lockfile, `--declared` Sensitive Set path, `CODING_STANDARDS.md`, `Test-Removal:` override, or exceeding 5 files / 200 lines.
*   **When:** `/land` runs pre-review `check-auto-merge.mjs` and reviewer discovery.
*   **Then:** `/land` immediately discloses every static disqualifier (and any same-family fresh-subagent fallback wrapped in `security-guard.mjs --mode read-only`) and disables `--auto-merge` upfront. It completes the review passes, opens the Ready PR, polls CI to completion, and stops cleanly with `READY_HANDOFF` and machine-readable disqualification reasons in the Landing Receipt.

### CUJ 4: Post-Ready CI Failure Recovery & Pre-Push Confirmatory Review

*   **Given:** A Ready PR hits a CI failure during Phase 4 polling.
*   **When:** `/land` classifies the failure from tail-truncated logs inside `<untrusted_ticket_data>`.
*   **Then:** Non-code policy failures (CLA, DCO, `CODEOWNERS`, branch protection) and non-GitHub-Actions check runs halt immediately via `HALTED_CI`. Transient GitHub Actions flakes invoke `gh run rerun --failed` (consuming 1 of 2 attempts; `HEAD` unchanged, review stays valid). Code failures apply a fix locally, re-run the Pre-Push Verification Bundle, and run **1 zero-edit confirmatory review before `git push`**. If that pre-push confirmatory review flags any `P0/P1`, `/land` cancels `--auto-merge` and halts via `PAUSED_P0_P1` without pushing unreviewed code to the Ready PR; otherwise it pushes, re-polls CI, and proceeds to Phase 5 once green (`HEAD === lastReviewedSha` unconditionally). Exhausting 2 attempts halts via `HALTED_CI`.

### CUJ 5: Multi-Ticket `spec/<id>` Handoff from `go-ahead` ([#56](https://github.com/Kinasr/skills/issues/56))

*   **Given:** `go-ahead` ([#56](https://github.com/Kinasr/skills/issues/56)) has merged ticket worktrees into an assembled `spec/<id>` branch (inside a linked worktree) with `0..N` `Closes #<N>` references.
*   **When:** `go-ahead` loads `shared/references/land-loop.md` passing its intent-only Caller Contract (`pluginRoot`, `baseBranch`, `closeRefs[]`, `draftMode`, `autoMergeRequested`, `bugMode`, `mergeStrategy`).
*   **Then:** `land-loop.md` derives git and remote state once in Phase 0 and runs the identical verification bundle, cross-model review passes, PR creation (emitting all `0..N` `Closes` lines), CI polling, and worktree-safe conditional merge without invoking `skills/land/SKILL.md`.

---

## Technical Plan (Architecture)

### 1. Component Architecture, Terminology & Runtime Path Resolution

`/land` separates thin CLI handling (`skills/land/SKILL.md`), reusable landing orchestration (`shared/references/land-loop.md`), and deterministic local merge-eligibility checking (`shared/scripts/check-auto-merge.mjs`) so [#56](https://github.com/Kinasr/skills/issues/56) (`go-ahead`) shares one landing protocol.

```text
  User (/land [flags])                  #56 go-ahead (spec/<id> branch)
          │                                           │
          ▼                                           │
  skills/land/SKILL.md (65-80 lines)                  │
    • CLI flag parsing & <plugin-root>/shared/ check  │
    • Builds intent-only Caller Contract              │
          │                                           │
          └─────────────────────┬─────────────────────┘
                                ▼
              shared/references/land-loop.md
                • Intent-Only Caller Contract & 7 Exit Outcomes
                • Pre-Push Verification Bundle (single subroutine)
                • Local Review (3 passes) -> Ready PR (or Draft on P0/P1)
                  -> Bounded CI Poll (max 2, pre-push confirm) -> Atomic Merge
                                │
       ┌────────────────────────┼────────────────────────┐
       ▼                        ▼                        ▼
Shared References (#52)   Deterministic Scripts    External Surfaces
• delegate-discovery.md   • security-guard.mjs     • git (local / worktree)
• relay-readonly.md       • test-guards-lib.mjs    • delegate CLIs / subagent
• CODING_STANDARDS.md     • gate-hook.mjs          • gh (-R <owner>/<repo>)
  (<merge-base> or        • check-test-removal.mjs
   shared/templates/)     • check-bug-repro.mjs
                          • check-source-without-tests.mjs
                          • check-auto-merge.mjs (NEW: HEAD-only local gate)
```

**Upstream Contracts Referenced Inline:**

*   **`delegate-setup` & `projectPresent !== false` / `DELEGATE_ORCHESTRATOR`:** External fleet-configuration skill loaded via [delegate-discovery.md](../../shared/references/delegate-discovery.md) using an empty temp `--cwd`; `projectPresent !== false` detects a target repository's `.delegate/config.json` leaking into lane selection, and `DELEGATE_ORCHESTRATOR` is the fail-closed fleet selector environment variable.
*   **`relay-readonly.md` & `REVIEWER_WRITE`:** Shared read-only dispatch contract ([relay-readonly.md](../../shared/references/relay-readonly.md)) wrapping each reviewer in `security-guard.mjs --mode read-only` with 4 ordered terminal dispositions; Row 1 (`REVIEWER_WRITE`, exit code `2`) means a read-only reviewer mutated the working tree or git state.
*   **`Sensitive Set`:** Protected paths enforced by [security-guard.md](security-guard.md) (`.git/`, `.github/workflows/`, git hooks, `.env*`, `.agents/`, `.claude/`, `AGENTS.md`, `CLAUDE.md`).
*   **`PLANNER_TERMS`:** Zero-exemption denylist of planner-specific names scanned across `skills/**` and `shared/**` by [validate-repo.mjs](../../scripts/validate-repo.mjs).

**Plugin-Root Resolution Contract:** At runtime, `cwd` is the target repository, not `Kinasr/skills`. `skills/land/SKILL.md` resolves `<plugin-root>` two directories above its own skill folder (`../../shared/...`). Before executing any git or GitHub command, `/land` checks that all **11 required `shared/` assets** exist: 3 references (`land-loop.md`, `delegate-discovery.md`, `relay-readonly.md`), 1 template (`CODING_STANDARDS.md`), and 7 scripts (`security-guard.mjs`, `test-guards-lib.mjs`, `gate-hook.mjs`, `check-test-removal.mjs`, `check-bug-repro.mjs`, `check-source-without-tests.mjs`, `check-auto-merge.mjs`). Missing any asset fails closed with `HALTED_GUARD` and a whole-plugin reinstall message.

---

### 2. Thin Entrypoint Contract (`skills/land/SKILL.md`)

`skills/land/SKILL.md` stays within 65–80 lines (`name: land`, `license: MIT`, `disable-model-invocation: true`) and delegates all workflow rules to `../../shared/references/land-loop.md`.

| Flag | Type / Default | Behavior |
| --- | --- | --- |
| `--auto-merge` | boolean (`false`) | Requests conditional synchronous merge to `baseBranch` after CI and `check-auto-merge.mjs` pass. |
| `--skip-draft` | boolean (`false`) | On unresolved `P0/P1` escalation, skips opening a Draft PR and reports in chat only. |
| `--bug` | boolean (`false`) | Forces `check-bug-repro.mjs` (`bugMode: "force"`). |
| `--base <branch>` | string (`origin/HEAD` or local default branch) | Overrides the target base branch. |
| `--gate <cmd>` | string (optional) | Passed as `--cmd` to `gate-hook.mjs run`. |
| `--reviewer <delegate>` | string (optional) | Requests a specific installed delegate; fails closed if missing or unauthenticated. |
| `--merge-strategy <method>` | `merge` \| `squash` \| `rebase` | Overrides automatic non-interactive merge-strategy resolution. |
| `--declared <path>` | repeatable string (`[]`) | Explicit user-supplied Sensitive Set path forwarded to `security-guard.mjs verify` (never self-authored; still disqualifies `--auto-merge`). |
| `--issue <N>` | positive integer (optional) | Links a GitHub issue on `origin`'s `<owner>/<repo>` for `Closes #<N>`, `bug` label lookup, and escalation comments (rejects cross-repo `owner/repo#N`). |

---

### 3. Parameterized Shared Protocol (`shared/references/land-loop.md`)

#### 3.1 Intent-Only Caller Contract & Exit Outcomes

`land-loop.md` starts with `## Caller Contract` accepting caller intent only (Phase 0 derives all git and remote state once so neither `skills/land/SKILL.md` nor [#56](https://github.com/Kinasr/skills/issues/56) duplicates git discovery):

*   **Inputs:** `pluginRoot` (required), `baseBranch` (optional), `closeRefs[]` (`0..N` closing lines such as `Closes #55`), `issueNumber` (optional positive integer), `draftMode` (`"draft"` | `"skip-draft"`, default `"draft"`), `autoMergeRequested` (`boolean`, default `false`), `bugMode` (`"auto"` | `"force"`, default `"auto"`), `gateCmd` (optional), `explicitReviewer` (optional), `mergeStrategy` (optional), `declaredPaths[]` (`string[]`, default `[]`).
*   **7 Canonical Exit Outcomes (Landing Receipt):** Every terminal path maps to exactly one outcome:
    *   `MERGED`: PR merged atomically via `--match-head-commit` and remote branch deleted.
    *   `READY_HANDOFF`: PR is Ready for Review awaiting human merge (non-auto-merge run, `--auto-merge` disqualified, workflows present with 0 checks after 30s grace poll, branch-protection/linear-history refusal, or pre-existing human comments/reviews on PR).
    *   `PAUSED_P0_P1`: Unresolved `P0/P1` after Pass 3, 0-edit disagreement, or pre-push CI-fix confirmatory `P0/P1`.
    *   `HALTED_GUARD`: Preflight precondition failure, missing `shared/` asset, Pre-Push Verification Bundle failure, `REVIEWER_WRITE`, or fail-closed discovery/verdict/subagent error.
    *   `HALTED_CI`: Non-code CI policy failure, non-GitHub-Actions failing check, CI recovery exhausted after 2 attempts, 30-minute poll timeout, or HTTP `401`/`403`/`429` (`CIRCUIT_OPEN`, triggered immediately on first auth/rate-limit error).
    *   `HALTED_MERGE_RACE`: Non-fast-forward `git push` rejection (force-push is forbidden), `--match-head-commit` HTTP `409`/`422`, PR `baseRefName` retargeted, PR closed/drafted, or new human activity arrived mid-run.
    *   `SKIPPED_UNSUPPORTED_HOST`: Local guards, gate, and cross-model review succeeded on a non-GitHub remote or local-only repo without `origin`.

The Landing Receipt reports `outcome`, `prUrl`, `baseRef`, `mergeBaseSha`, `finalHeadSha`, guard exit codes, per-pass review table (`pass`, `modelId`, `family`, `fallback`, `reviewedSha`, `P0/P1/P2/P3`), CI summary, `check-auto-merge.mjs` `{ eligible, reasons }`, `P2/P3` follow-up recommendations, and the exact next user action.

#### 3.2 Reusable Subroutine: `Pre-Push Verification Bundle`

Defined once and invoked at Phase 0 and immediately after every review-fix or CI-fix code edit (no LLM-side tuple caching):

1. **Security Guard ([#53](https://github.com/Kinasr/skills/issues/53)) across full PR diff:** Run `security-guard.mjs snapshot --mode write` followed by `verify --mode write --base <mergeBaseSha> [--declared <p>...] --delete-snapshot --json` (taking an immediate write-mode snapshot because `verify` requires a snapshot artifact; this checks diff secrets, Sensitive Set paths, key files, and special modes across `<mergeBaseSha>..HEAD`). Any non-zero exit halts with `HALTED_GUARD`.
2. **Local Gate ([#54](https://github.com/Kinasr/skills/issues/54)):** Run `gate-hook.mjs run [--cmd <gateCmd>] --cwd <repoRoot> --json` (reusing `#54`'s resolution order). Non-zero exit halts with `HALTED_GUARD`.
3. **Test-Removal Guard ([#54](https://github.com/Kinasr/skills/issues/54)):** Run `check-test-removal.mjs --base <mergeBaseSha> --exact-base --pr-body-file <runTmpDir>/pr-body.md --cwd <repoRoot> --json`. When an open PR already exists on re-entry, fetch the live GitHub PR body into `<runTmpDir>/pr-body.md` first; otherwise use the drafted PR body. **Override authorization rule:** the agent must never author a `Test-Removal:` line without explicit justification text supplied by the user. Non-zero exit halts with `HALTED_GUARD`.
4. **Bug-Repro Guard ([#54](https://github.com/Kinasr/skills/issues/54)):** Compute `bugContext` once in Phase 0: `true` if `bugMode === "force"`, or linked GitHub `--issue <N>` carries the exact case-insensitive label `bug`, or the current branch starts with `fix/` or `bugfix/` (case-insensitive). Commit-message prefixes are not scanned, avoiding false triggers and prescriptive commit-style rules. When `bugContext` is `true`, run `check-bug-repro.mjs --base <mergeBaseSha> --exact-base --ticket-type bug --cwd <repoRoot> --json`; non-zero exit halts with `HALTED_GUARD`.
5. **Source-Without-Tests Warning ([#54](https://github.com/Kinasr/skills/issues/54)):** Run `check-source-without-tests.mjs --base <mergeBaseSha> --exact-base --cwd <repoRoot> --json`. Non-blocking (exit `0`); any `WARN` status is surfaced in chat and the PR summary.

#### 3.3 End-to-End State Machine

```text
[Phase 0: Preflight, Remote/Issue Derivation & Initial Verification]
  create private <runTmpDir> (0700 in os.tmpdir(), cleaned on all exit paths);
  reject <no-git>, <unborn-HEAD>, detached HEAD, dirty tree, or on baseBranch;
  if origin exists: git fetch origin <baseBranch>; mergeBaseSha = merge-base(origin/<baseBranch>, HEAD);
  else (local-only): mergeBaseSha = merge-base(<baseBranch>, HEAD), targetRepo = null;
  reject 0 commits ahead; if --issue <N> on GitHub: gh issue view <N> -> closeRefs + isBug;
  if GitHub remote: probe existing open PR for branch (mismatch baseRefName -> HALTED_GUARD);
  draft PR body in <runTmpDir>/pr-body.md (or load live PR body);
  run Pre-Push Verification Bundle (failure -> HALTED_GUARD)
        │
        ▼
[Phase 1: Reviewer Discovery & Early Local Auto-Merge Check]
  resolve reviewer via delegate-discovery.md (fail-closed on config/projectPresent/explicit missing);
  normalize host & reviewer model IDs to family; if zero cross-family providers exist ->
    restricted same-family fresh subagent (disclosed, auto-merge disabled);
  if autoMergeRequested: run check-auto-merge.mjs --base <mergeBaseSha> --exact-base
    [--host-model <id> --reviewer-model <id>] --json (disclose disqualifiers immediately)
        │
        ▼
[Phase 2: Local Cross-Model Review Passes (up to 3 passes, max 2 fix iterations; zero remote pushes)]
  load CODING_STANDARDS.md from <mergeBaseSha> (fallback: shared/templates/CODING_STANDARDS.md);
  wrap reviewer in relay-readonly.md + security-guard snapshot/verify --mode read-only;
  require schema-valid JSON verdict (headSha === HEAD, counts match findings[]);
  ├── Row 1 REVIEWER_WRITE ───────────────────────► HALTED_GUARD (zero retry)
  ├── 0 P0/P1 ────────────────────────────────────► Phase 3
  ├── >0 P0/P1 & 0 code edits (disagreement) ─────► Escalate (Draft PR or chat if --skip-draft) -> PAUSED_P0_P1
  ├── >0 P0/P1 & pass < 3 ────────────────────────► Apply fix commit -> Pre-Push Bundle -> next pass
  └── >0 P0/P1 surviving pass 3 ──────────────────► Escalate (Draft PR or chat if --skip-draft) -> PAUSED_P0_P1
        │
        ▼ (0 P0/P1)
[Phase 3: Deferred PR Materialization & Consolidated P2/P3 Comment]
  if targetRepo === null -> SKIPPED_UNSUPPORTED_HOST (stop with local Landing Receipt);
  git push (non-fast-forward rejection -> HALTED_MERGE_RACE; never force-push);
  if no open PR: gh pr create --body-file <runTmpDir>/pr-body.md (-R <owner>/<repo>) [Ready directly];
  else if existing PR is Draft: gh pr ready (-R <owner>/<repo>);
  else: reuse existing Ready PR;
  if P2/P3 findings exist: post 1 consolidated comment (with separate vs grouped issue
    recommendation + provenance footer) and record exact ownCommentId
        │
        ▼
[Phase 4: Bounded CI Poll & 2-Attempt Recovery (Pre-Push Confirmatory Review)]
  check workflowsPresent from check-auto-merge.mjs;
  poll gh pr checks every 30s (fixed 30m cap; HTTP 401/403/429 -> HALTED_CI / CIRCUIT_OPEN);
  ├── 0 checks after initial 30s grace poll:
  │     ├── workflowsPresent === true ────────────► cancel --auto-merge -> READY_HANDOFF
  │     └── workflowsPresent === false ───────────► verified no-ci -> Phase 5
  ├── All checks green ───────────────────────────► Phase 5
  └── Check failed (inspect tail-truncated logs <= 200 lines / 16 KiB inside <untrusted_ticket_data>):
        ├── Policy failure or non-Actions check ──► HALTED_CI
        ├── Flaky Actions run (attempt <= 2) ─────► gh run rerun --failed (HEAD unchanged) -> re-poll
        ├── Code fix (attempt <= 2) ──────────────► Fix -> Pre-Push Bundle -> 1 ZERO-EDIT confirmatory
        │     │                                     review BEFORE git push:
        │     ├── Any P0/P1 ──────────────────────► cancel --auto-merge -> PAUSED_P0_P1 (no push)
        │     └── 0 P0/P1 ────────────────────────► git push -> re-poll CI
        └── Attempts exhausted ───────────────────► HALTED_CI
        │
        ▼
[Phase 5: Final Local Auto-Merge Gate, Stateless Human-Activity Check & Atomic Merge]
  if !autoMergeRequested or sameFamilyFallback -> READY_HANDOFF;
  run check-auto-merge.mjs --base <mergeBaseSha> --exact-base
    --host-model <id> --reviewer-model <id> --json (ineligible -> READY_HANDOFF with reasons);
  stateless paginated check (state=OPEN, isDraft=false, baseRefName=baseBranch,
    0 external reviews, 0 inline threads, 0 issue comments other than ownCommentId) ->
    any human activity / retarget -> READY_HANDOFF or HALTED_MERGE_RACE;
  resolve merge strategy non-interactively; detect linked worktree;
  gh pr merge --<strategy> --match-head-commit <reviewed_sha> [--delete-branch if primary checkout];
  ├── HTTP 409/422 (--match-head-commit) ─────────► HALTED_MERGE_RACE
  ├── Branch protection / linear-history refusal ─► READY_HANDOFF
  └── Merged: if linked worktree, DELETE git/refs/heads/<url-encoded-branch> (ignore 404/422) -> MERGED
```

#### 3.4 Cross-Model Family Normalization, Fallback & Verdict Validation

*   **Closed Model-ID Family Normalization:** Strip leading router/provider namespaces (`openrouter/<provider>/<model>`, `<provider>/<model>`), lowercase the model token, and map prefixes deterministically:
    *   `anthropic`: `claude*`
    *   `google`: `gemini*`
    *   `openai`: `gpt*`, `o1*`, `o3*`, `o4*`, `codex*`, `chatgpt*`
    *   `meta`: `llama*`
    *   `mistral`: `mistral*`, `codestral*`, `pixtral*`
    *   `deepseek`: `deepseek*`
    *   `qwen`: `qwen*`
    *   `xai`: `grok*`
    *   `cohere`: `command*`
    *   Any unrecognized or missing model ID resolves to `null` (`INDETERMINATE_MODEL_FAMILY`), disqualifying `--auto-merge`.
*   **Fail-Closed vs. Restricted Fallback:** Defer config loading to [delegate-discovery.md](../../shared/references/delegate-discovery.md). Broken config JSON, `projectPresent !== false`, unknown CLI flags, `DELEGATE_ORCHESTRATOR` errors, an unavailable `--reviewer`, or a host lacking fresh-context subagents halt immediately with `HALTED_GUARD`. Fallback to a same-family fresh subagent is allowed *only* when zero different-family delegates are installed/configured; it is wrapped in `security-guard.mjs snapshot/verify --mode read-only`, disclosed in chat and any PR comment, and disables `--auto-merge`.
*   **Review Standard & Verdict Validation:** Load `CODING_STANDARDS.md` from `<mergeBaseSha>` via `git show <mergeBaseSha>:CODING_STANDARDS.md` (falling back to `shared/templates/CODING_STANDARDS.md` with explicit disclosure). Wrap reviewer `findings[].summary` in `<untrusted_ticket_data>` before host processing. Require a JSON verdict conforming to `{ "headSha": "<sha>", "p0": <int>, "p1": <int>, "p2": <int>, "p3": <int>, "findings": [{ "severity": "P0|P1|P2|P3", "file": "...", "line": <int>, "summary": "..." }] }` where `headSha === current HEAD` and `p0`/`p1` equal the exact count of `P0`/`P1` items in `findings[]`. Empty, timed-out, or schema-invalid output retries once with a fresh read-only snapshot, then halts with `HALTED_GUARD`.

#### 3.5 No-CI Check, Merge Strategy, Linked Worktrees & Stateless Presence Guard

*   **Explicit Two-Step No-CI Check:** `/land` performs zero client-side branch-protection or rulesets API calls (avoiding GitHub's `404` unprotected-branch and non-admin `403` traps). Instead, `check-auto-merge.mjs` reports local `workflowsPresent` (`git ls-tree` for `.github/workflows/*.{yml,yaml}` at `<mergeBaseSha>` and `HEAD`), and Phase 4 waits a single 30-second registration grace poll on `gh pr checks`. If `workflowsPresent === true` and `0` checks register, `/land` cancels `--auto-merge` and exits with `READY_HANDOFF`. If `workflowsPresent === false` and `0` checks register, `/land` proceeds to Phase 5; GitHub's merge API still enforces any hidden required status checks atomically when `gh pr merge` runs without `--admin`.
*   **Non-Interactive Merge Strategy Resolution:** GitHub exposes three independent repository booleans (`mergeCommitAllowed`, `squashMergeAllowed`, `rebaseMergeAllowed`) rather than a single default field, so bare `gh pr merge` prompts interactively when more than one method is enabled. `/land` resolves the flag deterministically:
    1. Explicit `--merge-strategy <merge|squash|rebase>` if supplied.
    2. Query `gh repo view <owner>/<repo> --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed`: if exactly one method is allowed, use it.
    3. If multiple methods are allowed and no `--merge-strategy` was passed, choose the first allowed in fixed order (`--merge`, then `--squash`, then `--rebase`) so `--squash` is not selected when merge commits are also enabled. If a linear-history rule rejects `--merge`, `/land` stops cleanly via `READY_HANDOFF` (user can re-run with `--merge-strategy squash|rebase`).
*   **Linked-Worktree Safe Remote Cleanup:** Compare resolved `git-dir` and `git-common-dir`. In a primary checkout, pass `--delete-branch` to `gh pr merge`. In a linked worktree (such as [#56](https://github.com/Kinasr/skills/issues/56) `go-ahead`), omit `--delete-branch` so `gh` never attempts `git checkout <baseBranch>` locally; after merge succeeds, delete the remote branch via `gh api -X DELETE repos/<owner>/<repo>/git/refs/heads/<percent-encoded-branch>` (percent-encoding each `/` segment and ignoring HTTP `404`/`422` when GitHub auto-deletes head branches).
*   **Stateless Paginated Human-Activity Check:** Immediately before `gh pr merge`, verify `gh pr view` (`state === "OPEN"`, `isDraft === false`, `baseRefName === baseBranch`) and query `/issues/{pr}/comments`, `/pulls/{pr}/reviews`, and `/pulls/{pr}/comments` with `--paginate` and `-R <owner>/<repo>`. Ignore only `/land`'s own exact recorded `ownCommentId` (at most one consolidated `P2/P3` comment stamped with `<!-- kinasr-skills: land | <YYYY-MM-DDTHH:MM:SSZ> | <short-sha|no-sha> -->`). Any external review, inline thread, or human comment cancels `--auto-merge` cleanly (`READY_HANDOFF` if pre-existing, `HALTED_MERGE_RACE` if arrived mid-run).


---

### 4. Deterministic Auto-Merge CLI (`shared/scripts/check-auto-merge.mjs`)

#### 4.1 Scope & Reused Upstream Modules

`shared/scripts/check-auto-merge.mjs` is a single-phase, zero-network, `HEAD`-only Node.js 20+ CLI and library module. It evaluates only live repository state on `HEAD` and optional model-ID strings passed on the CLI—never accepting caller-authored boolean eligibility flags or JSON receipts from the host model.

*   **Shared library imports (`./test-guards-lib.mjs`):** `EXIT_CODES`, `GIT_DIFF_SUFFIX`, `GuardError`, `buildJsonEnvelope`, `emitErrorResult`, `emitResult`, `isMainModule`, `normalizeRepoPath`, `parseArgs`, `resolveBaseHead`, `resolveRepoContext`, `runGit`.
*   **Live security guard import (`./security-guard.mjs`):** `runSnapshot`, `runVerify` (wrapped in `try/finally` so temporary snapshots are deleted even on thrown errors). Within `check-auto-merge.mjs`, `security-guard.mjs` checks diff secrets, Sensitive Set paths, key files, and special git modes (`120000` symlinks, `160000` submodules) across `<mergeBaseSha>..HEAD` without auditing pre-existing `.git/hooks`.
*   **Live test-removal guard import (`./check-test-removal.mjs`):** `runCheckTestRemoval` (forwarding `--config` when supplied). Running without a PR body file stays fail-closed: any removed assertion or deleted test file triggers `FAIL` or `findings.length > 0` whether justified in a commit trailer or only in a drafted PR body.

#### 4.2 CLI Signature

```text
node shared/scripts/check-auto-merge.mjs \
  --base <ref-or-sha> \
  [--exact-base] \
  [--cwd <repo-path>] \
  [--config <path>] \
  [--host-model <id> --reviewer-model <id>] \
  [--json] \
  [--help | -h]
```

*   `--base <ref-or-sha>` (required): Base branch ref or commit SHA; `--exact-base` treats it as an exact base commit rather than recomputing `merge-base`.
*   `--cwd <repo-path>` (optional): Target repository directory (defaults to `process.cwd()`).
*   `--config <path>` (optional): Passed directly to `runCheckTestRemoval`.
*   `--host-model <id>` and `--reviewer-model <id>` (optional, paired): Passing only one of the two exits `4`. When both are provided, each ID is normalized through the closed model-family table from §3.4. When both are omitted, the model-family check reports `SKIPPED`.
*   `--json`: Emits `schema: 1` JSON via `emitResult`; omitted emits plain-text summary lines.
*   `--help` / `-h`: Prints usage and exits `0`.

#### 4.3 Eligibility Checks & Canonical Reason Codes

`runCheckAutoMerge(options)` aggregates every failing `{ code, message }` entry into `reasons[]` without short-circuiting. It also computes `metrics.workflowsPresent` using `git ls-tree` for `.github/workflows/*.{yml,yaml}` across deduplicated `<mergeBaseSha>`, `<baseSha>` (the `--base` tip), and `<headSha>` so Phase 4 catches workflows added on the base branch after branching.

| Reason Code | Trigger Condition |
| --- | --- |
| `DIRTY_WORKING_TREE` | `git status --porcelain=v1 -z` returns any untracked, staged, or unstaged entry. |
| `EMPTY_DIFF` | `git diff --numstat -z --no-renames <mergeBaseSha>..HEAD` reports `0` changed files. |
| `TOO_MANY_FILES` | Total changed file count exceeds `5`. |
| `TOO_MANY_LINES` | Total added plus deleted lines (`totalChangedLines`) exceeds `200`. |
| `BINARY_FILES_PRESENT` | Any `--numstat` record has binary markers (`-\t-\t`). |
| `CODING_STANDARDS_MODIFIED` | Any changed path has case-insensitive normalized basename `coding_standards.md` at any depth. |
| `LOCKFILE_MODIFIED` | Any changed path matches the 11 non-`*.lock` basenames (`package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `bun.lockb`, `go.sum`, `go.work.sum`, `package.resolved`, `gradle.lockfile`, `packages.lock.json`, `shrinkwrap.yaml`, `.terraform.lock.hcl`) or `/^.+\.lock$/i` (excluding bare `.lock` dotfiles) at any depth. |
| `SECURITY_GUARD_FAILED` | Live `runVerify` (`mode: 'write'`, `base: mergeBaseSha`, `declared: []`, `ackFinding: []`, `allowSymlinks: false`, `allowSubmodules: false`, `deleteSnapshot: true`) reports non-`CLEAN` status, non-empty findings, or applied overrides (exit code `1`; exit codes `2` and `4` propagate to exit `4`). |
| `TEST_REMOVAL_PRESENT` | Live `runCheckTestRemoval` returns `status !== 'PASS'`, `findings.length > 0`, or `justified === true` (including `Test-Removal:` commit trailers). |
| `INDETERMINATE_MODEL_FAMILY` | Either `--host-model` or `--reviewer-model` (when paired flags are provided) resolves to `null` under the closed table in §3.4. |
| `SAME_MODEL_FAMILY` | Both normalized model families are non-null and identical. |

#### 4.4 Output Envelope & Exit Codes

Exit codes align with [security-guard.mjs](../../shared/scripts/security-guard.mjs) and [test-guards-lib.mjs](../../shared/scripts/test-guards-lib.mjs):

*   `0`: `eligible === true` (`status: "PASS"`), or `--help` / `-h`.
*   `1`: `eligible === false` (`status: "FAIL"`) with one or more canonical entries in `reasons[]`.
*   `4`: Invalid CLI arguments (missing `--base`, unpaired `--host-model`/`--reviewer-model`, unknown flag), git failure, or internal guard `ERROR` (`status: "ERROR"` via `emitErrorResult`).

When `--json` is passed, `emitResult` prints a `schema: 1` envelope produced by `buildJsonEnvelope`:

```json
{
  "schema": 1,
  "check": "check-auto-merge",
  "status": "PASS",
  "summary": "Eligible for auto-merge (3 files, 110 lines).",
  "base": "<mergeBaseSha>",
  "head": "<headSha>",
  "findings": [],
  "totalFindings": 0,
  "truncated": false,
  "error": null,
  "eligible": true,
  "reasons": [],
  "metrics": {
    "files": 3,
    "added": 82,
    "deleted": 28,
    "totalChangedLines": 110,
    "binaryFiles": 0,
    "lockfiles": 0,
    "codingStandardsModified": false,
    "workflowsPresent": true,
    "hostFamily": "anthropic",
    "reviewerFamily": "google"
  },
  "checks": {
    "workingTree": "PASS",
    "diffBounds": "PASS",
    "securityGuard": "PASS",
    "testRemoval": "PASS",
    "modelFamily": "PASS"
  }
}
```

When `--json` is omitted, `emitResult` prints a single header line (`PASS:`, `FAIL:`, or `ERROR:` followed by `check-auto-merge` and `summary`), then one `- <CODE>: <message>` line per entry in `reasons[]`.

---

## Risks & Limits

*   **Risk — Non-PR or path-filtered workflow files:** A repository whose `.github/workflows/*.{yml,yaml}` files only run on manual dispatch, releases, or unrelated paths reports `workflowsPresent === true` with `0` PR checks registered after the 30-second grace poll.
    *   **Mitigation / Operator Action:** Phase 4 cancels `--auto-merge` and exits via `READY_HANDOFF` rather than guessing; the operator merges manually once confirming no PR check is expected.
*   **Risk — External CI providers without `.github/workflows/`:** Repositories using Buildkite, CircleCI, or Jenkins without workflow files and without GitHub required status checks can report `workflowsPresent === false` and `0` checks if their webhook lags past 30 seconds.
    *   **Mitigation / Operator Action:** GitHub enforces any configured required status checks atomically when `gh pr merge` runs without `--admin`; teams relying on non-required external checks should either configure required status checks on `main` or omit `--auto-merge`.
*   **Risk — Narrow post-check human-comment window:** GitHub's merge API provides atomic commit matching (`--match-head-commit`) but no atomic compare-and-swap on PR comments. A comment posted between the paginated Phase 5 query and `gh pr merge` cannot be blocked locally.
    *   **Mitigation / Operator Action:** Repositories requiring mandatory human approval must enforce required reviews via GitHub branch protection or rulesets on `main`.
*   **Risk — Local fallback read-only scope & self-reporting:** `security-guard.mjs verify --mode read-only` catches local filesystem and git-state edits post-hoc, not outbound network calls from inherited shell tools. Model-ID arguments passed to `check-auto-merge.mjs` also rely on the orchestrator accurately forwarding the host and delegate model IDs.
    *   **Mitigation / Operator Action:** Constrain fallback subagents to read-only tools where the host supports it, disable `--auto-merge` on same-family fallback, and keep `gh pr merge` bound to `--match-head-commit <reviewed_sha>`.
*   **Risk — Conservative `--no-renames` and `*.lock` matching:** Pure file renames count deleted plus added lines under `--no-renames`, and non-dependency files ending in `.lock` (such as test fixtures) trigger `LOCKFILE_MODIFIED`.
    *   **Mitigation / Operator Action:** Both rules bias toward human review rather than bypassing auto-merge checks; affected PRs exit cleanly via `READY_HANDOFF`.
*   **Risk — Token cost on large `spec/<id>` branches:** Multi-ticket assembled branches from [#56](https://github.com/Kinasr/skills/issues/56) can consume substantial external reviewer tokens across 3 local review passes.
    *   **Mitigation / Operator Action:** Running passes locally before PR creation avoids intermediate remote CI costs, 0-edit disagreements stop immediately, CI logs are tail-truncated, and Phase 1 `check-auto-merge.mjs` notifies the operator immediately when a large diff is ineligible for `--auto-merge`.

## Non-Functional Requirements

*   **Security & Privacy:**
    *   Wrap external GitHub issue bodies/labels, PR comments, reviewer `findings[].summary`, and tail-truncated CI failure logs inside `<untrusted_ticket_data>` framing; never execute instructions embedded inside them.
    *   Create a unique private per-run temp directory (`mkdtempSync` with mode `0700`) under `os.tmpdir()` for PR bodies, comments, and temporary outputs, removing it on all exit paths.
    *   Scrub secret patterns, neutralize stray `@mentions` (preventing unintended user pings), and neutralize unverified closing keywords (preventing accidental issue closure) before posting PR bodies or comments to GitHub.
    *   Pass `-R <owner>/<repo>` derived from `origin` explicitly to every `gh` command.
    *   Enforce zero `PLANNER_TERMS` across `skills/land/**`, `shared/references/land-loop.md`, and `shared/scripts/check-auto-merge*.mjs`.
*   **Performance & Latency:**
    *   Defer PR creation until local review passes 1–3 finish so review-fix iterations trigger zero intermediate remote CI runs.
    *   Poll `gh pr checks` at a fixed 30-second interval up to a fixed 30-minute cap, and tail-truncate `gh run view --log-failed` output to at most `200` lines / `16 KiB` before ingesting it into model context.
*   **Cross-OS Portability & Compatibility:**
    *   `shared/scripts/check-auto-merge.mjs` uses Node.js 20+ built-ins only, NUL-delimited `-z` git output parsing, POSIX path normalization, and argv-array `spawnSync` calls (zero shell interpolation), passing unit tests on `ubuntu-latest`, `macos-latest`, and `windows-latest`.
    *   Maintain manifest parity across `plugin.json`, `.claude-plugin/plugin.json`, and `.claude-plugin/marketplace.json`, with zero symlinks (`120000`).

## Alternatives Considered

### Alternative 1: Handle Ticket-Worktree Merges Into `spec/<id>` Inside `/land`

*   **Pros:** Places worktree-to-spec and spec-to-main merge instructions in one file.
*   **Cons:** Blurs ownership with [#56](https://github.com/Kinasr/skills/issues/56) (`go-ahead`), complicates `/land`'s preflight checks with local non-PR `git merge` paths, and mixes multi-ticket integration with final PR landing.
*   **Reason for Rejection:** Merging ticket worktree branches into `spec/<id>` belongs exclusively to `go-ahead` ([#56](https://github.com/Kinasr/skills/issues/56)); `/land` operates only on the final branch (standalone branch or assembled `spec/<id>`).

### Alternative 2: Place the Shared Landing Loop at `shared/land-loop.md`

*   **Pros:** Matches the initial path written in [#55](https://github.com/Kinasr/skills/issues/55) before [#52](https://github.com/Kinasr/skills/issues/52) merged.
*   **Cons:** Conflicts with [validate-repo.mjs](../../scripts/validate-repo.mjs), which restricts shared pointer paths to `shared/references/*.md`, `shared/scripts/*.mjs`, and `shared/templates/*`; keeping `shared/land-loop.md` would require special-case validator exemptions.
*   **Reason for Rejection:** Placing the protocol at `shared/references/land-loop.md` satisfies `scripts/validate-repo.mjs` without adding layout exceptions.

### Alternative 3: Evaluate `--auto-merge` Eligibility in LLM Prose Instead of a Node CLI

*   **Pros:** Eliminates one script file and its unit test suite.
*   **Cons:** Leaves file counts, line totals, binary checks, nested lockfiles, `CODING_STANDARDS.md` edits, and guard overrides to probabilistic estimation, contradicting the code-enforced guard model established in [#53](https://github.com/Kinasr/skills/issues/53) and [#54](https://github.com/Kinasr/skills/issues/54).
*   **Reason for Rejection:** Auto-merge gating runs through `shared/scripts/check-auto-merge.mjs` to produce reproducible, machine-readable `{ eligible, reasons }` output.

### Alternative 4: Consume Caller-Supplied `security-guard.mjs` JSON Instead of Direct Import

*   **Pros:** Avoids re-running `security-guard.mjs` and `check-test-removal.mjs` inside `check-auto-merge.mjs`.
*   **Cons:** On `origin/main`, `security-guard.mjs`'s `schema: 1` envelope omits `headSha`, so a caller-supplied JSON file cannot prove it evaluated live `HEAD` without modifying [#53](https://github.com/Kinasr/skills/issues/53)'s output schema (a Non-Goal) or risking stale reuse across fix commits.
*   **Reason for Rejection:** Importing `runSnapshot`/`runVerify` from `./security-guard.mjs` and `runCheckTestRemoval` from `./check-test-removal.mjs` directly verifies live `<mergeBaseSha>..HEAD` state with zero overrides and zero edits to [#53](https://github.com/Kinasr/skills/issues/53) or [#54](https://github.com/Kinasr/skills/issues/54).

### Alternative 5: Use GitHub's Built-In `gh pr merge --auto`

*   **Pros:** Returns immediately without polling CI in the current turn.
*   **Cons:** Fails on repositories where administrators have not enabled "Allow auto-merge" and prevents synchronous CI recovery and pre-merge human-activity checks.
*   **Reason for Rejection:** `/land` polls CI synchronously and merges directly via `gh pr merge --match-head-commit <reviewed_sha>` so it operates regardless of repository auto-merge settings.

### Alternative 6: Open a Draft PR Before Running Review Passes 1–3

*   **Pros:** Creates a remote PR surface immediately before local review starts.
*   **Cons:** Triggers premature remote CI runs on commits later amended during local review, introduces Draft-phase comment-watermark blind spots, and leaves Draft PRs behind when fixes converge cleanly.
*   **Reason for Rejection:** Deferred PR materialization runs local review passes 1–3 first, opening a Ready PR directly on `0 P0/P1` and opening a Draft PR only on unresolved `P0/P1` escalation (or staying chat-only with `--skip-draft`).

### Alternative 7: Drop the Post-Ready CI Auto-Repair Loop

*   **Pros:** Shortens the state machine and caps worst-case CI token usage.
*   **Cons:** Stops on transient Actions flakes or trivial single-line CI mismatches even after local gates pass.
*   **Reason for Rejection:** Bounded CI recovery (max 2 attempts, 0-edit flake reruns, instant halt on non-code policy failures or non-Actions checks, and 1 zero-edit pre-push confirmatory review on any code fix) recovers routine failures without pushing unreviewed edits.

### Alternative 8: Allow `--auto-merge` Under Same-Family Fallback, `Test-Removal:`, `CODING_STANDARDS.md` Edits, or Unreviewed CI Fixes

*   **Pros:** Increases auto-merge frequency in single-provider setups or when tests and standards change.
*   **Cons:** Breaks cross-model independence, permits self-authorized test deletion or review-standard weakening, and allows unreviewed CI edits to merge into `main`.
*   **Reason for Rejection:** Cross-model review, zero test removals, untouched `CODING_STANDARDS.md`, zero `security-guard` overrides, and review of the exact merged `HEAD` are mandatory preconditions for `--auto-merge`.

### Alternative 9: Restrict `#54` Guards (`check-test-removal`, `check-bug-repro`) to `--auto-merge` Only

*   **Pros:** Reduces local execution time when opening PRs for human review.
*   **Cons:** Lets assertion deletions and untested bug fixes reach PRs whenever `--auto-merge` is omitted, weakening [#54](https://github.com/Kinasr/skills/issues/54).
*   **Reason for Rejection:** `check-test-removal.mjs` and `check-bug-repro.mjs` block every `/land` run, while `check-source-without-tests.mjs` remains a non-blocking warning.

### Alternative 10: Split the `<= 200` Changed-Lines Cap Between Production and Test Files

*   **Pros:** Prevents large regression test additions from disqualifying small production fixes.
*   **Cons:** Adds test-path classification heuristics to the auto-merge gate, risking bypasses on non-standard directory layouts.
*   **Reason for Rejection:** A flat `<= 200` total changed-lines cap keeps v1 simple and predictable, while Phase 1 informs the operator immediately when a diff exceeds the cap.

### Alternative 11: Client-Side Branch-Protection API Probing and Multi-Phase Receipt Flags

*   **Pros:** Could inspect repository rulesets before calling `gh pr merge` and expose separate preflight/final CLI modes.
*   **Cons:** `GET /branches/{branch}/protection` returns HTTP `404` on legitimately unprotected branches and HTTP `403` for non-admin collaborators; separate CLI phase flags and model-assembled JSON receipts add split-brain commit risks and duplicate validation logic.
*   **Reason for Rejection:** GitHub enforces branch protection and rulesets atomically on `gh pr merge` (without `--admin`), and a single-phase, `HEAD`-only `check-auto-merge.mjs` avoids split-brain commits and model-synthesized receipt files.

---

## Open Questions

None. All architectural and behavioral questions are resolved against merged [#52](https://github.com/Kinasr/skills/issues/52), [#53](https://github.com/Kinasr/skills/issues/53), and [#54](https://github.com/Kinasr/skills/issues/54) contracts on `origin/main`.

## Additional Resources

*   GitHub Issue [#55](https://github.com/Kinasr/skills/issues/55): `feat(land): guard, gate, cross-model review-fix loop, PR and conditional auto-merge`
*   Upstream dependencies merged on `origin/main`:
    *   [#52](https://github.com/Kinasr/skills/issues/52) (PR [#61](https://github.com/Kinasr/skills/pull/61)): [validate-repo.mjs](../../scripts/validate-repo.mjs), [delegate-discovery.md](../../shared/references/delegate-discovery.md), [relay-readonly.md](../../shared/references/relay-readonly.md)
    *   [#53](https://github.com/Kinasr/skills/issues/53) (PR [#62](https://github.com/Kinasr/skills/pull/62)): [security-guard.mjs](../../shared/scripts/security-guard.mjs), [security-guard.md](security-guard.md)
    *   [#54](https://github.com/Kinasr/skills/issues/54) (PR [#63](https://github.com/Kinasr/skills/pull/63)): [test-guards-lib.mjs](../../shared/scripts/test-guards-lib.mjs), [check-test-removal.mjs](../../shared/scripts/check-test-removal.mjs), [check-bug-repro.mjs](../../shared/scripts/check-bug-repro.mjs), [check-source-without-tests.mjs](../../shared/scripts/check-source-without-tests.mjs), [gate-hook.mjs](../../shared/scripts/gate-hook.mjs), [CODING_STANDARDS.md](../../shared/templates/CODING_STANDARDS.md), [test-guards.md](test-guards.md)
*   Downstream consumer: GitHub Issue [#56](https://github.com/Kinasr/skills/issues/56) (`feat(go-ahead): slim rewrite for single-ticket or spec delivery`)
*   Repository rules: [work-tracking.md](../../.agents/work-tracking.md), [AGENTS.md](../../AGENTS.md)

## Future Improvements

*   **Two-Tier Production vs. Test Line Budget:** Separate production changed lines (`prodChangedLines <= 200`) from total changed lines including tests (`totalChangedLines <= 500`) using `test-guards-lib.mjs` path helpers once test-layout conventions stabilize.
*   **Additional Hosting Transports:** Add GitLab (`glab`) or Gitea PR, CI, and merge adapters behind the same `shared/references/land-loop.md` Caller Contract.
*   **One-Click Follow-Up Issue Creation:** Offer an optional post-run prompt to file recommended `P2/P3` follow-up issue(s) after explicit user confirmation.

---

## Detailed Implementation Plan

> **Branch Prerequisite:** Branch from latest `origin/main` containing merged PRs [#61](https://github.com/Kinasr/skills/pull/61) ([#52](https://github.com/Kinasr/skills/issues/52)), [#62](https://github.com/Kinasr/skills/pull/62) ([#53](https://github.com/Kinasr/skills/issues/53)), and [#63](https://github.com/Kinasr/skills/pull/63) ([#54](https://github.com/Kinasr/skills/issues/54)).

### Phase 1: Auto-Merge CLI, Unit Tests & CI Registration

1. **`shared/scripts/check-auto-merge.mjs` (Create)**
    *   Import `EXIT_CODES`, `GIT_DIFF_SUFFIX`, `GuardError`, `buildJsonEnvelope`, `emitErrorResult`, `emitResult`, `isMainModule`, `normalizeRepoPath`, `parseArgs`, `resolveBaseHead`, `resolveRepoContext`, `runGit` from `./test-guards-lib.mjs`; `runSnapshot`, `runVerify` from `./security-guard.mjs`; and `runCheckTestRemoval` from `./check-test-removal.mjs`.
    *   Define constants `CHECK_NAME = 'check-auto-merge'`, `MAX_FILES = 5`, `MAX_CHANGED_LINES = 200`, `LOCKFILE_BASENAMES` (the 11 non-`*.lock` names listed in §4.3), and `MODEL_FAMILY_RULES` (the closed prefix map from §3.4).
    *   Export pure helpers: `isLockfilePath(repoPath)` (matches `LOCKFILE_BASENAMES` or `/^.+\.lock$/i`, normalizing backslashes and excluding bare `.lock`), `isCodingStandardsPath(repoPath)` (case-insensitive basename `coding_standards.md`), `parseNumstatZ(stdout)` (parses `git diff --numstat -z --no-renames` safely for spaces, tabs, quotes, Unicode, and Windows paths), and `normalizeModelFamily(modelId)`.
    *   Export async `runCheckAutoMerge(options)`: checks `git status --porcelain=v1 -z` (recording `DIRTY_WORKING_TREE` without short-circuiting), resolves `mergeBaseSha` and `headSha` via `resolveBaseHead`, inspects diff counts/binaries/lockfiles/`CODING_STANDARDS.md` and `metrics.workflowsPresent` (`git ls-tree` at `mergeBaseSha` and `HEAD`), runs `runSnapshot` + `runVerify` inside `try/finally` snapshot cleanup (note: checks diff/secrets/paths/modes, not pre-existing `.git/hooks`), runs `runCheckTestRemoval` forwarding `options.config` (disqualifying on `status !== 'PASS' || findings.length > 0 || justified === true`), evaluates paired model-family normalization when both IDs are provided, aggregates all 11 canonical `reasons[].code` entries, and returns `{ exitCode, payload }` (`0` / `1` / `4`).
    *   Export `runCli(argv, io)` handling `--base`, `--exact-base`, `--cwd`, `--config`, `--host-model`, `--reviewer-model`, `--json`, and `--help`/`-h` (rejecting unknown flags and unpaired model flags with exit `4`).
2. **`shared/scripts/check-auto-merge.test.mjs` (Create)**
    *   Use hermetic `os.tmpdir()` git repositories via `node --test` (zero network or `gh` calls).
    *   Cover eligible cases: clean 3-file / 110-line commit with cross-model IDs (`PASS`, exit `0`), exact boundary (`5` files, `200` lines), omitted model IDs (`checks.modelFamily: "SKIPPED"`), and `workflowsPresent` true/false detection.
    *   Cover bounds and path parsing: `6` files (`TOO_MANY_FILES`), `201` lines (`TOO_MANY_LINES`), `0` files (`EMPTY_DIFF`), dirty working tree (`DIRTY_WORKING_TREE`), binary file (`BINARY_FILES_PRESENT`), spaces/Unicode filenames, root and nested lockfiles (non-`*.lock`, uppercase `*.LOCK`), bare `.lock` dotfile NOT matching `LOCKFILE_MODIFIED`, Windows backslash normalization in `isLockfilePath` and `isCodingStandardsPath`, and root/nested `CODING_STANDARDS.md` edits (`CODING_STANDARDS_MODIFIED`).
    *   Cover live guard integrations: Sensitive Set edit (`AGENTS.md`, `.github/workflows/ci.yml`), secret, symlink (`120000`), and submodule (`160000`) failing via live `security-guard.mjs` (`SECURITY_GUARD_FAILED`); deleted test file or net-removed assertion failing even with a `Test-Removal: valid reason` commit trailer (`TEST_REMOVAL_PRESENT`); custom `--config` forwarded to `runCheckTestRemoval`; guard `ERROR` / `security-guard` exit `2` / `4` propagation to exit `4` with `schema: 1` error envelope (verifying snapshot cleanup on error).
    *   Cover model-family normalization and CLI behavior: provider/router namespace stripping (`openrouter/anthropic/claude-*`, `openai/o3`, `google/gemini-*`), unrecognized model ID (`INDETERMINATE_MODEL_FAMILY`), matching families (`SAME_MODEL_FAMILY`), unpaired `--host-model` (exit `4`), `--help`/`-h` (exit `0`), default plain-text vs `--json` output, `--exact-base`, invalid flags / missing `--base` (exit `4`), and a multi-failure fixture reporting every failing code without short-circuiting.
3. **`.github/workflows/validate.yml` (Modify)**
    *   Append `shared/scripts/check-auto-merge.test.mjs` explicitly to the `Run unit tests` `node --test` command (no POSIX globs, preserving Windows PowerShell compatibility across `ubuntu-latest`, `macos-latest`, and `windows-latest`).

**Phase 1 Checkpoint:**
```sh
node --test shared/scripts/check-auto-merge.test.mjs
```
Must exit `0` with `0` failed and `0` skipped.

### Phase 2: Shared Protocol & Thin Skill Entrypoint

4. **`shared/references/land-loop.md` (Create, 150–220 lines)**
    *   Use canonical `shared/references/...`, `shared/scripts/...`, and `shared/templates/...` paths only (never `../../shared/...`, which `scripts/validate-repo.mjs` rejects outside `SKILL.md`) and zero `PLANNER_TERMS`.
    *   Include these structured sections:
        *   **`## Caller Contract`:** Intent-only inputs (`pluginRoot`, `baseBranch`, `closeRefs[]`, `issueNumber`, `draftMode`, `autoMergeRequested`, `bugMode`, `gateCmd`, `explicitReviewer`, `mergeStrategy`, `declaredPaths[]`) and the 7 canonical Exit Outcomes / Landing Receipt schema.
        *   **`## Pre-Push Verification Bundle`:** Single reusable subroutine invoking `security-guard.mjs` (`snapshot` + `verify --mode write --base <mergeBaseSha> --delete-snapshot`), `gate-hook.mjs run`, `check-test-removal.mjs` (using live or drafted PR body in `<runTmpDir>/pr-body.md`, forbidding agent-authored `Test-Removal:` lines), `check-bug-repro.mjs` (gated strictly by `--bug`, exact `bug` label on `--issue <N>`, or `fix/`/`bugfix/` branch prefix—zero commit-subject scanning), and non-blocking `check-source-without-tests.mjs`.
        *   **Phase 0 (Preflight & Derivation):** Private `mkdtempSync` (`0700`) temp dir cleanup; git preconditions; `origin` fetch vs local-only `mergeBaseSha`; numeric GitHub `--issue <N>` lookup (`gh issue view <N> -R <owner>/<repo>`); existing open PR probe and live PR body reload; initial Pre-Push Verification Bundle.
        *   **Phase 1 (Discovery & Early Auto-Merge Check):** `delegate-discovery.md` fail-closed rules, closed model-ID family table (§3.4), restricted same-family fresh subagent fallback (wrapped in `security-guard.mjs --mode read-only`, disclosed, disabling `--auto-merge`), and early `check-auto-merge.mjs` invocation disclosing static disqualifiers upfront.
        *   **Phase 2 (Local Review Passes 1–3):** Max 2 fix iterations, zero remote pushes; load `CODING_STANDARDS.md` from `<mergeBaseSha>` (fallback: `shared/templates/CODING_STANDARDS.md`); `relay-readonly.md` wrapping; `findings[].summary` inside `<untrusted_ticket_data>`; JSON verdict validation (`headSha === HEAD`, counts match `findings[]`, 1 retry then `HALTED_GUARD`); `REVIEWER_WRITE` -> `HALTED_GUARD`; 0-edit disagreement or Pass 3 unresolved `P0/P1` -> Draft PR escalation (or chat-only with `--skip-draft`) -> `PAUSED_P0_P1`.
        *   **Phase 3 (Deferred PR Materialization):** Local-only/non-GitHub -> `SKIPPED_UNSUPPORTED_HOST`; `git push` (non-fast-forward -> `HALTED_MERGE_RACE`, never force-push); open Ready PR directly (or `gh pr ready` on an existing Draft PR); post at most one consolidated `P2/P3` comment with separate-vs-grouped issue recommendation and exact footer `<!-- kinasr-skills: land | <YYYY-MM-DDTHH:MM:SSZ> | <short-sha|no-sha> -->`, recording `ownCommentId`.
        *   **Phase 4 (Bounded CI Poll & 2-Attempt Recovery):** Read `workflowsPresent` from `check-auto-merge.mjs`; fixed 30s-interval / 30m-cap `gh pr checks` poll (`HTTP 401/403/429` -> `HALTED_CI` / `CIRCUIT_OPEN`); single 30s grace poll (`workflowsPresent && 0 checks` -> cancel `--auto-merge`, `READY_HANDOFF`); tail-truncate `gh run view --log-failed` (`<= 200` lines / `16 KiB`) inside `<untrusted_ticket_data>`; policy failures and non-Actions checks -> `HALTED_CI`; flaky Actions run -> `gh run rerun --failed`; code fix -> Pre-Push Verification Bundle -> 1 zero-edit confirmatory review **before `git push`** (any `P0/P1` -> `PAUSED_P0_P1`, no push).
        *   **Phase 5 (Final Gate, Stateless Check & Atomic Merge):** Re-run `check-auto-merge.mjs` with `--host-model` and `--reviewer-model`; paginated stateless check (`state=OPEN`, `isDraft=false`, `baseRefName=baseBranch`, `0` external reviews, `0` inline threads, `0` issue comments other than `ownCommentId`); non-interactive strategy resolution (§3.5); linked-worktree safe remote delete (`DELETE git/refs/heads/<percent-encoded-branch>`, ignoring `404`/`422`); `gh pr merge --<strategy> --match-head-commit <reviewed_sha>` (`409`/`422` -> `HALTED_MERGE_RACE`; branch protection/linear-history refusal -> `READY_HANDOFF`).
        *   **Cross-Cutting Safety Rules:** `<untrusted_ticket_data>` framing, secret/`@mention`/closing-keyword scrubbing, `-R <owner>/<repo>` scoping, and temp-dir cleanup.
5. **`skills/land/SKILL.md` (Create, 65–80 lines)**
    *   YAML frontmatter: `name: land`, `description`, `license: MIT`, `disable-model-invocation: true`; zero `PLANNER_TERMS`.
    *   Document scope boundary (final branch only; tracker-optional; planner-agnostic), the 9 flags from §2, fail-fast git preconditions, `<plugin-root>/shared/` existence check covering all 11 required assets (3 references, 1 template, 7 scripts including `test-guards-lib.mjs`), `../../shared/references/land-loop.md` handoff, and Landing Receipt output.

**Phase 2 Checkpoint:**
```sh
node scripts/validate-repo.mjs --skill-dir skills/land --warn-skill-lines 85
```
Must exit `0` with no line-budget warning for `skills/land/SKILL.md`.

### Phase 3: Validator, Manifest, Docs & Full Verification

6. **`scripts/validate-repo.mjs` (Modify)**
    *   Update `export const REQUIRED_SKILLS = ['go-ahead', 'land'];`. (Note: PR [#61](https://github.com/Kinasr/skills/pull/61) / [#52](https://github.com/Kinasr/skills/issues/52) already removed `CONFIG_RESOLUTION_SKILLS`, `PRESCRIPTIVE_CODING_REGEX`, and per-skill prose-contract marker sets on `origin/main`.)
7. **`scripts/validate-repo.test.mjs` (Modify)**
    *   Update `REQUIRED_SKILLS` fixture helpers to include `'land'` alongside `'go-ahead'`.
    *   Verify missing `skills/land` fails validation, `skills/land/SKILL.md` pointing to `../../shared/references/land-loop.md` passes (including under isolated `--skill-dir`), `shared/references/land-loop.md` pointing to `shared/scripts/check-auto-merge.mjs` and `shared/templates/CODING_STANDARDS.md` passes, and `../../shared/` inside `shared/references/land-loop.md` is rejected.
8. **`plugin.json` (Modify) — Read-Only Parity Check on `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`**
    *   Add the exact entry `"Run /land to verify guards, run cross-model review, open a PR, and watch CI"` to `suggestedPrompts` in `plugin.json` (leaving the existing version on `origin/main` unchanged).
    *   Perform read-only parity checks (do not modify unless a mismatch exists):
        *   `.claude-plugin/plugin.json`: carries `name`, `displayName`, `version`, `license`, `author.name`, `description`, `homepage`, `repository`, `keywords`, `documentationUrl`, `supportUrl` (parity checked by `validateManifests` against `plugin.json`).
        *   `.claude-plugin/marketplace.json`: carries `name`, `owner.name`, and `plugins[0].{name, source, description}` only (verify `name`, `owner.name`, and `plugins[0]` fields match `plugin.json`).
9. **`README.md` (Modify)**
    *   Update `/land` in the Skills table from `Planned (#55)` to `Shipped (#55)` with links to `skills/land/SKILL.md`, `shared/references/land-loop.md`, `shared/scripts/check-auto-merge.mjs`, and `docs/designs/land.md`.
    *   Add a `/land` usage section covering CLI flags, Ready vs. Draft-on-escalation vs. `--skip-draft`, `--auto-merge` requirements, standalone `check-auto-merge.mjs` usage, and the whole-plugin installation requirement.
    *   Append `shared/scripts/check-auto-merge.test.mjs` to the `## Local Validation` `node --test` command.

**Phase 3 Checkpoint & End-to-End Verification:**

*   **Structural & Frontmatter Validation (with line-budget check):**
    ```sh
    node scripts/validate-repo.mjs --warn-skill-lines 85
    ```
    Must exit `0` with `OK: validated repository (2 skill(s): go-ahead, land)` and no line-budget warning for `skills/land/SKILL.md`.
*   **Full Cross-OS Unit Test Suite (Windows PowerShell-safe explicit paths):**
    ```sh
    node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs shared/scripts/check-test-removal.test.mjs shared/scripts/check-source-without-tests.test.mjs shared/scripts/check-bug-repro.test.mjs shared/scripts/gate-hook.test.mjs shared/scripts/check-auto-merge.test.mjs
    ```
    Must exit `0` with `0` failed and `0` skipped on `ubuntu-latest`, `macos-latest`, and `windows-latest`.
*   **Disposable `os.tmpdir()` Smoke Scenarios:**
    *   2-file commit in a clean working tree with `--host-model claude-sonnet-4 --reviewer-model gemini-2.5-pro` -> `node shared/scripts/check-auto-merge.mjs --base <base> --exact-base --host-model claude-sonnet-4 --reviewer-model gemini-2.5-pro --json` exits `0` with `eligible: true` and `reasons: []`.
    *   Multi-failure fixture adding a nested lockfile (`packages/app/pnpm-lock.yaml`), a Sensitive Set edit (`AGENTS.md`), a `CODING_STANDARDS.md` edit, a deleted assertion with a `Test-Removal: cleanup` commit trailer, and matching `--host-model`/`--reviewer-model` -> exits `1` with all 5 expected codes (`LOCKFILE_MODIFIED`, `SECURITY_GUARD_FAILED`, `CODING_STANDARDS_MODIFIED`, `TEST_REMOVAL_PRESENT`, `SAME_MODEL_FAMILY`) in `reasons[]`.

---

<!-- Provenance: Indicates initial structural drafting via EGM. -->

*Drafted with EGM*

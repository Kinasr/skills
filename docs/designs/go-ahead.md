# go-ahead: Slim Single-Ticket or Spec Delivery Orchestrator (Kinasr/skills #56)

* **Author:** kinasr
* **Status:** Implemented
* **Date:** 2026-12-19

--------------------------------------------------------------------------------

## `#72` Addendum

[`go-ahead-implementer.md`](go-ahead-implementer.md) (`Kinasr/skills#72`) extends this `#56` design with optional `--implementer <delegate|lane:<name>>` and `--implementer-model <model>` dispatch via `shared/references/relay-write.md`, isolated `lane:<name>` expansion, wave-barrier verification, and orchestrator-owned `Author-Model:` trailers. This `#56` record stays historical (`REQUIRED_SKILLS` and Non-Goals reflect `#56` as shipped), with these items superseded by `#72`:

* Preflight sibling-file count increased from `12` to `13` (adding `shared/references/relay-write.md`) at original `#56` lines `82`, `89`, `325`, and `401`.
* CLI rows (§2) add `--implementer <delegate|lane:<name>>` and `--implementer-model <model>`, and update `--serial` to cover host session or active `--implementer`.
* Caller Contract handoff (§5) adds optional `implementer`, `implementerModel`, and `implementerOptions` (`Author-Model:` trailers remain the sole provenance source on handoff; no `authorModels[]` field).
* Deferred `--implementer` / `shared/references/relay-write.md` bullets (Non-Goals line `44`, Alternative F line `277`, and Future Improvements line `305`) are superseded by [`go-ahead-implementer.md`](go-ahead-implementer.md).

## `#80` Addendum

`Kinasr/skills#80` passes acceptance criteria to `shared/references/land-loop.md`. This `#56` record stays historical, with these items updated by `#80`:

* **Caller Contract handoff (§5):** Adds `acceptanceCriteria[]`, limited to the sanitized criteria approved at the Upfront Approval Gate for units integrated in this run (never skipped or open-PR children).
* **Parent spec criteria:** Full spec runs close the parent issue, so its own explicit `Acceptance Criteria` section is also shown at the gate and passed under the parent's `unitId`. Partial spec runs leave the parent open and do not pass them. They are run-level criteria, not a work unit, so the 6-field schema is unchanged.

## `#83` Addendum

`Kinasr/skills#83` chooses the implementer and the reviewer with the shared order in [delegate-discovery.md](../../shared/references/delegate-discovery.md) §5. This `#56` record stays historical, with these items updated by `#83`:

* **Implementer:** Without `--implementer`, a written implementer preference or the `implementer` lane can choose a delegate. With neither, the run stays host-native.
* **Upfront Approval Gate (§2):** Shows delegate, model, source, and warnings for both roles, and halts there when a chosen delegate is unavailable. The user can switch the implementer back to the host. Repository instruction files are read from the tip of the base branch.
* **Landing handoff (§5):** `explicitReviewer` still carries only the `--reviewer` value. The gate's reviewer is a prediction from expected author families; if landing resolves another one, the run says so and continues.

## Overview

`go-ahead` (`skills/go-ahead/SKILL.md`, targeting ~100 lines and staying within the 120-line warning threshold, `disable-model-invocation: true`) replaces the deprecated v0.2.0 wave orchestrator in `Kinasr/skills` and deletes its three files under `skills/go-ahead/references/`. It adds one shared contract, `shared/references/work-unit.md`, and finishes every completed branch through `shared/references/land-loop.md` (shipped in `#55` at `HEAD = 86916dc`, alongside `/debate` from `#57`).

Each run accepts one plan source — never mixed:

* A **GitHub issue** (`#N`) resolved via `gh` against `origin`. Zero children (open or closed) runs as a single work unit on a feature branch; one or more total children runs as a spec on `spec/<N>` using isolated `git worktree`s outside `<repoRoot>`.
* A **local Markdown plan file** normalized into work units with zero tracker items created, no `gh` authentication required, and no GitHub `origin` required.

Every mode — including single-unit `#N` runs — pauses at an Upfront Approval Gate (required before branching or writing code). Workers implement units without coding-style, TDD, or commit-template prescriptions, while `go-ahead` runs security verification, overlap checks and serialization, bounded merge-conflict recovery, and handoff into `shared/references/land-loop.md`.

## The Problem

1. **Multi-reference sprawl and tracker-config coupling:** At `HEAD = 86916dc`, `skills/go-ahead/SKILL.md` spans three reference files, requires `.agents/work-tracking.md` (`Schema: 1`), and embeds workflow-label assumptions (`ready:direct`), maintainer allowlists, `--resume` checkpoint machinery, out-of-scope bug filing, and GitLab/custom adapters. `README.md` and `plugin.json` still mark it deprecated pending `#56`.
2. **No single delivery bridge into `/land` (`#55`) for both ticket backlogs and local plans:** Developers starting from a GitHub spec or a reviewed local Markdown plan must manually create branches and worktrees, order `Blocked by` dependencies, avoid file collisions, run `security-guard.mjs` and `gate-hook.mjs`, and assemble `closeRefs[]` before running `/land`. Local-plan users should not need placeholder GitHub issues just to execute a plan.
3. **Security and integrity gaps in unscripted orchestration:**
   * Removing v0.2.0 maintainer allowlists without an Upfront Approval Gate, `<untrusted_ticket_data>` framing, comment exclusion, and removal of repo-wide `Parent: #N` search exposes workers to prompt injection from public-repo issues and lets external issues attach themselves to a spec.
   * Rebasing during merge-conflict recovery breaks `snapshot.head` and `--base` ancestry inside `shared/scripts/security-guard.mjs`, triggering exit `2` (`GIT_HISTORY_REWIND`) and halting with zero retries.
   * Running `gate-hook.mjs` on single-unit runs inside `go-ahead` duplicates `shared/references/land-loop.md` Phase 0 on the same commit.

## Goals

* Replace `skills/go-ahead/SKILL.md` with a planner-agnostic router (~100 lines, `<= 120` warning threshold) and delete all three files under `skills/go-ahead/references/`.
* Add `shared/references/work-unit.md` mapping both GitHub issues and local Markdown plan files to one 6-field intermediate representation.
* Accept one plan source per run (GitHub `#N` or local Markdown plan file), creating zero tracker items and requiring no `gh` auth or GitHub `origin` in Plan File mode.
* Require an Upfront Approval Gate across all modes (including single-unit `#N`), `<untrusted_ticket_data>` framing, comment exclusion by default, display-only `author_association`, and removal of repo-wide `Parent: #N` search.
* Avoid scheduling overlapping units in parallel using upfront footprint estimation (unknown footprints default to serial, max 3 parallel workers, worktrees outside `<repoRoot>`), and verify three-dot changed-file diffs before merging under a single-writer integration lock.
* Run `security-guard.mjs` per worktree (snapshot before edits, `--declared` forwarded), `gate-hook.mjs run` once per integrated wave on `spec/<id>`, and omit the duplicate single-unit `gate-hook.mjs run` (handled once by `land-loop.md` Phase 0).
* Halt with zero retries on any non-zero `security-guard.mjs` exit (draining in-flight workers and deleting snapshots), on wave-level `gate-hook.mjs` exits `1` or `4`, and on zero-edit no-ops; allow 1 bounded `git merge spec/<id>` retry per unit only on merge conflicts.
* Refuse to overwrite existing branches or worktrees, tag merged commits on `spec/<id>` with `Work-Unit: <id>`, and emit a structured Halt Receipt with ready-to-run manual recovery and cleanup commands.
* Finish single-unit, spec, and plan-file runs via `shared/references/land-loop.md` without modifying shipped `#52`–`#55` or `#57` files (`skills/land/SKILL.md`, `skills/debate/SKILL.md`, `shared/references/land-loop.md`, `scripts/validate-repo.mjs`, `scripts/validate-repo.test.mjs`, or `shared/scripts/*`).
* Update `README.md`, `plugin.json` (`suggestedPrompts[0]`), and replace the prior v0.2.0 version of this design document while passing `scripts/validate-repo.mjs` (`REQUIRED_SKILLS = ['go-ahead', 'land', 'debate']`).

## Non-Goals

* `--implementer <delegate>` dispatch and `shared/references/relay-write.md` (deferred to Future Improvements until verified against live CLIs).
* Per-unit `check-bug-repro.mjs` on multi-unit specs and a `bug` field in `work-unit.md` (single-unit `--bug` runs use `land-loop.md` Phase 0).
* Wave-level `gate-hook.mjs` auto-repair directly on `spec/<id>` (`Work-Unit: wave-<k>-fix`).
* `git merge-tree --write-tree` probing and Git `2.38` version branching.
* Modifying `shared/references/land-loop.md`, `skills/land/SKILL.md`, `scripts/validate-repo.mjs`, `scripts/validate-repo.test.mjs`, `shared/scripts/security-guard.mjs`, or `shared/scripts/check-auto-merge.mjs` in `#56`.
* `--resume` checkpoint files or state machines, mid-run tracker drift checks, maintainer author-role allowlists, automatic out-of-scope bug filing, GitLab/custom adapters, repo-wide `Parent: #N` search, a dedicated Node wave-scheduler script, or worker coding/TDD/commit-style rituals (beyond orchestrator-owned `Work-Unit: <id>` trailers).
* SHA-keyed pass-stamp reuse inside `gate-hook.mjs run` (see Future Improvements).

## Critical User Journeys (CUJs)

### CUJ 1: Single GitHub Issue Delivery

* **Given:** A clean git repo with a GitHub `origin` remote, authenticated `gh`, and an open issue `#N` with zero children (open or closed).
* **When:** The user runs `go-ahead #N` (with optional forwarded `/land` flags).
* **Then:** `go-ahead` checks plugin assets and tracker parity, pauses at the Upfront Approval Gate showing sanitized metadata and display-only `author_association`, runs the task in the host session on a feature branch (no `spec/<N>` or worktree) wrapped in `security-guard.mjs --mode write`, and hands off to `shared/references/land-loop.md` (which runs `gate-hook.mjs` and Test Guards once in Phase 0, opens the PR with `Closes #N`, watches CI, and prints the Landing Receipt).

### CUJ 2: Multi-Unit GitHub Spec Delivery

* **Given:** A clean git repo with a GitHub `origin` remote and an open issue `#N` with 1 or more child issues (discovered via GitHub's sub-issues API, falling back to `#N`'s own-body `- [ ] #M` / `- [x] #M` links on HTTP `404` or `200 []`).
* **When:** The user runs `go-ahead #N`.
* **Then:** `go-ahead` halts if all children are closed, if zero runnable units remain after skipping open-PR children, if an open external blocker exists, if an API error occurs, or if a dependency cycle exists. Otherwise it pauses at the Upfront Approval Gate showing the normalized units, skipped/closed items, and wave plan (max 3 parallel workers, unknown footprints serial). After approval, it executes units on `spec/<N>` in out-of-repo worktrees (or serially on `spec/<N>` with `--serial` or when fresh-context host subagents are unavailable), verifies `security-guard.mjs` per worktree, squash-merges passing units with `Work-Unit: <id>` trailers under a single-writer lock, runs `gate-hook.mjs run` once per integrated wave, deletes merged worktrees/branches, and hands `spec/<N>` to `shared/references/land-loop.md` (closing `Closes #<N>` only when zero open children remain outside the PR).

### CUJ 3: Local Markdown Plan File Delivery

* **Given:** A local Markdown plan file path (with or without `gh` auth or a GitHub `origin` remote).
* **When:** The user runs `go-ahead path/to/plan.md`.
* **Then:** `go-ahead` skips `gh` and creates zero tracker items, extracts normalized work units (`shared/references/work-unit.md`), pauses at the Upfront Approval Gate, runs 1-unit plans on a feature branch and `>= 2`-unit plans on `spec/<slug>`, and hands off to `shared/references/land-loop.md` with `issueNumber` omitted and `closeRefs: []` (exiting `SKIPPED_UNSUPPORTED_HOST` when no GitHub `origin` exists).

### CUJ 4: Guard Halt, Bounded Conflict Repair, and Manual Recovery

* **Given:** A multi-unit run in progress where a unit hits a non-zero `security-guard.mjs` exit (or crash/signal), a zero-edit no-op, a wave-level `gate-hook.mjs` failure (exit `1` or `4`), or a merge conflict on `spec/<id>`.
* **When:** `go-ahead` handles the failure.
* **Then:** Security Guard errors, zero-edit no-ops, and wave-level gate failures halt immediately with zero retries (draining in-flight sibling workers and deleting snapshot temp directories). Merge conflicts reset `spec/<id>` via `git reset --merge` and give the conflicting unit 1 bounded `git merge spec/<id>` retry inside its worktree; a second failure aborts only an active merge in the unit worktree, keeps the worktree intact, and prints a structured Halt Receipt with ready-to-run manual recovery/cleanup commands. Re-running `go-ahead <target>` refuses to overwrite existing branches or worktrees.

## Technical Plan (Architecture)

### 1. Component Architecture & Preflight

`skills/go-ahead/SKILL.md` resolves `<pluginRoot>` two directories above itself and verifies 12 regular files under `<pluginRoot>/shared/` before reading code or branching: the 11 files required by [shared/references/land-loop.md](../../shared/references/land-loop.md) (`land-loop.md`, `delegate-discovery.md`, `relay-readonly.md`, `templates/CODING_STANDARDS.md`, `scripts/security-guard.mjs`, `scripts/test-guards-lib.mjs`, `scripts/gate-hook.mjs`, `scripts/check-test-removal.mjs`, `scripts/check-bug-repro.mjs`, `scripts/check-source-without-tests.mjs`, `scripts/check-auto-merge.mjs`) plus `../../shared/references/work-unit.md`. If any file is missing or unreadable, halt with `HALTED_GUARD`.

```text
  User (go-ahead <target> [flags])
          │
          ▼
  skills/go-ahead/SKILL.md (~100 lines, disable-model-invocation: true)
    ├── Preflight: 12 sibling files under <pluginRoot>/shared/ + clean git tree
    ├── Phase 1 (Ingestion): GitHub #N (gh -R <origin>) OR local Markdown plan
    │       └──► shared/references/work-unit.md (6 neutral fields)
    │       └──► Collision check against resolved target branch & worktrees
    ├── Phase 2: Upfront Approval Gate (all modes, incl. single #N)
    │
    ├── Single unit (feature branch, no spec/<id> or worktree)
    │     └── Host session + security-guard.mjs snapshot/verify (--mode write)
    │         (no gate-hook.mjs here; land-loop.md Phase 0 runs it once)
    │
    └── Multi-unit spec (spec/<id>, max 3 parallel host subagents in worktrees
          outside <repoRoot>, OR serial host session directly on spec/<id>)
          ├── Per worktree: security-guard.mjs snapshot/verify (--mode write)
          ├── Single-writer lock: three-dot diff --no-renames -z
          │     -> git merge --squash (Work-Unit: <id>)
          │     [conflict: git reset --merge on spec/<id>,
          │      1x git merge spec/<id> in unit worktree]
          ├── Per wave: gate-hook.mjs run on spec/<id> (0 retries on exit 1/4)
          └── Halt Receipt (on failure; drain workers, delete snapshots)
          │
          ▼
  shared/references/land-loop.md (Caller Contract: pluginRoot, baseBranch,
    closeRefs[], issueNumber, draftMode, autoMergeRequested, bugMode,
    gateCmd, explicitReviewer, mergeStrategy, declaredPaths[])
```

Authoritative script contracts stay in their existing files: [docs/designs/security-guard.md](security-guard.md), [docs/designs/test-guards.md](test-guards.md), [docs/designs/land.md](land.md), and [shared/references/land-loop.md](../../shared/references/land-loop.md).

### 2. CLI Surface, Target Parsing & Branch/Slug Rules

| Flag | Type / Default | Behavior |
| --- | --- | --- |
| `<target>` | required positional (single value) | GitHub issue (`^#?[1-9]\d*$`) or one local Markdown plan file path (`./56` counts as a file path). Never accepts more than one target. |
| `--serial` | boolean (`false`) | Disables parallel worktrees and runs multi-unit specs serially in the host session directly on `spec/<id>`. |
| `--auto-merge` | boolean (`false`) | Forwarded to `land-loop.md` (`autoMergeRequested`). Approval Gate discloses `check-auto-merge.mjs` limits (size caps, lockfiles, binaries, `CODING_STANDARDS.md`, test removals, `--declared` paths, and guard overrides — see [docs/designs/land.md](land.md)). |
| `--reviewer <delegate>` | string (optional) | Forwarded to `land-loop.md` (`explicitReviewer`). |
| `--base <branch>` | string (auto) | Resolves via `origin/HEAD` (fallback `origin/main`, `origin/master`, or local `main`/`master` when no `origin` exists, matching `land-loop.md` Phase 0.3). Shared across branch creation and `land-loop.md` (`baseBranch`). |
| `--gate <cmd>` | string (optional) | Forwarded as `--cmd` to `gate-hook.mjs run` and `land-loop.md` (`gateCmd`). Accepted only from CLI or Approval Gate, never parsed from issue or plan text. |
| `--declared <path>` | repeatable string (`[]`) | Forwarded to `security-guard.mjs verify --mode write` and `land-loop.md` (`declaredPaths[]`). Accepted only from CLI or Approval Gate; still disqualifies `--auto-merge`. |
| `--bug` | boolean (`false`) | Applies only to single-unit runs: selects `fix/` branch prefix and forwards `bugMode: "force"` to `land-loop.md`. Ignored (with warning) on multi-unit specs. |
| `--merge-strategy <method>` | `merge` \| `squash` \| `rebase` (auto) | Forwarded to `land-loop.md` (`mergeStrategy`); defaults to non-interactive selection per `land-loop.md` Phase 5.4. |
| `--skip-draft` | boolean (`false`) | Forwarded to `land-loop.md` (`draftMode: "skip-draft"`). |

**Rejections (before Phase 1):**

* More than one positional target (never mix `#N` and a file path).
* `--issue` (rejected unconditionally in `go-ahead`; pass `<target>` instead).
* `--resume` (rejected with a message pointing to manual Halt Receipt recovery).
* `#0` or `0`, cross-repo `owner/repo#N`, GitHub URLs, directories, target-file symlinks (`lstatSync` on the target path itself so macOS `/tmp` -> `/private/tmp` parent links still work), missing files, empty files, and binary files (NUL byte in the first 8 KiB).

**Branch & path rules:**

* Single GitHub `#N`: `fix/issue-<N>` if `#N` has exact case-insensitive label `bug` or `--bug` is passed; otherwise `go-ahead/issue-<N>`.
* 1-unit local plan file: `fix/plan-<slug>` if `--bug` is passed; otherwise `go-ahead/plan-<slug>`.
* GitHub spec (`>= 1` total children, even when only 1 child is open): `spec/<N>`.
* Multi-unit local plan file (`>= 2` units): `spec/<slug>`.
* `<slug>`: repo-relative path (or basename if outside `<repoRoot>`) without extension, lowercased, non-`[a-z0-9]` runs collapsed to `-`, leading/trailing `-` trimmed; fail closed if empty. Validate with `git check-ref-format --branch` (no SHA-256 truncation; existing branch collisions halt).
* `<specCheckout>`: `<repoRoot>` checked out on `spec/<id>`. `<unitBranch>`: `go-ahead/u-<id>` (validated with `git check-ref-format --branch`). `<worktreePath>`: created inside a `0700` `mkdtempSync` directory under `fs.realpathSync(os.tmpdir())`.

**Git preflight & collision check:**

* Preflight rejects `<no-git>`, `<unborn-HEAD>`, detached `HEAD`, and dirty working trees (`git status --porcelain=v1 -z`). Unversioned local plan files should live outside `<repoRoot>` or be gitignored so the repo stays clean.
* After Phase 1 resolves the target branch name (and before creating any branch or worktree), halt if the target local/remote feature branch, `spec/<id>`, or matching `go-ahead/u-<id>` branch/worktree already exists. Never overwrite or reuse existing refs or worktrees.

### 3. Single-Source Ingestion, `shared/references/work-unit.md` & Trust Boundary

**Tracker resolution:**

* **Plan File mode:** Skips `gh` auth and GitHub `origin` checks. Creates zero tracker items. Non-GitHub or local-only repos exit `SKIPPED_UNSUPPORTED_HOST` inside `land-loop.md`.
* **GitHub `#N` mode:** Follow the repo's `AGENTS.md` / `CLAUDE.md` tracker pointer if present -> else infer from `origin` -> else ask. Halt if the tracker is not GitHub or differs from `origin`'s `<owner>/<repo>`. Pass `-R <owner>/<repo>` explicitly to every `gh` call.

**GitHub child discovery & dependency checks** (apply pagination and halt immediately on HTTP `401`/`403`/`429` `CIRCUIT_OPEN`, `5xx`, parse errors, or GraphQL `errors[]` across every `gh` call):

1. Fetch `#N` via `gh api repos/<owner>/<repo>/issues/<N>`. Halt on `404`, if `pull_request` is present, or if `state` is `"closed"`.
2. Query `gh api --paginate repos/<owner>/<repo>/issues/<N>/sub_issues`. Fall back to `#N`'s own-body task-list links (`- [ ] #M` and `- [x] #M` outside fenced code blocks and HTML comments) on **both** HTTP `404` and HTTP `200` with `[]`. Live-fetch every referenced `#M` as an issue to reject pull requests and read live `state` / `state_reason`. Reject cross-repo `owner/repo#M`.
3. Zero total children -> Single Work Unit mode. `>= 1` total children with `0` open -> halt (`all child issues closed`). Skip closed children; surface `state_reason !== "completed"` (`not_planned`/`duplicate`) for closed blockers and closed children at the Approval Gate.
4. Query open linked PRs per open child using GraphQL `closedByPullRequestsReferences(first: 20, includeClosedPrs: false)` (paginating `pageInfo`, checking `errors[]`, surfacing `isCrossRepository` and PR author). Fixed default: skip open-PR children. If `0` runnable units remain after skipping, halt (`NO_RUNNABLE_UNITS`).
5. Query native blockers via `gh api --paginate repos/<owner>/<repo>/issues/<N>/dependencies/blocked_by` (falling back on HTTP `404` or `200 []` to plain-text `Blocked by #M` outside code fences and HTML comments, rejecting cross-repo refs). Fixed default: halt on open external blockers outside the spec.
6. Run Kahn's topological sort or 3-color DFS over open units; reject self-blocks, duplicate IDs, and cycles with the exact cycle path (for example `#12 -> #14 -> #12`) before creating any branch or worktree.

**Normalized schema (`shared/references/work-unit.md`):**

`shared/references/work-unit.md` defines the normalized intermediate representation produced by ingestion — not a fixed Markdown syntax users must author in plan files. Filtering (`closed`, `open-pr`) happens during ingestion; `closeRefs[]` are derived at `/land` handoff.

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `id` | string | Yes | Unique unit key (GitHub issue number string or slugified heading ID; used in `<unitBranch>` and `Work-Unit: <id>`). |
| `title` | string | Yes | Sanitized single-line summary for Approval Gate and commit message. |
| `acceptanceCriteria` | `string[]` | Yes | Completion criteria passed in the worker brief. |
| `blockedBy` | `string[]` | Yes | Unit `id`s (or external `#M` strings) from native links, `Blocked by #M`, or plan prose. |
| `estimatedFiles` | `string[]` | Yes | Predicted repo-relative paths, or `["unknown"]` when absent or ambiguous. |
| `sourceLink` | string | Yes | Issue URL for `#N` units; repo-relative path + heading (or absolute path + heading outside repo) for plan files. |

```yaml
id: "56"
title: "Slim go-ahead rewrite"
acceptanceCriteria:
  - "skills/go-ahead/SKILL.md stays within 120 lines"
  - "shared/references/work-unit.md defines 6 neutral fields"
blockedBy: ["55"]
estimatedFiles:
  - "skills/go-ahead/SKILL.md"
  - "shared/references/work-unit.md"
sourceLink: "https://github.com/Kinasr/skills/issues/56"
```

**Trust boundary & Upfront Approval Gate (required in all modes, including single `#N`):**

* Wrap fetched GitHub fields and local Markdown plan content in `<untrusted_ticket_data>`, strip HTML comments, raw HTML tags, and ANSI/control characters, and cap plan-file input size (reject oversized binary/non-text inputs).
* Exclude issue `comments` by default. Display `author.login` and `author_association` (display-only, never used as an allowlist) for `#N` and every child issue.
* Display the normalized unit table, skipped/closed/open-PR items, `state_reason` anomalies, wave schedule (serial vs. parallel), target branch name(s), active flags, the effective `gate-hook.mjs` command (`--gate`, `KINASR_GATE_CMD`, `kinasr.gateCmd`, or `npm run gate`) running under `shell: true`, and a note that target-repo git hooks execute during orchestrator commits and merges.
* Wait for explicit user confirmation before branching or editing. Pass workers only approved sanitized `work-unit` fields (never raw issue/plan markdown or comments). Workers run zero remote commands (`git push`, `gh`, `glab`).

### 4. Execution Routing, Wave Scheduling, Worktrees & Integration

| Mode | Routing |
| --- | --- |
| Single unit | Host session directly on feature branch (no `spec/<id>`, no worktree). Run `security-guard.mjs` snapshot/verify (`--mode write`) around edits; omit `gate-hook.mjs run` in `go-ahead` so `land-loop.md` Phase 0 runs it once. |
| Multi-unit spec | Parallel fresh-context host subagents in isolated worktrees (max 3 workers per batch) when available and `--serial` is false; otherwise serial host session directly on `spec/<id>` (committing each unit with `Work-Unit: <id>`, skipping `<unitBranch>`/`git merge --squash`, still running per-unit `security-guard.mjs` and per-wave `gate-hook.mjs`). |

**Overlap serialization & worktrees:**

* Group unblocked units in topological order. Units in the same wave run in parallel only when `estimatedFiles[]` sets are disjoint and omit shared high-conflict files (`README.md`, package/plugin manifests, lockfiles, barrel exports, central configs). `["unknown"]` or ambiguous footprints default to serial.
* Cap parallel batches at 3 workers. Place linked worktrees outside `<repoRoot>` under `os.tmpdir()`; workers must not mutate shared `gitCommonDir` files (`.git/config`, `info/*`, `.git/hooks/`).

**Pre-merge checks under a single-writer integration lock** (drain the batch or lock `diff-probe -> [retry] -> squash-merge` in unit-ID order so `spec/<id>` cannot move mid-retry):

1. Run `node <pluginRoot>/shared/scripts/security-guard.mjs verify --mode write --snapshot <snapPath> --base <unitBaseSha> [--declared <p>...] --cwd <worktreePath> --json` against the pre-worker snapshot (delete snapshot temp dir on every exit, including errors). On any non-zero exit (`1`, `2`, `4`, or crash/signal), halt immediately with 0 retries, drain/stop in-flight sibling workers, delete all unit snapshot temp dirs, and keep failed worktree(s) intact.
2. Assert a clean committed tree (`git status --porcelain=v1 -z`), non-detached `HEAD`, and `> 0` commits ahead of `unitBaseSha` (halt on zero-edit no-ops with 0 retries).
3. Inspect logical overlap via `git -c core.quotepath=false diff --name-only --no-renames -z spec/<id>...<unitBranch>` (supported on all Git `>= 2.31`; no `merge-tree` probe or version branching).
4. Assert `<specCheckout>` is clean, on `spec/<id>`, and at expected `specHeadSha`. Neutralize closing keywords and `Test-Removal:` lines in orchestrator commit messages, then run `git merge --squash <unitBranch>` and commit with `Work-Unit: <id>`. On merge conflict: run `git reset --merge` and remove `<gitDir>/SQUASH_MSG` on `spec/<id>`, then grant the unit 1 bounded retry (`git merge spec/<id>` inside the unit worktree, preserving `snapshot.head` ancestry via `--diff-merges=first-parent`, followed by `security-guard.mjs verify`). On second failure: run `git merge --abort` inside the unit worktree only if `MERGE_HEAD` exists, delete the unit snapshot temp dir, keep the unit worktree intact, and halt.
5. After verifying `spec/<id>` advanced with the `Work-Unit: <id>` trailer and a clean tree, run `git worktree remove <worktreePath>`, `git branch -D <unitBranch>`, and `git worktree prune`.

**Wave gate:**

* Run `node <pluginRoot>/shared/scripts/gate-hook.mjs run [--cmd <gate>] --cwd <specCheckout> --json` once per integrated wave on `spec/<id>` (never pass target-repo `--config`).
* Missing runners exit `4` (`RUNNER_NOT_FOUND`, `RUNNER_EXEC_ERROR`, `GATE_TIMEOUT` when `--timeout-ms` is set, `INVALID_GATE_CMD`, `NOT_A_GIT_REPO`); missing libraries imported by an installed runner (e.g., `ERR_MODULE_NOT_FOUND`, `ModuleNotFoundError`) exit `1` (`GATE_FAILED`). On either exit `1` or `4`, halt cleanly (`HALTED_GATE`, 0 retries) leaving `spec/<id>` intact at the last integrated state.

**Structured Halt Receipt (manual recovery without `--resume`):**

Every pre-landing halt prints one short block containing: halt reason and exit code (including `CIRCUIT_OPEN` or `NO_RUNNABLE_UNITS` when applicable), failing unit ID (if any), branch and `specHeadSha`, retained worktree path(s), remaining unstarted unit IDs, sanitized/redacted log tail (`<= 200` lines and `<= 16 KiB`, ANSI/control chars stripped, tokens scrubbed, framed in `<untrusted_ticket_data>`), and ready-to-run manual continuation and cleanup commands (`git worktree remove`, `git branch -D`, `git worktree prune`). On partial specs, print exact manual `Closes #<child>` PR-body lines with an explicit warning **not** to pass `--issue <N>` to `/land`.

### 5. `shared/references/land-loop.md` Caller Contract Mapping

| Run Shape | `issueNumber` | `closeRefs[]` | `bugMode` | Notes |
| --- | --- | --- | --- | --- |
| Single GitHub `#N` | `N` | `["Closes #N"]` | `"force"` if `--bug`, else `"auto"` | `fix/issue-<N>` prefix also enables bug check; escalation comments go to `#N`. |
| Full GitHub spec `#N` (0 open children left outside PR) | `N` | `["Closes #<child1>", ..., "Closes #<N>"]` | `"auto"` (ignore `--bug` with warning) | `land-loop.md:57` already deduplicates `Closes #<N>`. |
| Partial GitHub spec `#N` (`>= 1` open child skipped/blocked) | omitted | `["Closes #<mergedChild1>", ...]` (never `Closes #<N>`) | `"auto"` (ignore `--bug` with warning) | Omits escalation comments on `#N`. |
| 1-unit local Markdown plan | omitted | `[]` | `"force"` if `--bug`, else `"auto"` | Non-GitHub / local-only repos exit `SKIPPED_UNSUPPORTED_HOST`. |
| Multi-unit local Markdown plan (`>= 2` units) | omitted | `[]` | `"auto"` (ignore `--bug` with warning) | Uses `spec/<slug>`; exits `SKIPPED_UNSUPPORTED_HOST` without GitHub `origin`. |

Other Caller Contract fields pass straight through: `pluginRoot`, `baseBranch` (`--base`), `draftMode` (`"skip-draft"` if `--skip-draft`, else `"draft"`), `autoMergeRequested` (`--auto-merge`), `gateCmd` (`--gate`), `explicitReviewer` (`--reviewer`), `mergeStrategy` (`--merge-strategy`), and `declaredPaths[]` (repeatable `--declared`).

Per `shared/references/land-loop.md:64`, Phase 1.1 halts with `HALTED_GUARD` on hosts lacking fresh-context subagents or when no different-family delegate is available.

## Alternatives Considered

### Alternative A: Retain v0.2.0 Orchestration Features and Legacy `references/`

* **Pros:** Keeps automatic `--resume`, mid-run drift checks, maintainer allowlists, out-of-scope bug filing, and GitLab/custom adapters.
* **Cons:** Requires three large reference files, couples `go-ahead` to `.agents/work-tracking.md` (`Schema: 1`) and workflow labels, mutates external trackers, and misses `#56`'s ~100-line target.
* **Reason for Rejection:** [Kinasr/skills#56](https://github.com/Kinasr/skills/issues/56) requires replacing the legacy skill and deleting its three reference files. Dropping `--resume`, drift checks, allowlists, bug filing, and non-GitHub adapters keeps v1 focused on GitHub Issues (`gh`) and local Markdown plan files, with human approval and `<untrusted_ticket_data>` replacing allowlists.

### Alternative B: Dedicated Node.js Wave-Scheduler Script

* **Pros:** Deterministic graph sorting and overlap intersection without LLM judgment.
* **Cons:** Adds another Node CLI and cross-OS test suite for work already gated by human approval and post-run Git diff checks.
* **Reason for Rejection:** LLM topological sort plus the Upfront Approval Gate and three-dot diff verification satisfies `#56` without adding new scripts under `shared/scripts/`.

### Alternative C: `git rebase` During Conflict Self-Repair

* **Pros:** Linearizes unit branch commits prior to integration.
* **Cons:** `security-guard.mjs` asserts `snapshot.head` and `--base` are ancestors of `HEAD`, so rebasing triggers exit `2` (`GIT_HISTORY_REWIND`) unless double-snapshotting is added.
* **Reason for Rejection:** `git merge spec/<id>` inside the unit worktree preserves `snapshot.head` ancestry and works with `verifyWriteMode`'s `--diff-merges=first-parent` scan.

### Alternative D: Repo-Wide `Parent: #N` Search for Child Discovery

* **Pros:** Discovers child issues linked only from child bodies.
* **Cons:** Paginated search lag, false matches, and lets external public-repo accounts inject issues into a spec by adding `Parent: #N`.
* **Reason for Rejection:** Using GitHub's sub-issues API (with HTTP `404` and `200 []` fallback strictly to `#N`'s own-body task list) keeps discovery within `#N`'s trust boundary.

### Alternative E: `git merge --no-ff` Unit Merges into `spec/<id>`

* **Pros:** Preserves intermediate unit commits and lets `git branch -d` delete branches without `-D`.
* **Cons:** Introduces merge commits that fail linear-history checks on `--rebase`-only target repositories.
* **Reason for Rejection:** `git merge --squash` produces one linear commit per unit carrying `Work-Unit: <id>`, followed by verified `git branch -D` cleanup.

### Alternative F: Ship Optional v1 Scope (`--implementer`/`relay-write.md`, Wave Auto-Repair, Per-Unit `check-bug-repro.mjs`, `merge-tree`, and `/land` + `validate-repo.mjs` Edits)

* **Pros:** Covers delegated implementation, automated cross-unit repair, mixed-spec bug repro checks, dry-run conflict probing, shared asset manifests, and bare `shared/` path validation in one PR.
* **Cons:** Expands `#56` from 8 paths to 13+ paths, modifies already-shipped `#52`–`#55` files, adds unverified write-mode delegate plumbing, introduces cross-model bypass and base-overlay bugs, and pushes `skills/go-ahead/SKILL.md` past ~100 lines.
* **Reason for Rejection:** Deferring those items to focused follow-up issues keeps `#56` scoped to its acceptance criteria and avoids modifying shipped `/land`, `check-auto-merge.mjs`, or `validate-repo.mjs`.

## Risks & Limits

* **LLM sorting and overlap non-determinism:** Upfront topological ordering and `estimatedFiles[]` rely on LLM judgment. Mitigated by the Upfront Approval Gate, defaulting unknown footprints to serial, three-dot diff verification, and the single-writer integration lock.
* **Missing gitignored dependencies in linked worktrees:** Fresh worktrees under `os.tmpdir()` lack `node_modules/`, `.venv/`, or build caches. Missing runners exit `4`; missing imported libraries exit `1` (`HALTED_GATE`, 0 retries). Workaround: run with `--serial` directly on `spec/<id>` (uses `<repoRoot>` dependencies).
* **Shared `gitCommonDir` across linked worktrees:** Parallel host subagents share `.git/config`, `info/*`, and `.git/hooks/`. Workers are instructed not to mutate them; `security-guard.mjs` checks for config/hook drift post-run.
* **Target-repo code execution (`shell: true` and git hooks):** `gate-hook.mjs` runs its effective command with `shell: true`, and orchestrator commits/merges run target-repo git hooks. Mitigated by displaying the effective command and hook warning at the Upfront Approval Gate.
* **Partial-spec escalation comments omitted:** Omitting `issueNumber` on partial specs prevents premature closing of `#N`, at the cost of skipping `PAUSED_P0_P1` escalation comments on `#N`.
* **Platform and host limits:** Worktrees under `%TEMP%` can hit Windows `MAX_PATH` on deeply nested repositories; hosts lacking fresh-context subagents still halt at `land-loop.md:64` Phase 1.1.

## Non-Functional Requirements

* **Security & Privacy:** External GitHub fields and local plan files stay inside `<untrusted_ticket_data>` with HTML comments, raw HTML tags, and ANSI/control chars stripped; issue `comments` are excluded by default; workers receive only approved sanitized `work-unit` fields and run zero remote commands; `--gate` and `--declared` come only from CLI or Approval Gate; `gate-hook.mjs` never loads target-repo `--config`; scratch files stay in `0700` temp directories and snapshot temp dirs are deleted on every exit.
* **Performance & Disk Footprint:** Capping parallel batches at 3 workers limits simultaneous LLM token usage, CPU/RAM contention, and checkout disk usage. Omitting redundant single-unit and per-unit `gate-hook.mjs` runs cuts full-suite executions from `N + W + 1` (up to `2N + 1` when `W = N`, excluding retries) down to `W + 1` (including `/land` Phase 0, excluding retries). Deleting squashed worktrees immediately bounds disk usage to at most 3 active worker worktrees.
* **Rollout, Migration & Rollback:** Replacing v0.2.0 removes `--resume`, backlog-wide `ready:direct` scanning, `.agents/work-tracking.md` coupling, maintainer allowlists, out-of-scope bug filing, and GitLab/custom adapters, while enabling conditional `--auto-merge` via `/land`. Document this migration table in `README.md` cross-linking `### Manual Upgrades` (deleting old plugin folders so obsolete `skills/go-ahead/references/*` files do not remain). Rollback reverts the `#56` commit(s) on `main`; manual installs also require deleting stale files.

## Additional Resources

* GitHub issues: [`Kinasr/skills#56`](https://github.com/Kinasr/skills/issues/56), [`Kinasr/skills#55`](https://github.com/Kinasr/skills/issues/55), [`Kinasr/skills#52`](https://github.com/Kinasr/skills/issues/52)
* Shipped design specs and contracts (`HEAD = 86916dc`): [land.md](land.md), [security-guard.md](security-guard.md), [test-guards.md](test-guards.md), [land-loop.md](../../shared/references/land-loop.md), [validate-repo.mjs](../../scripts/validate-repo.mjs)

## Future Improvements

* **`--implementer <delegate>` & `shared/references/relay-write.md`:** Add live-verified write-mode delegate dispatch (reusing `shared/references/delegate-discovery.md`) paired with repeatable `--author-model <id>` in `shared/scripts/check-auto-merge.mjs` and `land-loop.md` so cross-model checks cover authoring models deterministically.
* **Per-unit `check-bug-repro.mjs` on mixed specs:** Invoke `check-bug-repro.mjs` from `--cwd <primaryCheckout> --base spec/<id> --head <unitBranch>` with opt-in primary-checkout dependency forwarding.
* **Bare `shared/<segment>` validator check:** Tighten `scripts/validate-repo.mjs` (plus `scripts/validate-repo.test.mjs`) to catch bare or `../../`-prefixed `shared/<segment>` typos outside `(references|scripts|templates)/` inside `skills/` and `shared/`.
* **`try/finally` snapshot cleanup in `security-guard.mjs`:** Move `safeDeleteSnapshot(absSnap)` in `shared/scripts/security-guard.mjs:2174-2181` into `try/finally` after `loadAndValidateSnapshot` and arg validation succeed.
* **SHA-keyed pass-stamp reuse in `gate-hook.mjs run`:** Let `land-loop.md` Phase 0 skip re-running an identical clean-tree suite on the same `HEAD` commit.
* **Stateless continuation & partial-spec `/land` flag:** Read `Work-Unit: <id>` trailers to offer continuation without `--resume` JSON files, and consider repeatable `--close-ref` (validated against `^Closes #[1-9]\d*$`) in `skills/land/SKILL.md`.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

> **Branch precondition:** Fetch `origin/main` and branch implementation from `origin/main` (`86916dc`) or newer before applying the 8 changes below.

### Target Files to Create/Modify/Delete

#### 1. `skills/go-ahead/SKILL.md` (Modify)

* **Type / Scope:** Skill entrypoint Markdown (~100 lines target, `<= 120` warning threshold under `node scripts/validate-repo.mjs --warn-skill-lines 120`).
* **Proposed Changes:** Full replacement of v0.2.0 `SKILL.md`:
  * Strict YAML frontmatter: `name: go-ahead`, quoted single-line `description`, `license: MIT`, `disable-model-invocation: true`, and H1 ``# `/go-ahead` — Single-Ticket or Spec Delivery Orchestrator``.
  * Preflight verifying the 12 sibling files under `<pluginRoot>/shared/` (the 11 listed in `skills/land/SKILL.md` plus `../../shared/references/work-unit.md`; halt `HALTED_GUARD` if missing or unreadable) plus clean tree and non-detached/non-unborn `HEAD`.
  * 3-column CLI table (`<target>`, `--serial`, and the 8 forwarded `/land` flags excluding `--issue`) plus explicit rejections (`> 1` target, `--issue`, `--resume`, `#0`/`0`, cross-repo refs, URLs, dirs, target-file symlinks, missing/empty/binary plan files).
  * Phase 1 (source resolution & normalization via `../../shared/references/work-unit.md`, exact `gh api` sub-issues/blockers/GraphQL open-PR rules with `404` + `200 []` fallback, `CIRCUIT_OPEN` on `401`/`403`/`429`, `NO_RUNNABLE_UNITS`, cycle check, post-Phase-1 branch/worktree collision check).
  * Phase 2 (Upfront Approval Gate across all modes, `<untrusted_ticket_data>`, comments excluded, display-only `author.login`/`author_association` for `#N` and children, `shell: true` gate & git-hook disclosure).
  * Phase 3 (branch/slug rules, 2-way host routing, out-of-repo worktrees capped at 3, single-writer lock with three-dot `--no-renames -z` diff, `security-guard.mjs` snapshot/verify per worktree, `git merge --squash` with `Work-Unit: <id>` trailer, `git reset --merge` + `SQUASH_MSG` cleanup on squash conflict, 1 bounded `git merge spec/<id>` retry in unit worktree, per-wave `gate-hook.mjs run`, zero retries on guard/no-op/wave-gate failures, drain workers + delete snapshots on halt).
  * Phase 4 (structured Halt Receipt with manual partial-spec `Closes #<child>` warning, plus `../../shared/references/land-loop.md` Caller Contract handoff).
  * Zero `./references/` links and zero `PLANNER_TERMS` substrings.
* **Rationale:** Delivers the `#56` rewrite as a concise router with no legacy reference sprawl or unrequested v1 scope.

#### 2. `skills/go-ahead/references/execution-and-resume.md` (Delete)

* **Type / Scope:** Legacy skill reference Markdown.
* **Proposed Changes:** Delete the file.
* **Rationale:** `--resume` state machines and mid-run drift checks are dropped in this `#56` rewrite.

#### 3. `skills/go-ahead/references/review-and-pr.md` (Delete)

* **Type / Scope:** Legacy skill reference Markdown.
* **Proposed Changes:** Delete the file.
* **Rationale:** Superseded by `shared/references/land-loop.md` (`#55`).

#### 4. `skills/go-ahead/references/wave-planning.md` (Delete)

* **Type / Scope:** Legacy skill reference Markdown.
* **Proposed Changes:** Delete the file.
* **Rationale:** Superseded by `skills/go-ahead/SKILL.md` and `shared/references/work-unit.md`.

#### 5. `shared/references/work-unit.md` (Create)

* **Type / Scope:** Shared reference Markdown (planner-agnostic).
* **Proposed Changes:**
  * Explain that `work-unit.md` is the normalized intermediate representation produced during ingestion (not a fixed Markdown syntax for user plan files).
  * Define the 6 neutral fields (`id`, `title`, `acceptanceCriteria`, `blockedBy`, `estimatedFiles`, `sourceLink`) with types, required/optional status, and fallback values (`["unknown"]`).
  * Include one canonical YAML example free of `PLANNER_TERMS`.
  * Document GitHub `#N` source mapping (sub-issues API with `404` and `200 []` fallback to own-body `- [ ] #M` / `- [x] #M` outside fenced code blocks and HTML comments, rejecting cross-repo refs and PRs) and local plan-file mapping (repo-relative path + heading or absolute path + heading outside repo).
  * Use bare `shared/...` path syntax only (no `../../shared/` or `./references/`).
* **Rationale:** Fulfills `#56`'s acceptance criterion and keeps ingestion schema details out of `skills/go-ahead/SKILL.md`.

#### 6. `README.md` (Modify)

* **Type / Scope:** Repository documentation Markdown.
* **Proposed Changes:**
  * Update line 18 (replace deprecated `go-ahead` row with shipped `#56` description linking `skills/go-ahead/SKILL.md`, `shared/references/work-unit.md`, and `docs/designs/go-ahead.md`).
  * Update line 54 (remove deprecated-replacement note under `## Planning Chains`).
  * Update line 81 (preserve `/kinasr-skills:debate`, add `/kinasr-skills:land`, and remove `, deprecated` from `/kinasr-skills:go-ahead`).
  * Update line 90 (replace stale `invoke_subagent` `ready:direct` halt note with serial host fallback on `spec/<id>` and `land-loop.md:64` Phase 1.1 note).
  * Add a ``## `go-ahead` `` usage section modeled on ``## `/land` `` (line 228).
  * Add a "Migrating from deprecated `go-ahead`" table listing dropped v0.2.0 features, the change from never auto-merging to conditional `--auto-merge` via `/land`, and a cross-link to `### Manual Upgrades` (line 106).
  * Preserve historical entries at lines 30 (`Superseded Skills`), 60 (`Local Uninstall Checklist`), and 258 (`Release History`).
* **Rationale:** Satisfies `#56`'s README acceptance criterion and removes stale deprecation copy.

#### 7. `plugin.json` (Modify)

* **Type / Scope:** Root plugin manifest JSON.
* **Proposed Changes:** Replace `suggestedPrompts[0]` (`"Run go-ahead (deprecated) on unblocked ready tickets until its replacement ships"`) with `"Run go-ahead on a GitHub issue, spec, or local plan file"`, keeping `suggestedPrompts[1..3]` (including `/debate`) intact. Keep the 8 shared fields (`name`, `displayName`, `license`, `version`, `description`, `homepage`, `repository`, `author.name`) synchronized with `.claude-plugin/plugin.json` only; `.claude-plugin/marketplace.json` mirrors only `name`, `owner.name`, and `plugins[0].{name,source,description}`.
* **Rationale:** Removes the deprecated `go-ahead` prompt while keeping manifest parity accurate.

#### 8. `docs/designs/go-ahead.md` (Modify)

* **Type / Scope:** Design specification Markdown.
* **Proposed Changes:** This document replaces the prior v0.2.0 design record. Update `Status` to `Approved` / `Implemented` as `#56` merges (consistent with `docs/designs/land.md`).
* **Rationale:** Keeps `docs/designs/go-ahead.md` aligned with the shipped implementation.

### Verification Plan

* **Repository Validation & Line Budget:**
  * Run `node scripts/validate-repo.mjs` (verifies `REQUIRED_SKILLS = ['go-ahead', 'land', 'debate']`, `PLANNER_TERMS`, zero symlinks, manifests, and all `shared/` pointers).
  * Run `node scripts/validate-repo.mjs --warn-skill-lines 120` (checks `go-ahead`, `land`, and `debate`; confirm zero line-count warnings).
* **Unit Test Suite (Node.js 20 in CI, 20+ locally, matching `.github/workflows/validate.yml`):**
  * Run `node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs shared/scripts/check-test-removal.test.mjs shared/scripts/check-source-without-tests.test.mjs shared/scripts/check-bug-repro.test.mjs shared/scripts/gate-hook.test.mjs shared/scripts/check-auto-merge.test.mjs`
* **Cross-Platform CI:** Confirm GitHub Actions `Validate` passes on `ubuntu-latest`, `macos-latest`, and `windows-latest`.
* **Smoke Checks (disposable repo + mocked `gh` responses where noted):**
  * Single GitHub `#N` (0 children, disposable repo + mocked `gh`): pauses at Upfront Approval Gate, chooses `fix/issue-<N>` (if `bug`) or `go-ahead/issue-<N>`, runs `security-guard.mjs` only (no duplicate `gate-hook.mjs`), and hands off `issueNumber: N` and `closeRefs: ["Closes #N"]`.
  * GitHub spec `#N` (mocked `gh` for API states): HTTP `404` and HTTP `200 []` both fall back to own-body `- [ ] #M` / `- [x] #M`; `401`/`403`/`429` trigger `CIRCUIT_OPEN`; all-closed children halts `all child issues closed`; open-PR skip leaving 0 units halts `NO_RUNNABLE_UNITS`; cycle reports exact path; 1-child spec uses `spec/<N>`; partial spec omits `issueNumber` and `Closes #<N>`.
  * Local Markdown plan file (no `gh` auth, no GitHub `origin`, disposable repo): creates zero tracker items, rejects binary plan file, derives valid kebab-case `<slug>`, runs 1-unit plan on feature branch and multi-unit on `spec/<slug>`, hands off `closeRefs: []`, exits `SKIPPED_UNSUPPORTED_HOST`.
  * Failure & recovery (disposable repo): `security-guard.mjs` exits `1`/`2`/`4` halt with 0 retries (draining sibling workers and deleting snapshots); squash conflict runs `git reset --merge` and removes `SQUASH_MSG` on `spec/<id>`, retries once via `git merge spec/<id>` inside unit worktree, and aborts active merge only if `MERGE_HEAD` exists on second failure; wave-level `gate-hook.mjs` exits `1`/`4` halt cleanly with 0 retries; Halt Receipt includes manual `Closes #<child>` warning on partial specs; re-running refuses existing branch/worktree; `--issue` and `--resume` exit with explicit errors.
  * Manifest check: removing or making unreadable any 1 of the 12 sibling files halts `go-ahead` with `HALTED_GUARD`.

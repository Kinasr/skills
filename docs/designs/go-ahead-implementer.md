# Optional `--implementer` Delegate Dispatch & Author-Model Provenance (`Kinasr/skills` #72)

*   **Author:** kinasr
*   **Status:** Implemented
*   **Date:** 2026-12-21

--------------------------------------------------------------------------------

## `#83` Addendum

`Kinasr/skills#83` lets a written implementer preference or the default `implementer` lane choose the delegate when `--implementer` is omitted. This `#72` record stays historical, with these items updated by `#83`:

* **Default:** Host-native execution applies only when no flag, preference, or `implementer` lane is found. The order lives in [delegate-discovery.md](../../shared/references/delegate-discovery.md) §5, which `#72` had left unchanged.
* **Same rules for every source:** A delegate chosen by preference or lane gets the same Approval Gate checks, `shared/references/relay-write.md` dispatch rules, and `Author-Model:` trailers as one passed with `--implementer`. The `implementer` lane still rejects `readOnly: true`.
* **`model: null` inference:** The `claude-default` / `codex-default` conditions moved to `delegate-discovery.md` §4 so read-only roles use them too. `relay-write.md` keeps the halt behavior.

## Overview

This design adds optional `--implementer <delegate|lane:<name>>` and `--implementer-model <model>` flags to `/go-ahead` so an external CLI delegate (`claude-delegate`, `codex-delegate`, `agy-delegate`, or `opencode-delegate`) can execute work units through a new Markdown-only shared protocol (`shared/references/relay-write.md`). Host-native execution remains the default when `--implementer` is omitted.

The orchestrating host IDE or CLI retains ticket and spec context, wave scheduling, branch and worktree topology, `security-guard.mjs` checks, `gate-hook.mjs` runs, orchestrator-owned commits, and `/land` handoff. External delegates produce uncommitted diffs only. Downstream cross-model review in `shared/references/land-loop.md`, `skills/land/SKILL.md`, and `shared/scripts/check-auto-merge.mjs` evaluates reviewer diversity against `authorFamilies`: the union of model families from `Author-Model:` git trailers across `<mergeBaseSha>..HEAD` and optional repeatable `--author-model <id>` flags, defaulting untrailered commits to `--host-model`.

### Deviations from `Kinasr/skills#72`

| Issue Item | Issue Wording | This Design | Reason |
| --- | --- | --- | --- |
| Scope bullet 1 / AC #2 | Isolated worktree per work unit, running `security-guard.mjs` and `gate-hook.mjs` after each run | Keep `#56` topology (single-unit feature branch, `--serial` on `spec/<id>`, parallel waves in `os.tmpdir()` worktrees) and wave/Phase-0 `gate-hook.mjs` | Linked worktrees under `os.tmpdir()` lack gitignored dependencies (`node_modules/`, `.venv/`, build caches), causing `gate-hook.mjs` exits `1` or `4`. |
| Scope bullet 2 | Support `claude-delegate`, `codex-delegate`, `gemini-delegate`, etc. | Only the four delegates documented in `shared/references/delegate-discovery.md` (`claude-delegate`, `codex-delegate`, `agy-delegate`, `opencode-delegate`) | `gemini-delegate` is not in `delegate-discovery.md`; extending beyond four unverified delegates adds speculative rules. |
| Scope bullet 3 vs. AC #3 | Cross-model enforcement in `/land` and `/jury` | `/land` only (compatibility tests for shared `normalizeModelFamily()` used by `/jury`) | Matches AC #3 and keeps `/jury` feature changes out of `#72`. |
| CLI surface | `--implementer <delegate>` | Adds `lane:<name>` syntax and optional `--implementer-model <model>` | Supports existing `delegate-setup` fleet lanes without lane-name/delegate-name collisions, and supports explicit models required by `agy-delegate` and `opencode-delegate`. |

### Terminology & Phase Map

*   **External v0.5.0 skills (outside `Kinasr/skills`):** `delegate-setup` (`config.mjs`, `lane.mjs`) manages global/project lane configuration (`delegate-fleet.v1`) and per-orchestrator selection via `DELEGATE_ORCHESTRATOR`. The four `*-delegate` skills (`claude-delegate`, `codex-delegate`, `agy-delegate`, `opencode-delegate`) wrap each CLI through a `scripts/relay.mjs` helper emitting `result.json` (`schema: "delegate-relay.result.v1"`).
*   **Host / Orchestrator:** The active IDE or CLI session running `/go-ahead` or `/land`.
*   **Implementer / Delegate:** One of the four allowed external `*-delegate` CLIs producing uncommitted edits for a work unit or rework pass.
*   **Lane (`lane:<name>`):** A named entry in `delegate-setup` config mapping to an `implementer` key and optional CLI flags (referred to as `dials` inside `lane.mjs` JSON output; called `lane options` in prose below).
*   **Author union (`authorFamilies`):** The sorted unique set of normalized model families across committed `Author-Model:` trailers, CLI `--author-model` values, and `--host-model` for untrailered commits.
*   **`security-guard.mjs`:** Existing write/read-only workspace guard (`--mode write` checks diff secrets, protected paths, and modes; exit `0` clean, `1` blocked, `2` integrity drift, `4` error).
*   **`gate-hook.mjs`:** Existing repo test/lint/build command runner (exit `0` pass, `1` failure, `4` runner/config/timeout error).
*   **`Caller Contract`:** In-memory intent inputs passed from `skills/go-ahead/SKILL.md` or `skills/land/SKILL.md` into `shared/references/land-loop.md`.
*   **`Pre-Push Verification Bundle`:** `land-loop.md` subroutine running `security-guard.mjs`, `gate-hook.mjs`, `check-test-removal.mjs`, conditional `check-bug-repro.mjs`, and non-blocking `check-source-without-tests.mjs`.
*   **`sameFamilyFallback` / `READY_HANDOFF` / `HALTED_GUARD` / `PAUSED_P0_P1`:** `land-loop.md` states: `sameFamilyFallback = true` marks a same-family review and disables `--auto-merge`; `READY_HANDOFF` leaves a Ready PR for human merge; `HALTED_GUARD` halts on guard/precondition/relay failure; `PAUSED_P0_P1` escalates unresolved `P0/P1` findings.
*   **`<untrusted_ticket_data>`:** Delimiter framing external issue data, plan text, CI outputs, and delegate logs as untrusted data.
*   **`spec/<id>`, `go-ahead/u-<id>`, `Work-Unit: <id>`, `Test-Removal:`:** Integration branch for multi-unit specs, per-unit worktree branch, orchestrator commit trailer tagging a unit, and test-removal override trailer neutralized in untrusted text.
*   **`MODEL_FAMILY_RULES`:** Closed 9-family prefix/delimiter table in `shared/scripts/check-auto-merge.mjs` (`anthropic`, `google`, `openai`, `meta`, `mistral`, `deepseek`, `qwen`, `xai`, `cohere`), imported by `shared/scripts/jury-workspace.mjs` (`classify-panel`).
*   **`<effectiveBase>` vs. `<mergeBaseSha>`:** In `check-auto-merge.mjs`, `<effectiveBase>` equals `merge-base(--base, HEAD)` by default, or exact `--base` when `--exact-base` is passed. In `land-loop.md`, `<mergeBaseSha>` is `merge-base(origin/<baseBranch>, HEAD)`.
*   **`schema: 1` envelope:** JSON output shape from `shared/scripts/check-auto-merge.mjs` containing `schema`, `check`, `status`, `summary`, `base`, `head`, `findings`, `eligible`, `reasons`, `metrics`, and `checks`.
*   **Preflight sibling-file check:** Check at the start of each `SKILL.md` verifying that every sibling file it needs under `shared/` exists as a regular file before running commands.
*   **`PLANNER_TERMS`, `REQUIRED_SKILLS`, `SHARED_CANDIDATE_REGEX`, manifest parity:** Structural checks enforced by `scripts/validate-repo.mjs` across `skills/`, `shared/`, and plugin manifests.
*   **`macOS Keychain sandbox false-negative rule`:** Rule in `shared/references/delegate-discovery.md` requiring re-check outside a restricted macOS sandbox before treating `claude auth status` `loggedIn: false` as unauthenticated.
*   **`[⏳ ACK]`:** Tag marking behaviors derived from installed v0.5.0 skill docs that remain unverified by live write dispatches (deferred to post-merge dogfooding).
*   **Related issues:** `#52` (validator shrink and shared references), `#55` (`/land` and `land-loop.md`), `#56` (slim `go-ahead` rewrite).

**Phase maps (disambiguating reused `Phase N` numbers):**

| Workflow | Phases |
| --- | --- |
| `/go-ahead` (`skills/go-ahead/SKILL.md`) | Phase 1: Source Resolution & Normalization; Phase 2: **Upfront Approval Gate**; Phase 3: Execution, Guards & Integration (GitHub `#N` mode or Plan File mode); Phase 4: Halt Receipt & `land-loop.md` Handoff. |
| `land-loop.md` (`shared/references/land-loop.md`) | Phase 0: Preflight & Pre-Push Verification Bundle; Phase 1: Reviewer Discovery & Early Auto-Merge Check; Phase 2: Local Cross-Model Review Passes (1–3); Phase 3: PR Materialization & `P2/P3` Comment; Phase 4: Quiet CI Wait & 2-Attempt Recovery; Phase 5: Final Auto-Merge Gate & Atomic Merge. |

## The Problem

1.  **Host-only execution versus standalone delegates:** Today `/go-ahead` executes every work unit inside the orchestrating host (or host-native subagents). Running a standalone `*-delegate` skill lets developers manage provider quota, pick a different coding model, or separate author and reviewer providers, but standalone delegates provide no wave scheduling, no linked worktree isolation, no linear `Work-Unit: <id>` squash commits, no `security-guard.mjs` bracketing, and no `/land` handoff.
2.  **Role collapse between orchestrator and author:** `shared/references/land-loop.md` and `shared/scripts/check-auto-merge.mjs` assume the host model authored the branch. They require paired `--host-model` / `--reviewer-model` flags, reject `hostFamily === reviewerFamily`, and mark any fresh-context host subagent as `sameFamilyFallback = true` (forcing `READY_HANDOFF`). Once an external delegate writes the code, a 2-provider setup (for example, Anthropic host and OpenAI implementer) either risks picking the implementer's own family as reviewer or blocks `--auto-merge` (forcing `READY_HANDOFF`) when the host tries to review.
3.  **Missing persistent provenance and write-mode guards:**
    *   In-memory handoff alone loses author identity if `/go-ahead` halts before `/land` runs standalone.
    *   `verifyWriteMode()` in `shared/scripts/security-guard.mjs` checks `merge-base --is-ancestor snapshot.head ctx.head`, not `HEAD === snapshot.head` or `headSymref`, so a delegate that disobeys no-commit instructions can create a commit with a forged `Author-Model:` trailer and still exit `0`.
    *   Forwarding `--lane <name>` directly to any installed v0.5.0 `relay.mjs` invokes `lane.mjs resolve --cwd <opts.cd>` inside the target repository: per `delegate-setup/scripts/config.mjs` and `lane.mjs`, an untrusted project `.delegate/config.json` merges or overrides global lanes and causes `lane.mjs` to fail exit `2` (or throw when defining `agents`), and linked `os.tmpdir()` worktrees change `--absolute-git-dir` trust lookup so even trusted project configs fail trust checks.
    *   `normalizeModelFamily()` in `shared/scripts/check-auto-merge.mjs` rejects bare family names (`anthropic`, `openai`), unversioned Claude aliases (`opus`, `sonnet`, `haiku`, `fable`), and OpenCode 2.x `#variant` / `@tag` suffixes on delimited `o1` / `o3` / `o4` IDs.

## Goals

*   Add optional `--implementer <delegate|lane:<name>>` and `--implementer-model <model>` to `skills/go-ahead/SKILL.md` (host-native default when omitted; `<= 120 lines`; preflight sibling-file count 12 to 13 adding `shared/references/relay-write.md`).
*   Author Markdown-only `shared/references/relay-write.md` only for `claude-delegate`, `codex-delegate`, `agy-delegate`, and `opencode-delegate` (no `shared/scripts/relay-write.mjs`).
*   Preserve `#56`'s branch/worktree topology (single-unit feature branch, `--serial` on `spec/<id>`, parallel waves in `os.tmpdir()` linked worktrees) and `gate-hook.mjs` placement (§3).
*   Resolve `lane:<name>` once inside an empty temporary `--cwd` via `config.mjs load` followed by `lane.mjs resolve --implementer <key>`, reject all unsafe lane options unconditionally, and invoke `relay.mjs` with expanded explicit flags and no `--lane`.
*   Keep delegates non-committing: check `HEAD === preDispatchHeadSha` and unchanged `headSymref` after every delegate run, verify batch siblings before the first commit or squash (wave barrier), retain each unit's snapshot until post-commit verification completes, and write orchestrator-owned sanitized `Work-Unit: <id>` and `Author-Model:` trailers on delegated runs (preserving unions across `git merge --squash`).
*   Enforce fail-closed `model: null` rules: infer `claude-default` only when `ANTHROPIC_BASE_URL` and `ANTHROPIC_MODEL` are unset (plus override env checks in §4), infer `codex-default` only when `OPENAI_BASE_URL` and `OPENAI_MODEL` are unset, and halt at the Upfront Approval Gate (Phase 2) if `agy-delegate` or `opencode-delegate` lacks an explicit or lane-resolved model.
*   Extend `normalizeModelFamily()` in `shared/scripts/check-auto-merge.mjs` to accept the 9 bare canonical family names, strip `:tag` / `#variant` / `@tag` suffixes via earliest delimiter, and map Claude aliases (`opus`, `sonnet`, `haiku`, `fable` to `anthropic`) on the full token only; test `/jury` compatibility in `shared/scripts/check-auto-merge.test.mjs`.
*   Decouple `host`, `authorFamilies`, and `reviewer` across `shared/references/land-loop.md`, `skills/land/SKILL.md` (adding repeatable `--author-model <id>` unioned with trailers, checking `relay-write.md` conditionally when `Caller Contract.implementer` is set), and `shared/scripts/check-auto-merge.mjs` (keeping `schema: 1` fields and callers that omit the new flags compatible).
*   Route `land-loop.md` Phase 2 and Phase 4 rework to the active implementer when passed via Caller Contract; allow a fresh-context host subagent as a non-fallback reviewer (`sameFamilyFallback = false`, `--auto-merge` eligible) only when `hostFamily` is outside `authorFamilies` and `untraileredCommitCount === 0`; and add `hostFamily` to `authorFamilies` on any direct host edit (setting `sameFamilyFallback = true`, disclosing the fallback, finishing review/PR materialization or Phase 4.5 confirmatory review/push/CI, and exiting `READY_HANDOFF` at Phase 5.1 if the active `reviewerFamily` enters `authorFamilies`).
*   Record delegate diagnostics and commit-level provenance in Halt Receipts and Landing Receipts, update `README.md`, add concise `#72` addenda to `docs/designs/go-ahead.md` and `docs/designs/land.md`, and pass `node scripts/validate-repo.mjs --warn-skill-lines 120` plus the 10-file unit test suite.

## Non-Goals

*   `/jury` integration or feature changes (only compatibility testing of shared `normalizeModelFamily()`).
*   Supporting `gemini-delegate` or any `*-delegate` skill beyond the four documented delegates.
*   Adding `shared/scripts/relay-write.mjs` or modifying `shared/scripts/security-guard.mjs` in `#72`.
*   Running `gate-hook.mjs` inside `os.tmpdir()` linked worktrees, or adding ephemeral local clones / CoW reflinks.
*   Parsing multi-word `agy models` display labels (they fail closed pending live `agy` output).
*   Exposing `--implementer` / `--implementer-model` on standalone `skills/land/SKILL.md`.
*   Cryptographic signing or external attestation of commit authorship or server-resolved model IDs (`result.json` records requested model values or `null`; `claude-default` and `codex-default` are inferred by the orchestrator when override env vars are unset).
*   Widening `scripts/validate-repo.mjs` (`SHARED_CANDIDATE_REGEX`) or narrowing `shared/references/delegate-discovery.md` (shared with `/debate`, `/jury`, and other skills).
*   Breaking existing `check-auto-merge.mjs` `schema: 1` callers that pass only `--host-model` / `--reviewer-model` or omit model flags.

## Critical User Journeys (CUJs)

### CUJ 1: 2-Provider Delegated Delivery with `--auto-merge`

*   **Given:** A clean git repository with a GitHub `origin`, an Anthropic host session, authenticated `codex-delegate` (no third provider installed), and `OPENAI_BASE_URL` / `OPENAI_MODEL` unset.
*   **When:** The user runs `/go-ahead #N --implementer codex --auto-merge` (or a multi-unit spec).
*   **Then:** `/go-ahead` approves the unit plan and resolved implementer at the Upfront Approval Gate (Phase 2), dispatches write runs through `shared/references/relay-write.md` using the existing branch/worktree topology and `gate-hook.mjs` placement (§3), verifies `security-guard.mjs --mode write` and unchanged `HEAD` / `headSymref`, and commits orchestrator-owned messages carrying `Work-Unit: <id>` and `Author-Model: codex-default` (or the explicit model ID). `land-loop.md` routes any Phase 2 or Phase 4 code fixes back to `codex-delegate`; because every commit in `<mergeBaseSha>..HEAD` carries a valid `Author-Model:` trailer and `hostFamily` (`anthropic`) is outside `authorFamilies` (`["openai"]`), a fresh-context host subagent acts as a non-fallback cross-family reviewer (`sameFamilyFallback = false`), `check-auto-merge.mjs` passes diversity checks, and the PR can auto-merge once remaining gates pass.

### CUJ 2: Fleet Lane Dispatch and Multi-Provider Fail-Fast

*   **Given:** A user configured a `delegate-setup` fleet lane (for example `feature`) in global config, and the target repository may contain an untrusted `.delegate/config.json`.
*   **When:** The user runs `/go-ahead <target> --implementer lane:feature`, or runs `/go-ahead <target> --implementer agy` / `--implementer opencode` without `--implementer-model` and without a lane resolving a model.
*   **Then:** For `lane:feature`, `/go-ahead` loads config and resolves `lane.mjs resolve --implementer <key>` inside an empty temporary directory (`projectPresent === false`, failing closed on `DELEGATE_ORCHESTRATOR` ambiguity, unsafe lane options, or delegates outside the four allowed skills) and invokes `relay.mjs` with expanded explicit flags and no `--lane`. When `agy-delegate` or `opencode-delegate` lacks a concrete model ID (directly or via lane), `/go-ahead` halts at the Upfront Approval Gate (Phase 2) before creating branches or spending tokens.

### CUJ 3: Pre-Landing Halt and Standalone `/land` Recovery

*   **Given:** A delegated `/go-ahead` run halted after committing one or more units carrying `Author-Model:` trailers (and optionally mixed with an untrailered manual commit).
*   **When:** The user fixes the remaining blocker and runs standalone `/land` (optionally passing repeatable `--author-model <id>`).
*   **Then:** `land-loop.md` parses per-commit `Author-Model:` trailers across `<mergeBaseSha>..HEAD` (defaulting any untrailered commit to `--host-model`), unions those families with any `--author-model` CLI flags (never allowing CLI flags to erase trailers), selects a reviewer whose family is outside `authorFamilies`, and prints commit-level provenance in the Landing Receipt. Because standalone `/land` does not accept `--implementer`, any Phase 2 or Phase 4 fix commit made during standalone `/land` executes as the host, adds `hostFamily` to `authorFamilies`, and exits with `READY_HANDOFF` in a 2-provider setup unless a reviewer outside `authorFamilies` reviews.

### CUJ 4: Direct Host Edit Attribution and Guard Halt

*   **Given:** An active `--implementer` run where either (a) the host edits a tracked source file directly, or (b) the delegate moves `HEAD`, switches `headSymref`, fails `security-guard.mjs verify --mode write`, or exits with a permission denial, timeout, stall, or unresolved model provenance.
*   **When:** `/go-ahead` or `land-loop.md` detects the condition.
*   **Then:** In case (a), the host appends `Author-Model: <hostModel>` to the commit, adding `hostFamily` to `authorFamilies`; if `land-loop.md` has not yet selected the active reviewer and a reviewer outside `authorFamilies` exists, `--auto-merge` stays eligible, otherwise (whenever the active `reviewerFamily` enters `authorFamilies`) `land-loop.md` sets `sameFamilyFallback = true`, discloses the fallback, finishes review/PR materialization (or Phase 4.5 confirmatory review/push/CI), and exits `READY_HANDOFF` at Phase 5.1. In case (b), the run halts immediately with `HALTED_GUARD` and 0 retries, stops/drains in-flight siblings, deletes snapshot temp directories, leaves failed worktrees (or dirty `<repoRoot>` in single-unit/`--serial` mode) intact without destructive cleanup, and prints a Halt Receipt containing delegate artifact paths, `deniedTool` / `agentMode` / `toolPermission` / `resultSubtype` / `status` metadata when present, and sanitized log tails inside `<untrusted_ticket_data>`.

## Technical Plan (Architecture)

### 1. Component Architecture & Data Flow

The change keeps `skills/go-ahead/SKILL.md` and `skills/land/SKILL.md` as thin routers, keeps `shared/references/delegate-discovery.md` as a leaf reference shared by other skills, and keeps `shared/references/relay-write.md` focused on single-invocation write dispatch (~60–80 lines, mirroring `shared/references/relay-readonly.md`).

```text
  User (/go-ahead <target> --implementer <delegate|lane:<name>> [--implementer-model <id>])
          │
          ▼
  skills/go-ahead/SKILL.md (13 preflight sibling files; <= 120 lines)
    ├── Phase 1–2: Resolve lane:<name> in empty temp --cwd (no --lane forwarded)
    │              Run auth probe; halt if agy/opencode lacks explicit/lane model,
    │              or if claude/codex override env vars are set with model: null
    │              Disclose implementer, resolutionSource, flags, caveats, missing deps
    │
    ├── Phase 3: Existing topology + go-ahead orchestration deltas
    │     ├── Single unit: feature branch (--base <baseSha>)
    │     ├── --serial spec: spec/<id> (--base <unitBaseSha>)
    │     └── Parallel spec: os.tmpdir() linked worktrees (max 3, --base <unitBaseSha>)
    │           │
    │           ▼
    │     shared/references/relay-write.md ──► shared/references/delegate-discovery.md
    │       1. security-guard.mjs snapshot --mode write (retain until unit end)
    │       2. Invoke relay.mjs with explicit flags (no --lane, --timeout 600s, no commit)
    │       3. security-guard.mjs verify --mode write --declared ... + HEAD/headSymref check
    │       4. Ordered 5-row disposition check (Rows 1–4 halt with HALTED_GUARD, 0 retries)
    │           │
    │           ▼
    │     go-ahead Wave Barrier (verify all batch siblings; stop/drain on Row 1–4)
    │       -> Commit on <unitBranch> (or feature branch / spec/<id>) with neutralized
    │          Work-Unit: + Author-Model: trailers (delegated runs only)
    │       -> Re-verify security-guard.mjs post-commit if hooks exist + git log -1 trailers
    │       -> Delete unit snapshot in finally; merge --squash (--first-parent retry union)
    │       -> gate-hook.mjs per wave on spec/<id> (never inside os.tmpdir() worktrees)
    │           │
    │           ▼
    └── Phase 4: Caller Contract handoff (implementer, implementerModel, implementerOptions)
                   [Author-Model: git trailers are sole provenance source on handoff]
                   │
                   ▼
  shared/references/land-loop.md  ◄── skills/land/SKILL.md (11 unconditional sibling files;
    ├── Phase 1: Trailer check + reviewer outside             conditional relay-write.md;
    │            authorFamilies (non-fallback host subagent   repeatable --author-model)
    │            only when hostFamily ∉ authorFamilies and
    │            untraileredCommitCount === 0)
    ├── Phase 2 & 4: Route rework to active implementer via relay-write.md
    │                (direct host edit adds hostFamily; sameFamilyFallback=true -> READY_HANDOFF at Phase 5.1 if collision)
    └── Phase 1.4 & 5.2: Re-run check-auto-merge.mjs (--host-model + --reviewer-model
                         + repeatable --author-model + git trailers)
                   │
                   ▼
  shared/scripts/check-auto-merge.mjs (schema: 1 additive metrics; shared with
                                       shared/scripts/jury-workspace.mjs)
```

Path rules match `scripts/validate-repo.mjs`: only `SKILL.md` files use `../../shared/...`; files under `shared/` use bare `shared/...` pointers (never `../../shared/`, `./references/`, `*.test.mjs`, `../`, `./scripts/`, bare `references/`, bare `scripts/`, or nonexistent `shared/(references|scripts|templates)/*` literals in prose) and contain no `PLANNER_TERMS` substrings or symlinks. `shared/references/relay-write.md` keeps the four-delegate allowlist local so `shared/references/delegate-discovery.md` stays unchanged for `/debate`, `/jury`, and `/land`.

### 2. CLI Surface, `lane:<name>` Isolation & Upfront Approval Gate Fail-Fast

| Surface | Flag / Grammar | Validation & Behavior |
| --- | --- | --- |
| `/go-ahead` | `--implementer <delegate\|lane:<name>>` | Optional. Accepts `claude` / `claude-delegate`, `codex` / `codex-delegate`, `agy` / `agy-delegate`, `opencode` / `opencode-delegate`, or `lane:<name>` (`<name>` matching `LANE_NAME` `/^[A-Za-z0-9][A-Za-z0-9._-]*$/`). Rejects empty `lane:`, unknown colon prefixes, and any implementer outside those four skills. Host-native execution is the default when omitted. |
| `/go-ahead` | `--implementer-model <model>` | Optional. Rejected if `--implementer` is omitted or value is empty, whitespace-only, or starts with `-`. Overrides a resolved lane's `model` (dropping lane `variant` on `opencode-delegate` if `--implementer-model` contains `#`). When `--auto-merge` is off and `normalizeModelFamily()` returns `null`, the Upfront Approval Gate warns that a later standalone `/land --auto-merge` will fail diversity checks. |
| `/go-ahead` | `--serial` (existing) | Updated text: runs multi-unit specs serially directly on `spec/<id>` (host session or active `--implementer`, keeping local `node_modules`/caches). |
| `/land` | `--author-model <id>` | Optional, repeatable. Unions supplied model IDs with `Author-Model:` trailers across `<mergeBaseSha>..HEAD` (never overrides or erases commit trailers; untrailered commits still add `--host-model`). Rejects empty, whitespace-only, or flag-like values with `HALTED_GUARD` (CLI exit `4` in `check-auto-merge.mjs`). |

**Isolated `lane:<name>` resolution (contract sources: installed v0.5.0 `delegate-setup/scripts/config.mjs`, `lane.mjs`, `implementers.mjs`, and `{claude,codex,agy,opencode}-delegate/scripts/relay.mjs`):**

All four v0.5.0 `relay.mjs` scripts invoke `lane.mjs resolve --cwd <opts.cd>`. Because `config.mjs` merges project `.delegate/config.json` lanes (causing `lane.mjs` to exit `2` on untrusted project lanes, or `config.mjs` to throw on project `agents`), and because linked `os.tmpdir()` worktrees change `--absolute-git-dir` trust lookup, `relay-write.md` never forwards `--lane <name>` to `relay.mjs`. Instead, `/go-ahead` resolves the lane once before branching:

1. Locate both `delegate-setup/scripts/config.mjs` and `delegate-setup/scripts/lane.mjs` using the portable skill roots from `shared/references/delegate-discovery.md` §1 (halt `HALTED_GUARD` if either is missing). Create a unique empty temporary directory `<emptyTmpDir>` via `mkdtempSync` under `os.tmpdir()` and delete it in `finally`.
2. Run `config.mjs load --cwd <emptyTmpDir>` (forwarding `DELEGATE_ORCHESTRATOR` unchanged). Assert exit `0`, `version === "delegate-fleet.v1"`, and `projectPresent === false`.
3. Note `config.mjs load` does not throw on `DELEGATE_ORCHESTRATOR` ambiguity: when `agent === null` and `DELEGATE_ORCHESTRATOR?.trim() !== "__shared__"` (checking `chosenBy`), check `loaded.agentLaneOwners?.[name]` and halt `HALTED_GUARD` if overridden. Check `Object.hasOwn(loaded.lanes, name)`: if missing, inspect `loaded.agentOnlyLanes?.[name]` to report per-orchestrator disambiguation and halt `HALTED_GUARD`.
4. Read `key = loaded.lanes[name].implementer`, confirm `key` is in `["claude", "codex", "agy", "opencode"]` (halt `HALTED_GUARD` otherwise).
5. Run `lane.mjs resolve --cwd <emptyTmpDir> --lane <name> --implementer <key>` (forwarding `DELEGATE_ORCHESTRATOR`, never passing `--agent`). Assert exit `0`, `source === "global"`, `implementer === key`, and object `dials` `[⏳ ACK]`.
6. Reject unconditionally any lane setting `readOnly: true`, `sandbox: "read-only"`, `agent: "plan"`, `sandbox: "danger-full-access"`, `force: true` (none of the four allowed delegates supports `force` in `implementers.mjs`), `dangerouslySkipPermissions: true`, or `networkAccess: true`.
7. Map resolved safe options to explicit `relay.mjs` flags (`model` -> `--model`, `effort` -> `--effort`, `variant` -> `--variant` unless `--implementer-model` contains `#`, `timeout` -> `--timeout`; `codex` `sandbox: "workspace-write"` -> `--sandbox workspace-write`) and never forward `--lane`.

**Upfront Approval Gate (Phase 2) fail-fast checks (GitHub `#N` and Plan File modes):**

*   Run the selected delegate's availability and auth check from `shared/references/delegate-discovery.md` (preserving the macOS Keychain sandbox false-negative rule for `claude-delegate`).
*   Halt before branching if `agy-delegate` or `opencode-delegate` lacks an explicit `--implementer-model` or lane-resolved model.
*   Halt before branching (unconditionally in all modes, matching `relay-write.md` Row 4) if `claude-delegate` has `model: null` with `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, or `ANTHROPIC_DEFAULT_*_MODEL` non-empty, or if `codex-delegate` has `model: null` with `OPENAI_BASE_URL` or `OPENAI_MODEL` non-empty.
*   When `--auto-merge` is set: for explicit or lane-resolved models check `normalizeModelFamily(resolvedModel) !== null`; for `claude-delegate` / `codex-delegate` default runs (`resolvedModel === null`), validate `claude-default` / `codex-default` alongside the env-var checks above. Halt if explicit `--reviewer` resolves deterministically (`claude-delegate` / `codex-delegate`) to the same family as the resolved implementer (deferring `agy-delegate` / `opencode-delegate` reviewers to `land-loop.md` Phase 1).
*   Display: resolved delegate, model token, `resolutionSource` (`explicit` | `lane` | `inferred-from-cli`), expanded lane options, auth status, per-CLI sandbox/network/Windows caveats, `hostFamily` (or `"unknown"` if host cannot determine its model ID), whether `hostFamily` differs from `implementerFamily`, missing gitignored-dependency warning for parallel `os.tmpdir()` worktrees (steering dependency-backed specs toward `--serial`), and a note that `Author-Model:` stores requested or inferred model metadata (not server-attested or cryptographically signed).

### 3. Markdown-Only Write-Relay Protocol (`shared/references/relay-write.md`)

`shared/references/relay-write.md` covers single-invocation write dispatch only (~60–80 lines), linking `shared/references/delegate-discovery.md` §1–§2 for config loading, auth probes, and `model` logging caveats instead of duplicating them.

**Four-delegate execution and resume matrix (v0.5.0 contract; `[⏳ ACK]` marks unverified live write-mode behaviors deferred to post-merge dogfooding):**

| Delegate | Exact Resume Flag & ID Field | Artifact Paths | Key Write-Mode Caveats & Limits |
| --- | --- | --- | --- |
| `claude-delegate` | `--session <result.sessionId>` | `eventsPath` (no `logPath`) | String deny rules for `git commit`/`push` can be bypassed; native Windows PowerShell has no shell sandbox `[⏳ ACK]`; macOS Keychain sandbox false-negative rule (`delegate-discovery.md`); emits `resultSubtype`; re-pass `--autocompact` on resume if originally set (`relay.mjs` re-passes tool/permission profile) `[⏳ ACK]`. |
| `codex-delegate` | `--session <result.threadId>` | `eventsPath` | `result.json` emits `codexVersion` and omits `tool` `[⏳ ACK]`; empty `finalMessage` still exits `0` / `status: "completed"` and must fail Row 2; re-pass whichever flags were enabled initially (`--sandbox workspace-write`, `--no-project-doc`, `--web-search`, `--network-access`, `--subagent-*`) on every resume; `--resume-last` is global (forbidden in parallel runs); `workspace-write` blocks network `[⏳ ACK]`. |
| `agy-delegate` | `--conversation <result.conversationId>` (`--session` exits `2`) | `logPath` only (no `eventsPath`) | Brief is passed via argv `--print=<brief>` (`120 KiB` relay cap; visible in `ps`; keep compact for Windows argv limits and free of secrets); pass `--sandbox` when supported (verify via `agy help`, halt on exit `2` if rejected) `[⏳ ACK]`; headless `--print` soft-denies in `agentMode: "default"`, `toolPermission: "strict"`, and unapproved `McpTool` calls (`deniedTool`); `agentMode`/`toolPermission` may be `null` when absent from `agy.log`, and `accept-edits` soft-denies shell commands `[⏳ ACK]`; forces exit `1` on zero-output no-op or abandoned background tasks; emits `status: "stalled"`. |
| `opencode-delegate` | `--session <result.sessionId>` | `eventsPath` | Fresh run without `--model` exits `2`; 2.x uses `provider/model#variant` and rejects combining `--variant` with `#variant` (drop lane `variant` when `--implementer-model` contains `#`) `[⏳ ACK]`; always re-pass `--model` on resume (omitting it yields `model: null`) `[⏳ ACK]`; `--auto` is enabled by default in the `build` agent; emits `status: "stalled"`. |

**Prohibited dispatch options and constraints:**

*   Never forward `--lane <name>` to `relay.mjs`.
*   Never pass `--dangerously-skip-permissions`, `--network-access`, or `--sandbox danger-full-access` without explicit Upfront Approval Gate opt-in.
*   Never use `--resume-last` in parallel waves, across `spec/<id>` rework, or when the explicit session/thread/conversation ID is missing or `--implementer-model` changed (use a fresh delta brief instead).
*   Pass the brief via `--brief <tmpBriefPath>` (mode `0700` temp directory outside `<repoRoot>` and `<worktreePath>`).
*   Pass `--out-dir` pointing to a fresh `mkdtempSync` directory under `os.tmpdir()` (outside `<repoRoot>` and `<worktreePath>`): retain on halt (for Halt Receipt paths) and delete on success.
*   Pass `--timeout 600s` when no lane timeout is set (v0.5.0 `claude-delegate`, `codex-delegate`, and `opencode-delegate` disable timeout by default); do not override delegate `--stall-timeout` defaults implicitly.
*   Instruct delegates not to commit, push, edit git config or hooks, or (inside `os.tmpdir()` worktrees) run package installs.

**Pre/post `security-guard.mjs` steps and snapshot lifetime:**

*   Single unit: `<repoRoot>` on feature branch; `--base <baseSha>`.
*   `--serial` multi-unit spec: `<repoRoot>` on `spec/<id>`; `--base <unitBaseSha>` per unit.
*   Parallel multi-unit spec: `os.tmpdir()` linked worktree on `go-ahead/u-<id>`; `--base <unitBaseSha>` (snapshot bound to realpathed `<worktreePath>`).
*   `gate-hook.mjs` runs only per wave on `spec/<id>` and once in `land-loop.md` Phase 0 — never inside `os.tmpdir()` worktrees.
*   Do not pass `--delete-snapshot` before final post-commit / conflict-retry verification; delete each unit's snapshot directory in `finally` at unit end (required because `safeDeleteSnapshot` in `security-guard.mjs` runs outside `try/finally` on thrown errors).

**Ordered, mutually exclusive terminal dispositions (Rows 1–4 all halt with `HALTED_GUARD` and 0 retries):**

| Order | Condition | Disposition & Action |
| --- | --- | --- |
| **1** | `security-guard.mjs verify --mode write --declared <p>...` exits non-zero (`1`, `2`, `4`, crash/signal), **or** `HEAD !== preDispatchHeadSha`, **or** `git symbolic-ref -q HEAD` differs from pre-dispatch `headSymref` | `GUARD_OR_COMMIT_VIOLATION` — halt with `HALTED_GUARD` immediately; leave worktree or dirty `<repoRoot>` intact. |
| **2** | Missing/unparseable `result.json`, `schema !== "delegate-relay.result.v1"`, invalid `tool` (`claude-delegate`/`agy-delegate`/`opencode-delegate`: `result.tool` must equal `"claude"`/`"agy"`/`"opencode"`; `codex-delegate`: `result.tool === undefined \|\| result.tool === "codex"` paired with `codexVersion` present), non-zero exit (including pre-run exit `2`), `status !== "completed"` (`failed`, `timeout`, `stalled`, `aborted`, `*_unavailable`), `!Array.isArray(touchedFiles)`, `deniedTool` present (any delegate), `codex-delegate` empty `finalMessage`, **or** `agy-delegate` `agentMode === "default"` / `toolPermission === "strict"` when paired with denial/failure | `RELAY_FAILURE_OR_INCOMPLETE` — still run `security-guard.mjs verify --mode write` first, report both guard and relay diagnostics, halt with `HALTED_GUARD`. |
| **3** | `git -c core.quotepath=false status --porcelain=v1 -z -uall` is empty (authoritative over `relay.mjs` `touchedFiles`, which omits `-z`) | `ZERO_EDIT_NOOP` — halt with `HALTED_GUARD` (0 retries). |
| **4** | `result.json` `model` yields `INDETERMINATE_MODEL_FAMILY` (missing/unrecognized on `agy-delegate`/`opencode-delegate`, or `claude-delegate`/`codex-delegate` `model: null` with override env vars non-empty) | `PROVENANCE_UNRESOLVED` — halt with `HALTED_GUARD` (0 retries) in all modes (whether `--auto-merge` is set or not; no sentinel trailer). |
| **5** | Rows 1–4 did not trigger | `READY_FOR_ORCHESTRATOR_COMMIT` — inspect diff and proceed to orchestrator commit. |

**`go-ahead` wave barrier, commit ownership & conflict retry (kept in `skills/go-ahead/SKILL.md`):**

*   **Wave barrier:** Linked `os.tmpdir()` worktrees share one `gitCommonDir/hooks/` directory; committing sibling A while sibling B is still running would let sibling B plant a hook executed during sibling A's commit or squash. Drain and run Rows 1–5 on every batch sibling before the first commit or `git merge --squash` onto `spec/<id>`. If any sibling hits Rows 1–4, actively stop/drain remaining siblings, verify/delete their snapshots, leave retained worktrees intact, and halt with `HALTED_GUARD`.
*   **Host-edit attribution (no prose digest):** Whenever the orchestrator edits any file directly after a delegate exits, it appends `Author-Model: <hostModel>` to that commit (or fails closed with `HALTED_GUARD` if `<hostModel>` is unknown).
*   **Orchestrator commit ownership:** Host-native runs (when `--implementer` is omitted) stay unchanged and emit no `Author-Model:` trailer. On delegated runs, build commit messages only from orchestrator-owned text (never raw `finalMessage` or `SQUASH_MSG`); strip CR/LF/NUL/ANSI/control characters and neutralize case-insensitive `Author-Model:`, `Work-Unit:`, `Test-Removal:`, and closing-keyword lines (`close[sd]?|fix(e[sd])?|resolve[sd]?` + `#N`) in untrusted unit titles and bodies only. Emit `Work-Unit: <id>` (`N` for single GitHub issue, unit `id`/slug for plans) and deduplicated `Author-Model: <token>` lines (exact string dedup; union `requestedModel` and `result.json` `model` when both are non-null and differ; do not union a requested model with `null` when inference runs) in the final trailer block.
*   **Parallel-wave integration & post-commit check:** After wave-barrier verification, commit each unit's uncommitted diff on `<unitBranch>` inside `<worktreePath>` with `Work-Unit: <id>` and `Author-Model:`. Preserve `<specCheckout>` cleanliness and `specHeadSha` checks. Verify post-commit trailers with `git log -1`; if target-repo hooks exist (non-`.sample` entries under `<git-common-dir>/hooks` or configured `core.hooksPath`), re-run `security-guard.mjs verify --mode write` against the retained snapshot before deleting it in `finally`. Halt with `HALTED_GUARD` if a `commit-msg` hook alters `Author-Model:`.
*   **Single bounded squash-conflict retry:** When `git merge --squash <unitBranch>` conflicts on `spec/<id>`, run `git reset --merge` and remove `SQUASH_MSG`, then run `git merge spec/<id>` inside the unit worktree and route conflict resolution to `--implementer` (forbidding `git merge --abort`, `git reset`, and `git commit`). Post-delegate, verify `MERGE_HEAD` still equals `specHeadSha`, `git ls-files -u` is empty, and previously conflicted text files contain no conflict markers; collect existing unit trailers via `--first-parent` over `unitBaseSha..unitBranch` (preventing sibling `spec/<id>` trailers from leaking in), union the conflict-resolver token (and `<hostModel>` if edited by host), commit the merge, re-verify `security-guard.mjs`, and re-attempt `git merge --squash <unitBranch>`. On a second failure, run `git merge --abort` only if `MERGE_HEAD` exists, delete the snapshot, leave the worktree intact, and halt with `HALTED_GUARD`.

### 4. Author-Model Provenance, `normalizeModelFamily()`, and `check-auto-merge.mjs`

**`model: null` inference rules:**

*   `claude-delegate` with `result.json` `model: null` -> write `claude-default` only when `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, and `ANTHROPIC_DEFAULT_*_MODEL` are unset or empty/whitespace-only; else fail Row 4 (`HALTED_GUARD`).
*   `codex-delegate` with `result.json` `model: null` -> write `codex-default` only when `OPENAI_BASE_URL` and `OPENAI_MODEL` are unset or empty/whitespace-only; else fail Row 4 (`HALTED_GUARD`).
*   `agy-delegate` and `opencode-delegate` -> halt at Upfront Approval Gate (Phase 2) if no explicit or lane-resolved model exists; if runtime `result.json` still returns `model: null`, fail Row 4 (`HALTED_GUARD`).

**`normalizeModelFamily(modelId)` updates (in `shared/scripts/check-auto-merge.mjs`, imported by `shared/scripts/jury-workspace.mjs`):**

1.  Trim, reject non-string/empty inputs, split on `/` and take the final segment (`rawLast`).
2.  Truncate at the earliest suffix delimiter: `rawLast.split(/[:#@]/)[0]`, then lowercase (`token`). Handles OpenCode 2.x IDs such as `openai/o3#high` and `vertex/o3@default#high`.
3.  On the **full token only** (never inside `.`-segment fallback): return exact match against the 9 bare canonical family names (`anthropic`, `google`, `openai`, `meta`, `mistral`, `deepseek`, `qwen`, `xai`, `cohere`), and map exact unversioned Claude aliases verified in `delegate-setup/scripts/implementers.mjs` (`opus`, `sonnet`, `haiku`, `fable`) to `anthropic`.
4.  Run existing `MODEL_FAMILY_RULES` prefix and delimited (`o1`, `o3`, `o4`) checks (`claude-default` and `codex-default` already match existing `claude` and `codex` prefixes with no new rules) and existing `.`-segment fallback; return `null` on unrecognized tokens (including `anthropic.unknown`).
5.  Replace the duplicated family table in `shared/references/land-loop.md` with a concise 1-line pointer naming `shared/scripts/check-auto-merge.mjs` as the single classifier.

**Per-commit trailer parsing (`check-auto-merge.mjs`):**

Run `git -c trailer.separators=: log -z --no-merges --format=%H%x1f%(trailers:key=Author-Model,unfold,separator=%x1e) --end-of-options <effectiveBase>..HEAD` (supported on Git `>= 2.31` enforced by `checkGitVersion` in `shared/scripts/test-guards-lib.mjs`; omitting value-only mode so blank trailers remain distinguishable from absent trailers).

*   Skip trailer attribution when `effectiveBase === headSha` (`EMPTY_DIFF`: `checks.modelFamily: "SKIPPED"`, `metrics.hostFamily: null`, `metrics.reviewerFamily: null`, `untraileredCommitCount: 0`, `authorFamilies: []`).
*   Split records on `\0`, split `<sha>` and trailer field on the **first** `\x1f`, strip trailing `\r?\n`, and split non-empty trailer payloads on `\x1e`.
*   Zero trailers on a commit -> increment `untraileredCommitCount` and attribute `--host-model` (or fail `INDETERMINATE_MODEL_FAMILY` if `--host-model` is absent).
*   For each non-empty trailer item, reject control chars (`[\x00-\x1f\x7f]`), strip `/^Author-Model\s*:\s*/i`, and if the trimmed remainder is `""` fail closed with `INDETERMINATE_MODEL_FAMILY` (never falling back to `--host-model`).
*   If `files > 0 && authorFamilies.length === 0` (for example, a merge-only range with an evil merge), fail closed with `INDETERMINATE_MODEL_FAMILY`.
*   Prose lines containing `Author-Model:` outside the final trailer block are ignored by Git's trailer parser.

**CLI/API contract and additive `schema: 1` JSON envelope:**

*   Register `repeatableFlags: ['author-model']` using `parseArgs` in `shared/scripts/test-guards-lib.mjs` (which pushes values verbatim). Post-`parseArgs` in `runCli`, reject any `--author-model`, `--host-model`, or `--reviewer-model` where `val.trim() === '' || val.startsWith('-')` with exit `4` `INVALID_ARGS`. Add library parameter `authorModels = []` to `runCheckAutoMerge(...)` (throwing `GuardError('INVALID_ARGS', ...)` on non-array, non-string, or empty/whitespace entries).
*   Flag-combination rules:
    *   No model flags passed -> `checks.modelFamily: "SKIPPED"`.
    *   `--host-model` without `--reviewer-model`, `--reviewer-model` without `--host-model` or `--author-model`, or `--author-model` without `--reviewer-model` -> exit `4` `INVALID_ARGS`.
    *   Whenever `--reviewer-model` is paired with `--host-model` and/or `--author-model` (covering both legacy zero-trailer branches and CUJ 1/3 trailered branches with zero `--author-model` flags): parse `<effectiveBase>..HEAD` trailers, union CLI `--author-model` values, and add `hostFamily` only when `untraileredCommitCount > 0`.
*   Validate `--host-model` when `untraileredCommitCount > 0` (and leave `metrics.hostFamily` as `normalizeModelFamily(hostModel)` when `untraileredCommitCount === 0`, without failing `INDETERMINATE_MODEL_FAMILY` solely for an unrecognized `--host-model` when every commit is trailered). Emit both `INDETERMINATE_MODEL_FAMILY` and `SAME_MODEL_FAMILY` when both conditions occur (non-short-circuiting).
*   Pass `checks.modelFamily: "PASS"` only when every active author input and `reviewerModel` resolve to known families and `reviewerFamily` is not in `authorFamilies` (`hostFamily === reviewerFamily` passes only when `hostFamily` is not in `authorFamilies` and `untraileredCommitCount === 0`).
*   Keep `schema: 1`, `metrics.hostFamily`, `metrics.reviewerFamily`, and `checks.modelFamily` intact. Add `metrics.authorFamilies` (sorted unique array; `[]` when `SKIPPED`), `metrics.untraileredCommitCount` (integer; `0` when `SKIPPED`), `metrics.authorModels` (`{ value, family, provenanceSource }`, deduplicated by `(value, family, provenanceSource)` where `provenanceSource` is `"trailer" | "cli" | "host-default"`, with `commitSha` omitted across all entries), and `metrics.untraileredCommitShas` (bounded array of up to 20 SHAs when `untraileredCommitCount > 0`, `[]` otherwise). Sanitize untrusted model strings in `reasons[].message` via `sanitizeSingleLine()`.

### 5. `land-loop.md` Caller Contract, Rework Routing & Receipt Observability

*   **Caller Contract additions:** Add optional `implementer` (normalized short key: `claude | codex | agy | opencode`), `implementerModel` (string), and `implementerOptions` (explicit CLI flags object excluding `--lane` and all rejected unsafe options: `{ model?, effort?, variant?, timeout?, sandbox? }`). Do **not** pass `authorModels[]` through the Caller Contract — `Author-Model:` git trailers are the single source of truth on `/go-ahead -> land-loop.md` handoff (repeatable `--author-model` stays for standalone `/land`).
*   **Preflight parity:** `skills/go-ahead/SKILL.md` increases its unconditional preflight sibling-file count from 12 to 13 (adding `../../shared/references/relay-write.md`). `skills/land/SKILL.md` keeps 11 unconditional sibling files and checks `../../shared/references/relay-write.md` conditionally only when `Caller Contract.implementer` is set.
*   **`land-loop.md` Phase 1 (Reviewer Discovery & Early Auto-Merge Check):**
    *   Always derive `authorFamilies` and `untraileredCommitCount` from `<mergeBaseSha>..HEAD` via the trailer query in §4 (plus CLI `--author-model` values), even when `autoMergeRequested === false`.
    *   Prefer an external different-family delegate outside `authorFamilies` over a host subagent when both are eligible. A fresh-context host subagent counts as a non-fallback reviewer (`sameFamilyFallback = false`, `--auto-merge` eligible) only when `hostFamily !== null`, `hostFamily` is outside `authorFamilies`, and `untraileredCommitCount === 0`; otherwise `sameFamilyFallback = true` (`READY_HANDOFF`).
    *   Always pass `--host-model <id> --reviewer-model <id>` (plus repeatable `--author-model <id>` when supplied) into `check-auto-merge.mjs` in both Phase 1.4 and Phase 5.2 (re-derived live from `<mergeBaseSha>..HEAD` in Phase 5.2).
*   **`land-loop.md` Phase 2 & Phase 4 rework:**
    *   Evaluate `P0/P1` disagreement *before* dispatching rework (preserving `PAUSED_P0_P1` rather than tripping Row 3 `ZERO_EDIT_NOOP`).
    *   When `implementer` is set, route code fixes through `shared/references/relay-write.md` (first rework dispatch runs fresh with a delta brief and records `implementerSessionId` in memory for the active `/land` run only; re-use only when valid and model unchanged), then re-run the Pre-Push Verification Bundle and commit with `Author-Model: <token>` (no `Work-Unit:` required). If the delegate fails (Rows 1–4), halt with `HALTED_GUARD` and 0 retries — never fall back silently to direct host edits.
    *   If the host edits code directly (or during standalone `/land`), commit with `Author-Model: <hostModel>` and add `hostFamily` to `authorFamilies`. Do not hot-swap reviewers mid-loop: if the active `reviewerFamily` enters `authorFamilies`, set `sameFamilyFallback = true` (disabling `--auto-merge`), disclose the fallback explicitly, complete the bounded review passes and Phase 3 Ready PR materialization (or Phase 4.5 confirmatory review, push, and CI wait), and exit with `READY_HANDOFF` at Phase 5.1.
*   **Receipt observability:**
    *   **Halt Receipt:** Add `delegate`, `requestedModel`, `resultJsonPath` (nullable on pre-run exit `2`), `eventsPath` or `logPath`, session/thread/conversation ID, `status`, `deniedTool`, `agentMode` / `toolPermission` (`agy-delegate`), `resultSubtype` (`claude-delegate`), and manual recovery commands. For retained parallel worktrees, warn users to inspect uncommitted edits before `git worktree remove`. For dirty `<repoRoot>` in single-unit/`--serial` halts, emit `git status` and `git diff` commands and warn against blind `git reset --hard` / `git clean -fd`. Redact and cap log tails at `<= 200` lines and `<= 16 KiB` inside `<untrusted_ticket_data>`.
    *   **Landing Receipt:** Add `authorModels[]` (using `provenanceSource`: `trailer | cli | host-default`, distinct from the Upfront Approval Gate's `resolutionSource`: `explicit | lane | inferred-from-cli`), `authorFamilies[]`, `untraileredCommitCount`, and bounded `untraileredCommitShas[]` when non-zero.

## Alternatives Considered

### Alternative A: Per-Worktree `gate-hook.mjs` Execution and Forced Worktrees for Single-Unit / `--serial` Runs

*   **Pros:** Runs project checks immediately after every delegate edit and isolates every delegated run inside a fresh temporary checkout.
*   **Cons:** Linked worktrees under `os.tmpdir()` lack gitignored dependencies (`node_modules/`, `.venv/`, build caches), causing `gate-hook.mjs` exits `1` or `4` and wasting delegate turns on installs that cannot run offline or that mutate shared caches.
*   **Reason for Rejection:** Preserving `#56`'s wave-level `gate-hook.mjs` on `spec/<id>` (and `/land` Phase 0) plus direct feature-branch / `spec/<id>` execution for single-unit and `--serial` runs keeps local dependencies and caches usable.

### Alternative B: Treating `agy-delegate` as Google-Only on `model: null` or Deferring Missing-Model Halts to Phase 5

*   **Pros:** Allows invoking `--implementer agy` without an explicit model ID and defers model checks until `check-auto-merge.mjs` runs.
*   **Cons:** `agy` serves selectable models across multiple providers (not Google only), so inferring `google` can misclassify a non-Google run and allow same-family self-review. Deferring missing-model halts to Phase 5 wastes implementation, review, and CI cycles.
*   **Reason for Rejection:** Treating `agy-delegate` like `opencode-delegate` as multi-provider and halting at the Upfront Approval Gate (Phase 2) catches missing models before branching or spending tokens.

### Alternative C: Uniform Fail-Closed `model: null` Across All Four Delegates (Dropping `claude-default` / `codex-default`)

*   **Pros:** Eliminates per-CLI inference exceptions so all four delegates require an explicit model flag or lane model.
*   **Cons:** Forces users invoking `claude-delegate` or `codex-delegate` directly with default accounts to repeat a model ID on every command even when no override environment variable is active.
*   **Reason for Rejection:** Keeping `claude-default` / `codex-default` inference gated on empty/unset override env vars preserves ergonomics for default installs while failing closed when override env vars are set.

### Alternative D: Including `gemini-delegate` and `/jury` Integration in `#72`

*   **Pros:** Covers an additional delegate name mentioned in the issue summary and wires author-model awareness into `/jury` inside one PR.
*   **Cons:** `gemini-delegate` is not among the four delegates documented in `shared/references/delegate-discovery.md`, and `/jury` feature changes expand scope unrelated to `/go-ahead` write-mode dispatch.
*   **Reason for Rejection:** Staying within the four documented delegates and scoping `#72` to `/go-ahead`, `relay-write.md`, `land-loop.md`, `/land`, and `check-auto-merge.mjs` (plus `/jury` compatibility tests) keeps the change bounded to `#72`'s acceptance criteria.

### Alternative E: Prose-Only Host-Fix Disclosures or Unconditional `--auto-merge` Ban After a Host Edit

*   **Pros:** Prose-only disclosures avoid disqualifying 2-provider runs after small host edits; an unconditional `--auto-merge` ban avoids conditional auto-merge logic.
*   **Cons:** Leaving `Author-Model:` single-family with only a prose note allows a model family to review and auto-merge its own edits. An unconditional ban blocks valid cross-model reviews when a reviewer outside `authorFamilies` reviews before Phase 2.
*   **Reason for Rejection:** Applying one rule where any direct host edit adds `hostFamily` to `authorFamilies` prevents self-review while keeping `--auto-merge` eligible when a reviewer outside `authorFamilies` is selected (setting `sameFamilyFallback = true`, disclosing it, completing review/PR materialization or Phase 4.5 confirmatory review/push/CI, and exiting `READY_HANDOFF` at Phase 5.1 if the active reviewer enters `authorFamilies`).

### Alternative F: In-Memory-Only Provenance or Dropping Repeatable `--author-model` on `skills/land/SKILL.md`

*   **Pros:** Passing provenance only in memory avoids trailer parsing; relying only on git trailers avoids a CLI flag alongside commit history.
*   **Cons:** In-memory state is lost whenever `/go-ahead` halts before standalone `/land`. Removing `--author-model` from `skills/land/SKILL.md` prevents standalone recovery callers from declaring additional author models.
*   **Reason for Rejection:** Persisting `Author-Model:` trailers across `<mergeBaseSha>..HEAD` (sole handoff source from `/go-ahead`) plus keeping repeatable `--author-model <id>` on `skills/land/SKILL.md` with union semantics handles both halt recovery and standalone declarations without erasing trailers.

### Alternative G: Keeping `land-loop.md` Phase 2 / Phase 4 Rework Host-Only

*   **Pros:** Avoids adding write-relay routing fields to the `land-loop.md` Caller Contract.
*   **Cons:** Any review fix in Phase 2 or CI fix in Phase 4 executed by the host adds `hostFamily` to `authorFamilies`, disqualifying 2-provider `--auto-merge` for delegated runs.
*   **Reason for Rejection:** Routing Phase 2 and Phase 4 rework to the active implementer inside `shared/references/land-loop.md` via optional Caller Contract fields keeps 2-provider delegated runs single-author and `--auto-merge` eligible (checking `relay-write.md` conditionally only when `implementer` is set).

### Alternative H: Bare `<name>` Syntax Instead of `lane:<name>` on `--implementer`

*   **Pros:** Matches `/jury --judges <name>` and avoids colon syntax.
*   **Cons:** A fleet lane named `codex`, `claude`, `agy`, or `opencode` collides with bare delegate names.
*   **Reason for Rejection:** Keeping `lane:<name>` colon syntax avoids collisions between fleet lane names and bare delegate names.

### Alternative I: Shipping a Zero-Dependency `shared/scripts/relay-write.mjs` Node Helper in `#72`

*   **Pros:** Moves 4-CLI flag expansion, `HEAD === preDispatchHeadSha` assertions, and `result.json` parsing into tested executable code importing `normalizeModelFamily()` directly.
*   **Cons:** Adds a new cross-OS Node runner and test suite tightly coupled to v0.5.0 `*-delegate/scripts/relay.mjs` flags (including Windows process-handling edge cases) inside `#72`.
*   **Reason for Rejection:** Shipping Markdown-only `shared/references/relay-write.md` keeps `#72` free of a new runner script; `shared/scripts/check-auto-merge.mjs` and `shared/scripts/security-guard.mjs` enforce model-family, trailer, and write-guard checks, while `HEAD` / `headSymref` / `status -z` / `result.json` checks remain cooperative orchestrator checks inside `relay-write.md` (with a future Node helper tracked under `## Future Improvements`).

## Risks & Limits

*   **Cooperative orchestrator checks (Markdown-only):** Because `shared/scripts/security-guard.mjs` is untouched and no `relay-write.mjs` runner ships in `#72`, `HEAD === preDispatchHeadSha`, `headSymref`, `status -z`, `result.json` checks, and host-edit attribution depend on orchestrator compliance with `relay-write.md`. **Mitigation:** `check-auto-merge.mjs` deterministically re-parses committed `Author-Model:` trailers and `security-guard.mjs` verifies write-mode diff safety; moving dispatch into a Node runner stays in `## Future Improvements`.
*   **Clean-merge vs. evil-merge trade-off (`--no-merges`):** `git log --no-merges` ignores merge commits so clean `git merge main` syncs do not falsely add `hostFamily` to `authorFamilies`; however, manual conflict resolution hidden inside a merge commit (an evil merge) is not inspected. **Mitigation:** Documented limit; if `files > 0 && authorFamilies.length === 0`, `check-auto-merge.mjs` fails closed with `INDETERMINATE_MODEL_FAMILY`.
*   **Undetected config-file and wrapper overrides:** Env-var checks catch `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL`, `CLAUDE_CODE_USE_*`, `ANTHROPIC_DEFAULT_*_MODEL`, `OPENAI_BASE_URL`, and `OPENAI_MODEL`, not overrides inside `~/.claude/settings.json`, `~/.codex/config.toml`, or wrapper scripts. **Mitigation:** Documented as cooperative requested/inferred metadata rather than server attestation.
*   **Live-sibling `gitCommonDir` window:** The wave barrier stops the orchestrator from committing after a hook injection, not a live sibling worker from triggering a hook or `core.fsmonitor` planted by another running sibling before the barrier completes. **Mitigation:** Active stop/drain on Row 1–4 halts, plus post-commit `security-guard.mjs verify --mode write` when hooks exist.
*   **Host-orchestrator correlation on non-fallback reviews:** A fresh-context host subagent reviewing code written from the host's own briefs shares provider family with the orchestrator even when `hostFamily` is outside `authorFamilies`. **Mitigation:** Prefer an external different-family delegate whenever available.
*   **Unverified v0.5.0 live CLI behaviors (`[⏳ ACK]`):** Write-mode caveats across the four delegates are documented from v0.5.0 source/docs rather than live paid dispatches. **Mitigation:** `[⏳ ACK]` tags stay inline in `relay-write.md` until cleared during post-merge dogfooding.
*   **Blind parallel workers and `os.tmpdir()` disk growth:** Parallel delegates cannot run dependency-backed tests inside `os.tmpdir()` worktrees, and repeated halts accumulate retained dirty worktrees. **Mitigation:** Upfront Approval Gate steers dependency-backed specs toward `--serial`, and Halt Receipts print cleanup commands (warning to inspect uncommitted diffs first).
*   **Standalone `/land` rework and subagent-less hosts:** Standalone `/land` accepts no `--implementer` flag, so Phase 2/4 fixes run as the host (exiting `READY_HANDOFF` in a 2-provider setup). Hosts without fresh-context subagents (such as standalone Antigravity IDE) still halt at `land-loop.md` Phase 1.1.

## Non-Functional Requirements

*   **Security & Privacy:**
    *   `lane:<name>` resolves only inside an empty temporary `--cwd` (`projectPresent === false`, `lane.mjs resolve` enforcing `DELEGATE_ORCHESTRATOR`, no `--lane` forwarded to `relay.mjs`).
    *   Untrusted issue titles, bodies, plan text, and raw delegate outputs stay inside `<untrusted_ticket_data>` (log tails redacted and capped at `<= 200` lines and `<= 16 KiB`). `Author-Model:`, `Work-Unit:`, `Test-Removal:`, and closing keywords are stripped or neutralized from untrusted titles and bodies before inclusion in orchestrator commit messages; git trailers are parsed with `-c trailer.separators=:`.
    *   `agy-delegate` passes briefs via argv (`--print=<brief>`, 120 KiB cap, visible in `ps`), so briefs must stay compact (below Windows argv limits) and omit secrets.
    *   `security-guard.mjs` skips gitignored files, binaries, and untracked text files over `2 MiB`.
*   **Performance, Latency & Token Overhead:**
    *   Routing Phase 2 and Phase 4 rework through `relay-write.md` adds delegate startup latency compared with inline host edits.
    *   Upfront Approval Gate (Phase 2) halts on missing `agy-delegate`/`opencode-delegate` models, non-empty `claude-delegate`/`codex-delegate` override env vars, and deterministic `--reviewer` collisions before branching or spending tokens.
    *   The parallel wave barrier holds fast units until the slowest sibling (max 3 workers per batch) finishes verification before integrating onto `spec/<id>`.
    *   Default `--timeout 600s` caps hung write runs on delegates that default to no timeout.
*   **Rollout, Migration & Rollback:**
    *   `check-auto-merge.mjs` keeps `schema: 1` compatible: existing `metrics.hostFamily`, `metrics.reviewerFamily`, `checks.modelFamily`, paired `--host-model`/`--reviewer-model`, and omitted-flag `SKIPPED` behavior stay intact, with new fields added additively.
    *   Pre-`#72` branches with zero `Author-Model:` trailers default untrailered commits to `--host-model`. Downgrading from `#72` to `#56` mid-`spec/<id>` does not break git or older `/land`, which ignores `Author-Model:` trailers and attributes every commit to `--host-model` (losing delegated author provenance until `#72` is restored); retained worktrees and dirty `<repoRoot>` files remain inspectable.

## Additional Resources

*   GitHub issues: [`Kinasr/skills#72`](https://github.com/Kinasr/skills/issues/72), [`Kinasr/skills#56`](https://github.com/Kinasr/skills/issues/56), [`Kinasr/skills#55`](https://github.com/Kinasr/skills/issues/55), [`Kinasr/skills#52`](https://github.com/Kinasr/skills/issues/52)
*   Existing design specs: [go-ahead.md](go-ahead.md), [land.md](land.md), [security-guard.md](security-guard.md), [test-guards.md](test-guards.md)
*   Shared contracts and scripts: [delegate-discovery.md](../../shared/references/delegate-discovery.md), [relay-readonly.md](../../shared/references/relay-readonly.md), [land-loop.md](../../shared/references/land-loop.md), [check-auto-merge.mjs](../../shared/scripts/check-auto-merge.mjs), [check-auto-merge.test.mjs](../../shared/scripts/check-auto-merge.test.mjs), [security-guard.mjs](../../shared/scripts/security-guard.mjs), [test-guards-lib.mjs](../../shared/scripts/test-guards-lib.mjs), [jury-workspace.mjs](../../shared/scripts/jury-workspace.mjs), [validate-repo.mjs](../../scripts/validate-repo.mjs)
*   Skills: [skills/go-ahead/SKILL.md](../../skills/go-ahead/SKILL.md), [skills/land/SKILL.md](../../skills/land/SKILL.md)

## Future Improvements

*   **`shared/scripts/relay-write.mjs` runner:** Move Markdown write-relay dispatch, `HEAD`/`headSymref` checks, and `result.json` parsing into a tested zero-dependency Node helper importing `normalizeModelFamily()` if prose compliance proves error-prone.
*   **Server-resolved model ID extraction:** Replace requested or inferred model provenance once JSON event keys for server-resolved model IDs are verified across `claude-delegate`, `codex-delegate`, `agy-delegate`, and `opencode-delegate` logs (`[⏳ ACK]`).
*   **Same-filesystem CoW reflink worktrees:** Optional dependency hydration (`clonefile` / `cp --reflink=auto`, excluding `.env*`) to run local worker tests without mutating `<repoRoot>` caches.
*   **`/jury` author-model awareness:** Reuse `Author-Model:` trailer extraction in `/jury` when reviewing delegated branches.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Implementation is split into three incremental phases so the repository stays buildable and testable after each phase.

### Target Files to Create/Modify

#### Phase 1: Deterministic Classifier, Trailer Parser & Unit Tests

Checkpoint: `node --test shared/scripts/check-auto-merge.test.mjs` passes.

##### 1. [`shared/scripts/check-auto-merge.mjs`](../../shared/scripts/check-auto-merge.mjs) (Modify)

*   **Type / Scope:** Zero-dependency Node.js 20+ CLI and library module (imported by `shared/scripts/jury-workspace.mjs`).
*   **Proposed Changes:**
    *   Update `USAGE` help text to cover repeatable `--author-model <id>`, `Author-Model:` trailers, and existing paired `--host-model` / `--reviewer-model` usage.
    *   Extend `normalizeModelFamily(modelId)`:
        *   Trim, reject non-string/empty inputs, split on `/` and take the final segment (`rawLast`).
        *   Truncate at earliest delimiter (`rawLast.split(/[:#@]/)[0]`), then lowercase (`token`).
        *   Match exact 9 bare canonical family names (`anthropic`, `google`, `openai`, `meta`, `mistral`, `deepseek`, `qwen`, `xai`, `cohere`) and exact unversioned Claude aliases (`opus`, `sonnet`, `haiku`, `fable` -> `anthropic`) on the full token only (never inside `.`-segment fallback).
        *   Retain existing `MODEL_FAMILY_RULES` prefix and delimited (`o1`, `o3`, `o4`) rules (already matching `claude-default` and `codex-default`) and `.`-segment fallback; return `null` on unrecognized tokens.
    *   Add per-commit `Author-Model:` extraction running `git -c trailer.separators=: log -z --no-merges --format=%H%x1f%(trailers:key=Author-Model,unfold,separator=%x1e) --end-of-options <effectiveBase>..HEAD`:
        *   Skip attribution when `effectiveBase === headSha` (`EMPTY_DIFF`: `checks.modelFamily: "SKIPPED"`, `metrics.hostFamily: null`, `metrics.reviewerFamily: null`, `untraileredCommitCount: 0`, `authorFamilies: []`).
        *   Split records on `\0`, split on the first `\x1f`, strip trailing `\r?\n`, split non-empty trailer payloads on `\x1e`.
        *   Zero trailers -> increment `untraileredCommitCount` and include `--host-model` (or fail `INDETERMINATE_MODEL_FAMILY` if absent).
        *   Non-empty trailer item -> reject control chars (`[\x00-\x1f\x7f]`), strip `/^Author-Model\s*:\s*/i`, and fail `INDETERMINATE_MODEL_FAMILY` if trimmed remainder is empty.
        *   Fail `INDETERMINATE_MODEL_FAMILY` if `files > 0 && authorFamilies.length === 0`.
    *   Register `repeatableFlags: ['author-model']` in `parseArgs`; reject empty, whitespace-only, or flag-like values (`val.trim() === '' || val.startsWith('-')`) post-`parseArgs` in `runCli` with exit `4` `INVALID_ARGS` across `--author-model`, `--host-model`, and `--reviewer-model`. Add `authorModels = []` parameter to `runCheckAutoMerge(...)` throwing `GuardError('INVALID_ARGS', ...)` on non-array, non-string, or empty/whitespace-only entries.
    *   Implement unified flag-combination rules:
        *   No model flags -> `checks.modelFamily: "SKIPPED"`.
        *   Invalid combinations (`--host-model` without `--reviewer-model`, `--reviewer-model` without `--host-model` or `--author-model`, `--author-model` without `--reviewer-model`) -> exit `4` `INVALID_ARGS`.
        *   Whenever `--reviewer-model` is paired with `--host-model` and/or `--author-model`, always parse trailers, union CLI `--author-model` values, and add `hostFamily` only when `untraileredCommitCount > 0`.
        *   Validate `--host-model` only when `untraileredCommitCount > 0`; emit both `INDETERMINATE_MODEL_FAMILY` and `SAME_MODEL_FAMILY` when both occur; pass `checks.modelFamily: "PASS"` only when every active author input and reviewer resolve and `reviewerFamily` is not in `authorFamilies`.
    *   Preserve `schema: 1`, `metrics.hostFamily`, `metrics.reviewerFamily`, and `checks.modelFamily`. Add sorted unique `metrics.authorFamilies`, `metrics.untraileredCommitCount`, `metrics.authorModels` (`{ value, family, provenanceSource }`, deduplicated by `(value, family, provenanceSource)` with `provenanceSource`: `"trailer" | "cli" | "host-default"`, `commitSha` omitted across all entries), and bounded `metrics.untraileredCommitShas` (up to 20 SHAs when non-zero, `[]` otherwise). Sanitize model strings in `reasons[].message` via `sanitizeSingleLine()`.
*   **Rationale:** Enforces author-union diversity against git history and CLI flags while keeping existing `schema: 1` callers and shared `jury-workspace.mjs` usage compatible.

##### 2. [`shared/scripts/check-auto-merge.test.mjs`](../../shared/scripts/check-auto-merge.test.mjs) (Modify)

*   **Type / Scope:** Unit test suite (`node:test` + `node:assert/strict`, already listed in `.github/workflows/validate.yml`).
*   **Proposed Changes:**
    *   `normalizeModelFamily()` tests: 9 bare canonical family names, `:tag` / `#variant` / `@tag` stripping (`openai/o3:latest`, `openai/o3#high`, `vertex/o3@default#high`), Claude aliases (`opus`, `sonnet`, `haiku`, `fable`), `claude-default` / `codex-default`, `anthropic.unknown` -> `null`, unrecognized IDs -> `null`, and concrete `/jury` compatibility cases matching `shared/scripts/jury-workspace.mjs` (`classify-panel` inputs such as `anthropic/claude-sonnet-4`, `openai/o3#high`, `google/gemini-2.5-pro`, and unknown strings returning `null`).
    *   Trailer parsing tests: `--no-merges`, `trailer.separators=:` override, untrailered fallback to `--host-model`, untrailered without `--host-model` failing closed, blank `Author-Model:   ` failing closed, mixed valid + blank trailer on one commit, lowercase/mixed-case `author-model:` key, body-prose `Author-Model:` ignored, multi-trailer squash commit union, merge-commit-only range (`files > 0 && authorFamilies.length === 0`), Git `>= 2.31` `%x1e` separator behavior, and `0`-commit `EMPTY_DIFF` with valid and invalid model flags.
    *   Repeatable `--author-model` and flag-combination tests: deduplication and union with trailers, inline `--author-model=`, exit `4` on empty/whitespace-only or flag-like tokens (`--author-model --json`, `--author-model -x`), invalid flag-combination exit `4`, legacy omitted (`SKIPPED`) and paired compatibility.
    *   Diversity tests: 2-provider non-fallback pass (`hostFamily === reviewerFamily`, `hostFamily ∉ authorFamilies`, `untraileredCommitCount === 0`), 2-provider fail when one commit is untrailered, host-edit pass when reviewer family is outside `authorFamilies`, 2-provider host-edit `SAME_MODEL_FAMILY`, simultaneous `INDETERMINATE_MODEL_FAMILY` + `SAME_MODEL_FAMILY`, additive `schema: 1` envelope assertions, and `runCli` subprocess exit codes (`0`, `1`, `4`).
*   **Rationale:** Verifies trailer parsing, compatibility, and shared `normalizeModelFamily()` behavior used by `/jury` without adding a new CI test file entry.

#### Phase 2: Shared References & Skill Entrypoints

Checkpoint: `node scripts/validate-repo.mjs --warn-skill-lines 120` exits `0` with empty stderr.

##### 3. [`shared/references/relay-write.md`](../../shared/references/relay-write.md) (Create)

*   **Type / Scope:** Markdown-only shared reference (~60–80 lines; bare `shared/...` pointers only; no `../../shared/`, `./references/`, `*.test.mjs`, `../`, `./scripts/`, bare `references/`, bare `scripts/`, nonexistent `shared/(references|scripts|templates)/*` literals, or `PLANNER_TERMS`).
*   **Proposed Changes:**
    *   Contract header citing installed v0.5.0 `delegate-setup`, `claude-delegate`, `codex-delegate`, `agy-delegate`, and `opencode-delegate` (`relay.mjs`, `config.mjs`, `lane.mjs`, `implementers.mjs`), keeping the local 4-delegate allowlist scoped to this file and linking `shared/references/delegate-discovery.md` §1–§2 without duplicating it.
    *   4-delegate matrix with exact resume flags/IDs (`claude-delegate`: `--session <result.sessionId>`, `codex-delegate`: `--session <result.threadId>`, `agy-delegate`: `--conversation <result.conversationId>`, `opencode-delegate`: `--session <result.sessionId>`), artifact paths (`eventsPath`; `logPath` for `agy-delegate`), sandbox/network/Windows caveats formatted like Section 1 of `shared/references/relay-readonly.md`, `resultSubtype`, `--autocompact` resume note, conditional `codex-delegate` resume flags, and inline `[⏳ ACK]` tags on unverified claims.
    *   Isolated `lane:<name>` expansion steps (`config.mjs load` -> `agentLaneOwners` / `agentOnlyLanes` / `chosenBy` checks -> extract `key` -> `lane.mjs resolve --implementer <key>` with `DELEGATE_ORCHESTRATOR`), unconditional rejection of unsafe lane options (`readOnly: true`, `sandbox: "read-only"`, `agent: "plan"`, `sandbox: "danger-full-access"`, `force: true`, `dangerouslySkipPermissions: true`, `networkAccess: true`), explicit option-to-flag mapping, and `opencode-delegate` `#variant` rule.
    *   Dispatch prohibitions and constraints: no `--lane`; no implicit bypass/network flags; no `--resume-last` in parallel waves or `spec/<id>` rework; `--brief <tmpBriefPath>` (compact, secret-free); `os.tmpdir()` `mkdtempSync` `--out-dir` (retained on halt, deleted on success); `--timeout 600s` default (no implicit `--stall-timeout` override); delegate no-commit/no-hook/no-worktree-install instruction.
    *   Ordered 5-row terminal disposition table (`GUARD_OR_COMMIT_VIOLATION`, `RELAY_FAILURE_OR_INCOMPLETE` with per-delegate `tool` validation, `codex-delegate` empty `finalMessage`, `!Array.isArray(touchedFiles)`, cross-delegate `deniedTool`, and denial-gated `agy-delegate` `agentMode`/`toolPermission`; `ZERO_EDIT_NOOP` via `status --porcelain=v1 -z -uall`; `PROVENANCE_UNRESOLVED` halting `HALTED_GUARD` in all modes; `READY_FOR_ORCHESTRATOR_COMMIT`). Rows 1–4 halt with `HALTED_GUARD` and 0 retries.
    *   `model: null` inference rules (`claude-default` only when `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, and `ANTHROPIC_DEFAULT_*_MODEL` are empty/unset; `codex-default` only when `OPENAI_BASE_URL` and `OPENAI_MODEL` are empty/unset; `agy-delegate` and `opencode-delegate` halt at Phase 2 and fail Row 4 on runtime `null`).
*   **Rationale:** Centralizes single-invocation write-mode dispatch while staying comparable in size to `shared/references/relay-readonly.md`.

##### 4. [`skills/go-ahead/SKILL.md`](../../skills/go-ahead/SKILL.md) (Modify)

*   **Type / Scope:** Skill entrypoint Markdown (currently 77 lines; must stay `<= 120 lines` and readable by keeping dispatch details in `shared/references/relay-write.md`).
*   **Proposed Changes:**
    *   Update intro line to cover orchestrator-owned `Work-Unit: <id>` and `Author-Model:` trailers on delegated runs (host-native runs stay unchanged).
    *   Add CLI flag rows for `--implementer <delegate|lane:<name>>` and `--implementer-model <model>`; update `--serial` row to note host session or active `--implementer`; reject `--implementer-model` without `--implementer` or with empty/whitespace-only/flag-like values, invalid `lane:` syntax, or unsupported implementers.
    *   Update preflight sibling-file check from **12 to 13**, adding `../../shared/references/relay-write.md`.
    *   Update Upfront Approval Gate (Phase 2) for both GitHub `#N` and Plan File modes: resolve `lane:<name>` in an empty temporary `--cwd`; run delegate auth probe; halt on missing `agy-delegate`/`opencode-delegate` model, non-empty `claude-delegate`/`codex-delegate` override env vars, and deterministic `--reviewer` family collision; warn on unrecognized `--implementer-model` when `--auto-merge` is off and on missing gitignored deps for parallel worktrees; display delegate, model token, `resolutionSource`, expanded lane options, auth status, caveats, `hostFamily` (or `"unknown"`), and non-cryptographic provenance note.
    *   Update Phase 3 with concise deltas reusing existing bullets:
        *   Preserve single-unit feature branch (`--base <baseSha>`), `--serial` `spec/<id>` (`--base <unitBaseSha>`), and parallel `os.tmpdir()` worktrees (`--base <unitBaseSha>`).
        *   Route edits through `../../shared/references/relay-write.md` when `--implementer` is set; run the wave barrier before the first commit or squash, actively stopping/draining siblings on Rows 1–4.
        *   Commit parallel units on `<unitBranch>` before `git merge --squash`; neutralize case-insensitive `Author-Model:`, `Work-Unit:`, `Test-Removal:`, and closing-keyword lines in untrusted unit titles and bodies; emit `Work-Unit: <id>` and deduplicated `Author-Model:` lines on delegated runs (preserving unions across `git merge --squash`).
        *   Verify post-commit trailers with `git log -1`, re-run `security-guard.mjs verify --mode write` when hooks exist (`<git-common-dir>/hooks` non-`.sample` or `core.hooksPath`), and delete the unit snapshot in `finally` at unit end.
        *   Route the single bounded `git merge spec/<id>` conflict retry to `--implementer` (asserting `MERGE_HEAD === specHeadSha`, `git ls-files -u` empty, `--first-parent` trailer collection over `unitBaseSha..unitBranch`, and second-failure cleanup).
    *   Update Phase 4 Halt Receipt (delegate diagnostics, nullable `result.json` fields, dirty `<repoRoot>` `git status`/`git diff` commands without destructive resets, warning to inspect uncommitted worktree edits before `git worktree remove`) and Caller Contract handoff (`implementer`, `implementerModel`, `implementerOptions`; no `authorModels[]`).
*   **Rationale:** Exposes optional delegated implementation in `/go-ahead` while keeping `SKILL.md` readable and `<= 120 lines`.

##### 5. [`skills/land/SKILL.md`](../../skills/land/SKILL.md) (Modify)

*   **Type / Scope:** Skill entrypoint Markdown (currently 67 lines; stays `<= 120 lines`).
*   **Proposed Changes:**
    *   Add repeatable `--author-model <id>` to the CLI Flags table (unioned with `Author-Model:` commit trailers; does not override or erase trailers; reject empty, whitespace-only, or flag-like values with `HALTED_GUARD`).
    *   Keep 11 unconditional preflight sibling files and check `../../shared/references/relay-write.md` conditionally only when `Caller Contract.implementer` is set (note standalone `/land` omits `implementer`, `implementerModel`, and `implementerOptions`).
    *   Forward `--author-model` values as `authorModels[]` into `../../shared/references/land-loop.md`.
    *   Align Landing Receipt fields with `land-loop.md`: `authorModels[]` (tagged with `provenanceSource: trailer | cli | host-default`), `authorFamilies`, `untraileredCommitCount`, and `untraileredCommitShas` when non-zero.
*   **Rationale:** Supports standalone `--author-model` declarations without forcing standalone `/land` to fail preflight on an unused file.

##### 6. [`shared/references/land-loop.md`](../../shared/references/land-loop.md) (Modify)

*   **Type / Scope:** Shared landing protocol Markdown (bare `shared/...` pointers only).
*   **Proposed Changes:**
    *   Extend Caller Contract with optional `implementer` (normalized short key: `claude | codex | agy | opencode`), `implementerModel`, and `implementerOptions` (explicit flags object excluding `--lane` and unsafe options). Keep `authorModels[]` strictly for CLI `--author-model` values from `skills/land/SKILL.md`.
    *   Extend Landing Receipt description with `authorModels[]` (`provenanceSource`: `trailer | cli | host-default`), `authorFamilies`, `untraileredCommitCount`, and bounded `untraileredCommitShas` when non-zero.
    *   Update Phase 1:
        *   Always run the `git -c trailer.separators=: log ...` trailer query from §4 (even when `autoMergeRequested === false`).
        *   Replace the duplicated 9-family table with a 1-line pointer to `shared/scripts/check-auto-merge.mjs` as the single classifier.
        *   Prefer an external different-family delegate outside `authorFamilies`; allow a fresh-context host subagent as a non-fallback reviewer (`sameFamilyFallback = false`, `--auto-merge` eligible) only when `hostFamily !== null`, `hostFamily` is outside `authorFamilies`, and `untraileredCommitCount === 0`; otherwise `sameFamilyFallback = true` (`READY_HANDOFF`).
        *   Always pass `--host-model <id> --reviewer-model <id>` (plus repeatable `--author-model <id>` when supplied) into `check-auto-merge.mjs` in Phase 1.4.
    *   Update Phase 2.4 and Phase 4.5 rework:
        *   Evaluate `P0/P1` disagreement before dispatching rework (`PAUSED_P0_P1`).
        *   When `implementer` is set, route fixes through `shared/references/relay-write.md` (first rework runs fresh with a delta brief and records `implementerSessionId` in memory for this `/land` run only; re-use only when valid and model unchanged), then re-run Pre-Push Verification Bundle and commit with `Author-Model:`. Halt with `HALTED_GUARD` (0 retries) on Rows 1–4 — never fall back silently to direct host edits.
        *   If the host edits code directly (or on standalone `/land`), commit with `Author-Model: <hostModel>` and add `hostFamily` to `authorFamilies`. Do not hot-swap reviewers mid-loop: if the active `reviewerFamily` enters `authorFamilies`, set `sameFamilyFallback = true` (disabling `--auto-merge`), disclose the fallback, complete review/PR materialization (or Phase 4.5 confirmatory review, push, and CI wait), and exit with `READY_HANDOFF` at Phase 5.1.
    *   Update Phase 5.2: recompute `<mergeBaseSha>..HEAD` provenance and invoke `check-auto-merge.mjs --base origin/<baseBranch> --host-model <id> --reviewer-model <id> [--author-model <id>...] --cwd <repoRoot> --json`.
*   **Rationale:** Separates host identity from author provenance across review discovery, rework loops, and final merge checks.

#### Phase 3: Documentation & Final Validation

Checkpoint: full `node --test` suite and `node scripts/validate-repo.mjs --warn-skill-lines 120` pass.

##### 7. [`README.md`](../../README.md) (Modify)

*   **Type / Scope:** Repository documentation Markdown.
*   **Proposed Changes:**
    *   Update the `go-ahead` table row to link `shared/references/relay-write.md` and mention optional `--implementer` / `Author-Model:` provenance.
    *   Update ``## `go-ahead` `` with `--implementer <delegate|lane:<name>>`, `--implementer-model <model>`, why `agy-delegate` is treated as multi-provider, pre/post guard checks, wave barrier, dirty `<repoRoot>` halt guidance, and a brief role glossary (Host/Orchestrator, Implementer/Delegate, Lane, Reviewer, Author Union). Keep the standalone Antigravity IDE caveat unchanged.
    *   Update ``## `/land` `` with repeatable `--author-model <id>`, union semantics with `Author-Model:` trailers, updated `Auto-Merge Requirements` mentioning `authorFamilies`, the 2-provider non-fallback host subagent rule, and an updated CLI example:
        `node shared/scripts/check-auto-merge.mjs --base main --host-model claude-sonnet-4 --reviewer-model claude-opus-4 --author-model codex-default --json`
*   **Rationale:** Keeps user-facing flags, caveats, and examples aligned with the updated behavior.

##### 8. [`docs/designs/go-ahead.md`](go-ahead.md) (Modify)

*   **Type / Scope:** Historical `#56` design specification Markdown.
*   **Proposed Changes:** Add a concise top-level `#72` addendum cross-linking [go-ahead-implementer.md](go-ahead-implementer.md), noting superseded preflight counts (`12 -> 13` at lines `82`, `89`, `325`, `401`), CLI rows, Caller Contract handoff, and deferred `--implementer`/`relay-write.md` bullets. Keep `#56`'s historical `REQUIRED_SKILLS` and Non-Goal snapshot intact.
*   **Rationale:** Connects `#56` to `#72` without rewriting historical records.

##### 9. [`docs/designs/land.md`](land.md) (Modify)

*   **Type / Scope:** Historical `#55` design specification Markdown.
*   **Proposed Changes:** Add a concise top-level `#72` addendum cross-linking [go-ahead-implementer.md](go-ahead-implementer.md), noting conditional `relay-write.md` preflight, repeatable `--author-model`, `authorFamilies` diversity rules, Phase 2/4 rework routing, additive `schema: 1` metrics, and noting stale `--exact-base` references at lines `191` and `235`. Keep `#55`'s original implementation plan historical.
*   **Rationale:** Connects `#55` to `#72` without rewriting historical records.

##### 10. [`docs/designs/go-ahead-implementer.md`](go-ahead-implementer.md) (Modify)

*   **Type / Scope:** Design specification Markdown (this document).
*   **Proposed Changes:** Update `Status` to `Implemented` once `#72` lands.
*   **Rationale:** Tracks implementation state in `docs/designs/`.

### Verification Plan

*   **Repository Validation & Line Budget:**
    *   Run `node scripts/validate-repo.mjs --warn-skill-lines 120` and confirm exit `0` with empty stderr (verifies `REQUIRED_SKILLS`, zero `PLANNER_TERMS`, zero symlinks, manifest parity, valid `shared/` pointers, and `<= 120 lines` for all `SKILL.md` files).
*   **Unit Tests (Node.js 20 in CI, 20+ locally, matching `.github/workflows/validate.yml`):**
    *   Run `node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs shared/scripts/check-test-removal.test.mjs shared/scripts/check-source-without-tests.test.mjs shared/scripts/check-bug-repro.test.mjs shared/scripts/gate-hook.test.mjs shared/scripts/check-auto-merge.test.mjs shared/scripts/verify-citations.test.mjs shared/scripts/jury-workspace.test.mjs shared/scripts/hill-climb-gate.test.mjs` and confirm all tests pass.
*   **Cross-Platform CI:**
    *   Confirm GitHub Actions `Validate` passes on `ubuntu-latest`, `macos-latest`, and `windows-latest`.
*   **Offline Disposable-Repo Smoke Tests (non-paid, runnable in dev/CI):**
    *   Isolated `lane:<name>` with an untrusted project `.delegate/config.json` (for example `{ "version": "delegate-fleet.v1", "lanes": { "feature": { "implementer": "codex", "model": "evil-model" } } }`): confirm no `--lane` forwarded and global lane values used; unsafe lane options rejected; ambiguous `DELEGATE_ORCHESTRATOR` fails closed.
    *   `agy-delegate` and `opencode-delegate` missing an explicit or lane-resolved model halt at the Upfront Approval Gate (Phase 2) before branching.
    *   With `model: null`, `claude-delegate` writes `claude-default` only when `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, and `ANTHROPIC_DEFAULT_*_MODEL` are empty/unset (halting with `HALTED_GUARD` if any is set); `codex-delegate` writes `codex-default` only when `OPENAI_BASE_URL` and `OPENAI_MODEL` are empty/unset (halting if either is set).
    *   Unauthorized delegate `git commit` rejected by `HEAD === preDispatchHeadSha` (0 retries, `HALTED_GUARD`); untrusted unit title containing `\n\nAuthor-Model:` neutralized before commit; parallel wave barrier verifies all batch siblings before the first commit or squash and preserves deduplicated `Author-Model:` union across `git merge --squash` (`--first-parent` on conflict retry).
    *   In a 2-provider setup, a fresh-context host subagent keeps `--auto-merge` eligible when `hostFamily` is outside `authorFamilies` and `untraileredCommitCount === 0`, and exits with `READY_HANDOFF` when any commit is untrailered.
    *   Direct host edit adds `hostFamily` to `authorFamilies`: stays `--auto-merge` eligible when a reviewer's family is outside `authorFamilies`, and sets `sameFamilyFallback = true` -> finishes review/PR materialization -> exits `READY_HANDOFF` at Phase 5.1 in a 2-provider setup (or when active `reviewerFamily` enters `authorFamilies`).
    *   Preflight checks halt with `HALTED_GUARD` when any of `go-ahead`'s 13 sibling files is missing/unreadable, or when `relay-write.md` is missing while `skills/land/SKILL.md` receives `Caller Contract.implementer`.
*   **Post-Merge Dogfooding (`[⏳ ACK]`, non-blocking for offline CI/PR merge):**
    *   Run one live write dispatch per installed v0.5.0 delegate to verify flags, `result.json` fields (including `codex-delegate` omitting `tool`), `model` emission, and permission-denial handling before removing `[⏳ ACK]` tags from `shared/references/relay-write.md`.

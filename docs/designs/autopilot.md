# autopilot: Intent-Locked Autonomous Delivery Skill

*   **Author:** kinasr
*   **Status:** Implemented
*   **Date:** 2026-12-12

--------------------------------------------------------------------------------

## Overview

`autopilot` is the opt-in 8th user-invoked skill in the `kinasr-skills` plugin (`skills/autopilot/SKILL.md` plus skill-local `./references/`, branch prefix `autopilot/<id>-<slug>`, `disable-model-invocation: true`). It delivers one bounded feature—one manual-merge PR across `<= 5` sequential internal vertical slices with zero transient state files in the repository working tree or PR branch. From a raw idea, an existing ticket, or a `--resume` target, it runs adaptive intent locking, initial route selection, scoped Lite or Full design, two-stage design review, sequential single-branch implementation, and capped host-subagent code review:

1.  **Entry, Adaptive Intake & Initial Auto-Route:** Accepts a raw feature idea (`autopilot "<idea>"`), an existing tracker ticket (`autopilot #<id>`), or a paused run (`autopilot --resume <#id | branch>`). Extracts answers from the prompt or ticket first, asks only unresolved high-level intent, constraint, and architecture-impact gaps (1–2 rounds, capped at `<= 15` questions), and selects the initial route (`direct`, `lite`, or `design`).
2.  **Intent Contract & Phase A Gate:** Locks the user's Goal and non-negotiable Locked Decisions alongside **Run Envelope** bounds (branch, verification command, declared sensitive paths, and remote-write limits; choices inside Locked Decisions and Run Envelope remain agent-owned, and boundary crossings fire `ESCALATE_INTENT`), `delegate-setup` seat selection (when per-orchestrator fleets exist), and platform disclosures. In Idea Mode, creates the Origin Ticket upon approval with the inferred ticket type and routed readiness label.
3.  **Scoped Autonomous Design & Two-Stage Review:**
    *   `direct`: Writes a scoped checklist out-of-tree and skips Stage 1/2.
    *   `lite`: Writes an out-of-tree plan, runs `<= 3` Stage 1 Goldfish subagents (fresh-context, read-only reviewer personas modeled on the **Elephant-Goldfish Model [EGM]**), and conditionally triggers Stage 2 cross-model `delegate-skills` Debate on unresolved Stage 1 conflicts or high-risk domains.
    *   `design` (Full): Commits a design specification in `Specs Path`, runs all 7 Stage 1 Goldfish lenses, and runs Stage 2 cross-model Debate inside an isolated temporary clone.
4.  **Phase B Post-Design Envelope Check:** Verifies planned files, slice count (`<= 5`), and verification command against the approved bounds and the full `Sensitive Set` before coding begins. Halts multi-PR Epics after reviewed design for [`to-tickets`](../../skills/to-tickets/SKILL.md) (which slices specs/plans into vertical tickets), and escalates unapproved boundaries via Tier 1 interactive amendment before remote escalation.
5.  **Sequential Execution, Host-Subagent Code Review & Single PR:**
    *   Executes `<= 5` slices sequentially on `autopilot/<id>-<slug>` with pre-commit security and integrity checks, coordinator slice commits, baseline-diffed verification, and up to 3 rounds of host-native fresh-context read-only code review (adapting [`implement`](../../skills/implement/SKILL.md) invariants inline).
    *   Runs a full commit-history secret scan and opens one manual-merge PR carrying `Closing Rule`, a neutralized `## Decision Log`, and a provenance footer while leaving Origin Ticket readiness labels unchanged.
6.  **Tiered Escalation & Cross-Session `--resume`:** Interactive `ESCALATE_INTENT` prompts the user in-session first to amend the Intent Contract without creating remote tracker noise. Explicit user deferral or `DEADLOCK` pushes a secret-checked WIP branch (staying local on `UNSAFE_TO_PUSH`), opens a linked Decision Ticket (`needs-decision` paired with `needs-info` when present) carrying a `Resume Pointer`, and resumes in subsequent sessions via `--resume` (requiring the local checkout when no branch was pushed).

`autopilot` extends the `kinasr-skills` scope boundary (following [`go-ahead`](../../skills/go-ahead/SKILL.md) in `v0.2.0` and `implement` in `v0.5.0`) to cover intent-locked autonomous design and sequential single-PR delivery. The seven existing manual skills ([`setup-flow`](../../skills/setup-flow/SKILL.md), [`triage`](../../skills/triage/SKILL.md), [`backlog-audit`](../../skills/backlog-audit/SKILL.md), `to-tickets`, [`handoff`](../../skills/handoff/SKILL.md), `go-ahead`, `implement`) stay `disable-model-invocation: true` and are never auto-invoked, and `autopilot` never hardcodes external planner commands.

### Skill Selection Matrix

| Skill | Starting State | Scope & Execution Model |
| --- | --- | --- |
| `implement` | One triaged `ready:direct` ticket, or one `ready:lite` ticket with an existing user `--plan` file | Single-ticket implementation in the current session, up to 3 review rounds, 1 PR, and optional `implement --merge <PR>` |
| `go-ahead` | Multiple unblocked `ready:direct` tickets already sliced on the tracker | Topological parallel waves across isolated git worktrees, 1 PR review pass, and 1 combined manual-merge PR |
| `autopilot` | A raw feature idea, an untriaged or `needs-info` ticket, or a triaged feature needing end-to-end design, cross-model debate, and delivery | Adaptive intent intake, initial auto-route, Lite/Full design + Goldfish & Debate review, sequential slices on `autopilot/<id>-<slug>`, and 1 manual-merge PR |

### Context & Terminology

This design reuses repository contracts defined across existing project files and integrates optionally with `delegate-skills` (see [GitHub Issue #28](https://github.com/Kinasr/skills/issues/28) for original feature proposal context); all shared rules are copied inline into `skills/autopilot/` for standalone packaging:

*   **Work-tracking config** ([`.agents/work-tracking.md`](../../.agents/work-tracking.md), [`templates.md`](../../skills/setup-flow/references/templates.md)):
    *   Defines `Schema: 1`, `Workflow States` (`needs-info`, `ready:direct`, `ready:lite`, `ready:design`; "untriaged" denotes an open ticket carrying none of these workflow labels), `Excluded Active/Terminal States` (`in-progress`, `in-review`, `done`, `closed`), `Ticket Types` (issue type labels such as `feature`, `bug`, `epic`), `Priority Labels` (optional priority tier labels), `Specs Path` (directory for design specs, default `docs/designs/`), `Linking Rule` (prose dependency syntax such as `Blocked by <ID>`, `Parent: <ID>`), `Passive WIP Signal` (default `open linked PRs`), and optional `ID Pattern`.
    *   `native_deps` (`true | false` in `Tooling`) specifies whether native tracker blocking-dependency links are supported; `custom` designates non-GitHub/GitLab CLIs or MCPs (which default issue text to untrusted unless opted in and fall back to `SKIPPED (MANUAL)` for PR creation).
*   **Passive Rules** ([`AGENTS.md`](../../AGENTS.md)):
    *   `Closing Rule` defines how PRs close tickets (`Closes #<N>` in the PR body on GitHub/GitLab, or title-form `<KEY>: <sanitized title>` on custom/key-tracked repos).
    *   Built-in default `Pre-Implementation Check` requires verifying all `Blocked by` items are closed and checking merged upstream diffs before coding; custom write/command rules are queued for Phase A Gate approval.
*   **Shared execution & safety contracts** ([`go-ahead.md`](./go-ahead.md), [`implement.md`](./implement.md), [`intake-and-gate.md`](../../skills/implement/references/intake-and-gate.md), [`review-loop.md`](../../skills/implement/references/review-loop.md), [`push-and-merge.md`](../../skills/implement/references/push-and-merge.md)):
    *   **Baseline status tokens:** `BASELINE_PASS` (pre-edit verification passes), `BASELINE_FAIL` (records a failure signature so only new failures count as `BUILD` blockers), and `UNVERIFIED` (no verification command configured).
    *   **4-state Verification Freshness:** `FAILED_ON_CURRENT_DIFF > STALE_PRE_EDIT` (files changed after the last verification run) `> VERIFIED_ON_CURRENT_DIFF > UNVERIFIED`.
    *   **Safety & integrity guards:** `<untrusted_ticket_data>` framing with maintainer role allowlists, `Sensitive Set` (protected paths/modes defined in Section 4), `<git-common-dir>` Integrity Snapshot (`git config --local --list` plus non-`.sample` hooks under `<git-common-dir>/hooks`, matching `implement`/`go-ahead`), `DIRTY_AFTER_VERIFY` (halt when verification leaves untracked or modified non-ignored files), and `REVIEWER_WRITE` (immediate `HOLD` if a read-only reviewer mutates files or git state).
    *   **Tracker & receipt tokens:** `CONFIG_CONFLICT` (both `.agents/` and `.claude/` configs exist), `REPO_MISMATCH` (configured repo differs from `origin`), `STATE_DRIFT` (live ticket state changed unexpectedly mid-run), `CIRCUIT_OPEN` (halts remaining remote writes on any `401`/`403`/`429`, expired auth, or unreachable API response), `SKIPPED (UNSUPPORTED)` (tracker lacks the requested operation such as ticket closing or custom label APIs), and `Execution Receipt` (final run summary table).
*   **Unified secret patterns** ([`skills/handoff/SKILL.md`](../../skills/handoff/SKILL.md) §4 item 2): Defines five detection categories (API keys/tokens, passwords/credentialed URLs, private key blocks, `Authorization`/`Cookie`/`Set-Cookie`/`X-API-Key` headers, and `.env` `KEY=VALUE` assignments) plus key-file globs (`*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `*.p12`), used to block commits/pushes and scrub outbound prose to `[REDACTED]`; `.env*` file-path gating stays enforced by `Sensitive Set`.
*   **Repository validators** ([`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs), [`scripts/validate-repo.test.mjs`](../../scripts/validate-repo.test.mjs)): Enforce skill parity, zero symlinks, and static rules.
*   **Optional external `delegate-skills`** ([`delegate-skills`](https://github.com/amElnagdy/delegate-skills)): `delegate-setup` and its 4 v1-supported provider skills (`claude-delegate`, `agy-delegate`, `opencode-delegate`, `codex-delegate`) supply global-first lanes and `--read-only` relays under the `delegate-fleet.v1` config schema and `lane.mjs resolve` (the lane-to-CLI-dial resolver). Key terms: `agentFleets` (per-orchestrator lane maps), seat identity (`DELEGATE_ORCHESTRATOR`), `__shared__` (environment sentinel for shared top-level lanes), `readOnlyViolation` (`true | false` boolean tripwire emitted by `claude`/`agy`; omitted [`undefined` or `null`] on `opencode`/`codex`), `touchedFiles` (changed-file array checked on `opencode`/`codex`), `deniedTool` (auto-denied tool name), and `<tmp-out>/result.json` (structured relay telemetry).

--------------------------------------------------------------------------------

## The Problem

1.  **Checkpoint fatigue across the manual pipeline:** Pairing `kinasr-skills` with separate external planner runs, `to-tickets`, and `implement` or `go-ahead` forces human intervention at every step: brainstorm rounds, every Goldfish finding, plan approval, slicing approval, and execution gates. When a user already knows the desired feature intent and constraints, answering low-level engineering checkpoints slows delivery.
2.  **Coverage gap between `implement` and `go-ahead`:** `implement` halts on untriaged, `needs-info`, `ready:design`, and unplanned `ready:lite` tickets. `go-ahead` assumes pre-sliced `ready:direct` tickets and creates multi-worktree integration waves. Neither skill accepts a raw feature idea or an undesigned ticket and carries it through design, debate, and implementation to one reviewed PR.
3.  **Silent scope drift vs. over-interruption:** Running a long autonomous loop without locked constraints risks silent architectural pivots, unapproved external dependencies, or unexpected edits to sensitive files (`.github/workflows/`, `.agents/`, auth/security surfaces). Stopping on minor naming or internal refactoring choices turns autonomous execution back into manual checkpointing.
4.  **Cross-session durability without PR or tracker noise:** When an autonomous run hits an unresolvable intent conflict or debate deadlock, losing progress on chat exit wastes work. Yet committing transient state files onto the PR branch leaves orchestration noise in git history, and minting transient child tickets on the issue tracker for a single-PR feature creates tracker clutter.

--------------------------------------------------------------------------------

## Goals

*   Ship `autopilot` as an opt-in 8th self-contained, user-invoked (`disable-model-invocation: true`) skill under `skills/autopilot/` (router plus four phase-isolated reference files), with zero symlinks, zero parent-directory imports, and zero hardcoded external planner commands.
*   Support Idea (`autopilot "<idea>"` / `--idea`), Ticket (`autopilot #<id>` / `--ticket`), and Resume (`autopilot --resume <#id | branch>`) modes with adaptive high-level intake (`<= 15` questions across 1–2 rounds) and pre-Phase-A initial route selection (`direct` | `lite` | `design`).
*   Keep `.agents/work-tracking.md` and `.claude/work-tracking.md` backward-compatible at `Schema: 1` with optional repo-shared policy keys (`Decision Label`, default `needs-decision` outside `Workflow States` or `none`; `Max Debate Rounds`, default `2`), updating `setup-flow` to preserve these optional keys when present and offer label creation.
*   Resolve external Stage 2 Debate lanes from optional `delegate-setup` against a non-git temp directory (so repo-local `.delegate/config.json` never masks global/`agents` lanes), bounded to `debate` and optional `debate-2`, restricted in v1 to the 4 verified relays (`claude`, `agy`, `opencode`, `codex`) without write-capable dials, and requiring user confirmation before metered failover or host-native subagent fallback.
*   Run Stage 1 Goldfish review (reusing installed EGM stateless reviewer subagents or generic read-only subagents covering the same lenses; `<= 3` lenses on `lite`, all 7 on `design`) and Stage 2 cross-model Debate inside an isolated temporary clone with post-run isolation verification across relay telemetry, clone state, primary working tree, and `<git-common-dir>` Integrity Snapshot.
*   Validate planned files, slice count (`<= 5`), and verification command at Phase B; halt multi-PR Epics after reviewed design for `to-tickets` (preserving the spec branch until merged for slicing).
*   Execute `<= 5` slices sequentially on `autopilot/<id>-<slug>` with pre-commit security and integrity checks, coordinator slice commits tagged only after verification passes, rollback on regressions, capped 3-round host-subagent code review (`implement` parity), pre-push full-history secret scanning, and one manual-merge PR with `Closing Rule`, neutralized `## Decision Log`, provenance footer, and unchanged Origin Ticket readiness labels (except `epic` relabeling on Idea Mode multi-PR halt).
*   Provide Tier 1 in-session resolution for interactive `ESCALATE_INTENT` conflicts and Tier 2 remote escalation (secret-checked WIP push, Decision Ticket, `Blocked by` on Origin Ticket, `Resume Pointer`) with cross-session `--resume`.
*   Register `autopilot` across all cross-skill parity sets in `scripts/validate-repo.mjs`, unit tests in `scripts/validate-repo.test.mjs`, `setup-flow`, peer `SKILL.md` boundary lists, `README.md`, `docs/designs/kinasr-skills.md`, and `plugin.json`.

--------------------------------------------------------------------------------

## Non-Goals

*   Parallel multi-worktree wave execution across multiple tickets (stays in `go-ahead`).
*   Stacked or multi-PR delivery in v1.
*   Mid-run `lite -> design` Origin Ticket label mutation (scope expansion beyond `lite` bounds resolves via Tier 1 `ESCALATE_INTENT` or halts).
*   Dispatching unverified `delegate-setup` implementers outside `claude`, `agy`, `opencode`, and `codex` in Stage 2 Debate in v1.
*   Auto-merging PRs or supporting `implement --merge <PR>` on `autopilot/*` branches (PRs remain manual merge).
*   Auto-invoking any of the 7 existing manual `kinasr-skills` or hardcoding external planner slash commands.
*   Creating transient remote child tickets on the tracker during a single-PR run.
*   Creating `~/.agents/autopilot.md`, storing personal CLI/model strings in `.agents/work-tracking.md`, or using project-scoped `.delegate/config.json` lanes in Stage 2 Debate.
*   Spawning external `os.tmpdir()` clones during Section 6 slice code review (host-native subagents only).
*   Adding cross-skill block-hash parity enforcement to `scripts/validate-repo.mjs` in v1 (deferred to Future Improvements).
*   Running on hosts without fresh-context subagents (must halt before reading repository source).
*   Prescribing worker coding practices, TDD workflows, commit-message styles, or custom user PR templates beyond `autopilot`'s fixed PR body sections.

--------------------------------------------------------------------------------

## Open Questions

*   None.

--------------------------------------------------------------------------------

## Critical User Journeys (CUJs)

### CUJ 1: Idea Mode to Ready PR (`autopilot "<feature idea>"`)

*   **Given:** A git repository with no uncommitted changes, a resolved work-tracking config, authenticated `gh`/`glab`, an `origin` remote, a subagent-capable host, and `delegate-setup` configured with a trusted global/agent `debate` lane.
*   **When:** The user runs `autopilot "Add rate-limiting middleware to API routes"`, answers 1–2 intake rounds on unresolved constraints (`<= 15` questions), reviews the initial route (`design`), and approves the Intent Contract and Run Envelope at **Phase A Gate**.
*   **Then:**
    *   `autopilot` creates Origin Ticket `#N`, switches to `autopilot/N-<slug>`, commits the specification after secret scanning, runs 7 Stage 1 Goldfish subagents, and runs Stage 2 Debate inside an isolated `os.tmpdir()` clone (recording any automated revisions in `Decision Log`).
    *   After Phase B boundary checks pass, `autopilot` executes up to 5 slices sequentially (each security-checked, committed by the coordinator, and verified against baseline), completes up to 3 rounds of host-subagent code review, passes full-history secret scanning, pushes once, and opens one PR with `Closes #N`, `## Decision Log`, and provenance footer while leaving `#N`'s readiness label unchanged.

### CUJ 2: Ticket Mode Across Readiness States (`autopilot #<id>`)

*   **Given:** An open, unblocked tracker ticket `#42` authored by a maintainer (or non-maintainer text opted in at the Phase A gate) with no open linked PR and no existing `autopilot/42-*` branch.
*   **When:** The user runs `autopilot #42`.
*   **Then:**
    *   If `#42` is untriaged or `needs-info`, `autopilot` runs adaptive intake, auto-routes (`direct` | `lite` | `design`), and presents Phase A Gate.
    *   If `#42` is `ready:direct`, `ready:lite`, or `ready:design` (no existing spec), it confirms the Intent Contract and Run Envelope at Phase A Gate in one screen and executes the corresponding route.
    *   If `#42` is `ready:design` with an existing linked spec in `<Specs Path>`, Phase A validates it as a repo-relative regular committed file (no parent-directory traversal, no symlink); if it carries `autopilot`'s headings (`## Planned Touched Files`, `## Verification Command`, `## Ordered Slices`), Phase A asks whether to execute as-is or re-review/update first; if those headings are absent, Phase A offers normalizing the spec during re-review/update or handing off to `to-tickets`. Phase B enforces the `<= 5` slice ceiling uniformly.

### CUJ 3: Tiered Escalation & Cross-Session `--resume`

*   **Given:** An active `autopilot` run where Phase B or Slice 3 discovers an unapproved `Sensitive Set` path (`.github/workflows/ci.yml`), or Stage 2 Debate hits an unresolvable conflict or `DEADLOCK`.
*   **When:** The escalation trigger fires; if in-session interactive resolution is offered, the user either amends the Intent Contract in place or selects `defer`, and later replies on the Decision Ticket and runs `autopilot --resume #42` (or passes the Decision Ticket ID or `autopilot/42-*` branch name) in a subsequent session.
*   **Then:**
    *   On Tier 1 interactive amendment, `autopilot` updates local run state and continues with zero remote Decision Ticket.
    *   On Tier 2 explicit deferral or `DEADLOCK`, `autopilot` resets any uncommitted slice edits, scans commit history for secrets, pushes `autopilot/42-<slug>` (or keeps the branch local on `UNSAFE_TO_PUSH`), opens a Decision Ticket (`Parent: #42`, configured decision labels when present—default `needs-decision, needs-info`, body-prepended `Blocked by #<decision>` on `#42`) with a `Resume Pointer` and snapshot, and exits.
    *   On `--resume`, `autopilot` checks out `autopilot/42-<slug>`, verifies maintainer allowlists on the Origin Ticket, Decision Ticket, and replies (requiring explicit resume-time user opt-in if any is non-maintainer), confirms the updated Intent Contract, reconciles landed slices from commit trailers, closes the Decision Ticket, removes `Blocked by #<decision>`, and resumes from the paused phase.
    *   On a fresh machine lacking local run state, `--resume` reconstructs Intent Summary, Locked Decisions, Decision Log, and plan from git plus Origin/Decision Tickets, then re-discovers and re-confirms verification command, baseline signature, and declared sensitive paths at a 1-screen confirmation gate.

### CUJ 4: Oversized Multi-PR Epic Detected During Design

*   **Given:** An Idea Mode feature or non-`epic` ticket whose scope exceeds `5` vertical slices / 1 PR once drafted in `<Specs Path>`.
*   **When:** Phase B scope validation detects multi-PR Epic scope after Stage 1/2 spec review completes.
*   **Then:**
    *   `autopilot` stops before slicing or writing implementation code and keeps the reviewed spec committed on `autopilot/<id>-<slug>`.
    *   On Idea Mode runs, it re-labels the Origin Ticket (`epic`, removing `ready:*`); it instructs the user to push/PR and merge the spec commit into `<default-branch>` before running `to-tickets` targeting that spec path and before deleting `autopilot/<id>-<slug>`, and exits with an Execution Receipt.

### CUJ 5: Untrusted Project Config, Isolation Failure, or Unavailable Delegates

*   **Given:** A run where repo-local `.delegate/config.json` overrides global lanes or is untrusted, `delegate-setup` is absent/unconfigured, `os.tmpdir()` creation is blocked by a host sandbox, or a Stage 2 delegate reports write violations, unexpected `touchedFiles`, or clone mutations.
*   **When:** Preflight resolves `delegate-setup` or Stage 2 Debate runs.
*   **Then:**
    *   `autopilot` reads trusted global/agent lanes against a non-git directory (bypassing repo `.delegate/config.json` overlays) and surfaces invalid config (`exit 2`) or `os.tmpdir()` sandbox blocks.
    *   Any tainted Stage 2 output is discarded while preserving out-of-tree logs and removing the temporary clone. `autopilot` advances only across pre-authorized trusted `debate` and optional `debate-2` lanes using the verified relays (`claude`, `agy`, `opencode`, `codex`; prompting before metered failover) and asks before falling back to host-native subagents.

### CUJ 6: Refused Ticket, Secret-Blocked Commit (`UNSAFE_TO_PUSH`), or Subagent-less Host

*   **Given:** A host without fresh-context subagents (e.g., Standalone Antigravity IDE), an ineligible ticket (`epic`, excluded state, open `Blocked by`, open linked PR, existing `autopilot/<id>-*` branch), or a commit matching secret patterns or ending code review with an unresolved `SECURITY` blocker.
*   **When:** Preflight, per-slice validation, or pre-push checks execute.
*   **Then:**
    *   Subagent-less hosts halt in preflight before reading repository source.
    *   Ineligible tickets exit with zero repository or branch writes and print the named halt reason and next command.
    *   Per-slice secret matches reset the slice to `slice_start_sha` for fix/retry; pre-push secret matches or unresolved `SECURITY` blockers abort any `git push` (`HOLD`, `SKIPPED (UNSAFE_TO_PUSH)`), keep the branch local, and redact remote Decision Ticket text with `[REDACTED]`.

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

```text
Preflight & Config (Schema: 1 + optional delegate-setup via non-git temp cwd)
  │
  ▼
Entry / Adaptive Intake (<= 15 Qs) + Initial Auto-Route (direct | lite | design)
  │
  ▼
Phase A Gate (Intent Contract + Route + Selected Fleet + Run Envelope) ──► [Idea Mode] Origin Ticket
  │
  ▼
Baseline (on base_sha) + Branch (autopilot/<id>-<slug>) + Snapshot + state.json
  │
  ▼
Scoped Design & Two-Stage Review
  ├─ direct ──► out-of-tree direct-plan.md ─────────────────────────────────────────────┐
  ├─ lite   ──► out-of-tree lite-plan.md (.autopilot-lite-plan.md in <tmp-clone>)         │
  │              ──► Stage 1 (<= 3 Goldfish) ──► [Clean] ────────────────────────────────┤
  │                                          └── [Conflict/High-Risk] ──┐                │
  │                                                                     ▼                │
  └─ design ──► spec in <Specs Path> ──► Stage 1 (7 Goldfish) ──► Stage 2 Debate ◄────┐  │
                                                                    │      │          │  │
                                                                    │      └─ REVISE ─┘  │
                                  ┌─── APPROVE / final REVISE_AUTO ─┴─► ESCALATE_INTENT  │
                                  │                                           │          │
                                  │   Tier 1 In-Session Amend ◄───────────────┘          │
                                  │     │                 │                              │
                                  ├──◄──┴─ CONTINUE       └─► Tier 2 Escalation          │
                                  ▼                                                      │
Phase B Automatic Check (<= 5 slices) ◄──────────────────────────────────────────────────┘
  │
  ├──► [> 5 slices] Epic Halt (Merge spec PR -> to-tickets -> branch cleanup)
  ▼ (within bounds)
Sequential Slice Loop (<= 5 slices: temp-index check -> commit -> verify -> amend trailer)
  │
  ▼
Host-Native 3-Round Read-Only Code Review (<= 2 fix passes; BUILD|TICKET|SECURITY|SCOPE; PERSISTS)
  │
  ▼
Pre-Push Full-History Secret Scan (git log -p base_sha..HEAD) + Integrity + STATE_DRIFT + SHA
  │
  ▼
Push Once & Open 1 Manual-Merge PR (Closing Rule + ## Decision Log + Provenance; Labels Unchanged)
```

### 1. Packaging, Router Layout & Validator Safety

`skills/autopilot/SKILL.md` stays a thin router (65–85 lines, `name: autopilot`, `license: MIT`, `disable-model-invocation: true`) dispatching four phase-isolated, skill-local references:

1.  `./references/intake-and-envelope.md`: Preflight, repo and `delegate-setup` resolution, argument parsing, ticket eligibility halts, adaptive intake, initial auto-route, Phase A Gate, Idea Mode Origin Ticket creation, branch/baseline/snapshot setup, and `<git-common-dir>/autopilot/<origin-id>/` initialization.
2.  `./references/design-and-debate.md`: Scoped `direct`/`lite`/`design` authoring, Stage 1 Goldfish dispatch and triage, Stage 2 `delegate-skills` Debate inside an `os.tmpdir()` `git clone --local`, and Phase B post-design envelope validation.
3.  `./references/execution-and-review.md`: Sequential slice loop on `autopilot/<id>-<slug>`, temp-index security and secret inspection, coordinator slice commits amended with `Autopilot-Slice: <k>/<N>` after verification, clean-tree verification + rollback, and the 3-round host-subagent code review loop.
4.  `./references/escalation-and-pr.md`: Pre-Push Verification (`git log` secret scan, integrity, `STATE_DRIFT`), single manual-merge PR creation, Tier 1/Tier 2 escalation transactions, Decision Ticket + `Resume Pointer`, `--resume` reconciliation, `CIRCUIT_OPEN` handling, and Execution Receipt output.

Packaging and validator compliance invariants:

*   Zero symlinks and zero parent-directory imports (`..` segments); all shared safety, config, secret-scrubbing, review, and PR contracts from `implement`, `go-ahead`, and `handoff` are copied and adapted inline inside `skills/autopilot/` for standalone packaging.
*   Every file under `skills/autopilot/` must satisfy `scripts/validate-repo.mjs`: zero denylisted external planner commands, zero prescriptive coding/TDD directives, placeholder script prefixes (`<delegate-setup-dir>/scripts/`, `<delegate-skill-dir>/scripts/`) with no banned relative paths, and required marker membership across all five cross-skill parity sets (marker substrings and test cases listed in `## Detailed Implementation Plan` [#6–#7]).

### 2. Preflight, Repo Config (`Schema: 1`) & `delegate-setup` Resolution

1.  **Run Context Header & Git Checks:** Print first:

    ```text
    autopilot | Config: <.agents/work-tracking.md | .claude/work-tracking.md | inferred (origin) | none> | Branch: <branch | detached@<short-sha> | <unborn-HEAD> | <no-git>> | Mode: <idea|ticket|resume>
    ```

    Emit `CONFIG_CONFLICT` immediately after the header if both `.agents/work-tracking.md` and `.claude/work-tracking.md` exist. `inferred (origin)` applies when neither config file exists and `git remote` matches a GitHub or GitLab host (extracting platform, `<owner>/<repo>` or `<project>`, and `Schema: 1` defaults; prompting if multiple remotes exist). `Config: none` applies when neither config file exists and `origin` is absent or unmatched to an authenticated CLI remote. Halt with zero file edits on `Config: none`, `<no-git>`, missing `origin`, `<unborn-HEAD>`, detached `HEAD`, `REPO_MISMATCH`, unauthenticated tracker CLI/MCP, or dirty working tree (`git status --porcelain` non-empty — including `--resume`, which halts immediately after emitting the header and resolving the target name).
2.  **Passive Rules & Zero-Code-Read Subagent Probe:** Resolve Passive Rules by selecting the first of `./AGENTS.md`, `./CLAUDE.md`, `.claude/CLAUDE.md` containing a `## Work Tracking` section, else the first existing file, else built-in defaults (`Closing Rule`, `Pre-Implementation Check`). Before reading any repository source code, probe for a host fresh-context subagent tool (`invoke_subagent` on Antigravity, `Agent`/`Task` on Claude Code); if absent, halt immediately.
3.  **Pinned `base_sha`:** Fetch `origin` and resolve `<default-branch>` (`origin/HEAD`, fallback `origin/main` / `origin/master`, else prompt). In Idea and Ticket modes, record `base_sha` once for the run; in Resume Mode, retain the paused run's persisted `base_sha` and compare `origin/<default-branch>` against it without overwriting `base_sha`.
4.  **Repo-Shared Policy (`Schema: 1` Optional Keys):** Read `.agents/work-tracking.md` (else `.claude/work-tracking.md`, else `inferred (origin)`). Existing `Schema: 1` files stay valid with zero migration; `autopilot` reads two optional keys:
    *   `Decision Label`: default `needs-decision` (kept separate from `Workflow States` to avoid `STATE_CONFLICT`; paired with `needs-info` on Decision Tickets when both labels exist on the repo, or `needs-info` alone / omitted if unavailable; setting `Decision Label: none` skips probing and tagging a `Decision Label` and uses `needs-info` alone without warning).
    *   `Max Debate Rounds`: default `2` (positive integer cap for Stage 2 Debate).

    No personal CLI names or model strings live in repo config, and `~/.agents/autopilot.md` is not created or read (throughout this specification, `~/` denotes `$HOME` on POSIX and `%USERPROFILE%` on Windows).
5.  **Optional `delegate-setup` Resolution (Non-Git Temp Lookup & Explicit Dial Dispatch):**
    *   Locate installed `delegate-setup` under user/global skill directories (`~/.agents/skills/delegate-setup`, `~/.claude/skills/delegate-setup`). If absent, record `delegate_setup: absent` without failing preflight.
    *   Run `delegate-setup`'s config loader against an empty non-git temporary directory in `os.tmpdir()` **without `--agent`** when `DELEGATE_ORCHESTRATOR` is unset (never pass `--agent __shared__`, which fails validation with exit code `2` in `config.mjs`; omitting `--agent` returns shared defaults plus the `agentFleets` list while bypassing repo-local `.delegate/config.json`).
    *   On exit code `2` (invalid global config or unknown `DELEGATE_ORCHESTRATOR` fleet), surface the error and ask whether to fix config or proceed with host-subagent fallback.
    *   When `DELEGATE_ORCHESTRATOR` is unset and `agentFleets` is non-empty, present the shared defaults and fleet names inside **Phase A Gate** so the user chooses one seat (noting that setting `DELEGATE_ORCHESTRATOR` skips seat selection in future runs), then query `config.mjs load` with `--agent <selected>` for that single seat once chosen.
    *   Collect at most `2` ordered lanes (`debate` and optional `debate-2`). Restrict v1 Stage 2 Debate relays to the `4` implementers with verified CLI dials and isolation telemetry (`claude`, `agy`, `opencode`, `codex`), warning and skipping any other configured implementer; reject write-capable lane dials per `## Detailed Implementation Plan` (#2). Do not skip shared lanes via implicit host-seat guessing (warn about potential same-model echo instead).
    *   Surface required Phase A platform sandbox and cost disclosures:
        *   Stage 2 external relays run with tripwire-verified isolation inside a disposable `os.tmpdir()` clone (`agy --read-only` keeps Edit active under `--dangerously-skip-permissions`, `claude` loads hooks and ignored files, and `claude-delegate` lacks Claude's shell sandbox on native Windows).
        *   Per-invocation turn/budget caps (`--max-turns` / `--max-budget-usd`) apply only to `claude-delegate`; `agy`, `opencode`, and `codex` are bounded only by `--timeout`. Any external CLI may use metered accounts, so failover between `debate` and `debate-2` requires Phase A confirmation.
        *   On macOS, restricted sandboxes can cause `claude auth status` to falsely report `loggedIn: false` due to Keychain blocks; retry auth verification and `claude-delegate` dispatch outside the sandbox before concluding unauthenticated.

### 3. Entry Modes, Argument Parsing, Eligibility & Initial Auto-Route

*   **Argument Parsing:**
    1.  `--resume <target>`: Resume Mode (`autopilot/...` branch, `#<id>`, `<id>`, or Decision Ticket ID; resolved in order: local/remote `autopilot/...` branch -> Origin Ticket ID -> Decision Ticket `Parent: <origin-ID>`).
    2.  `--ticket <id>`, a single whitespace-free configured ID or numeric key, or a same-repo issue URL (extracting `<id>`; cross-repo URLs/references are rejected): Ticket Mode.
    3.  `--idea <text>` or any multi-word / non-ID string: Idea Mode.
*   **Ticket Mode Eligibility Halts (in order, zero writes):**
    1.  Closed or in `Excluded Active/Terminal States` -> `HALT (EXCLUDED_STATE)`.
    2.  Decision Ticket (`Decision Label` / `Parent:` / `Resume Pointer`) invoked directly without `--resume` -> `HALT (DECISION_TICKET)` (print `autopilot --resume <id>`).
    3.  Open linked PR (`Passive WIP Signal`) or existing local/remote `autopilot/<id>-*` branch -> `HALT (EXISTING_WORK)` (print PR URL or `autopilot --resume <branch>`).
    4.  Ticket type `epic` -> `HALT (EPIC)` (list open child tickets).
    5.  Two or more `Workflow States` labels -> `HALT (STATE_CONFLICT)`.
    6.  Open `Blocked by` items (native links when `native_deps=true` plus prose `Blocked by <ID>` outside fenced code) -> `HALT (BLOCKED)`.
    7.  Read-only `Pre-Implementation Check` failure -> `HALT (PRE_IMPLEMENTATION_CHECK)`. Any write or command part of a custom `Pre-Implementation Check` (excluding label transitions to `in-progress`/`in-review`, which stay untouched) is queued at Phase A Gate and executed once after approval (copied inline from `implement`'s gate protocol).
*   **Public-Repo Trust Contract:**
    *   Wrap fetched titles, bodies, labels, and comments inside `<untrusted_ticket_data>...</untrusted_ticket_data>`.
    *   Apply maintainer allowlists (`OWNER`/`MEMBER`/`COLLABORATOR` on GitHub; access level `>= 40` on GitLab; untrusted default on `custom`) across **issue title, body, and comments**.
    *   Exclude non-maintainer text by default and list it in the **Phase A Gate non-maintainer opt-in list** (`HALT (NO_TRUSTED_SCOPE)` if declined with no maintainer scope).
    *   Use untrusted non-opted-in titles only via fallback `Autopilot <id>` and branch slug `ticket`, and never pass raw `<untrusted_ticket_data>` to Stage 1 reviewers, Debate delegates, or slice subagents.
*   **Initial Auto-Route Rubric (runs during Intake before Phase A Gate):**
    *   `direct`: Small, unambiguous change (`<= 2` vertical slices, localized files, no new external dependencies, schema/auth changes, or cross-module API design).
    *   `lite`: Medium feature (`2–4` slices, well-bounded architecture, single module or simple contract change) where an out-of-tree plan suffices.
    *   `design`: Larger or higher-risk feature (`3–5` slices, new external service, schema/auth/security impact, public API contract change, or competing architectural options) requiring a committed specification in `<Specs Path>`.
    *   **Ticket Mode route mapping:** Untriaged (zero `Workflow States` labels) or `needs-info` runs adaptive intake + Initial Auto-Route; `ready:direct` / `ready:lite` / `ready:design` (no linked spec) map to their matching route.
    *   **Existing `ready:design` spec handling:** When `#<id>` links an existing spec in `<Specs Path>`, Phase A validates it as a repo-relative regular committed file (no parent-directory traversal, no symlink). If the spec contains `autopilot`'s sections (`## Planned Touched Files`, `## Verification Command`, `## Ordered Slices`), Phase A asks whether to execute as-is or re-review/update first; if those headings are absent, Phase A offers normalizing them during a re-review/update pass or halting so the user can slice with `to-tickets`. Phase B enforces the `<= 5` slice ceiling uniformly.

### 4. Adaptive Intent Intake, Intent Contract, Phase A/B Envelopes & State Contract

*   **Adaptive Intent Intake & `Intent Summary`:** Extract goal, constraints, and architecture impact from the prompt or ticket first, asking only unresolved high-level gaps across 1–2 rounds (`<= 15` questions total). Both Idea Mode and Ticket Mode produce a sanitized `Intent Summary` (`Objective`, numbered testable `AC1..ACn`, and `Constraints`, derived from confirmed ticket text and intake answers; zero raw `<untrusted_ticket_data>`).
*   **Out-of-Tree Run State (`<git-common-dir>/autopilot/<origin-id>/`):** Keying by `<origin-id>` prevents duplicate folders (`HALT (EXISTING_WORK)` enforces one active run per ticket). Local state files stay out of the working tree and PR commits:
    *   `intent-contract.md`: `Goal & User-Facing Behavior`, `Intent Summary` (`Objective`, `AC1..ACn`, `Constraints`), and `Locked Decisions` (choices inside `Locked Decisions` and `Run Envelope` remain agent-owned; boundary crossings fire `ESCALATE_INTENT`).
    *   `direct-plan.md` / `lite-plan.md`: Required sections `## Objective`, `## Planned Touched Files`, `## Verification Command`, and `## Ordered Slices` (`1..N`, each naming slice goal and target files).
    *   `decision-log.md`: Append-only bullet list of `REVISE_AUTO`, Tier 1 amendments, and resolved Decision Tickets (`[<phase>] <choice> — <rationale>`).
    *   `state.json` & Trimmed `Resume Pointer` Contract: Local `state.json` stores run phase (`"design | execute | review"`, preserved across pauses), status (`"active | halted | complete"`), disjoint `halt_reason` tokens (distinguishing `STAGE2_ESCALATE` / `STAGE2_DEADLOCK` vs. `PHASE_B_BOUNDARY`, security/review halts, and `DIRTY_AFTER_VERIFY`), `initial_readiness_label`, slice/review SHAs, verification command, baseline status/signature, declared sensitive paths, and `branch_pushed`. Remote `Resume Pointer` JSON trims local-only runtime fields to the 12 git- and ticket-grounded routing keys (`schema`, `origin_id`, `decision_id`, `mode`, `route`, `phase`, `halt_reason`, `initial_readiness_label`, `branch`, `base_sha`, `default_branch`, `spec_path`). Both JSON schemas live in `## Detailed Implementation Plan` (#2, #5).
*   **Phase A Gate (`Propose -> Approve -> Apply`):** Present in one sanitized screen:
    *   **Intent Contract & Opt-Ins:** `Intent Summary`, Goal, Locked Decisions (noting agent-owned choices inside Locked Decisions and Run Envelope), and non-maintainer opt-in list (if any).
    *   **Route & Debate Delegates:** Initial route (`direct` | `lite` | `design`), `delegate-setup` fleet selection (when `agentFleets` non-empty and `DELEGATE_ORCHESTRATOR` unset; resolved `debate` and optional `debate-2` chain queried once selected), plus platform sandbox and cost disclosures (or host-subagent fallback request if external lanes are absent/invalid).
    *   **Run Envelope & Bounds:**
        *   `base_sha` and `autopilot/<id>-<slug>`.
        *   Discovered verification command (Passive Rules -> `package.json` `test` -> `Makefile` `test` -> `pyproject.toml` -> `Cargo.toml` -> `go.mod`, else `UNVERIFIED`), plus any queued `Pre-Implementation Check` write items.
        *   Declared `Sensitive Set` paths (including `<Specs Path>` if under `.agents/`).
        *   Allowed remote writes: Idea Mode Origin Ticket creation, optional Tier 2 WIP push + Decision Ticket + `Blocked by` update, final PR push + creation, and Idea Mode `epic` relabel on multi-PR halt.
    *   **Choices:** **approve**, **edit**, or **cancel** (zero writes).
*   **Idea Mode Origin Ticket Creation & `Pre-Implementation Check` Writes:** Immediately after Phase A approval, create Origin Ticket `#<id>` **first** (with inferred `Ticket Types` label, routed readiness label `ready:direct` | `ready:lite` | `ready:design`, `## Intent Summary`, and provenance footer; warn and omit any label absent on the target repo). If ticket creation fails (`CIRCUIT_OPEN` or offline), halt before creating branches or files. Run any approved ticket-targeted `Pre-Implementation Check` write or command items only **after** Origin Ticket creation succeeds (and before branching in Ticket Mode).
*   **Baseline, Branch & Snapshot:**
    *   Run baseline verification on `base_sha` **before** creating `autopilot/<id>-<slug>` (`BASELINE_PASS`, `BASELINE_FAIL` with failure signature + continue/cancel prompt, or `UNVERIFIED`), halting on `DIRTY_AFTER_VERIFY` with zero orphan branch left in git.
    *   Compute branch slug (`<= 40` chars, fallback `ticket`) via the cross-OS slug normalizer specified in `## Detailed Implementation Plan` (#2) and switch to `autopilot/<id>-<slug>` from `base_sha`.
    *   Record `<git-common-dir>` Integrity Snapshot (`git config --local --list` plus non-`.sample` hooks under `<git-common-dir>/hooks`) and initialize `<git-common-dir>/autopilot/<origin-id>/`.
*   **Phase B Automatic Post-Design Check:** After design/review finishes, inspect `Planned Touched Files`, slice count, and `Verification Command` uniformly across all routes:
    *   `> 5` slices or multi-PR Epic scope -> halt before coding; on `design`, keep the reviewed spec committed on `autopilot/<id>-<slug>`, relabel Idea Mode Origin Ticket to `epic` (removing `ready:*`; leave Ticket Mode labels unchanged unless confirmed), and instruct the user to push/PR and merge the spec commit into `<default-branch>` **before** running `to-tickets` targeting that spec path and **before** deleting `autopilot/<id>-<slug>` (on `lite`/`direct`, offer committing the plan to `<Specs Path>` on the branch first or print an inline-plan `to-tickets` command), then emit Execution Receipt.
    *   Any undeclared `Sensitive Set` path (`.git/`, `.github/workflows/`, git hooks, `.env*`, symlinks `120000`, submodules `160000`, `.agents/`, `.claude/`, `AGENTS.md`, `CLAUDE.md`) or verification command change -> fire `ESCALATE_INTENT` (Tier 1 interactive prompt first; Tier 2 records `halt_reason = "PHASE_B_BOUNDARY"`). Whenever Tier 1 approves an updated `verification_cmd`, re-run baseline verification on `base_sha` (`BASELINE_PASS`/`BASELINE_FAIL`/`UNVERIFIED` + `DIRTY_AFTER_VERIFY`) and update `baseline_status` and `baseline_signature` before starting slice 1.
    *   Otherwise proceed automatically to slice execution.

### 5. Scoped Design & Two-Stage Review

*   **`lite` Route:** Write out-of-tree `lite-plan.md` under `<git-common-dir>/autopilot/<origin-id>/lite-plan.md`. When Stage 2 Debate triggers on `lite`, write and commit `.autopilot-lite-plan.md` onto `<tmp-clone>`'s detached `HEAD` (after removing `origin` and before recording `<tmp-clone>`'s pre-run `HEAD` SHA) so workspace-scoped `--cd` relays read it inside `<tmp-clone>` without colliding with repo files or inlining the plan into the prompt while `<repo-root>` remains untouched. Mid-run scope expansion beyond `lite` resolves via Tier 1 `ESCALATE_INTENT` or halts (no silent or mid-run `lite -> design` Origin Ticket label mutation).
*   **`design` Route (Full):** Write `<Specs Path>/<slug>.md` (appending `-2`, `-3`, ... on filename collision with `base_sha` unless resuming an existing spec) and record its path in `state.json.spec_path`. Specs authored by `autopilot` include `## Planned Touched Files`, `## Verification Command`, and `## Ordered Slices` sections. Scan the spec patch against the unified secret patterns before committing it to `autopilot/<id>-<slug>` so the Stage 2 clone reads it on disk; on a secret match, redact and re-author (at most 1 retry), else halt `HOLD (UNSAFE_TO_PUSH)` without committing.
*   **Stage 1 (Fresh-Context Goldfish Review):** Detect installed EGM stateless reviewer subagents by probing host subagent definitions for the 7 `egm-*` agent names; when absent or unavailable, fall back automatically to generic fresh-context read-only subagents covering the same 7 lens criteria:
    *   **Goldfish Lenses:**
        *   `egm-design`: Architecture, scaling, cost/token economics, security/failure risks.
        *   `egm-codebase-details`: Repository file/symbol accuracy, existing helper reuse, contract parity.
        *   `egm-zoom-out`: Simplicity, YAGNI, scope discipline, avoidance of duplicate abstractions.
        *   `egm-comprehension`: Self-containment, undefined terms, user ergonomics.
        *   `egm-implementation-readiness`: Zero-decision executability, concrete schemas, state transitions.
        *   `egm-structural`: Document hierarchy, formatting symmetry, template compliance.
        *   `egm-inventive-catalyst`: Contradiction elimination without false compromises.
    *   **Concurrency & Lens Scaling:** Run `<= 3` targeted lenses on `lite` (`egm-design`, `egm-codebase-details`, `egm-implementation-readiness`), and all 7 on `design` in parallel waves of `2–3` subagents (with sequential fallback on hosts without parallel dispatch).
    *   **Isolation & Integrity:** Exclude raw `<untrusted_ticket_data>` from all Stage 1 prompts, require structured findings (`Severity: Blocker | Major | Nit`, `Affected Scope`, `Finding`, `Recommendation`, or `- none`), allow 1 retry per failed/malformed lens before recording a degraded-lens note, and verify clean working tree, unchanged `HEAD`, and unchanged `<git-common-dir>` Integrity Snapshot afterward (`REVIEWER_WRITE` -> `HOLD`).
    *   **Triage & Trigger:** Coordinator applies non-conflicting Stage 1 fixes within `Locked Decisions` and `Run Envelope` before Stage 2; unresolved Stage 1 blockers/conflicts or high-risk domains (security, auth, concurrency, schema/API compatibility) trigger conditional Stage 2 on `lite`.
*   **Stage 2 (Cross-Model Debate in `os.tmpdir()` `git clone --local`):**
    1.  Provision `<tmp-clone>` and separate `<tmp-out>` in `os.tmpdir()`, clone `<repo-root>` into `<tmp-clone>`, detach `HEAD`, and remove `<tmp-clone>`'s `origin` remote so no remote pointer leads back to `<repo-root>`. On `lite`, commit `.autopilot-lite-plan.md` onto `<tmp-clone>`'s detached `HEAD`. Record `<tmp-clone>`'s pre-run `HEAD` SHA. If `os.tmpdir()` creation is blocked by a host sandbox, fail fast with sandbox-escalation instructions and prompt the user before falling back to host-native subagents.
    2.  Record primary workspace `HEAD`, `git status --porcelain`, and `<git-common-dir>` Integrity Snapshot.
    3.  Dispatch `relay.mjs` against `<tmp-clone>` and `<tmp-out>` in `--read-only` mode **without `--lane`** (so `lane.mjs resolve` never inspects `<tmp-clone>/.delegate/config.json`) for a verified relay (`claude`, `agy`, `opencode`, `codex`), passing resolved lane dials directly (`## Detailed Implementation Plan` (#3)) and logging the lane name in coordinator telemetry. Always start a fresh relay session per clone.
    4.  Build `--brief` from non-raw inputs only (zero raw `<untrusted_ticket_data>`):
        *   Role, Intent Contract, Stage 1 unresolved findings, and load-bearing `AGENTS.md` constraints (required for `claude-delegate` because Claude Code ignores `AGENTS.md` unless forwarded in the prompt or imported).
        *   On-disk plan reference inside `<tmp-clone>`: `state.json.spec_path` (on `design`) or `.autopilot-lite-plan.md` (on `lite`), instructing the agent to inspect repository files inside `<tmp-clone>` without inlining large plans or diffs.
        *   Strict Debate verdict skeleton requiring: `## Debate Verdict` (`APPROVE | REVISE_AUTO | ESCALATE_INTENT | DEADLOCK`), `## Findings` (`- [Severity] <scope> — <finding>` or `- none`), and `## Escalation Options` (`- Option A: ...`, `- Option B: ...`, `- Recommendation: ...` on `ESCALATE_INTENT`/`DEADLOCK`, else `- none`).
        *   Malformed verdict check: missing headings, unknown verdicts, `APPROVE` with open blockers, `REVISE_AUTO` with `- none`, or `ESCALATE_INTENT`/`DEADLOCK` without options retry once with a fresh session.
    5.  Post-run isolation check (every exit code):
        *   Parse `<tmp-out>/result.json` (`finalMessage` holds the Debate verdict text; missing or malformed telemetry counts as relay crash / exit `2`).
        *   Require boolean tripwire clear (`readOnlyViolation: false`) on tripwire-reporting relays (`claude`, `agy`), and require missing/`null` `readOnlyViolation` plus an empty `touchedFiles` array on non-tripwire relays (`opencode`, `codex`) per `## Detailed Implementation Plan` (#3).
        *   Verify `<tmp-clone>` `HEAD` SHA equals the pre-run SHA and `<tmp-clone>` working tree is clean, and verify primary workspace `HEAD`, clean working tree, and `<git-common-dir>` Integrity Snapshot. Preserve `<tmp-out>` logs on error/violation; remove `<tmp-clone>` unconditionally.
    6.  Verdict & failover transitions:
        *   On `REVISE_AUTO` within `Locked Decisions` and `Run Envelope`, the **coordinator** applies edits (not the `--read-only` delegate), commits the updated Full spec (with secret scan) or updates `lite-plan.md`, appends to `decision-log.md`, and proceeds without extra Stage 1 re-runs (any further Debate round re-evaluates the updated spec).
        *   Each Debate round consumes 1 of `Max Debate Rounds` (default `2`). On the final round, `REVISE_AUTO` within bounds applies edits and advances to Phase B; unresolved blockers or out-of-bounds conflicts enter **Tier 1 interactive `ESCALATE_INTENT`** first, converting to Tier 2 `halt_reason = "STAGE2_DEADLOCK"` (or `"STAGE2_ESCALATE"` on interactive deferral) on exhaustion or deferral.
        *   On crash, exit `2`, `deniedTool`, isolation failure, or two consecutive malformed verdicts on one lane, emit Delegate Telemetry Summary and advance from `debate` to optional pre-authorized `debate-2` (prompting before metered failover or host-subagent fallback).

### 6. Sequential Slice Execution & Host-Subagent 3-Round Code Review

*   **Sequential Slice Loop (`<= 5` slices):** Before slice `k`, record `slice_start_sha` (`HEAD`) in `state.json`. Dispatch a fresh-context, local-only slice subagent with only the Intent Contract, current spec/plan, and slice `k` brief (plus prior failure `log_tail` and reason on retry; zero raw `<untrusted_ticket_data>`, zero git commits/remote commands). Slice subagents return a structured summary (`status`: `OK | ESCALATE_INTENT | ERROR`, `summary`: `<= 15` lines, `files_touched`, `log_tail`: `<= 40` lines, optional `escalation_reason`) and halt with `ESCALATE_INTENT` on Locked Decision conflicts or unapproved `Sensitive Set` edits.
*   **Pre-Commit Security Checks, Coordinator Commit & Clean-Tree Verification:**
    1.  Verify `HEAD === slice_start_sha` first (unauthorized local subagent commits normalize to `ERROR` and reset to `slice_start_sha`). Any zero-diff subagent completion across slices `1..N` normalizes to `ERROR`. After `<= 2` local retries: on slice `1` with `HEAD === base_sha`, delete the empty branch (`NO_CHANGES`); on slice `1` with committed `design` spec (`HEAD !== base_sha`), halt `HOLD (NO_CHANGES)` preserving the branch; on slice `k >= 2`, fire Tier 1 interactive `ESCALATE_INTENT` (confirm whether slice `k` is already satisfied to skip, revise, or defer/escalate) instead of discarding landed commits.
    2.  **Security, mode, Integrity & secret checks first (before commit or verification):**
        *   Inspect **both** tracked changes and untracked non-ignored working-tree files using a temporary `GIT_INDEX_FILE` (`## Detailed Implementation Plan` (#4), never mutating the live index).
        *   Gate undeclared `Sensitive Set` paths and symlink (`120000`)/submodule (`160000`) modes via Tier 1 interactive `ESCALATE_INTENT` first; declining resets uncommitted edits to `slice_start_sha` before halting `HOLD` (`SENSITIVE_DECLINED`).
        *   Re-verify `<git-common-dir>` Integrity Snapshot (`INTEGRITY_CHANGED` resets uncommitted edits and halts `HOLD`).
        *   Scan tracked and untracked patches plus key-file globs against unified secret patterns; on a secret hit or `ERROR`, roll back sequentially (`git reset --hard <slice_start_sha>` then `git clean -fd`) and retry up to `2` local retries before Tier 1/Tier 2 escalation.
    3.  **Coordinator commit before verification (without slice trailer):** When security checks pass, the **coordinator** stages and commits all slice edits locally **without** an `Autopilot-Slice:` trailer so the working tree is clean before running verification without prematurely marking an unverified commit as landed.
    4.  **Clean-tree verification, `DIRTY_AFTER_VERIFY` & post-verify trailer amend:** Run `verification_cmd`, compare failures against `baseline_signature` (only failures outside `baseline_signature` count when `baseline_status === "BASELINE_FAIL"`), and record 4-state Verification Freshness (`FAILED_ON_CURRENT_DIFF > STALE_PRE_EDIT > VERIFIED_ON_CURRENT_DIFF > UNVERIFIED`). Halt on `DIRTY_AFTER_VERIFY` if verification leaves non-ignored files (`HOLD`, without appending `Autopilot-Slice:`). On verification failure beyond `baseline_signature`, roll back to `slice_start_sha` (`git reset --hard <slice_start_sha>` then `git clean -fd`) and retry (`<= 2` local retries before Tier 1/Tier 2 escalation). Only once `DIRTY_AFTER_VERIFY` and regression checks pass, append `Autopilot-Slice: <k>/<N>` via local `git commit --amend --no-edit`, update `HEAD`, and increment `completed_slices` in `state.json`.
*   **Host-Subagent 3-Round Code Review (`<= 2` fix passes):** Uses host-native fresh-context read-only subagents (`Explore` on Claude Code, `research` on Antigravity; zero external clones), copying and adapting `implement`'s 3-round review clauses inline in `skills/autopilot/references/execution-and-review.md`:
    *   **Inputs & Blocker Taxonomy:** Reviewers inspect `<base_sha>..HEAD` diff, sanitized `Intent Summary`, Passive Rules, 40-line verification output tail, and open prior blockers from round 2 on. Categories: `TICKET` (`ACn` unmet), `SECURITY` (vulnerability introduced or exposed; unresolved `SECURITY` maps to `halt_reason = "SECURITY"`), `SCOPE` (unrelated change), and `BUILD` (verification failures beyond `baseline_signature`). Notation: `R<r>-B<n>` (`RESOLVED | PERSISTS`); `PASS` = no blockers and no risks, `PASS_WITH_RISKS` = no blockers with items in `## Notes`. Record `reviewed_sha = HEAD` **only** when a review round runs on `HEAD` (never immediately after a fix commit).
    *   **Outcomes:** `READY` (`PASS` or `PASS_WITH_RISKS` with zero `BUILD`), `DRAFT` (`PERSISTS` or round-3 cap reached without `SECURITY` blockers), or `HOLD` (any remaining `SECURITY` blocker with `halt_reason = "SECURITY"`, `REVIEW_FAILED` after 1 retry on tool/malformed error on the same SHA, `REVIEWER_WRITE` immediate halt with no retry, `DIRTY_AFTER_VERIFY`, `SENSITIVE_DECLINED`, `INTEGRITY_CHANGED`, or `UNSAFE_TO_PUSH`).
    *   **Fix-Pass Ownership, Zero-Diff & `BUILD` Rules:**
        *   Record `pre_fix_sha = HEAD` and dispatch a fresh local-only slice subagent scoped to remaining blockers.
        *   A zero-diff fix pass creates no empty commit, consumes 1 of 2 fix-pass slots, and sends `pre_fix_sha` to the next review round.
        *   For non-empty diffs, run the same pre-commit security, mode, Integrity Snapshot, and secret checks first (resetting uncommitted edits to `pre_fix_sha` before `HOLD` on secret hit, `SENSITIVE_DECLINED`, or `INTEGRITY_CHANGED`).
        *   Have the **coordinator** commit passing fix edits **without** an `Autopilot-Slice:` trailer, then run `verification_cmd` on the clean tree (`DIRTY_AFTER_VERIFY` halts `HOLD`; failures beyond `baseline_signature` stay committed as a `BUILD` blocker passed to the next review round).

### 7. Full-History Secret Scanning, PR Creation & Read-Only Ticket Labels

*   **Pre-Push Verification (`READY` / `DRAFT`):**
    1.  Scan **every commit patch** in `git log -p <base_sha>..HEAD` plus key filenames against the unified secret patterns. Any match aborts push (`HOLD`, `SKIPPED (UNSAFE_TO_PUSH)`).
    2.  Re-verify `<git-common-dir>` Integrity Snapshot and `HEAD == reviewed_sha`.
    3.  Re-check live `STATE_DRIFT` on Origin Ticket against recorded `initial_readiness_label` and initial ticket state (ticket remains open, retains `initial_readiness_label` if present, gained no `Excluded Active/Terminal States` or conflicting readiness labels if originally untriaged, and has no new external open `Blocked by` items beyond resolved `<decision-id>`), prompting whether to omit body-form `Closing Rule` or halt on drift.
*   **Single Manual-Merge PR:**
    *   **Push:** Run a single non-forced `git push` (`PUSH_REJECTED` -> `HOLD`).
    *   **Remote Payload (`SKIPPED (MANUAL)` on custom/missing CLI):** Write the JSON payload to a temporary file in `os.tmpdir()`, pass it via file-input CLI flags (never inline description arguments) to create the PR/MR, and delete the temporary file afterward (`## Detailed Implementation Plan` (#5)).
    *   **PR Title:** `<sanitized title, <= 72 chars> (#<id>)` on GitHub/GitLab; title-form `Closing Rule` (`<KEY>: <sanitized title>`) on `custom` / key-tracked repos; or `Autopilot <id>` when an untrusted title is not opted in (always neutralizing closing keywords and `@mentions`).
    *   **Fixed 7-Section PR Body (intentional extension adding `## Decision Log` to `implement`'s 6-section PR body):**
        1.  `Closing Rule` (`Closes #<id>`, omitted on drift skip or when title-form `Closing Rule` is used).
        2.  `## Intent Summary`.
        3.  `## Verification` (``<Verification Freshness token: VERIFIED_ON_CURRENT_DIFF | FAILED_ON_CURRENT_DIFF | UNVERIFIED> — `<verification_cmd>` ``; `STALE_PRE_EDIT` cannot reach PR creation because pre-push enforces `HEAD == reviewed_sha` after clean-tree verification).
        4.  `## Decision Log` (sanitized bullets or `- none`, auto-links neutralized in backticks).
        5.  `## Notes` (sanitized & neutralized, or `- none`).
        6.  `## Remaining Blockers` (`DRAFT` only).
        7.  Provenance footer (`<!-- kinasr-skills: autopilot | <YYYY-MM-DDTHH:MM:SSZ> | <reviewed-short-sha> -->` or `[kinasr-skills: ...]`).
*   **Read-Only Origin Ticket Labels:** Readiness labels on the Origin Ticket remain unchanged across `READY`, `DRAFT`, `HOLD`, and escalation (`go-ahead` parity), except Idea Mode `epic` re-labeling on oversized multi-PR Epic halt. `autopilot/*` PRs remain manual merge (`implement --merge` rejects them).

### 8. Tiered Escalation, Out-of-Tree State & Cross-Session `--resume`

*   **Tier 1 (Interactive In-Session `ESCALATE_INTENT`):** Present the conflict and Option A/B in chat first. If the user amends the Intent Contract or approves the boundary change, update local `<git-common-dir>/autopilot/<origin-id>/` state and continue with zero remote Decision Ticket.
*   **Tier 2 (Deferred / `DEADLOCK` Remote Escalation Transaction):**
    1.  If escalating from uncommitted edits in `execute` or `review`, reset working-tree edits (`slice_start_sha` / `pre_fix_sha`) so same-machine `--resume` starts on a clean tree. Scan `git log -p <base_sha>..HEAD` for secrets; push `autopilot/<id>-<slug>` if passing and no `SECURITY` blocker exists (`PUSH_REJECTED` sets `branch_pushed: false` and records local-only recovery in Decision Ticket), else skip push (`UNSAFE_TO_PUSH`) and keep the branch local.
    2.  When `Decision Label` is non-`none`, probe **both** `Decision Label` (`needs-decision`) and `needs-info` on the tracker before `Apply` (never create labels outside `setup-flow`), omitting any absent label with a warning (when `Decision Label` is `none`, probe/apply `needs-info` alone with no warning). Create a Decision Ticket with a `[REDACTED]`-scrubbed body containing: `Parent: <origin-ID>`, Locked Decision at stake, conflict evidence + Debate delegate input, Option A vs. Option B + recommendation, collapsible `<details>` **Intent Contract & Decision Log Snapshot** (`Goal & User-Facing Behavior`, `Intent Summary`, `Locked Decisions`, `declared_sensitive_paths`, `decision-log.md` entries, plus `direct-plan.md` / `lite-plan.md` whenever present), `autopilot --resume <origin-ID>`, provenance footer, and a trimmed 12-key fenced `Resume Pointer` JSON block (`## Detailed Implementation Plan` (#5)).
    3.  Prepend `Blocked by <decision-ID>` to the Origin Ticket body (plus native link when `native_deps=true`). On `CIRCUIT_OPEN`, halt remaining remote writes, mark them `SKIPPED (CIRCUIT_OPEN)`, and emit the Execution Receipt + `Resume Pointer`.
*   **Cross-Session `--resume <#id | branch>` Reconciliation:**
    1.  Emit Run Context Header, resolve target, and halt if working tree is dirty.
    2.  If recovering from a local `HOLD` (`decision_id: null` or `branch_pushed: false`), require the local branch checkout (aborting with guidance if run on a clone lacking unpushed commits). Otherwise fetch `origin` and check out `autopilot/<id>-<slug>`.
    3.  **Rebase & Integrity Verification:**
        *   If `origin/<default-branch>` moved past `base_sha`, warn and ask whether to rebase (updating `base_sha`, running `git rebase --abort` on conflict), continue on `base_sha`, or abort.
        *   On rebase: measure fresh `baseline_status` and `baseline_signature` at the new `base_sha` **before** verifying rebased `HEAD`; validate contiguous `Autopilot-Slice:` trailers in `<base_sha>..HEAD`; restart `review` at Round 1 **only** when `phase === "review"` (resuming preserved `design` or `execute` phase otherwise).
        *   Re-verify `<git-common-dir>` Integrity Snapshot on every `--resume` (requiring user inspection and snapshot re-capture after `INTEGRITY_CHANGED` or on fresh machines). Whenever resuming `phase === "review"` (rebase, `HEAD !== reviewed_sha`, fix-pass pause, or `halt_reason` in `UNSAFE_TO_PUSH | SECURITY | REVIEWER_WRITE | REVIEW_FAILED | INTEGRITY_CHANGED`), clear `reviewed_sha` and restart Round 1 with `2` fix passes.
    4.  **Trust & Decision Ticket Resolution:**
        *   On a fresh machine lacking local run state, discover `<decision-id>` from Origin Ticket `Blocked by` plus fallback search of open issues carrying `Decision Label` / matching `Parent: <origin-ID>`.
        *   Enforce `<untrusted_ticket_data>` framing and maintainer allowlists on the Origin Ticket, Decision Ticket (verifying `Parent:` and `Resume Pointer` match), and Decision Ticket replies, requiring explicit **resume-time user opt-in** at the confirmation gate if any is non-maintainer.
        *   If no maintainer reply exists yet on `<decision-id>`, offer Tier 1 interactive Option A/B selection in-session or `exit 0` without closing `<decision-id>`.
        *   After validating maintainer resolution, close `<decision-id>` with provenance footer (`SKIPPED (UNSUPPORTED)` / `CIRCUIT_OPEN` safe) and remove `autopilot`'s `Blocked by <decision-ID>` line/native link from the Origin Ticket (or print the manual close/unblock command when closing/updating is unsupported).
    5.  **State Reconstruction & Entry:**
        *   Reconstruct landed slices from `Autopilot-Slice:` trailers in `<base_sha>..HEAD`; in `phase === "execute"`, verify/amend (`Autopilot-Slice: <k>/<N>`) or roll back any untrailered local slice commit above the last trailer before dispatching the next slice.
        *   On a fresh machine, reconstruct Intent Contract (`Goal`, `Intent Summary`, `Locked Decisions`), `Decision Log`, `declared_sensitive_paths`, and plan (`spec_path` or Decision Ticket `<details>`) from git plus Origin/Decision Tickets, then re-discover and re-confirm `verification_cmd` and baseline status/signature at a 1-screen confirmation gate.
        *   Re-check `--resume` `STATE_DRIFT` (Origin Ticket remains open, retains `initial_readiness_label` if present, gained no `Excluded Active/Terminal States` / conflicting labels if originally untriaged, and has no new external open `Blocked by` besides `<decision-id>`, prompting to continue without `Closing Rule` or halt on drift).
        *   Resume preserved `phase` (`design | execute | review`), using `halt_reason` (`STAGE2_ESCALATE` / `STAGE2_DEADLOCK` vs. `PHASE_B_BOUNDARY`) to distinguish Stage 2 amendment from Phase B re-entry inside `phase === "design"`.

--------------------------------------------------------------------------------

## Alternatives Considered

### Alternative 1: Naming the Skill `helm`

*   **Pros:** Short, distinct command name suggesting steering an autonomous workflow.
*   **Cons:** Less descriptive in command listings alongside `implement` and `go-ahead`.
*   **Reason for Rejection:** `autopilot` names the end-to-end delivery workflow directly alongside `implement` and `go-ahead`.

### Alternative 2: Hardcoding External Planner Slash Commands or Overriding EGM's Interactive Gates

*   **Pros:** Reuses external planner prompts directly without maintaining a scoped Lite/Full design protocol inside `autopilot`.
*   **Cons:** Conflicts with `disable-model-invocation: true`, violates EGM's interactive per-step human confirmation gates, and triggers `scripts/validate-repo.mjs`'s `DENYLISTED_PLANNER_COMMANDS` check. Fails whenever EGM is absent.
*   **Reason for Rejection:** `autopilot` stays planner-agnostic, keeps the validator's planner-command ban intact, and dispatches EGM stateless reviewer subagents (or generic subagents) without overriding external interactive skills.

### Alternative 3: Auto-Invoking the Seven Existing Manual `kinasr-skills`

*   **Pros:** Reuses `triage`, `to-tickets`, `go-ahead`, `implement`, and `handoff` directly as-is without copying shared contract rules.
*   **Cons:** Breaks the plugin-wide invariant that all manual skills declare `disable-model-invocation: true` and run explicit `Propose -> Approve -> Apply` gates at each step.
*   **Reason for Rejection:** Keeping the seven manual skills `disable-model-invocation: true` and self-contained preserves explicit human control on manual runs while `autopilot` stays opt-in.

### Alternative 4: Creating Transient Remote Child Tickets During an Autonomous Single-PR Run

*   **Pros:** Mirrors `to-tickets` + `go-ahead` ticket granularity on the remote tracker.
*   **Cons:** Adds tracker noise, extra API rate-limit risk, and orphan open issues when one autonomous run is delivering the entire feature in a single PR.
*   **Reason for Rejection:** A single-PR feature needs only one Origin Ticket (with an internal slice checklist) and creates extra remote issues only for Tier 2 Decision Tickets or when halting an oversized multi-PR Epic.

### Alternative 5: Committing Personal Delegate CLI Lists and Model Strings into `.agents/work-tracking.md`

*   **Pros:** Centralizes all `autopilot` settings inside one repository-tracked Markdown file.
*   **Cons:** Couples shared repository configuration to one developer's local CLI installs, auth state, and fast-aging model names.
*   **Reason for Rejection:** `.agents/work-tracking.md` holds only repo-shared policy (`Decision Label`, `Max Debate Rounds`), while personal delegate preferences stay out of git.

### Alternative 6: Adding `~/.agents/autopilot.md` for Personal Delegate and Model Lists

*   **Pros:** Gives `autopilot` its own ordered Markdown preference file without relying on `delegate-setup` conventions.
*   **Cons:** Duplicates `delegate-setup`'s `delegate-fleet.v1` config schema, leaks `~/.agents/` into `claude-only` installations, and forces users to manage three configuration surfaces.
*   **Reason for Rejection:** `delegate-setup`'s global-first `debate` and optional `debate-2` lanes plus `agents` fleets serve as the single external-delegate registry, with user-approved host-subagent fallback when `delegate-setup` is absent.

### Alternative 7: Running `--read-only` Debate Agents Directly in the Active Working Tree or `git worktree`

*   **Pros:** Skips creating a temporary local clone during Stage 2 Debate.
*   **Cons:** `agy-delegate --read-only` leaves Edit active (`--dangerously-skip-permissions`), `claude-delegate` relies on a post-run git tripwire, and a linked `git worktree` still shares `<git-common-dir>` (`.git/hooks`, `.git/config`, and trust metadata) with the main checkout.
*   **Reason for Rejection:** Dispatching Stage 2 Debate inside an isolated `os.tmpdir()` `git clone --local` (with `remote remove origin`, plus `.autopilot-lite-plan.md` committed on detached `HEAD` for `lite` runs) isolates `.git/hooks`, `.git/config`, `refs`, and `HEAD` from the live repository (object hardlinks remain read-only).

### Alternative 8: Dropping Stage 2 Cross-Model Debate in v1

*   **Pros:** Eliminates `delegate-setup` integration, temporary clones, and external relay latency in v1.
*   **Cons:** Reduces design review to single-model host subagents, sacrificing cross-model critique that catches shared-model blind spots.
*   **Reason for Rejection:** Cross-model design debate is a v1 goal; retained alongside `<= 3` Stage 1 lenses and conditional Stage 2 on `lite` plus `--timeout` / turn / budget caps.

### Alternative 9: Freezing `Schema: 1` with Zero Optional Keys and Dropping Decision Tickets

*   **Pros:** Leaves `setup-flow` untouched and avoids `Decision Label` and `Max Debate Rounds`.
*   **Cons:** Forces hardcoded round limits and mixes escalation questions into Origin Ticket comment threads instead of giving blockers a trackable `Parent:` / `Blocked by` lifecycle.
*   **Reason for Rejection:** Optional `Decision Label` (kept outside `Workflow States` and paired with `needs-info`) and `Max Debate Rounds` preserve backward compatibility with existing `Schema: 1` files while preventing `triage` misclassifications.

### Alternative 10: Parallel Multi-Worktree Wave Execution Inside `autopilot`

*   **Pros:** Enables concurrent slice execution when slices touch disjoint files.
*   **Cons:** Reintroduces `go-ahead`'s wave integration gates, merge conflicts, and mid-wave partial-escalation complexity for a feature already bounded to `<= 5` slices in one PR.
*   **Reason for Rejection:** Sequential single-branch execution keeps `autopilot` linear, leaving parallel multi-ticket waves to `go-ahead`.

### Alternative 11: Implementing All Slices Directly in the Main Orchestrator Session

*   **Pros:** Writing all slices directly in the main orchestrator session avoids worker dispatch overhead.
*   **Cons:** Accumulates 3–5 slices of raw file reads, test logs, and tool churn inside the orchestrator's context window before final code review.
*   **Reason for Rejection:** Dispatching fresh-context slice subagents limits orchestrator context growth across multi-slice features while coordinator commits record one commit per slice.

### Alternative 12: Storing Transient Run State in Repo Files (`.git/info/exclude`) or `os.tmpdir()` Only

*   **Pros:** Avoids managing a dedicated directory under `<git-common-dir>/autopilot/`.
*   **Cons:** Working-tree files risk polluting `git status` or commits, while `os.tmpdir()` files can be purged across reboots or subsequent sessions.
*   **Reason for Rejection:** Storing local run state at `<git-common-dir>/autopilot/<origin-id>/` keeps the working tree clear of untracked files while persisting across sessions, with git commits + Decision Ticket snapshots handling cross-machine `--resume`.

### Alternative 13: Using External `delegate-setup` Clones for Section 6 Implementation Code Review

*   **Pros:** Applies cross-model review to every code-review round as well as design.
*   **Cons:** Creates up to 6 extra temporary clones per run and duplicates `implement`'s established 3-round host-subagent review loop.
*   **Reason for Rejection:** Confining `delegate-skills` + `git clone --local` to Stage 2 Design Debate and running Section 6 Code Review on host-native fresh-context read-only subagents avoids up to 6 extra temporary clone setups and external relay invocations per run and matches `implement` parity.

### Alternative 14: Stacked Multi-PR Delivery in v1

*   **Pros:** Allows larger features to ship as multiple smaller PRs in one autonomous run.
*   **Cons:** Review comments or rejections on PR 1 invalidate downstream branches (PR 2+) and multiply rebase complexity.
*   **Reason for Rejection:** v1 caps each `autopilot` run at one bounded PR (`<= 5` slices) and halts oversized Epics after reviewed design for `to-tickets`.

### Alternative 15: Silent Fallback to Host Subagents or Silent Boundary Expansion

*   **Pros:** Avoids prompting when external CLIs fail or when scope grows beyond `Phase A Gate` bounds.
*   **Cons:** Hides cross-model degradation or mutates sensitive boundaries without `Phase A Gate` / `ESCALATE_INTENT` approval.
*   **Reason for Rejection:** Host-subagent fallback requires user confirmation, and mid-run `lite -> design` Origin Ticket label mutation is excluded in v1 (scope expansion resolves via Tier 1 `ESCALATE_INTENT` or halts).

### Alternative 16: Transitioning Origin Ticket Labels to `in-review` on Ready PR Creation

*   **Pros:** Matches `implement`'s ticket transition when opening a ready PR.
*   **Cons:** Mutates tracker labels mid-lifecycle and introduces label-permission failures and `STATE_DRIFT` edge cases across `direct`/`lite`/`design`.
*   **Reason for Rejection:** Leaving Origin Ticket readiness labels unchanged (`go-ahead` parity) relies on `Passive WIP Signal: open linked PRs` and `Closing Rule` on manual merge.

### Alternative 17: Auto-Merging the Final PR

*   **Pros:** Delivers automated merge to the default branch.
*   **Cons:** Removes final human diff review and bypasses `kinasr-skills`'s manual-merge boundary.
*   **Reason for Rejection:** `autopilot` opens a manual-merge PR and never auto-merges.

--------------------------------------------------------------------------------

## Risks & Mitigations

*   **Prompt-only subagent containment:** Host slice subagents and read-only review subagents may lack OS filesystem or network sandboxes on some platforms (`go-ahead.md` parity).
    *   *Mitigation:* Require clean baseline checks, `<git-common-dir>` Integrity Snapshots, pre-commit temp-index inspection against `Sensitive Set` and symlink/submodule modes, and `REVIEWER_WRITE` checks after every subagent run, aborting with `HOLD` on unexpected mutations.
*   **Build-manifest and lockfile execution risk (`implement.md` parity):** `package.json`, `Makefile`, `Cargo.toml`, `pyproject.toml`, `go.mod`, and lockfiles are omitted from `Sensitive Set` and invoked or read by `verification_cmd` across slices.
    *   *Mitigation:* Accept this residual dependency/build-script risk without adding per-manifest escalation friction; keep unexpected manifest diffs visible in host-subagent code review, verify clean working trees via `DIRTY_AFTER_VERIFY`, and keep PR merging manual.
*   **Host sandbox blocks on `os.tmpdir()` and macOS Keychain:** Workspace-confined sandboxes block writing temporary clones to `os.tmpdir()`, and macOS Keychain blocks cause `claude auth status` to falsely report `loggedIn: false` (`claude-delegate`).
    *   *Mitigation:* Surface macOS Keychain sandbox escalation instructions during preflight auth checks; fail fast on `os.tmpdir()` permission errors during Stage 2 and prompt before falling back to host-native subagents.
*   **Copied cross-skill contract drift:** Zero-symlink packaging requires copying shared contracts (`<untrusted_ticket_data>`, `Sensitive Set`, `handoff` `[REDACTED]` categories, `CIRCUIT_OPEN`) into `skills/autopilot/`, while `scripts/validate-repo.mjs` checks marker presence rather than full block hashes.
    *   *Mitigation:* Document source sections in `## Detailed Implementation Plan` for lockstep maintenance and defer automated block-hash checking to `## Future Improvements`.
*   **LLM and regex fallibility:** Debate delegates or review subagents can misclassify `REVISE_AUTO` vs. `ESCALATE_INTENT` or emit false `PERSISTS` findings; secret pattern scans can miss custom token formats or flag test fixtures.
    *   *Mitigation:* Enforce strict verdict skeletons with 1 retry, cap rounds (`Max Debate Rounds` = 2, code review = 3), unify commit/push blocking and outbound `[REDACTED]` scrubbing around `handoff` §4 item 2's five categories plus key-file globs, isolate slices at `slice_start_sha`, and hold pushes on any security blocker or secret match.
*   **Relay cost and fan-out exposure:** Per-invocation `--max-budget-usd` (`$5`) and `--max-turns` (`20`) flags exist only on `claude-delegate`; `agy`, `opencode`, and `codex` relays accept `--timeout` only, and a worst-case full run can reach ~40+ total subagent/CLI invocations across Stage 1, Stage 2 rounds/retries/failover, `<= 5` slices (`<= 2` retries each), and `<= 3` code-review rounds.
    *   *Mitigation:* Restrict v1 Stage 2 relays to 4 verified implementers, cap Debate failover to `debate` + optional `debate-2`, disclose `--timeout`-only limits at Phase A Gate, and prompt before metered failover.
*   **Native Windows sandbox variance:** `claude-delegate` lacks Claude's shell sandbox on native Windows.
    *   *Mitigation:* Disclose platform/relay sandbox boundaries at Phase A Gate and verify `<tmp-clone>` and primary workspace integrity after every run.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security & Privacy:**
    *   All tracker titles, bodies, labels, and comments stay wrapped in `<untrusted_ticket_data>...</untrusted_ticket_data>` inside the coordinator; maintainer allowlists govern issue titles, bodies, and comments (including `--resume` Origin Tickets, Decision Tickets, and replies, with explicit resume-time user opt-in for non-maintainer items).
    *   `delegate-setup` resolution runs against a non-git temp directory (`--agent` omitted when resolving shared defaults) and dispatches verified Stage 2 relays (`claude`, `agy`, `opencode`, `codex`) without `--lane`, rejecting write-capable dials (`## Detailed Implementation Plan` (#2)).
    *   Post-run Stage 2 isolation checks relay telemetry (`readOnlyViolation` and `touchedFiles` per verified relay), unchanged `<tmp-clone>` `HEAD` SHA and clean clone tree, and unchanged primary tree + `<git-common-dir>` Integrity Snapshot (`## Detailed Implementation Plan` (#3)).
    *   Section 5, Section 6, and Section 7–8 secret scans block commits/pushes (`UNSAFE_TO_PUSH`) and scrub outbound prose to `[REDACTED]` using the unified `handoff` §4 item 2 categories plus key-file globs.
*   **Latency, Interaction & Token Economics:**
    *   User intake is capped at `<= 15` questions across 1–2 rounds before Phase A Gate.
    *   Stage 1 runs `<= 3` lenses on `lite` and `7` lenses in `2–3` parallel waves on `design`; conditional Stage 2 on `lite` and `Max Debate Rounds` (`2`) bound Debate rounds without extra Stage 1 re-runs after `REVISE_AUTO` (up to `2` external lanes `debate` and optional `debate-2`, prompting before metered failover).
    *   Execution caps: `<= 5` sequential slices (`<= 2` local retries per slice), `<= 3` host-subagent code review rounds (`<= 2` fix passes), `--timeout 20m` across relays, and `--max-turns 20 --max-budget-usd 5` on `claude-delegate` only.
*   **Rollout, Compatibility & Rollback:**
    *   `Schema: 1` remains backward-compatible (`Decision Label` including `none` and `Max Debate Rounds` are optional with defaults); `delegate-setup` is optional for standalone single-skill installs; omitting `~/.agents/autopilot.md` keeps `claude-only` layouts free of `.agents/` files.
    *   Failed slices roll back sequentially (`git reset --hard <slice_start_sha>` then `git clean -fd`); remote failures halt (`CIRCUIT_OPEN`, `STATE_DRIFT`) with an `Execution Receipt` and fenced `Resume Pointer` JSON. `autopilot/*` PRs stay manual merge.

--------------------------------------------------------------------------------

## Additional Resources

*   [`kinasr-skills.md`](./kinasr-skills.md) — Toolkit scope boundary, `v0.1.0` architecture, and post-`v0.1.0` / post-`v0.4.0` updates.
*   [`go-ahead.md`](./go-ahead.md) — Shared safety contract, `<git-common-dir>` Integrity Snapshot, `STATE_DRIFT`, `CIRCUIT_OPEN`, read-only label policy, and git-grounded `--resume` schema.
*   [`implement.md`](./implement.md) — Single-ticket execution design, `Sensitive Set`, baseline failure signatures, 4-state Verification Freshness, 3-round code review loop, and PR body neutralization rules.
*   [`skills/implement/references/intake-and-gate.md`](../../skills/implement/references/intake-and-gate.md) — Design-time source (copied inline) for ticket eligibility halts, POSIX `LC_ALL=C` slug pipeline (adapted with a cross-OS Node.js fallback on native Windows), and `Pre-Implementation Check` write ordering.
*   [`skills/implement/references/review-loop.md`](../../skills/implement/references/review-loop.md) — Design-time source (copied inline) for independent reviewer clauses (`§§2–5`), raw diff mode flags, `REVIEWER_WRITE` checks, and `READY` / `DRAFT` / `HOLD` stop rules.
*   [`skills/implement/references/push-and-merge.md`](../../skills/implement/references/push-and-merge.md) — Design-time source (copied inline) for pre-push `STATE_DRIFT` checks, `gh api` / `glab api` PR creation payloads, and Execution Receipt format.
*   [`skills/handoff/SKILL.md`](../../skills/handoff/SKILL.md) — Secret-scrubbing `[REDACTED]` categories (§4 item 2).
*   [`skills/setup-flow/SKILL.md`](../../skills/setup-flow/SKILL.md) and [`skills/setup-flow/references/templates.md`](../../skills/setup-flow/references/templates.md) — `Schema: 1` collection flow, config template, idempotent merge rules, and workflow label initialization.
*   [`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs) and [`scripts/validate-repo.test.mjs`](../../scripts/validate-repo.test.mjs) — Automated repository skill parity, validator regexes, and unit tests.
*   [GitHub Issue #28](https://github.com/Kinasr/skills/issues/28) — Original feature proposal and author design decisions.
*   External [`delegate-skills`](https://github.com/amElnagdy/delegate-skills) — `delegate-setup/SKILL.md`, `delegate-setup/references/schema.md`, `claude-delegate/SKILL.md`, `agy-delegate/SKILL.md`, `opencode-delegate/SKILL.md`, `codex-delegate/SKILL.md`.

--------------------------------------------------------------------------------

## Future Improvements

*   **Cross-Skill Contract Parity Hashing:** Adding automated canonical block-hash checks in `scripts/validate-repo.mjs` across shared safety blocks (`Sensitive Set`, maintainer allowlists, `<git-common-dir>` Integrity Snapshot, `[REDACTED]` categories) in all 8 skill directories.
*   **Expanded Stage 2 `delegate-skills` Implementer Coverage:** Supporting additional `delegate-setup` implementers beyond `claude`, `agy`, `opencode`, and `codex` (covering `provider` and `--thinking` dial mapping) once each relay documents `--read-only` isolation telemetry (`readOnlyViolation` or `touchedFiles`).
*   **Multi-PR Stacked Delivery:** Supporting ordered stacked PRs once single-PR `autopilot` runtime smoke checks pass.
*   **Local Markdown Task Tracking:** Supporting trackerless local Markdown issue stores once [#1](https://github.com/Kinasr/skills/issues/1) is implemented.
*   **Expanded Harness Packaging:** Verifying and packaging `autopilot` across Codex, Cursor, and generic standalone skill installers under [#2](https://github.com/Kinasr/skills/issues/2).

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Line numbers below refer to `HEAD` at `e973c0f` and are hints only. Locate each edit by the section heading or quoted text next to it; if the two disagree, the quoted text wins.

All files under `skills/autopilot/` must contain zero commands from `DENYLISTED_PLANNER_COMMANDS`, zero matches on `FORBIDDEN_PATH_REGEX` (prefix all `delegate-skills` script calls with `<delegate-setup-dir>/scripts/` or `<delegate-skill-dir>/scripts/`, and write `"parent-directory traversal"` in prose rather than literal dot-dot-slash), and zero matches on `PRESCRIPTIVE_CODING_REGEX` (never prescribe TDD, failing-first tests, commit styles, or PR body templates beyond `autopilot`'s fixed sections).

### Target Files to Create/Modify (3 Incremental Phases)

#### Phase 1: Core `skills/autopilot/` Skill Package (5 Files)

*Checkpoint after Phase 1:* `node scripts/validate-repo.mjs --skill-dir skills/autopilot` must exit `0`.

##### 1. `skills/autopilot/SKILL.md` (Create)

*   **Type / Scope:** Skill Entrypoint & Router (Markdown, 65–85 lines)
*   **Proposed Changes:**
    *   Declare YAML frontmatter: `name: autopilot`, `description`, `license: MIT`, `disable-model-invocation: true`.
    *   State hard boundaries as parallel invariants: one-PR / `<= 5`-slice scope with zero transient state files in the working tree or PR branch, manual-merge-only PRs, no auto-invocation of sibling skills, zero hardcoded planner commands, and Zero-Code-Read Subagent Probe halt on hosts without subagent support.
    *   Include the Skill Selection Matrix (`implement` vs. `go-ahead` vs. `autopilot`).
    *   Define Section 1 (Run Context Header & Preflight):
        *   Config resolution precedence across `.agents/work-tracking.md`, `.claude/work-tracking.md` (`CONFIG_CONFLICT`), and `inferred (origin)` (extracts platform, `<owner>/<repo>` or `<project>`, and `Schema: 1` defaults from `origin` + authenticated `gh`/`glab` CLI).
        *   Zero-write halts for `Config: none`, `<no-git>`, missing `origin`, `<unborn-HEAD>`, detached `HEAD`, `REPO_MISMATCH`, unauthenticated tracker CLI/MCP, dirty working tree (including `--resume`), and Zero-Code-Read Subagent Probe.
        *   Passive Rules precedence, pinned `base_sha` (retained without overwrite on `--resume`), and repo-shared `Schema: 1` keys.
    *   Define Section 2 (Safety Contract copied inline): `<untrusted_ticket_data>`, maintainer role allowlists on title/body/comments, `Sensitive Set`, `STATE_DRIFT`, `CIRCUIT_OPEN`, and provenance footer.
    *   Define Section 3 (Phase Router & Validator Markers):
        *   Route to the four `./references/*.md` files.
        *   Include exact required marker substrings across all five `scripts/validate-repo.mjs` parity sets (`REQUIRED_SKILLS` / `CONFIG_RESOLUTION_SKILLS`: `.agents/work-tracking.md`, `.claude/work-tracking.md`, `CONFIG_CONFLICT`; `UNTRUSTED_DATA_SKILLS`: `<untrusted_ticket_data>`; `STATE_DRIFT_SKILLS`: `STATE_DRIFT`; `CIRCUIT_OPEN_SKILLS`: `CIRCUIT_OPEN`; `PROVENANCE_FOOTER_SKILLS`: `provenance footer`, `<!-- kinasr-skills:`, or `[kinasr-skills:`).

##### 2. `skills/autopilot/references/intake-and-envelope.md` (Create)

*   **Type / Scope:** Skill Sub-Protocol (Markdown)
*   **Proposed Changes:**
    *   **Repo Config & `delegate-setup` Resolution:**
        *   Parse optional `Schema: 1` keys (`Decision Label`, default `needs-decision` outside `Workflow States` or `none` to disable probing/tagging; `Max Debate Rounds`, default `2`).
        *   Locate user/global `delegate-setup`; if absent or all lanes filter out, record absence without failing preflight and prompt for host-subagent fallback at Phase A Gate.
        *   Run `node "<delegate-setup-dir>/scripts/config.mjs" load --cwd "<non-git-tmp-dir>"` (empty directory in `os.tmpdir()`) **without `--agent`** so repo `.delegate/config.json` never masks global/`agents` lanes (never pass `--agent __shared__`, which fails with exit `2`; pass `DELEGATE_ORCHESTRATOR` via host env: POSIX `VAR=...`, PowerShell `$env:VAR=...`, `cmd.exe` `set VAR=...`).
        *   On exit `2` (invalid global config or unknown fleet), surface error and ask whether to fix config or fall back to host subagents.
        *   When `DELEGATE_ORCHESTRATOR` is unset and `agentFleets` is non-empty, list discovered fleet names plus shared defaults inside Phase A Gate, then query `config.mjs load --cwd "<non-git-tmp-dir>" --agent <selected>` once after user seat choice.
        *   Collect at most 2 ordered lanes (`debate` and optional `debate-2`):
            *   Restrict verified v1 implementers to `claude`, `agy`, `opencode`, and `codex` (warn and skip other configured implementers).
            *   Reject lanes setting `force: true`, `sandbox` outside absent/`"read-only"`, or `permissionMode` outside absent/`"plan" | "normal" | "default"`.
            *   Resolve `<delegate-skill-dir>` from `~/.agents/skills/<implementer>-delegate` or `~/.claude/skills/<implementer>-delegate` without implicit shared-lane seat-skipping.
            *   Surface Phase A disclosures (clone isolation, `agy` Edit active, `claude` hooks, native Windows `claude-delegate` sandbox absence, `claude`-only `--max-turns`/`--max-budget-usd` vs. `--timeout`-only relays, macOS Keychain caveat).
    *   **Entry, Eligibility & Routing:**
        *   Parse arguments in precedence order (`--resume`, then `--ticket` matching `^#?\d+$` / `^[A-Z][A-Z0-9]+-\d+$` / configured `ID Pattern` or same-repo URL, then `--idea`).
        *   Apply Ticket Mode halts in order (`EXCLUDED_STATE`, `DECISION_TICKET` redirecting to `autopilot --resume <id>`, `EXISTING_WORK`, `EPIC`, `STATE_CONFLICT`, `BLOCKED`, `PRE_IMPLEMENTATION_CHECK` copying and adapting `intake-and-gate.md` §2 item 9 inline).
        *   Run non-maintainer opt-in check, validate existing `ready:design` specs (repo-relative regular committed file, no parent-directory traversal, no symlink; check `## Planned Touched Files`, `## Verification Command`, `## Ordered Slices`, or offer normalization / `to-tickets`), run adaptive intake (`<= 15` questions) deriving `Intent Summary` (`Objective`, `AC1..ACn`, `Constraints`), and apply `Auto-Route` (`direct` | `lite` | `design`).
    *   **Gate, Ticket, Baseline, Branch & Out-of-Tree State:**
        *   Present Phase A Gate (`Intent Contract & Opt-Ins`, `Route & Debate Delegates`, `Run Envelope & Bounds` including `verification_cmd` discovery and `declared_sensitive_paths`, `approve | edit | cancel`).
        *   On Idea Mode approval, create Origin Ticket `#<id>` **first** (type, readiness label, `## Intent Summary`, and provenance footer; warn/omit absent labels; halt on failure before baseline/branch writes).
        *   Run approved `Pre-Implementation Check` write/command items (after Idea Mode Origin Ticket creation, or before baseline/branching in Ticket Mode).
        *   Run initial baseline verification on `base_sha` **before** creating `autopilot/<id>-<slug>` (`BASELINE_PASS`, `BASELINE_FAIL` signature prompt, or `UNVERIFIED`; `DIRTY_AFTER_VERIFY` halts with zero orphan branch).
        *   Compute branch slug (`<= 40` chars, fallback `ticket`) via POSIX `LC_ALL=C tr 'A-Z' 'a-z' < <title-file> | LC_ALL=C sed -e 's/[^a-z0-9]/-/g' -e 's/--*/-/g' | cut -c1-40 | sed -e 's/^-*//' -e 's/-*$//'` (Node.js regex fallback on native Windows), switch to `autopilot/<id>-<slug>`, and capture standard `<git-common-dir>` Integrity Snapshot (`git config --local --list` + non-`.sample` hooks).
        *   Initialize `<git-common-dir>/autopilot/<origin-id>/` (`intent-contract.md`, `decision-log.md`, and `state.json`):

            ```json
            {
              "schema": 1,
              "run_id": "<origin-id>-<YYYYMMDDTHHMMSSZ>",
              "origin_id": "<id>",
              "decision_id": "<decision-ticket-id | null>",
              "mode": "idea | ticket",
              "route": "direct | lite | design",
              "phase": "design | execute | review",
              "status": "active | halted | complete",
              "halt_reason": "STAGE2_ESCALATE | STAGE2_DEADLOCK | PHASE_B_BOUNDARY | NO_CHANGES | SENSITIVE_DECLINED | INTEGRITY_CHANGED | UNSAFE_TO_PUSH | DIRTY_AFTER_VERIFY | SECURITY | REVIEWER_WRITE | REVIEW_FAILED | PUSH_REJECTED | null",
              "initial_readiness_label": "<string | null>",
              "branch": "autopilot/<id>-<slug>",
              "base_sha": "<40-char-sha>",
              "default_branch": "<default-branch>",
              "spec_path": "<Specs Path>/<slug>.md | null",
              "total_slices": 0,
              "completed_slices": 0,
              "slice_start_sha": "<40-char-sha | null>",
              "reviewed_sha": "<40-char-sha | null>",
              "verification_cmd": "<string | UNVERIFIED>",
              "baseline_status": "BASELINE_PASS | BASELINE_FAIL | UNVERIFIED",
              "baseline_signature": ["<string>"],
              "declared_sensitive_paths": ["<string>"],
              "branch_pushed": false
            }
            ```

##### 3. `skills/autopilot/references/design-and-debate.md` (Create)

*   **Type / Scope:** Skill Sub-Protocol (Markdown)
*   **Proposed Changes:**
    *   **Design Authoring & Stage 1 Goldfish:**
        *   Write out-of-tree `direct-plan.md` / `lite-plan.md` under `<git-common-dir>/autopilot/<origin-id>/` (`## Objective`, `## Planned Touched Files`, `## Verification Command`, `## Ordered Slices`), or commit secret-scanned `<Specs Path>/<slug>.md` (redact/re-author up to 1 retry on secret hit, else `HOLD (UNSAFE_TO_PUSH)`; numeric suffix on collision; recorded in `state.json.spec_path`).
        *   Define all 7 Goldfish lenses in one sentence each; on `lite`, dispatch `<= 3` lenses (`egm-design`, `egm-codebase-details`, `egm-implementation-readiness`); on `design`, dispatch all 7 in `2–3` waves (sequential fallback if needed), excluding `<untrusted_ticket_data>`.
        *   Enforce structured Stage 1 findings, 1 retry / degraded-lens note, post-Stage-1 clean-tree/`HEAD`/Integrity check (`REVIEWER_WRITE` -> `HOLD`), and conditional Stage 2 trigger on `lite`.
    *   **Stage 2 Debate & Phase B Check:**
        *   Provision `<tmp-clone>` (`git clone --local`, detach `HEAD`, `git -C "<tmp-clone>" remote remove origin`) and separate `<tmp-out>` in `os.tmpdir()`; fail fast and prompt before host-subagent fallback if `os.tmpdir()` is blocked; on `lite`, commit `.autopilot-lite-plan.md` onto `<tmp-clone>`'s detached `HEAD`; record pre-run `<tmp-clone>` `HEAD` SHA.
        *   Dispatch `node "<delegate-skill-dir>/scripts/relay.mjs" --brief "<brief-file>" --cd "<tmp-clone>" --out-dir "<tmp-out>" --read-only` **without `--lane`** for verified relays (`claude`, `agy`, `opencode`, `codex`), forwarding resolved lane dials (`--model`, `--effort`/`--variant`, `--timeout <lane.timeout || 20m>`, plus `--max-turns 20 --max-budget-usd 5` for `claude-delegate` only) and logging the lane name in coordinator telemetry (fresh session per clone).
        *   Build `--brief` (Intent Contract, `AGENTS.md` rules for `claude-delegate`, Stage 1 findings, on-disk `state.json.spec_path` or `.autopilot-lite-plan.md`; zero raw `<untrusted_ticket_data>`) with strict Debate verdict formats (`## Debate Verdict`, `## Findings`, `## Escalation Options`) and malformed checks.
        *   Parse `<tmp-out>/result.json` (`finalMessage` for verdict text; missing/malformed -> exit `2`):
            *   Require `readOnlyViolation === false` on `claude`/`agy`, and `(readOnlyViolation === undefined || readOnlyViolation === null) && Array.isArray(touchedFiles) && touchedFiles.length === 0` on `opencode`/`codex`.
            *   Verify unchanged `<tmp-clone>` `HEAD` + clean clone tree and primary `<git-common-dir>` + tree integrity; preserve `<tmp-out>` on error; delete `<tmp-clone>` unconditionally.
        *   Run `Max Debate Rounds` (`2`) loop: coordinator applies `REVISE_AUTO` edits (without extra Stage 1 checks), converts final-round `REVISE_AUTO` within bounds to Phase B entry, routes unresolved blockers to Tier 1 `ESCALATE_INTENT` before `STAGE2_DEADLOCK` (or `STAGE2_ESCALATE` on deferral), and fails over from `debate` to optional `debate-2` on crashes, isolation errors, or two consecutive malformed verdicts.
        *   Run Phase B check:
            *   On `> 5` slices: halt before coding, keep `design` spec on `autopilot/<id>-<slug>`, relabel Idea Mode Origin Ticket `epic`, instruct pushing/merging spec PR to `<default-branch>` before running `to-tickets` targeting `spec_path` and before deleting `autopilot/<id>-<slug>` (offer spec commit or inline `to-tickets` on `lite`/`direct`).
            *   On undeclared `Sensitive Set` / verify change: Tier 1 `ESCALATE_INTENT` (Tier 2 sets `halt_reason = "PHASE_B_BOUNDARY"`), re-running baseline on `base_sha` if `verification_cmd` updates.

##### 4. `skills/autopilot/references/execution-and-review.md` (Create)

*   **Type / Scope:** Skill Sub-Protocol (Markdown)
*   **Proposed Changes:**
    *   **Sequential Slice Loop (`<= 5` slices):**
        *   Record `slice_start_sha` and dispatch fresh local-only slice subagent (`OK | ESCALATE_INTENT | ERROR`, `<= 15`-line summary, `files_touched`, `<= 40`-line `log_tail`, passing prior `log_tail` on retry).
        *   Verify `HEAD === slice_start_sha` before diffing (reset unauthorized commits as `ERROR`); normalize zero-diff `OK` on `1..N` to `ERROR` (`NO_CHANGES` deleting empty branch only when `HEAD === base_sha`, else `HOLD (NO_CHANGES)` preserving `design` branch; Tier 1 `ESCALATE_INTENT` on slice `k >= 2` after `<= 2` retries).
        *   **Pre-commit temp-index inspection:** Copy `.git/index` to `<tmp-index>` in `os.tmpdir()`, run `git add -A` and `git diff --cached --raw --no-abbrev -z --no-renames HEAD` + patch secret scan against `<tmp-index>` (POSIX `GIT_INDEX_FILE=<tmp-index>`, PowerShell `$env:GIT_INDEX_FILE=...`, `cmd.exe` `set`; never pass `--name-status`, which drops `120000`/`160000` modes), then delete `<tmp-index>`.
        *   **Security & secret checks first:** Enforce `Sensitive Set` and `120000`/`160000` mode gates (Tier 1 prompt first; declining resets edits before `HOLD` with `SENSITIVE_DECLINED`), `<git-common-dir>` Integrity Snapshot (`INTEGRITY_CHANGED` resets and halts `HOLD`), and unified secret pattern + key-glob scan (secret hit resets sequentially `git reset --hard <slice_start_sha>` then `git clean -fd` for `<= 2` local retries).
        *   **Commit Before Verify (without slice trailer):** Coordinator commits passing slice edits locally **without** `Autopilot-Slice:` so verification runs on a clean tree without marking an unverified commit as landed.
        *   **Verify & Amend Slice Trailer:** Run `verification_cmd`, compare failures against `baseline_signature` (only new failures count when `baseline_status === "BASELINE_FAIL"`), record Verification Freshness, halt on `DIRTY_AFTER_VERIFY` without amending the trailer, and roll back sequentially to `slice_start_sha` (`<= 2` retries) on failures beyond `baseline_signature`. Only after passing both, run `git commit --amend --no-edit` appending `Autopilot-Slice: <k>/<N>`, record new `HEAD`, and increment `completed_slices`.
    *   **Host-Native 3-Round Code Review (`<= 2` fix passes):**
        *   Copy and adapt `implement`'s 3-round review clauses inline (`skills/implement/references/review-loop.md` `§§2–5` is design-time source only; zero runtime cross-skill references); dispatch fresh host-native read-only subagents (`Explore` / `research`) with `<base_sha>..HEAD` diff, `Intent Summary`, Passive Rules, and 40-line verification tail; update `reviewed_sha = HEAD` **only** when a review round inspects `HEAD`.
        *   Enforce `PASS`/`PASS_WITH_RISKS`, `R<r>-B<n>` (`TICKET`/`SECURITY`/`SCOPE`, `RESOLVED`/`PERSISTS`), `BUILD`, `REVIEWER_WRITE` (`HOLD`, no retry), `REVIEW_FAILED`, and `READY` / `DRAFT` / `HOLD` outcomes (mapping unresolved `SECURITY` blockers to `halt_reason = "SECURITY"`).
        *   **Fix passes (`<= 2`, `pre_fix_sha = HEAD`):**
            *   Zero-diff fix passes create no empty commit, consume 1 slot, and re-review `pre_fix_sha`.
            *   Non-empty diffs run the same temp-index security/mode/Integrity/secret checks first (resetting on secret hit/`SENSITIVE_DECLINED`/`INTEGRITY_CHANGED` before `HOLD`), coordinator commits **without** `Autopilot-Slice:`, and runs clean-tree verification (keeping verification failures beyond baseline committed as `BUILD` blockers for the next round; `DIRTY_AFTER_VERIFY` -> `HOLD`).

##### 5. `skills/autopilot/references/escalation-and-pr.md` (Create)

*   **Type / Scope:** Skill Sub-Protocol (Markdown)
*   **Proposed Changes:**
    *   **Pre-Push Verification & Single PR:**
        *   Scan `git log -p <base_sha>..HEAD` + key globs against unified secret patterns (`UNSAFE_TO_PUSH` -> `HOLD`).
        *   Verify Integrity Snapshot, `HEAD == reviewed_sha`, and live `STATE_DRIFT` (against `initial_readiness_label` and initial ticket state, catching newly added excluded/conflicting labels on untriaged tickets).
        *   Execute single non-forced `git push` (`PUSH_REJECTED` -> `HOLD`).
        *   Copy and adapt PR creation inline (`push-and-merge.md` §2 is design-time source only):
            *   Format PR title (`<sanitized title, <= 72 chars> (#<id>)` on GitHub/GitLab, prefixing `Draft: ` for GitLab `DRAFT` MRs; `<KEY>: <title>` title-form `Closing Rule` on `custom`; `Autopilot <id>` untrusted fallback).
            *   Write JSON payload to `os.tmpdir()`, invoke `gh api repos/<owner>/<repo>/pulls` (or `-R`) / `glab api --method POST projects/<project>/merge_requests --input`, and delete temp file afterward (`SKIPPED (MANUAL)` fallback).
            *   Populate the 7-section PR body (`## Verification` using Verification Freshness token noting `STALE_PRE_EDIT` cannot occur at PR creation, `- none` for empty `## Decision Log`/`## Notes`), leaving Origin Ticket readiness labels unchanged.
    *   **Tier 1 / Tier 2 Escalation:**
        *   Run Tier 1 interactive in-session amendment before Tier 2 remote escalation; on Tier 2 exit from `execute`/`review`, reset uncommitted slice/fix edits to `slice_start_sha`/`pre_fix_sha`; record `branch_pushed: false` if Tier 2 `git push` hits `PUSH_REJECTED`.
        *   When `Decision Label` is non-`none`, probe **both** `Decision Label` and `needs-info` (omitting missing labels with a warning); when `Decision Label` is `none`, probe/apply `needs-info` alone without warning.
        *   Create Decision Ticket with `[REDACTED]` `<details>` **Intent Contract & Decision Log Snapshot** (`Goal & User-Facing Behavior`, `Intent Summary`, `Locked Decisions`, `declared_sensitive_paths`, `decision-log.md`, plus `direct-plan.md`/`lite-plan.md` when present) and trimmed 12-key fenced `Resume Pointer` JSON (`schema`, `origin_id`, `decision_id`, `mode`, `route`, `phase`, `halt_reason`, `initial_readiness_label`, `branch`, `base_sha`, `default_branch`, `spec_path`), prepend `Blocked by <decision-ID>` + native link, and handle `CIRCUIT_OPEN`.
    *   **Cross-Session `--resume` Reconciliation:**
        *   Emit header, check dirty working tree, and verify `branch_pushed: false` / local `HOLD` branch presence.
        *   On `origin/<default-branch>` drift rebase: measure baseline on the new `base_sha` **before** verifying rebased `HEAD`, check contiguous `Autopilot-Slice:` trailers, and restart `review` at Round 1 **only** when `phase === "review"`.
        *   Re-verify `<git-common-dir>` Integrity Snapshot on every `--resume` (prompting inspection & re-capture on `INTEGRITY_CHANGED` or fresh machine); reset `reviewed_sha = null` and restart Round 1 with `2` fix passes on any `phase === "review"` resume.
        *   Discover `<decision-id>` from Origin Ticket `Blocked by` + open-issue fallback (`Decision Label` / `Parent: <origin-ID>`); enforce maintainer allowlists + **resume-time user opt-in** across Origin Ticket, Decision Ticket, and replies; handle zero replies (Tier 1 choice or `exit 0`); close `<decision-id>` and remove `autopilot`'s `Blocked by <decision-ID>` (`SKIPPED (UNSUPPORTED)` / `CIRCUIT_OPEN` safe).
        *   Reconstruct landed slices from `Autopilot-Slice:` trailers; verify/amend or roll back any untrailered commit above the last trailer in `phase === "execute"`; run fresh-machine 1-screen confirmation gate + `--resume` `STATE_DRIFT` check against `initial_readiness_label`; map `(phase, halt_reason)` (`STAGE2_ESCALATE` / `STAGE2_DEADLOCK` vs. `PHASE_B_BOUNDARY`).
    *   **Execution Receipt:** Emit canonical table (`target_id | operation | outcome | URL/path | error/resume detail`) with outcomes (`APPLIED`, `SKIPPED (STATE_DRIFT | CIRCUIT_OPEN | UNSAFE_TO_PUSH | UNSUPPORTED | MANUAL)`, `ERROR`) covering `create origin ticket`, `pre-implementation check`, `create branch`, `delete branch`, `push branch`, `create pr`, `create decision ticket`, `link blocker`, `close decision ticket`, `unblock origin ticket`, and `relabel epic`.

#### Phase 2: Repository Validator & Unit Tests (2 Files)

*Checkpoint after Phase 2:* `node scripts/validate-repo.mjs` and `node --test scripts/validate-repo.test.mjs` must both exit `0`.

##### 6. [`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs) (Modify)

*   **Type / Scope:** Repository Validator (Node.js ESM)
*   **Proposed Changes:**
    *   Add `'autopilot'` to `REQUIRED_SKILLS`, `UNTRUSTED_DATA_SKILLS`, `STATE_DRIFT_SKILLS`, `CIRCUIT_OPEN_SKILLS`, and `PROVENANCE_FOOTER_SKILLS` (`CONFIG_RESOLUTION_SKILLS` derives from `REQUIRED_SKILLS`).

##### 7. [`scripts/validate-repo.test.mjs`](../../scripts/validate-repo.test.mjs) (Modify)

*   **Type / Scope:** Validator Unit Tests (Node.js ESM)
*   **Proposed Changes:**
    *   Add `'autopilot'` (with all 4 `./references/*.md` files and required contract markers) to `createValidSkill` and `multiRefSkills`: `['autopilot', ['intake-and-envelope.md', 'design-and-debate.md', 'execution-and-review.md', 'escalation-and-pr.md'], 'execution-and-review.md']`.
    *   Extend the cross-skill marker `cases` array (lines 816–858) and update the test title at line 816 (`rejects missing cross-skill contract markers across triage, backlog-audit, to-tickets, handoff, go-ahead, implement, and autopilot`).
    *   Add unit tests using `validateSkillDir` asserting zero violations for prefixed `<delegate-skill-dir>/scripts/relay.mjs` and `<delegate-setup-dir>/scripts/config.mjs`, `FORBIDDEN_PATH_REGEX` errors for bare `scripts/relay.mjs` and Windows backslash paths, and `DENYLISTED_PLANNER_COMMANDS` / `PRESCRIPTIVE_CODING_REGEX` rejections on `autopilot` files.

#### Phase 3: Setup Flow, Peer Skill Boundaries, Docs, Design Record & Manifests (9 Files)

*Checkpoint after Phase 3:* `node scripts/validate-repo.mjs` and `node --test scripts/validate-repo.test.mjs` must exit `0`.

##### 8. [`skills/setup-flow/SKILL.md`](../../skills/setup-flow/SKILL.md) (Modify)

*   **Type / Scope:** Setup Skill (Markdown)
*   **Proposed Changes:**
    *   Update §2 line 40 (`Collect Config Values`) to distinguish core fields (`0–15`) from optional keys (`16–17`), and add after line 57 (`15. ...`): `16. Decision Label` (`default: needs-decision | none`, outside `Workflow States`) and `17. Max Debate Rounds` (`default: 2`) while keeping `Schema: 1` compatibility.
    *   Update §2 line 63 (label initialization prompt), §3 line 76 (`Propose` preview), and §3 line 86 (`Apply` label creation) to offer creating `Decision Label` when non-`none` alongside `Workflow States`, `Ticket Types`, and `Priority Labels` (keeping §4 Next Steps scoped to backlog-preparation commands for parity with `go-ahead` and `implement`).

##### 9. [`skills/setup-flow/references/templates.md`](../../skills/setup-flow/references/templates.md) (Modify)

*   **Type / Scope:** Setup Templates (Markdown)
*   **Proposed Changes:**
    *   Add `autopilot` to line 14 skill enumeration (`All skills...`).
    *   Document optional `- **Decision Label:** needs-decision` (`| none`) and `- **Max Debate Rounds:** 2` in §1 template and Field Notes, exempting both optional keys from forced insertion in §1 `Idempotent Merge Rules` (line 54) unless user-confirmed, and include `Decision Label` (when non-`none`) in §5 Workflow Labels initialization.

##### 10. [`skills/triage/SKILL.md`](../../skills/triage/SKILL.md) (Modify)

*   **Type / Scope:** Peer Skill Boundary List (Markdown)
*   **Proposed Changes:**
    *   Add `autopilot` to the parenthetical `"Never auto-invoke other skills (...)"` boundary list (line 14).

##### 11. [`skills/go-ahead/SKILL.md`](../../skills/go-ahead/SKILL.md) (Modify)

*   **Type / Scope:** Peer Skill Boundary List (Markdown)
*   **Proposed Changes:**
    *   Add `autopilot` to the parenthetical `"Never auto-invoke other skills (...)"` boundary list (line 15).

##### 12. [`skills/implement/SKILL.md`](../../skills/implement/SKILL.md) (Modify)

*   **Type / Scope:** Peer Skill Boundary List (Markdown)
*   **Proposed Changes:**
    *   Add `autopilot` to the parenthetical `"Never auto-invoke other skills (...)"` boundary list (line 16).

##### 13. [`README.md`](../../README.md) (Modify)

*   **Type / Scope:** Repository Documentation (Markdown)
*   **Proposed Changes:**
    *   Update existing `7 skills` references and lists to `8 skills` adding `autopilot` (1:1 anchors):
        *   Line 7 (`## Scope Boundary`): add `autopilot` alongside `go-ahead` and `implement`.
        *   Line 10 (`- **Explicit user control:**`): update `All seven skills` to `All eight skills`.
        *   Lines 14 & 24 (`## 7-Skill Lifecycle & Planners` table): change heading to `## 8-Skill Lifecycle & Planners` and append `autopilot` row after line 24, followed by the Skill Selection Matrix (`implement` vs. `go-ahead` vs. `autopilot`).
        *   Line 40 (`Verification Status` table, `Antigravity for IDEs`): add `autopilot` Zero-Code-Read Subagent Probe halt note.
        *   Line 44 (release notes paragraph): append `autopilot` summary while keeping historical `v0.1.0`–`v0.5.2` release notes intact, and record `autopilot` as unverified in `Verification Status` until post-implementation live runtime checks complete.
        *   Line 54 (`#### Antigravity CLI`): add `/kinasr-skills:autopilot` to command examples.
        *   Line 63 (`#### Antigravity App` note): add `autopilot` subagent halt note.
        *   Lines 81 & 84 (`npx skills` snippet): update `` `# Install all 7 skills ...` `` comments to `` `Install all 8 skills` `` uniformly.
        *   Line 96 (`- **Conflicting standalone local skills:**`): add `autopilot` to bare skill names list.
        *   Line 132 (`### On-Demand Skill Configuration`): update `Read strictly on demand by the 7 skills` to `8 skills`, and after line 155 document optional `Decision Label`, `Max Debate Rounds`, and optional `delegate-setup` (`debate`, optional `debate-2`) usage.

##### 14. [`docs/designs/autopilot.md`](./autopilot.md) (Modify)

*   **Type / Scope:** Feature Design Specification (Markdown)
*   **Proposed Changes:**
    *   Update `Status` from `Proposed` to `Accepted` upon design approval, and to `Implemented` when the implementation PR merges.

##### 15. [`docs/designs/kinasr-skills.md`](./kinasr-skills.md) (Modify)

*   **Type / Scope:** Toolkit Design Record (Markdown)
*   **Proposed Changes:**
    *   Add under Overview:

        ```markdown
        > **Post-v0.5.x Scope Update (`autopilot`):** [autopilot.md](./autopilot.md) adds an 8th user-invoked skill (`autopilot`) for intent-locked autonomous design (Lite/Full with two-stage Goldfish and cross-model `delegate-skills` Debate) and sequential single-PR delivery without auto-invoking sibling skills or auto-merging.
        ```

    *   Amend line 38 (`Non-Goals`) to append `and post-v0.5.x via [autopilot.md](./autopilot.md)` alongside `implement.md`, and `` ``intent-locked autonomous design and sequential single-PR delivery (`autopilot`),`` `` alongside `implement` (keeping surrounding v0.1.0 clauses intact; snippet omits unchanged prefix/middle/suffix text):

        ```markdown
        narrowed post-`v0.1.0` via [go-ahead.md](./go-ahead.md), post-`v0.4.0` via [implement.md](./implement.md), and post-`v0.5.x` via [autopilot.md](./autopilot.md) to cover *only* [unchanged scope phrase] rather than parallel execution orchestration, single-ticket implementation (`implement`), intent-locked autonomous design and sequential single-PR delivery (`autopilot`), combined or single PR creation
        ```

##### 16. [`plugin.json`](../../plugin.json) (Modify)

*   **Type / Scope:** Antigravity Plugin Manifest (JSON)
*   **Proposed Changes:**
    *   Add `"Autopilot a feature idea or ticket from intent lock through design, review, and PR"` to `suggestedPrompts`.
    *   Keep `version` and `description` unchanged in this change set (incrementing `version` only in a separate release commit).

#### Files Explicitly Not Changed

*   [`.claude-plugin/plugin.json`](../../.claude-plugin/plugin.json) and [`.claude-plugin/marketplace.json`](../../.claude-plugin/marketplace.json): Unchanged because `plugin.json` keeps `version` and `description` unchanged (`validateManifests` checks only `version` and `description` parity).

### Verification Plan

*   **Repository Structure & Contract Validation:** `node scripts/validate-repo.mjs` must exit `0`, validating all 8 required skills (`autopilot` included), zero symlinks, zero `FORBIDDEN_PATH_REGEX` / `DENYLISTED_PLANNER_COMMANDS` / `PRESCRIPTIVE_CODING_REGEX` violations, manifest parity, and all required contract markers.
*   **Standalone Skill Packaging Check:** `node scripts/validate-repo.mjs --skill-dir skills/autopilot` must exit `0`, validating `skills/autopilot/SKILL.md` and all 4 `./references/*.md` files.
*   **Automated Unit Tests:** `node --test scripts/validate-repo.test.mjs` must pass all test cases, asserting that `autopilot` satisfies `createValidSkill` / `multiRefSkills` / `cases`, that prefixed `<delegate-*-dir>/scripts/...` paths pass while bare `scripts/...` and Windows backslash paths fail, and that `DENYLISTED_PLANNER_COMMANDS` / `PRESCRIPTIVE_CODING_REGEX` catch forbidden patterns.
*   **Cross-OS CI:** `.github/workflows/validate.yml` must pass across macOS, Linux, and Windows.
*   **Post-Implementation Live Runtime Smoke Checks (Sandbox Repository):**
    1.  **Idea Mode End-to-End:**
        *   Accepts `autopilot "<idea>"`, runs adaptive intake, initial `Auto-Route`, Phase A Gate, and Origin Ticket creation (`## Intent Summary` + provenance footer).
        *   Drafts and reviews Full spec (Stage 1 Goldfish + Stage 2 `delegate-setup` inside `os.tmpdir()` `git clone --local`), validates Phase B bounds, executes slices via temp-index checks and post-verify `Autopilot-Slice: <k>/<N>` trailer amend, completes 3-round host-subagent code review, passes pre-push checks, and opens 1 manual-merge PR with the 7-section PR body while leaving Origin Ticket readiness labels unchanged.
    2.  **Ticket Mode Eligibility & Config Cases:**
        *   Halts with zero branch/file writes and exact reasons (`HALT (EPIC)`, `HALT (EXCLUDED_STATE)`, `HALT (BLOCKED)`, `HALT (EXISTING_WORK)`, `HALT (DECISION_TICKET)`).
        *   Enforces non-maintainer opt-in gating, emits `CONFIG_CONFLICT` when both configs exist, honors `Decision Label: none`, and skips Stage 2 on low-risk clean `ready:lite` runs while triggering on high-risk/conflicted `ready:lite` runs (no mid-run `lite -> design` Origin Ticket mutation).
    3.  **Escalation & Cross-Session `--resume`:**
        *   Tier 1 interactive amendment updates out-of-tree state with zero remote Decision Ticket; Tier 2 / `STAGE2_DEADLOCK` resets dirty edits, pushes a secret-checked WIP branch, and opens a Decision Ticket + `Blocked by` + `<details>` Snapshot + 12-key fenced `Resume Pointer`.
        *   Fresh-session `--resume` enforces maintainer allowlists + resume-time non-maintainer opt-in, verifies Integrity Snapshot, handles zero-reply (`exit 0`), measures new `base_sha` baseline before verifying rebased `HEAD` (restarting `review` Round 1 only on `phase === "review"`), recovers untrailered slice commits in `phase === "execute"`, confirms bounds on fresh machines, closes `<decision-id>` + unblocks Origin Ticket, and opens the completion PR.
    4.  **Safety & Fallback Matrix:**
        *   Blocks secrets and undeclared `Sensitive Set` / `120000` / `160000` edits via temporary `GIT_INDEX_FILE` before coordinator commit, deletes Slice 1 `NO_CHANGES` branch only when `HEAD === base_sha`, runs baseline verification before initial branch creation, holds pushes (`UNSAFE_TO_PUSH`) on `<base_sha>..HEAD` secret hits, and halts subagent-less hosts before reading source.
        *   Queries `config.mjs load --cwd "<non-git-tmp-dir>"` without `--agent` for shared defaults and queries `--agent <selected>` once after seat choice; rejects write-capable dials (`force: true`, non-`"read-only"` `sandbox`, disallowed `permissionMode`); warns and skips configured implementers outside `claude`, `agy`, `opencode`, `codex`.
        *   Enforces `readOnlyViolation === false` on `claude`/`agy` vs. `(readOnlyViolation === undefined || readOnlyViolation === null) && Array.isArray(touchedFiles) && touchedFiles.length === 0` on `opencode`/`codex`, cleans `<tmp-clone>` and preserves `--out-dir` logs, commits `.autopilot-lite-plan.md` in `<tmp-clone>`, prompts before host-subagent fallback when `delegate-setup` is absent, and enforces Epic halt instructions (`merge spec PR -> to-tickets -> branch cleanup`).

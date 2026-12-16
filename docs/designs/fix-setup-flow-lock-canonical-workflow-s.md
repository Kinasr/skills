# Design Specification: Lock Canonical `Workflow States`, Initialize Active/Decision Labels, Align Label Ownership & Harden `setup-flow`

## Objective

Eliminate configuration drift and edge-case failures in `setup-flow` and align the 8-skill suite around a single, explicit label-creation contract (`AC1`–`AC5`):

1. **Canonical `Workflow States` (`AC1`):** Lock `Workflow States` (`needs-info, ready:direct, ready:lite, ready:design`) as fixed `Schema: 1` protocol constants in `skills/setup-flow/SKILL.md` and `skills/setup-flow/references/templates.md`. Every downstream skill (`triage`, `backlog-audit`, `to-tickets`, `go-ahead`, `implement`, `autopilot`) hardcodes these four labels; allowing users to rename them in `setup-flow` creates silent triage/execution breakage. Retaining the line `- **Workflow States:** needs-info, ready:direct, ready:lite, ready:design` in `Schema: 1` configs preserves full backward compatibility and machine-readability, while `setup-flow` displays it as fixed/read-only during configuration collection and normalizes any legacy/customized value back to the canonical four tokens with an explicit warning.
2. **Lifecycle & Effective `Decision Label` Initialization (`AC2`):** Expand `setup-flow` label initialization (`SKILL.md` §2, §3 Propose, §3 Apply step 5; `templates.md` §5) to offer creating missing labels for:
   - `Workflow States` (`needs-info`, `ready:direct`, `ready:lite`, `ready:design`),
   - **all non-native labels** listed in `Excluded Active/Terminal States` (every configured state except native tracker `closed` — e.g., `in-progress`, `in-review`, `done`), so fresh repos do not hit `SKIPPED (UNSUPPORTED)` during `implement`'s `READY` transition to `in-review`,
   - `Ticket Types` (`bug`, `feature`, `enhancement`, `chore`, `docs`, `epic`),
   - configured `Priority Labels` (when non-`none`), and
   - **effective `Decision Label`**: `needs-decision` whenever `Decision Label` is omitted from an existing `Schema: 1` config OR set to a non-`none` value; skipped only when explicitly set to `none` (matching `autopilot`'s effective-default rule while still exempting the optional key from forced insertion into existing `Schema: 1` files unless confirmed).
3. **Two-Tier Suite-Wide Label-Creation Ownership (`AC3`):** Replace the contradiction between `autopilot`/`implement` ("never create labels outside `setup-flow`") and `triage`/`to-tickets` (which preview and create missing approved labels under `Propose -> Approve -> Apply`) with one consistent two-tier contract:
   - **Interactive planning/triage skills (`setup-flow`, `triage`, `to-tickets`):** Probe target-repo labels and may preview and create approved missing labels under `Propose -> Approve -> Apply` (preserving zero-config `inferred (origin)` workflows on uninitialized repos).
   - **Autonomous/execution skills (`implement`, `autopilot`, `go-ahead`):** Probe-only; **never** create labels mid-run (warn/omit or record `SKIPPED (UNSUPPORTED)` with manual create commands or `run setup-flow` guidance when required labels are missing).
   - Update `skills/autopilot/references/escalation-and-pr.md`, `skills/implement/references/push-and-merge.md`, `skills/triage/SKILL.md`, `skills/to-tickets/SKILL.md`, `skills/go-ahead/references/review-and-pr.md` (clarify probe-only policy parity if needed), and `README.md` so all skills and docs describe the same two-tier rule.
4. **`setup-flow` Reliability Edge Cases (`AC4`):**
   - **Batch label `CIRCUIT_OPEN`:** During `Apply` step 5 batch label creation, on systemic auth/rate-limit or connectivity failures (`401`, `403`, `429`, expired auth, unreachable API), trip `CIRCUIT_OPEN` immediately, abort remaining label creation calls without rolling back valid local file writes, and mark all unapplied labels `SKIPPED (CIRCUIT_OPEN)` in the Execution Receipt.
   - **Mode-switch cleanup before `@AGENTS.md` / `@../AGENTS.md` insertion:** Execute mode-switch stale counterpart cleanup **before** applying `@AGENTS.md` / `@../AGENTS.md` top insertion in `Apply`, and never insert into or recreate a `./CLAUDE.md` / `.claude/CLAUDE.md` that was deleted or targeted for removal as empty after removing `## Work Tracking`. (When switching `claude-only -> multi-agent` on a `./CLAUDE.md` that contained only `## Work Tracking`, cleanup removes the now-empty `./CLAUDE.md` first, so the subsequent `@AGENTS.md` opt-in check sees no existing `./CLAUDE.md` and skips import rather than recreating or leaving a stale file; conversely, when switching `claude-only -> multi-agent` on a `./CLAUDE.md` that has other content besides `## Work Tracking`, cleanup strips `## Work Tracking` while preserving the file, and Step 3 can still prepend `@AGENTS.md` if opted in.)
   - **Heading level `<= 2` boundary for `## Work Tracking`:** In `templates.md` §2 (`Target File Merge Rules`) and §4 (`Section & File Removal Rules`), replace or remove from the `## Work Tracking` heading up to (not including) the **next Markdown heading of level `<= 2`** (`# ` or `## ` outside fenced code blocks) or EOF — preventing a trailing `# ` (H1) section from being swallowed.
   - **Custom `ID Pattern` regex validation:** In `SKILL.md` §2 item 13 and `templates.md` §1 Field Notes, validate any non-`none` custom `ID Pattern` before preview/write: require a valid compilable regular expression, reject patterns containing line breaks/control characters, and require explicit whole-key anchoring (`^...$`) so unanchored fragments cannot accidentally match arbitrary prose tokens in downstream skills. On invalid regexes, reject and re-prompt before `Propose`.
5. **Validator & Unit Test Coverage (`AC5`):**
   - Add `'setup-flow'` to `CIRCUIT_OPEN_SKILLS` in `scripts/validate-repo.mjs`.
   - Add explicit repo-validator checks in `scripts/validate-repo.mjs` verifying `setup-flow` documents locked `Workflow States`, non-native `Excluded Active/Terminal States` + effective `Decision Label` initialization, level `<= 2` heading boundaries (`# ` or `## `), and `ID Pattern` regex validation, and verifying `autopilot` no longer contains `never create labels outside setup-flow`.
   - Add corresponding unit tests (negative and positive assertions) in `scripts/validate-repo.test.mjs`.

### Trade-Offs & Design Decisions

- **Two-tier label ownership vs. `setup-flow`-only:** Chosen two-tier split keeps `triage` and `to-tickets` usable on zero-config (`inferred (origin)`) repositories without forcing an extra `setup-flow` roundtrip before creating/triaging issues, while keeping autonomous execution paths (`implement`, `autopilot`, `go-ahead`) strictly side-effect-free on repository label schemas.
- **Keep `Workflow States` line in `Schema: 1` config vs. removing the key:** Retaining `- **Workflow States:** needs-info, ready:direct, ready:lite, ready:design` in `.agents/work-tracking.md` and `.claude/work-tracking.md` avoids breaking `Schema: 1` parsers across existing repositories and tools while preventing user customization in `setup-flow`.
- **Non-native `Excluded Active/Terminal States` initialization:** Excluding native `closed` (which is a tracker issue state, not a label on GitHub/GitLab) while offering every other configured entry (`in-progress`, `in-review`, `done`, or any custom non-native excluded state) ensures `implement` and `backlog-audit` work cleanly without creating a redundant `closed` label.

---

## Planned Touched Files

- `skills/setup-flow/SKILL.md`
- `skills/setup-flow/references/templates.md`
- `skills/autopilot/references/escalation-and-pr.md`
- `skills/implement/references/push-and-merge.md`
- `skills/triage/SKILL.md`
- `skills/to-tickets/SKILL.md`
- `README.md`
- `scripts/validate-repo.mjs`
- `scripts/validate-repo.test.mjs`

*(All planned files are outside `Sensitive Set`; no `.agents/`, `.claude/`, `AGENTS.md`, `CLAUDE.md`, or `.github/workflows/` files are modified.)*

---

## Verification Command

```sh
node scripts/validate-repo.mjs && node --test scripts/validate-repo.test.mjs
```

---

## Ordered Slices

1. **Slice 1 — Lock `Workflow States`, Expand Label Initialization & Fix `setup-flow` Edge Cases (`AC1`, `AC2`, `AC4`)**
   - **Target files:** `skills/setup-flow/SKILL.md`, `skills/setup-flow/references/templates.md`
   - **Goal:**
     - Mark `Workflow States` (`needs-info, ready:direct, ready:lite, ready:design`) as fixed non-customizable `Schema: 1` protocol constants in `SKILL.md` §2 and `templates.md` §1 (display as fixed during collection; warn and normalize if an existing config carries customized values).
     - Expand label setup (`SKILL.md` §2, §3 Propose, §3 Apply step 5; `templates.md` §5) to offer initializing missing labels from `Workflow States`, all non-native `Excluded Active/Terminal States` entries (every entry except native `closed`, e.g., `in-progress`, `in-review`, `done`), `Ticket Types`, configured `Priority Labels`, and effective `Decision Label` (`needs-decision` whenever omitted or non-`none`; skipped only when explicitly `none`).
     - Add `CIRCUIT_OPEN` short-circuiting (`401`/`403`/`429`, expired auth, unreachable API) in `SKILL.md` §3 Apply step 5 so remaining labels are marked `SKIPPED (CIRCUIT_OPEN)` in the Execution Receipt without rolling back local file writes.
     - Reorder `SKILL.md` §3 Apply steps so mode-switch stale counterpart cleanup runs **before** opt-in `@AGENTS.md` / `@../AGENTS.md` insertion, and clarify in `SKILL.md` / `templates.md` §3–§4 that deleted/empty `CLAUDE.md` files are never recreated or re-imported.
     - Update `templates.md` §2 (`Target File Merge Rules`) and §4 (`Section & File Removal Rules`) so `## Work Tracking` replacement/removal stops at the next Markdown heading of level `<= 2` (`# ` or `## ` outside fenced code blocks) or EOF.
     - Add `ID Pattern` regex validation in `SKILL.md` §2 item 13 and `templates.md` §1 Field Notes: verify non-`none` values compile cleanly as a regex without control/newline characters and enforce whole-key `^...$` anchoring, rejecting and re-prompting on invalid patterns before `Propose`.
   - **Acceptance criteria covered:** `AC1`, `AC2`, `AC4`.

2. **Slice 2 — Align Two-Tier Suite-Wide Label-Creation Ownership (`AC3`)**
   - **Target files:** `skills/autopilot/references/escalation-and-pr.md`, `skills/implement/references/push-and-merge.md`, `skills/triage/SKILL.md`, `skills/to-tickets/SKILL.md`, `README.md`
   - **Goal:**
     - Replace `Label probe (never create labels outside setup-flow):` in `skills/autopilot/references/escalation-and-pr.md` (§4 Tier 2 step 2) with the two-tier autonomous policy: probe-only (`autopilot`, `implement`, and `go-ahead` never create labels; interactive label creation is restricted to `setup-flow`, `triage`, and `to-tickets` under `Propose -> Approve -> Apply`).
     - Clarify in `skills/implement/references/push-and-merge.md` (§3) that `implement` is probe-only as an autonomous execution skill (never creates labels; emits `SKIPPED (UNSUPPORTED)` with manual `gh label create` / `glab label create` or `run setup-flow` guidance when missing).
     - Clarify in `skills/triage/SKILL.md` (§1 step 5) and `skills/to-tickets/SKILL.md` (§1 step 4, §5 step 2–3) that as interactive planning/triage skills they may preview and create approved missing labels (including non-native `Excluded Active/Terminal States` / `Workflow States` / `Ticket Types` / `Priority Labels` as applicable) under `Propose -> Approve -> Apply`.
     - Update `README.md` (`Workflow States` / `setup-flow` / two-tier label policy summary) to match `AC1`–`AC3` accurately.
   - **Acceptance criteria covered:** `AC3` (and `AC1` documentation parity in `README.md`).

3. **Slice 3 — Enforce New `setup-flow` & Two-Tier Label Contracts in `scripts/validate-repo.mjs` (`AC5`)**
   - **Target files:** `scripts/validate-repo.mjs`
   - **Goal:**
     - Add `'setup-flow'` to `CIRCUIT_OPEN_SKILLS`.
     - Add targeted contract validations in `validateSkillDir`:
       - When `dirName === 'setup-flow'`: assert `combinedText` documents locked/fixed `Workflow States` protocol constants, non-native `Excluded Active/Terminal States` label initialization, effective `Decision Label` (`needs-decision` default when omitted/non-`none`), level `<= 2` heading boundary (`# ` or `## `), mode-switch cleanup before `@AGENTS.md` insertion, and `ID Pattern` regex validation.
       - When `dirName === 'autopilot'`: assert `combinedText` does not contain the contradictory phrase `never create labels outside \`setup-flow\`` (or unbackticked `never create labels outside setup-flow`).
   - **Acceptance criteria covered:** `AC5`.

4. **Slice 4 — Add Unit Tests for New Validator Invariants (`AC5`)**
   - **Target files:** `scripts/validate-repo.test.mjs`
   - **Goal:**
     - Add `'setup-flow'` to the `CIRCUIT_OPEN` contract-marker cases.
     - Add unit tests verifying `validateSkillDir` / `validateRepo` reject missing `setup-flow` invariants (`Workflow States` lock, non-native `Excluded Active/Terminal States` / effective `Decision Label`, heading level `<= 2` boundary, cleanup-before-import ordering, `ID Pattern` regex validation) and reject the stale `never create labels outside setup-flow` phrasing in `autopilot`, while passing on the updated repository and fixtures.
   - **Acceptance criteria covered:** `AC5`.

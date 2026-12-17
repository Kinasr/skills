# Design Specification: Lock Canonical `Workflow States`, Initialize Active/Decision Labels, Align Label Ownership & Harden `setup-flow`

## Acceptance Criteria

- **`AC1`:** Lock `Workflow States` (`needs-info`, `ready:direct`, `ready:lite`, `ready:design`) as non-customizable `Schema: 1` protocol constants in `skills/setup-flow/SKILL.md` and `skills/setup-flow/references/templates.md`, while retaining the field in `Schema: 1` config files for backward compatibility.
- **`AC2`:** Offer to initialize all non-native labels listed in `Excluded Active/Terminal States` on label-capable trackers (skipping native issue states case-insensitively such as GitHub `open`/`closed` and GitLab `opened`/`closed`, and skipping when the tracker is not label-capable or `Untriaged Signal` is a board column) and the effective `Decision Label` (`needs-decision` unless explicitly `none`), alongside `Workflow States`, `Ticket Types`, and configured `Priority Labels`, during `setup-flow` label setup.
- **`AC3`:** Align the suite-wide label-creation policy across the 8-skill suite to an explicit two-tier contract: interactive planning/triage skills (`setup-flow`, `triage`, `to-tickets`) may preview and create approved missing labels under `Propose -> Approve -> Apply`, while autonomous/execution and audit skills (`implement`, `autopilot`, `go-ahead`, `backlog-audit`) never create labels (probe/warn/skip only; `handoff` performs no label operations).
- **`AC4`:** Fix `setup-flow` reliability edge cases in `skills/setup-flow/SKILL.md` and `skills/setup-flow/references/templates.md`:
  - **(a)** `CIRCUIT_OPEN` short-circuiting on runtime `401`/`403`/`429` (plus expired auth / unreachable API) during batch label creation, distinct from preflight permission warnings (`SKIPPED (UNSUPPORTED)` at `Propose`) and idempotent already-exists responses (`SKIPPED (ALREADY_DONE)`);
  - **(b)** Evaluate post-cleanup emptiness before offering/previewing `@AGENTS.md` / `@../AGENTS.md` opt-in and execute mode-switch stale counterpart cleanup before `@AGENTS.md` / `@../AGENTS.md` top insertion in `Apply`, so empty `./CLAUDE.md` / `.claude/CLAUDE.md` files are removed cleanly and never recreated;
  - **(c)** Stop `## Work Tracking` replacement and removal at any CommonMark ATX heading of level `<= 2` (`# ` or `## ` with at most 3 leading spaces outside fenced code blocks; excluding Setext headings and `---` thematic breaks) or EOF;
  - **(d)** Validate custom `ID Pattern` regex compilation, whole-key anchoring (`^(?:...)$`), and heuristic safety constraints before accepting/writing it.
- **`AC5`:** Add contract assertions and unit tests in `scripts/validate-repo.mjs` and `scripts/validate-repo.test.mjs` covering the new invariants, passing `node scripts/validate-repo.mjs && node --test scripts/validate-repo.test.mjs`.

---

## Objective

Eliminate configuration drift and edge-case failures in `setup-flow` and align the 8-skill suite (`setup-flow`, `triage`, `backlog-audit`, `to-tickets`, `go-ahead`, `implement`, `autopilot`, `handoff`) around a single, explicit label-creation contract. Throughout this specification:
- **`Schema: 1`** is the on-demand markdown work-tracking configuration format stored at `.agents/work-tracking.md` (`multi-agent` mode) or `.claude/work-tracking.md` (`claude-only` mode).
- **`inferred (origin)`** is the zero-config fallback mode where skills infer tracker defaults directly from the `origin` git remote without a config file.
- **`Propose -> Approve -> Apply`** is the dry-run confirmation gate required before any local config or remote tracker mutation; **`Execution Receipt`** is the canonical summary table emitted after `Apply` (`APPLIED`, `SKIPPED (...)`, `ERROR`); **`SKIPPED (UNSUPPORTED)`** records a skipped write when a required label or tracker capability/permission is unavailable.

1. **Canonical `Workflow States` (`AC1`):** Lock `Workflow States` (`needs-info, ready:direct, ready:lite, ready:design`) as fixed `Schema: 1` protocol constants in `skills/setup-flow/SKILL.md` (§2 `Collect Configuration`) and `skills/setup-flow/references/templates.md` (§1 `Work-Tracking Config` & `Idempotent Merge Rules`). Every downstream skill (`triage`, `backlog-audit`, `to-tickets`, `go-ahead`, `implement`, `autopilot`) hardcodes these four labels; allowing customization in `setup-flow` causes silent triage/execution breakage. Retaining `- **Workflow States:** needs-info, ready:direct, ready:lite, ready:design` in `Schema: 1` configs preserves parser compatibility. `setup-flow` displays `Workflow States` as fixed/read-only (marked as a `protocol constant`, exempt from §2 customization), and if an existing config carries customized values, `setup-flow` emits an explicit warning advising manual migration of any legacy-labeled tracker issues and normalizes the line back to the canonical four tokens in `Propose`.
2. **Lifecycle & Effective `Decision Label` Initialization (`AC2`):** Expand `setup-flow` label initialization (`SKILL.md` §2, §3 `Propose`, §3 `Apply` step 5; `templates.md` §5) using a single paginated probe (`gh api repos/<owner>/<repo>/labels --paginate` or `glab api projects/<project>/labels --paginate`; `gh label list -R <owner>/<repo> --limit 1000 --json name` as an optional high-limit GitHub alternative) to offer creating missing labels on label-capable trackers (`github`, `gitlab`, label-based `custom`) for:
   - `Workflow States` (`needs-info`, `ready:direct`, `ready:lite`, `ready:design`),
   - **non-native labels** in `Excluded Active/Terminal States`: skip this category whenever `Untriaged Signal` is not `missing workflow label` (e.g., board column/status `column:` / `status:`); skip native tracker issue states case-insensitively (`open`/`closed` on GitHub; `opened`/`closed` on GitLab; on label-capable `custom` trackers assume no native states unless confirmed by the user) — creating e.g. `in-progress`, `in-review`, `done` so fresh repos do not hit `SKIPPED (UNSUPPORTED)` when `implement` transitions a `READY` PR's ticket to `in-review`,
   - `Ticket Types` (`bug`, `feature`, `enhancement`, `chore`, `docs`, `epic`),
   - configured `Priority Labels` (when non-`none`), and
   - **effective `Decision Label`**: the configured `Decision Label` value when set and non-`none`; `needs-decision` when omitted from an existing `Schema: 1` config; skipped only when explicitly `none`. For brand-new configs, `Decision Label` defaults to `needs-decision` (or `none` if opted out). For existing `Schema: 1` configs that omit `Decision Label`, the optional key remains omitted from the config file unless explicitly confirmed, while `Propose` clearly explains that `needs-decision` is offered for tracker creation because `autopilot` uses it as the effective default. Validate in `SKILL.md` §2 item 16 that any non-`none` `Decision Label` is disjoint from `Workflow States`, `Excluded Active/Terminal States`, `Ticket Types`, and `Priority Labels` (re-prompting on collision so `autopilot` never misclassifies workflow, lifecycle, type, or priority tickets as Decision Tickets).
3. **Two-Tier Suite-Wide Label-Creation Ownership (`AC3`):** Replace the contradiction between `autopilot`/`implement` ("never create labels outside `setup-flow`") and `triage`/`to-tickets` (which preview and create missing labels under `Propose -> Approve -> Apply`) with one consistent contract across all 8 skills:
   - **Interactive planning/triage tier (`setup-flow`, `triage`, `to-tickets`):** May probe and preview/create approved missing labels under `Propose -> Approve -> Apply` (`setup-flow` initializes full lifecycle labels; `triage` and `to-tickets` only preview/create the subset of labels each skill assigns, preserving zero-config `inferred (origin)` ergonomics).
   - **Autonomous/execution & audit tier (`implement`, `autopilot`, `go-ahead`, `backlog-audit`):** Probe-only; **never** create labels mid-run (warn/omit or record `SKIPPED (UNSUPPORTED)` with manual `gh label create` / `glab label create` or `run setup-flow` guidance when required labels are missing).
   - **Label-free tier (`handoff`):** Performs no label probes or mutations.
   - Update `skills/autopilot/references/escalation-and-pr.md`, `skills/autopilot/references/intake-and-envelope.md`, `skills/implement/references/push-and-merge.md`, `skills/go-ahead/references/review-and-pr.md`, `skills/backlog-audit/SKILL.md`, `skills/triage/SKILL.md`, `skills/to-tickets/SKILL.md`, and `README.md` so every updated skill and doc reflects this exact contract.
4. **`setup-flow` Reliability Edge Cases (`AC4`):**
   - **Preflight permission skip vs. runtime `CIRCUIT_OPEN` & idempotent already-exists (`AC4(a)`):**
     - If Preflight (§1 step 3) detects that the token lacks label-write permission, `Propose` warns and skips label creation (zero label-create API calls) and records **`SKIPPED (UNSUPPORTED)`** in the Execution Receipt.
     - During `Apply` step 5 batch label creation, treat **only** GitHub `422` responses whose error code is `already_exists` or GitLab `409 Conflict` (label already exists) as idempotent and record **`SKIPPED (ALREADY_DONE)`**; all other `422` validation failures (such as invalid or overlong label names) record **`ERROR`**.
     - On runtime systemic auth/rate-limit or connectivity failures (`401`, `403`, `429`, expired auth, unreachable API) during `Apply` step 5, trip `CIRCUIT_OPEN` immediately, abort remaining label creation calls without rolling back valid local file writes, and mark all remaining unapplied labels **`SKIPPED (CIRCUIT_OPEN)`** in the Execution Receipt.
     - Enumerate allowed `Execution Receipt` outcome tokens in `SKILL.md` §4 (`APPLIED`, `SKIPPED (CIRCUIT_OPEN)`, `SKIPPED (UNSUPPORTED)`, `SKIPPED (MANUAL)`, `SKIPPED (ALREADY_DONE)`, `ERROR`) with a `create labels` summary row + per-label failure/skip detail.
   - **Mode-switch cleanup ordering vs. `@AGENTS.md` / `@../AGENTS.md` opt-in (`AC4(b)`):** Sequence `Mode switch cleanup` ahead of `Existing CLAUDE.md opt-in` in `SKILL.md` §2 (`Collect`), evaluate post-cleanup emptiness before prompting or previewing `@AGENTS.md` / `@../AGENTS.md` insertion in §2 and §3 `Propose` (suppressing the opt-in prompt and insertion diff whenever approved cleanup will leave `./CLAUDE.md` or `.claude/CLAUDE.md` empty and delete it), AND order `Apply` so mode-switch stale counterpart cleanup runs **before** opt-in `@AGENTS.md` / `@../AGENTS.md` insertion (never recreating a deleted/empty `CLAUDE.md`, recording `SKIPPED (ALREADY_DONE)` or `SKIPPED (UNSUPPORTED)` if an import target was removed). Conversely, when non-`Work Tracking` content remains (or cleanup is declined), `Propose` and `Apply` preserve the file and insert `@AGENTS.md` / `@../AGENTS.md` if opted in.
   - **Heading level `<= 2` boundary for `## Work Tracking` (`AC4(c)`):** In `templates.md` §2 (`Target File Merge Rules`) and §4 (`Section & File Removal Rules`), replace or remove from the `## Work Tracking` heading up to (not including) the **next CommonMark ATX heading of level `<= 2`** (`# ` or `## ` with at most 3 leading spaces, outside fenced code blocks) or EOF; explicitly note that Setext headings and `---` thematic breaks are **not** section boundaries so `---` inside a section never truncates `## Work Tracking` edits.
   - **Custom `ID Pattern` regex validation (`AC4(d)`):** In `SKILL.md` §2 item 13 and `templates.md` §1 Field Notes, validate any non-`none` custom `ID Pattern` before `Propose` using JavaScript `RegExp` compilation rules: reject `/.../` delimiters/flags, reject literal control characters or newlines, require explicit whole-key anchoring and reject ungrouped top-level `|` alternation (require `^(?:...)$` grouping when `|` is present so every branch is anchored), and apply heuristic safeguards rejecting whitespace/path-separator/wildcard-catchall patterns (`\s`, `/`, `^.*$`, `^.+$`) and nested quantifiers (e.g., `(a+)+`) — noting these are heuristic safeguards rather than a complete ReDoS proof. On failure, explain the constraint and re-prompt with valid examples (such as `^[A-Z][A-Z0-9]+-\d+$` or `^(?:PROJ|OPS)-\d+$`). Also note as guidance in `templates.md` §1 that composite embeddings (such as branch names `implement/<id>-<slug>` / `autopilot/<id>-<slug>`) strip outer `^`/`$` and wrap in `(?:...)`, requiring no edits to downstream skills.
5. **Validator & Unit Test Coverage (`AC5`):**
   - Keep `scripts/validate-repo.mjs` (`validateSkillDir` operating on `combinedText` = `SKILL.md` + `references/*.md` plus `skillMdContent` for `SKILL.md`) minimal and contract-token oriented: add `'setup-flow'` to `CIRCUIT_OPEN_SKILLS`, add focused `setup-flow` invariant checks with exact literal tokens and an `autopilot` negative check, and update `scripts/validate-repo.test.mjs` (`createValidSkill` `'setup-flow'`, YAML frontmatter tests, and dedicated unit tests) in the same vertical slice so `Verification Command` passes after every slice.

---

## Planned Touched Files

- `skills/setup-flow/SKILL.md`
- `skills/setup-flow/references/templates.md`
- `skills/autopilot/references/escalation-and-pr.md`
- `skills/autopilot/references/intake-and-envelope.md`
- `skills/implement/references/push-and-merge.md`
- `skills/go-ahead/references/review-and-pr.md`
- `skills/backlog-audit/SKILL.md`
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
     - Lock `Workflow States` (`needs-info, ready:direct, ready:lite, ready:design`) as fixed non-customizable `Schema: 1` `protocol constant` values in `SKILL.md` §2 (updating line 40 `"confirm or customize every core field"` to exempt fixed field 4, and item 4) and `templates.md` §1 (`Field Notes` & `Idempotent Merge Rules` line 58); warn with legacy-issue migration advice and normalize non-canonical values in `Propose`.
     - Expand label setup (`SKILL.md` §2, §3 `Propose`, §3 `Apply` step 5; `templates.md` §5) using paginated single-query label probing to offer missing labels from `Workflow States`, non-native `Excluded Active/Terminal States` (skipping when `Untriaged Signal` is not `missing workflow label`, skipping native states `open`/`closed`/`opened` case-insensitively, and confirming native states on `custom`), `Ticket Types`, configured `Priority Labels`, and effective `Decision Label` (the configured value when set and non-`none`; `needs-decision` when omitted; skipped only when explicitly `none`), while validating `Decision Label` is disjoint from `Workflow States`, `Excluded Active/Terminal States`, `Ticket Types`, and `Priority Labels`.
     - Separate preflight permission warning (`Propose` skips label creation with `SKIPPED (UNSUPPORTED)` and zero API calls) from runtime `Apply` step 5 `CIRCUIT_OPEN` short-circuiting (`401`/`403`/`429`, expired auth, unreachable API -> abort remaining label writes without rolling back local files, mark remaining unapplied labels `SKIPPED (CIRCUIT_OPEN)`) and idempotent already-exists handling (`422` `already_exists` on GitHub / `409 Conflict` on GitLab -> `SKIPPED (ALREADY_DONE)`, other `422` -> `ERROR`); document allowed `Execution Receipt` outcome tokens in `SKILL.md` §4 (`APPLIED`, `SKIPPED (CIRCUIT_OPEN)`, `SKIPPED (UNSUPPORTED)`, `SKIPPED (MANUAL)`, `SKIPPED (ALREADY_DONE)`, `ERROR`).
     - Sequence `Mode switch cleanup` before `Existing CLAUDE.md opt-in` in `SKILL.md` §2, suppress opt-in/import preview in §2 and §3 `Propose` when approved cleanup will delete an empty `CLAUDE.md`, and place mode-switch cleanup strictly before `@AGENTS.md` / `@../AGENTS.md` insertion inside `SKILL.md` `### Apply` (never recreating deleted files).
     - Update `templates.md` §2 (`Target File Merge Rules`) and §4 (`Section & File Removal Rules`) so `## Work Tracking` replacement/removal stops at any CommonMark ATX heading of `level <= 2` (`# ` or `## ` with `<= 3` leading spaces outside fenced code blocks, excluding Setext headings and `---` thematic breaks) or EOF.
     - Add strict `ID Pattern` regex validation in `SKILL.md` §2 item 13 and `templates.md` §1 Field Notes (`RegExp` compilation, no `/.../` delimiters, no control/newline chars, `^(?:...)$` whole-key anchoring with no ungrouped `|` alternation, heuristic safeguards against `\s`/`/`/`^.*$`/`^.+$`/nested quantifiers, re-prompt with examples, and guidance-only composite-embedding note).
   - **Acceptance criteria covered:** `AC1`, `AC2`, `AC4`.

2. **Slice 2 — Align Two-Tier Suite-Wide Label-Creation Ownership (`AC3`)**
   - **Target files:** `skills/autopilot/references/escalation-and-pr.md`, `skills/autopilot/references/intake-and-envelope.md`, `skills/implement/references/push-and-merge.md`, `skills/go-ahead/references/review-and-pr.md`, `skills/backlog-audit/SKILL.md`, `skills/triage/SKILL.md`, `skills/to-tickets/SKILL.md`, `README.md`
   - **Goal:**
     - Replace `Label probe (never create labels outside setup-flow):` in `skills/autopilot/references/escalation-and-pr.md` (§4 Tier 2 step 2) and add probe-only parity in `skills/autopilot/references/intake-and-envelope.md` (§7 step 1) stating the two-tier autonomous policy: `autopilot`, `implement`, `go-ahead`, and `backlog-audit` are probe-only and never create labels; interactive label creation is restricted to `setup-flow`, `triage`, and `to-tickets` under `Propose -> Approve -> Apply`.
     - Update `skills/implement/references/push-and-merge.md` (§3), `skills/go-ahead/references/review-and-pr.md` (§2.4 / line 103), and `skills/backlog-audit/SKILL.md` (§1.3 / line 33) to state the uniform probe-only rule (`Never create labels`, pointing to `setup-flow`, `triage`, or manual commands when missing).
     - Clarify in `skills/triage/SKILL.md` (§1 step 5) and `skills/to-tickets/SKILL.md` (§1 step 4, §5 step 2–3) that as interactive planning/triage skills they may preview and create approved missing labels from the subset each skill assigns (`triage`: `Workflow States`, `Ticket Types`; `to-tickets`: `ready:direct`, `epic`, `Ticket Types`) under `Propose -> Approve -> Apply`.
     - Update `README.md` to document `Workflow States` as fixed protocol constants, `setup-flow` lifecycle + effective `Decision Label` initialization, and the two-tier label-creation contract across all 8 skills.
   - **Acceptance criteria covered:** `AC3` (and `AC1`/`AC2` documentation parity in `README.md`).

3. **Slice 3 — Enforce Contract Checks & Add Unit Tests in Validator (`AC5`)**
   - **Target files:** `scripts/validate-repo.mjs`, `scripts/validate-repo.test.mjs`
   - **Goal:**
     - In `scripts/validate-repo.mjs`:
       - Add `'setup-flow'` to `CIRCUIT_OPEN_SKILLS`.
       - In `validateSkillDir` when `dirName === 'setup-flow'`, assert:
         1. `combinedText` includes `needs-info, ready:direct, ready:lite, ready:design` and `/protocol constant/i` -> else throw `Skill "setup-flow" must lock canonical Workflow States as protocol constants`.
         2. `combinedText` includes `Excluded Active/Terminal States`, `Decision Label`, and `needs-decision` -> else throw `Skill "setup-flow" must document Excluded Active/Terminal States and Decision Label initialization`.
         3. `combinedText` matches `` /level\s+`?<= 2`?/i `` -> else throw `Skill "setup-flow" must stop ## Work Tracking edits at level <= 2 headings`.
         4. `combinedText` includes `ID Pattern` and `/RegExp/i` -> else throw `Skill "setup-flow" must document custom ID Pattern regex validation`.
         5. Parse the `### Apply` section of `setup-flow/SKILL.md` (`skillMdContent`) and verify both a mode-switch cleanup step and an `@AGENTS.md` insertion step appear, with cleanup step index strictly less than the `@AGENTS.md` insertion step index -> else throw `Skill "setup-flow" must sequence mode-switch cleanup before @AGENTS.md insertion`.
       - In `validateSkillDir` when `dirName === 'autopilot'`, assert `combinedText` does not match `` /never create labels outside\s+`?setup-flow`?/i `` -> else throw `Skill "autopilot" must not contradict triage/to-tickets interactive label creation`.
     - In `scripts/validate-repo.test.mjs`:
       - Update `createValidSkill` for `'setup-flow'`: place `CIRCUIT_OPEN` and contract markers #1–#4 in `refBody` (`templates.md`), and add a minimal `### Apply` section with mode-switch cleanup before `@AGENTS.md` insertion in `SKILL.md` plus in the 4 inline YAML frontmatter test bodies (lines 340–406, via a small local helper in `scripts/validate-repo.test.mjs`).
       - Add `'setup-flow'` to the `CIRCUIT_OPEN` contract-marker test cases.
       - Add unit tests verifying `validateSkillDir` and `validateRepo` reject missing `setup-flow` contract invariants (#1–#5) and reject stale `never create labels outside setup-flow` phrasing in `autopilot`, while passing on the updated repository and fixtures.
   - **Acceptance criteria covered:** `AC5`.

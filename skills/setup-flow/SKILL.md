---
name: setup-flow
description: "Initialize or update work-tracking config (.agents/ or Claude-only .claude/) and passive rules in AGENTS.md or CLAUDE.md."
license: MIT
disable-model-invocation: true
---

# setup-flow

One-time repository work-tracking initializer and idempotent config updater. Generates on-demand skill configuration (`Schema: 1`) and a standalone 4-line passive `## Work Tracking` block in either the default multi-agent layout (`.agents/work-tracking.md` + `./AGENTS.md`) or Claude-only mode (`.claude/work-tracking.md` + `./CLAUDE.md` / `.claude/CLAUDE.md`), without modifying source code or auto-invoking other skills.

Use the exact schemas and merge rules in `./references/templates.md`.

---

## 1. Preflight & Run Context Header

1. **Probe local files & git state directly by path:**
   - Read `.agents/work-tracking.md` and `.claude/work-tracking.md` if present.
   - Read `./AGENTS.md`, `./CLAUDE.md`, and `.claude/CLAUDE.md` if present, noting which files already contain a `## Work Tracking` section.
   - Scan `.github/` and `docs/agents/` (plus any path indicated by the user) for legacy work-tracking instructions or configs; read found files to prefill defaults.
   - Inspect current git branch (`git rev-parse --abbrev-ref HEAD`, falling back to `detached@<short-sha>`, `<unborn-HEAD>`, or `<no-git>`) and `git remote -v`.
2. **Determine config source and emit Run Context Header first:**
   - Resolve the work-tracking config by path: `.agents/work-tracking.md` if present, else `.claude/work-tracking.md` (Claude-only mode). Use the resolved path as `<config-path>` and `Config: <config-path>`.
   - If both exist, use `.agents/work-tracking.md` and print one warning line: `CONFIG_CONFLICT: both .agents/work-tracking.md and .claude/work-tracking.md exist; using .agents/work-tracking.md — run setup-flow (/kinasr-skills:setup-flow or /setup-flow) to consolidate`. Print this warning line immediately after the Run Context Header.
   - `Config: inferred (<remote>)` if neither config file exists and `git remote -v` resolves a GitHub/GitLab remote (if multiple remotes exist, ask the user which remote to target).
   - `Config: none (initializing)` if neither exists.
   - Print 1 line:
     `setup-flow | Config: <source> | Branch: <branch-or-fallback>`
     where `<source>` is `.agents/work-tracking.md`, `.claude/work-tracking.md`, `inferred (<remote>)`, or `none (initializing)`.
3. **Probe tracker CLI/MCP & capabilities:**
   - Check installed tracker CLI/MCP (`gh`, `glab`, or user-specified `custom` CLI/MCP), authentication status, target repo/board binding, label/state management permissions, PR/MR join availability, and `native_deps` (whether native blocking-dependency APIs work in this environment). When the tracker is label-capable and authenticated, probe existing repository labels via a single paginated query (`gh api repos/<owner>/<repo>/labels --paginate` or `glab api projects/<project>/labels --paginate`; `gh label list -R <owner>/<repo> --limit 1000 --json name` as an optional high-limit GitHub alternative).
   - If the chosen CLI/MCP is missing or unauthenticated, print concise install/auth instructions (never store credentials) and note whether the user wants to finish local file setup now or re-run after authenticating.
   - If Preflight detects missing label-write permission on a label-capable tracker, `Propose` warns, skips label creation (zero label-create API calls), and records `SKIPPED (UNSUPPORTED)`.
   - On `custom` CLIs/MCPs, explicitly disclose any unsupported operations (e.g., native dependency links or PR-link queries).

---

## 2. Collect Configuration

Read `./references/templates.md` and present prefilled defaults (from the resolved config file—`.agents/work-tracking.md` or `.claude/work-tracking.md`—or legacy files / inferred remote) to confirm or customize every customizable core field (`0–3`, `5–15`; field `4` `Workflow States` is a fixed `protocol constant`), plus optional `Schema: 1` keys (`16–17`, kept optional for backward compatibility with existing `Schema: 1` configs):

0. `Layout mode`: `multi-agent` (default: `./AGENTS.md` + `.agents/work-tracking.md`) or `claude-only` (`CLAUDE.md` + `.claude/work-tracking.md`). Prefill `claude-only` only when `.claude/work-tracking.md` exists and `.agents/work-tracking.md` does not; otherwise prefill `multi-agent`.
1. `Tracker`: `github`, `gitlab`, or `custom`
2. `Tooling`: `tool=<cli_or_mcp>; target=<repo_or_board_id>; native_deps=true|false`
3. `Untriaged Signal`: `missing workflow label` (default) or explicit board intake column
4. `Workflow States` *(fixed `Schema: 1` protocol constant — not customizable)*: `needs-info, ready:direct, ready:lite, ready:design`. Exempt from §2 customization and `Idempotent Merge Rules` user-custom preservation because downstream skills hardcode these four labels. If an existing config contains customized `Workflow States`, emit a warning advising manual migration of any legacy-labeled tracker issues and normalize the line back to `needs-info, ready:direct, ready:lite, ready:design` in `Propose`.
5. `Excluded Active/Terminal States`: `in-progress, in-review, done, closed`
6. `Ticket Types`: `bug, feature, enhancement, chore, docs, epic`
7. `Priority Labels`: `none` (default) or comma-separated ordered labels
8. `Passive WIP Signal`: `open linked PRs` (default) or custom signal
9. `Lite Planner`: free-text user-facing hint (e.g., `EGM Lite workflow` or `Host built-in plan mode`; printed verbatim by `triage` and `implement`, never auto-invoked)
10. `Full Planner`: free-text user-facing hint (e.g., `EGM design workflow`; printed verbatim by `triage` and `implement`, never auto-invoked)
11. `Specs Path`: `docs/designs/` (default)
12. `Linking Rule`: `Blocked by <ID>, Parent: <ID>, Related to <ID>, Supersedes <ID>` (for `native_deps=false`; also written as prose `Blocked by` by `to-tickets` at creation and `triage` when blockers are discovered)
13. `ID Pattern`: `none` (default) or custom regex override for non-standard ticket keys. Validate any non-`none` custom value before `Propose` via JavaScript `RegExp` compilation: reject `/.../` delimiters/flags, reject literal control characters or newlines, require whole-key anchoring and reject ungrouped top-level `|` alternation (require `^(?:...)$` grouping whenever `|` is used), and apply heuristic safeguards rejecting whitespace/path-separator/wildcard-catchall patterns (`\s`, `/`, `^.*$`, `^.+$`) and nested quantifiers (e.g., `(a+)+`), noting these are heuristic safeguards rather than a full ReDoS proof. On failure, explain the rule and re-prompt with examples (`^[A-Z][A-Z0-9]+-\d+$`, `^(?:PROJ|OPS)-\d+$`).
14. `Max Backlog Scan`: `150` (default)
15. `Stale Days`: `30` (default)
16. `Decision Label` *(optional)*: `needs-decision` (default for brand-new configs unless opted out to `none`; kept outside `Workflow States`) or `none` (skip probing and tagging a `Decision Label`). For existing `Schema: 1` configs omitting `Decision Label`, keep the key omitted from the config file unless explicitly confirmed (its effective default for label initialization remains `needs-decision` unless explicitly `none`). Validate that any non-`none` `Decision Label` is disjoint (case-insensitively) from `Workflow States`, `Excluded Active/Terminal States`, `Ticket Types`, and `Priority Labels`, re-prompting on any collision.
17. `Max Debate Rounds` *(optional)*: `2` (default; positive integer cap for `autopilot` Stage 2 Debate)

Also ask the user:
- **Mode switch cleanup (only if files from the other layout exist—e.g., `.agents/work-tracking.md` or `## Work Tracking` in `./AGENTS.md` when choosing `claude-only`, or `.claude/work-tracking.md` or `## Work Tracking` in `./CLAUDE.md` / `.claude/CLAUDE.md` when choosing `multi-agent`):** whether to delete the stale config file and `## Work Tracking` section (plus any stale `@AGENTS.md` / `@../AGENTS.md` import line when `./AGENTS.md` is deleted or becomes empty) per `./references/templates.md` (recommended) or keep them (which triggers `CONFIG_CONFLICT` warnings in downstream skills). Prefill the new config from the old values.
- **Existing `CLAUDE.md` opt-in (`multi-agent` mode only, and only if `./CLAUDE.md` or `.claude/CLAUDE.md` already exists and lacks the import):** evaluate post-cleanup emptiness first—if approved mode-switch cleanup will leave `./CLAUDE.md` or `.claude/CLAUDE.md` empty (whitespace-only) and delete it, suppress this opt-in prompt for that file. Otherwise (when non-`Work Tracking` content remains or cleanup is declined), ask whether to insert `@AGENTS.md` (in `./CLAUDE.md`) or `@../AGENTS.md` (in `.claude/CLAUDE.md`) at the top of that file. Never create `CLAUDE.md` or `.claude/CLAUDE.md` for import purposes, and never propose this import in `claude-only` mode.
- **Legacy files (only if detected):** whether to archive to `.agents/archive/` (multi-agent) or `.claude/archive/` (claude-only), remove, or keep them.
- **Workflow labels (if tracker supports labels and CLI/MCP is authenticated):** whether to initialize missing labels (diffed against the §1.3 single paginated label query) for:
  - `Workflow States` (`needs-info`, `ready:direct`, `ready:lite`, `ready:design`),
  - non-native `Excluded Active/Terminal States` (skip this category whenever `Untriaged Signal` is not `missing workflow label`, e.g., `column:...` or `status:...`; skip native tracker issue states case-insensitively—`open`/`closed` on GitHub, `opened`/`closed` on GitLab—and on label-capable `custom` trackers assume no native states unless confirmed by the user, offering `in-progress`, `in-review`, `done`, etc.),
  - `Ticket Types`,
  - configured `Priority Labels` (when non-`none`), and
  - effective `Decision Label`: the configured `Decision Label` value when set and non-`none`; `needs-decision` when omitted from an existing `Schema: 1` config; skipped only when explicitly `none`. (If Preflight §1.3 detected missing label-write permission, skip prompting and warn in `Propose`.)

---

## 3. Propose -> Approve -> Apply

### Propose (Preview)
Present a single consolidated preview before writing anything (sanitizing control characters, ANSI escape sequences, and unsafe HTML in any values prefilled from legacy files or remote tracker metadata):
- Full proposed config file (`Schema: 1`) at the mode's `<config-path>` (`.agents/work-tracking.md` for `multi-agent` or `.claude/work-tracking.md` for `claude-only`) using `./references/templates.md`, preserving any existing custom `## Notes` or repository notes idempotently. If an existing config had customized `Workflow States`, display the legacy-issue migration warning and normalize `Workflow States` back to `needs-info, ready:direct, ready:lite, ready:design`. For existing `Schema: 1` configs omitting `Decision Label`, keep `Decision Label` omitted from the config file unless explicitly confirmed.
- Exact 4-line `## Work Tracking` block (with `- **Config:**` pointing to `<config-path>`) for the mode's passive rules target file (`./AGENTS.md` for `multi-agent`; for `claude-only`, the `CLAUDE.md`—`./CLAUDE.md` or `.claude/CLAUDE.md`—that already contains `## Work Tracking`, preferring `./CLAUDE.md` and removing any duplicate section from `.claude/CLAUDE.md` if both contain it, else existing `./CLAUDE.md`, else existing `.claude/CLAUDE.md`, else create `./CLAUDE.md`), showing diff against the existing file if present (preserving unrelated sections and explicitly flagging any non-blank lines in the replaced range beyond the known 4-line block before approval) or marking it as a new file creation.
- Proposed mode-switch stale counterpart removals (config file, `## Work Tracking` section—explicitly flagging any non-blank lines in the removed range beyond the known 4-line block before approval, deleting any passive-rules file left whitespace-only after removal, and any stale `@AGENTS.md` / `@../AGENTS.md` import line when `./AGENTS.md` becomes empty/deleted), if applicable and approved.
- Exact 1-line `@AGENTS.md` or `@../AGENTS.md` top insertion diff **only** in `multi-agent` mode for already-existing `./CLAUDE.md` / `.claude/CLAUDE.md` where the user opted in—suppress this insertion preview whenever approved mode-switch cleanup will delete that file.
- Proposed legacy file archive (`.agents/archive/...` in `multi-agent` or `.claude/archive/...` in `claude-only`) or removal paths, if approved.
- Proposed workflow label creation list covering missing labels across `Workflow States`, non-native `Excluded Active/Terminal States` (when `Untriaged Signal` is `missing workflow label`, skipping `open`/`closed` on GitHub and `opened`/`closed` on GitLab case-insensitively and confirming any native states on `custom`), `Ticket Types`, configured `Priority Labels` (when non-`none`), and effective `Decision Label` (the configured `Decision Label` value when set and non-`none`; `needs-decision` when omitted from an existing `Schema: 1` config; skipped only when explicitly `none`). When `Decision Label` is omitted from an existing `Schema: 1` config, explain that `needs-decision` is offered because `autopilot` uses it as the effective default. If Preflight (§1.3) detected missing label-write permission, warn, skip label creation (zero label-create API calls), and record `SKIPPED (UNSUPPORTED)`.

### Approve
Wait for explicit user confirmation before making any local file writes or remote label calls.

### Apply
1. Write `<config-path>` (`.agents/work-tracking.md` or `.claude/work-tracking.md`) and the mode's passive rules target file (`./AGENTS.md` for `multi-agent`, or the selected `./CLAUDE.md` / `.claude/CLAUDE.md` per `./references/templates.md` for `claude-only`).
2. Apply mode-switch stale counterpart removals only if explicitly approved: delete the stale counterpart config file, remove the stale `## Work Tracking` section per `./references/templates.md` §4 (deleting that file only if removing `## Work Tracking` leaves it whitespace-only), and remove any stale passive-rules import line if `./AGENTS.md` was deleted or emptied.
3. In `multi-agent` mode only, insert `@AGENTS.md` / `@../AGENTS.md` at the top of already-existing `./CLAUDE.md` and/or `.claude/CLAUDE.md` only if explicitly approved and still present after step 2. Never recreate a `CLAUDE.md` or `.claude/CLAUDE.md` deleted as empty in step 2; if an import target was removed in step 2, record `SKIPPED (ALREADY_DONE)`.
4. Archive (`.agents/archive/...` or `.claude/archive/...`) or remove legacy files only if explicitly approved.
5. Create approved missing workflow labels (`Workflow States`, non-native `Excluded Active/Terminal States`, `Ticket Types`, configured `Priority Labels` when non-`none`, and effective `Decision Label` when not explicitly `none`) via `--` / JSON payloads (if Preflight lacked label-write permission, perform zero label-create API calls and record `SKIPPED (UNSUPPORTED)`):
   - Treat **only** GitHub `422` with `already_exists` error code or GitLab `409 Conflict` (label already exists) as idempotent (`SKIPPED (ALREADY_DONE)`); record any other `422` validation error as `ERROR`.
   - On runtime `401`, `403`, `429`, expired auth, or unreachable API, trip `CIRCUIT_OPEN` immediately, abort remaining label creation calls without rolling back valid local file writes, and mark all remaining unapplied labels `SKIPPED (CIRCUIT_OPEN)`.

---

## 4. Execution Receipt & Next Steps

Emit an Execution Receipt table summarizing every applied or skipped action (the `write config` row uses the mode's `<config-path>`, `.agents/work-tracking.md` or `.claude/work-tracking.md`). Allowed outcome tokens: `APPLIED`, `SKIPPED (CIRCUIT_OPEN)`, `SKIPPED (UNSUPPORTED)`, `SKIPPED (MANUAL)`, `SKIPPED (ALREADY_DONE)`, `ERROR`. When label initialization is planned or run, include a `create labels` batch summary row plus per-label failure or skip detail (`SKIPPED (ALREADY_DONE)`, `SKIPPED (CIRCUIT_OPEN)`, `SKIPPED (UNSUPPORTED)`, `ERROR`):

| target_id | operation | outcome | URL/path | error/resume detail |
| --- | --- | --- | --- | --- |
| `.agents/work-tracking.md` | write config | APPLIED | `.agents/work-tracking.md` | `Schema: 1` |

Finish with harness-neutral next-step options (never auto-invoke another skill):
- To triage open issues: `run triage (/kinasr-skills:triage or /triage)`
- To audit the backlog graph: `run backlog-audit (/kinasr-skills:backlog-audit or /backlog-audit)`
- To slice a design spec into tickets: `run to-tickets (/kinasr-skills:to-tickets or /to-tickets)`

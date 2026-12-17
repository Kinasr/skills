# Setup Flow Templates

Reference templates for `setup-flow`. Target-repository files created or updated from these templates depend on the chosen **Layout mode**:
- **Multi-agent mode (default):** `.agents/work-tracking.md` and `./AGENTS.md` (plus optional opt-in import in an already-existing `./CLAUDE.md` or `.claude/CLAUDE.md`).
- **Claude-only mode:** `.claude/work-tracking.md` and `./CLAUDE.md` (or an already-existing `.claude/CLAUDE.md`).

---

## 1. Work-Tracking Config (`Schema: 1`)

- **Multi-agent mode path:** `.agents/work-tracking.md`
- **Claude-only mode path:** `.claude/work-tracking.md`

Read strictly on demand by work-tracking skills (`setup-flow`, `triage`, `backlog-audit`, `to-tickets`, `handoff`, `go-ahead`, `implement`, `autopilot`). Never auto-loaded on general coding turns.

```markdown
# Work Tracking Config

Schema: 1

- **Tracker:** <github | gitlab | custom>
- **Tooling:** tool=<gh | glab | mcp:<server> | cli:<bin>>; target=<owner/repo | project_id | board_id>; native_deps=<true | false>
- **Untriaged Signal:** <missing workflow label | column:<Intake>>
- **Workflow States:** needs-info, ready:direct, ready:lite, ready:design
- **Excluded Active/Terminal States:** in-progress, in-review, done, closed
- **Ticket Types:** bug, feature, enhancement, chore, docs, epic
- **Priority Labels:** <none | priority:p0, priority:p1, priority:p2>
- **Passive WIP Signal:** <open linked PRs | custom signal>
- **Lite Planner:** <EGM Lite workflow>
- **Full Planner:** <EGM design workflow>
- **Specs Path:** docs/designs/
- **Linking Rule:** Blocked by <ID>, Parent: <ID>, Related to <ID>, Supersedes <ID>
- **ID Pattern:** <none | custom regex e.g. ^[A-Z][A-Z0-9]+-\d+$>
- **Max Backlog Scan:** 150
- **Stale Days:** 30
- **Decision Label:** <needs-decision | none>
- **Max Debate Rounds:** 2
```

### Field Notes & Defaults

- **Tracker:** `github`, `gitlab`, or `custom`.
- **Tooling:**
  - `github` default: `tool=gh; target=<owner/repo>; native_deps=false` (set `native_deps=true` only if the probed GitHub CLI/MCP supports native issue blocking dependencies in your environment).
  - `gitlab` default: `tool=glab; target=<group/project>; native_deps=false` (set `native_deps=true` only if linked-issue blocking APIs are available and verified).
  - `custom`: specify the CLI binary or MCP server name, target board/project identifier, and probed `native_deps=true|false`.
- **Untriaged Signal:** `missing workflow label` (default for label-based trackers; matches open tickets holding none of `Workflow States` and not in `Excluded Active/Terminal States`), or an explicit intake column/status for board trackers (e.g., `status:Triage`).
- **Workflow States:** Fixed, non-customizable `Schema: 1` `protocol constant` values (`needs-info, ready:direct, ready:lite, ready:design`). Retained in `Schema: 1` config files for parser compatibility, but exempt from §2 customization and `Idempotent Merge Rules` user-custom preservation. If an existing config contains customized `Workflow States`, emit a warning advising manual migration of any legacy-labeled tracker issues and normalize the field back to `needs-info, ready:direct, ready:lite, ready:design` in `Propose`.
- **Priority Labels:** Defaults to `none`. When set (comma-separated, highest priority first), `triage` and `backlog-audit` order **Actionable Frontier** items `bug` first, then by `Priority Labels` order, then oldest `updated_at`.
- **Lite Planner / Full Planner:** Free-text user-facing hints printed verbatim by `triage` and `implement` when routing to `ready:lite` or `ready:design`. Skills never auto-invoke planners.
- **Linking Rule:** Prose link tokens used in ticket bodies when `native_deps=false` (and written alongside native links at ticket creation by `to-tickets` and when `triage` discovers `Blocked by` edges).
- **ID Pattern:** `none` uses built-in allowlists (`#N` / `^\d+$` after stripping `#`, and `^[A-Z][A-Z0-9]+-\d+$`). Provide a custom regex here if the tracker uses another ticket key format. Before `Propose`, validate any non-`none` custom `ID Pattern` via JavaScript `RegExp` compilation: reject `/.../` delimiters/flags, reject literal control characters or newlines, require whole-key anchoring and reject ungrouped top-level `|` alternation (require `^(?:...)$` grouping whenever `|` is used), and apply heuristic safeguards rejecting whitespace/path-separator/wildcard-catchall patterns (`\s`, `/`, `^.*$`, `^.+$`) and nested quantifiers such as `(a+)+` (noting these are heuristic safeguards rather than a full ReDoS proof). Re-prompt on failure with valid examples (`^[A-Z][A-Z0-9]+-\d+$`, `^(?:PROJ|OPS)-\d+$`). *(Guidance: composite embeddings such as branch names `implement/<id>-<slug>` or `autopilot/<id>-<slug>` strip outer `^`/`$` and wrap in `(?:...)` without requiring downstream skill edits.)*
- **Decision Label:** *(Optional `Schema: 1` key)* Defaults to `needs-decision` for brand-new configs (or `none` if opted out); kept outside and disjoint (case-insensitively) from `Workflow States`, `Excluded Active/Terminal States`, `Ticket Types`, and `Priority Labels`, and used by `autopilot` for escalated Decision Tickets (paired with `needs-info` when available). When omitted from an existing `Schema: 1` config, keep the key omitted from the config file unless explicitly confirmed, while offering `needs-decision` during tracker label initialization (`autopilot`'s effective default). Set explicitly to `none` to skip probing and tagging a `Decision Label` and use `needs-info` alone.
- **Max Debate Rounds:** *(Optional `Schema: 1` key)* Positive integer cap for `autopilot` Stage 2 Debate rounds; defaults to `2` when omitted.

### Idempotent Merge Rules

When updating the mode's existing config file (`.agents/work-tracking.md` or `.claude/work-tracking.md`, or migrating values from the other layout's config file):
1. Update existing `- **Key:** value` lines in place (or add missing required `Schema: 1` core keys) with user-confirmed values, except `Workflow States` which is a fixed `protocol constant` (`needs-info, ready:direct, ready:lite, ready:design`)—exempt from user-custom preservation and always normalized back to those canonical four values (with a legacy-issue migration warning if an existing config differed). Exempt optional `Schema: 1` keys (`Decision Label`, `Max Debate Rounds`) from forced insertion into existing `Schema: 1` configs unless already present or explicitly confirmed by the user.
2. Preserve any existing `## Notes` section or extra repository-specific bullet/notes verbatim unless the user explicitly asks to edit or remove them.

---

## 2. Passive Block (4-Line Block)

### Target File Selection

| Layout mode | Target file |
| --- | --- |
| `multi-agent` (default) | `./AGENTS.md` |
| `claude-only` | Existing `./CLAUDE.md` or `.claude/CLAUDE.md` that already contains `## Work Tracking` (if both do, prefer `./CLAUDE.md` and propose removing the duplicate section from `.claude/CLAUDE.md`); else existing `./CLAUDE.md`; else existing `.claude/CLAUDE.md`; else create `./CLAUDE.md` |

Always-on passive rules for coding turns. Keep this block strictly at these 4 lines (heading + 3 rules), setting `- **Config:**` to the mode's config path (`.agents/work-tracking.md` or `.claude/work-tracking.md`):

```markdown
## Work Tracking
- **Closing Rule:** `Closes #<N>` in PR body | tracker key in branch/PR title
- **Pre-Implementation Check:** `ready:direct` means scope-ready only; verify all `Blocked by` items are closed and check merged upstream diffs before coding
- **Config:** `<.agents/work-tracking.md | .claude/work-tracking.md>`
```

### Target File Merge Rules

- If the target file does not exist, create it with the 4-line `## Work Tracking` block above.
- If the target file already exists without `## Work Tracking`, append the 4-line block cleanly (separated by a blank line).
- If the target file already has a `## Work Tracking` section, replace only from `## Work Tracking` up to (not including) the next CommonMark ATX heading of level <= 2 (`# ` or `## ` with at most 3 leading spaces, outside fenced code blocks) or EOF, leaving all other sections untouched. Setext headings and `---` thematic breaks are **not** section boundaries; in `Propose`, explicitly flag any non-blank lines in the replaced range beyond the known 4-line block before approval.
- For `gitlab` or `custom` trackers where `Closes #<N>` differs (e.g., Jira/Linear key or custom closing keyword), adapt only the value of `Closing Rule` if requested by the user while keeping the exact 4-line structure.

---

## 3. Opt-In `CLAUDE.md` / `.claude/CLAUDE.md` Import (Multi-Agent Mode Only)

Claude Code ignores `./AGENTS.md` when `./CLAUDE.md` or `.claude/CLAUDE.md` exists unless imported.

- **Precondition:** Multi-agent mode only; never propose or insert this import in `claude-only` mode. Only propose this edit when `./CLAUDE.md` or `.claude/CLAUDE.md` **already exists**, will not be deleted as empty (whitespace-only) by approved mode-switch cleanup, lacks the import line, and the user **explicitly opts in**. **Never create** `./CLAUDE.md` or `.claude/CLAUDE.md` for import purposes.
- **Root `./CLAUDE.md`:** Insert at the top of the file (unless already present):

```markdown
@AGENTS.md
```

- **`.claude/CLAUDE.md`:** Insert at the top of the file (unless already present):

```markdown
@../AGENTS.md
```

---

## 4. Mode Switch Cleanup (When Counterpart Layout Files Exist)

When the user switches layout modes and files from the other layout already exist, prefill configuration values from the old config file and offer to clean up the stale counterpart (recommended) or keep both (which triggers `CONFIG_CONFLICT` warnings in downstream skills):

- **Switching `multi-agent` -> `claude-only`:** Stale counterpart artifacts are `.agents/work-tracking.md` and the `## Work Tracking` section in `./AGENTS.md`. Only treat an `@AGENTS.md` / `@../AGENTS.md` import line in `./CLAUDE.md` or `.claude/CLAUDE.md` as stale if `./AGENTS.md` is deleted or becomes empty after cleanup; otherwise keep the import line.
- **Switching `claude-only` -> `multi-agent`:** Stale counterpart artifacts are `.claude/work-tracking.md` and the `## Work Tracking` section in `./CLAUDE.md` or `.claude/CLAUDE.md`.
- **Section & File Removal Rules:** Remove a stale `## Work Tracking` section from `## Work Tracking` up to (not including) the next CommonMark ATX heading of level <= 2 (`# ` or `## ` with at most 3 leading spaces, outside fenced code blocks) or EOF, preserving all other sections (Setext headings and `---` thematic breaks are **not** section boundaries; in `Propose`, explicitly flag any non-blank lines in the removed range beyond the known 4-line block before approval). Delete a stale passive-rules file (`./AGENTS.md`, `./CLAUDE.md`, or `.claude/CLAUDE.md`) **only** if removing `## Work Tracking` leaves it completely empty (whitespace only). Never delete a `./CLAUDE.md` or `.claude/CLAUDE.md` that holds an `@AGENTS.md` / `@../AGENTS.md` import when the target mode is `multi-agent`. In `Apply`, execute mode-switch stale counterpart removals before any opt-in `@AGENTS.md` / `@../AGENTS.md` insertion, and never recreate a file deleted as empty.

---

## 5. Legacy File Handling & Workflow Label Initialization

- **Legacy files:** If pre-existing tracking instructions/configs exist under `.github/` or `docs/agents/` (or paths indicated by the user), read them to prefill defaults above, then offer in the approval preview to either:
  - Archive to `.agents/archive/<original-relative-path>` (multi-agent mode) or `.claude/archive/<original-relative-path>` (claude-only mode), or
  - Remove the obsolete legacy file, or
  - Leave untouched.
- **Workflow Labels (`github` / `gitlab` / label-capable `custom`):** Probe existing labels once via a single paginated query (`gh api repos/<owner>/<repo>/labels --paginate` or `glab api projects/<project>/labels --paginate`; `gh label list -R <owner>/<repo> --limit 1000 --json name` as an optional high-limit GitHub alternative). Propose creating any missing labels from:
  1. `Workflow States` (`needs-info`, `ready:direct`, `ready:lite`, `ready:design`),
  2. non-native `Excluded Active/Terminal States` (skip this category whenever `Untriaged Signal` is not `missing workflow label`, e.g., `column:...` or `status:...`; skip native tracker issue states case-insensitively—`open`/`closed` on GitHub, `opened`/`closed` on GitLab—and on label-capable `custom` trackers assume no native states unless confirmed by the user, creating `in-progress`, `in-review`, `done`, etc.),
  3. `Ticket Types` (`bug`, `feature`, `enhancement`, `chore`, `docs`, `epic`),
  4. configured `Priority Labels` (when non-`none`), and
  5. effective `Decision Label` (the configured `Decision Label` value when set and non-`none`; `needs-decision` when omitted from an existing `Schema: 1` config; skipped only when explicitly `none`).
  Create approved labels using safe `--` / JSON arguments:
  - If Preflight (§1.3) detects missing label-write permission, `Propose` warns, skips label creation (zero label-create API calls), and records `SKIPPED (UNSUPPORTED)`.
  - During `Apply`, treat **only** GitHub `422` (`already_exists` error code) or GitLab `409 Conflict` (label already exists) as idempotent (`SKIPPED (ALREADY_DONE)`); record other `422` validation errors as `ERROR`.
  - On runtime `401`, `403`, `429`, expired auth, or unreachable API, trip `CIRCUIT_OPEN` immediately, abort remaining label creation calls without rolling back valid local file writes, and mark remaining unapplied labels `SKIPPED (CIRCUIT_OPEN)`.

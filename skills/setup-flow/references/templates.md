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
- **Priority Labels:** Defaults to `none`. When set (comma-separated, highest priority first), `triage` and `backlog-audit` order **Actionable Frontier** items `bug` first, then by `Priority Labels` order, then oldest `updated_at`.
- **Lite Planner / Full Planner:** Free-text user-facing hints printed verbatim by `triage` and `implement` when routing to `ready:lite` or `ready:design`. Skills never auto-invoke planners.
- **Linking Rule:** Prose link tokens used in ticket bodies when `native_deps=false` (and written alongside native links at ticket creation by `to-tickets` and when `triage` discovers `Blocked by` edges).
- **ID Pattern:** `none` uses built-in allowlists (`#N` / `^\d+$` after stripping `#`, and `^[A-Z][A-Z0-9]+-\d+$`). Provide a regex here if the custom tracker uses another ticket key format.
- **Decision Label:** *(Optional `Schema: 1` key)* Defaults to `needs-decision` when omitted or enabled; kept outside `Workflow States` (to avoid `STATE_CONFLICT`) and used by `autopilot` for escalated Decision Tickets (paired with `needs-info` when available). Set to `none` to skip probing and tagging a `Decision Label` and use `needs-info` alone.
- **Max Debate Rounds:** *(Optional `Schema: 1` key)* Positive integer cap for `autopilot` Stage 2 Debate rounds; defaults to `2` when omitted.

### Idempotent Merge Rules

When updating the mode's existing config file (`.agents/work-tracking.md` or `.claude/work-tracking.md`, or migrating values from the other layout's config file):
1. Update existing `- **Key:** value` lines in place (or add missing required `Schema: 1` core keys) with user-confirmed values. Exempt optional `Schema: 1` keys (`Decision Label`, `Max Debate Rounds`) from forced insertion into existing `Schema: 1` configs unless already present or explicitly confirmed by the user.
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
- If the target file already has a `## Work Tracking` section, replace only from `## Work Tracking` up to (not including) the next `## ` heading or EOF, leaving all other sections untouched.
- For `gitlab` or `custom` trackers where `Closes #<N>` differs (e.g., Jira/Linear key or custom closing keyword), adapt only the value of `Closing Rule` if requested by the user while keeping the exact 4-line structure.

---

## 3. Opt-In `CLAUDE.md` / `.claude/CLAUDE.md` Import (Multi-Agent Mode Only)

Claude Code ignores `./AGENTS.md` when `./CLAUDE.md` or `.claude/CLAUDE.md` exists unless imported.

- **Precondition:** Multi-agent mode only; never propose or insert this import in `claude-only` mode. Only propose this edit when `./CLAUDE.md` or `.claude/CLAUDE.md` **already exists**, lacks the import line, and the user **explicitly opts in**. **Never create** `./CLAUDE.md` or `.claude/CLAUDE.md` for import purposes.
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
- **Section & File Removal Rules:** Remove a stale `## Work Tracking` section from `## Work Tracking` up to (not including) the next `## ` heading or EOF, preserving all other sections. Delete a stale passive-rules file (`./AGENTS.md`, `./CLAUDE.md`, or `.claude/CLAUDE.md`) **only** if removing `## Work Tracking` leaves it completely empty (whitespace only). Never delete a `./CLAUDE.md` or `.claude/CLAUDE.md` that holds an `@AGENTS.md` / `@../AGENTS.md` import when the target mode is `multi-agent`.

---

## 5. Legacy File Handling & Workflow Label Initialization

- **Legacy files:** If pre-existing tracking instructions/configs exist under `.github/` or `docs/agents/` (or paths indicated by the user), read them to prefill defaults above, then offer in the approval preview to either:
  - Archive to `.agents/archive/<original-relative-path>` (multi-agent mode) or `.claude/archive/<original-relative-path>` (claude-only mode), or
  - Remove the obsolete legacy file, or
  - Leave untouched.
- **Workflow Labels (`github` / `gitlab` / label-capable `custom`):** Propose creating any missing labels from `Workflow States` (`needs-info`, `ready:direct`, `ready:lite`, `ready:design`), `Ticket Types` (`bug`, `epic`, etc.), configured `Priority Labels`, and configured `Decision Label` (e.g., `needs-decision`, when non-`none`) using safe `--` / JSON arguments after approval. If the probed token lacks label-creation permissions, warn and skip label creation without blocking local file writes.

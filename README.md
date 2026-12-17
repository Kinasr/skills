# Kinasr Skills (`kinasr-skills`)

Work-orchestration and session-hygiene skills around AI coding agents and external planners.

## Scope Boundary

`kinasr-skills` coordinates repository work-tracking setup, ticket triage, single-repo backlog dependency auditing, post-plan ticket slicing, parallel `ready:direct` wave execution across isolated worktrees (with one fresh-context read-only Adversarial PR Review pass and single combined `Closing Rule` PR creation), single-ticket implementation with a capped fresh-context review-and-fix loop (`implement`), intent-locked autonomous feature delivery from a raw idea, ticket, or `--resume` target through scoped design, Goldfish and cross-model Debate review, `<= 5` sequential slices, and one manual-merge PR (`autopilot`), and git-grounded session handoffs. Worker coding practices, TDD workflows, debugging, commit-message styles, and user-defined PR body templates remain unscripted/manual for the host coding agent and user; `implement` and `autopilot` write only their own fixed PR body sections. PR merging remains manual except `implement --merge <PR>`, which merges a PR on an `implement/<id>-*` branch (never `autopilot/*` branches) only when the user runs it and confirms.

- **Zero symlinks:** Self-contained `skills/<name>/` directories compatible with macOS, Linux, and Windows checkouts as well as standalone directory copies.
- **Explicit user control:** All eight skills declare `disable-model-invocation: true`, never auto-invoke each other, and enforce `Propose -> Approve -> Apply` with execution receipts on mutating writes.

---

## 8-Skill Lifecycle & Planners

| Skill | Purpose |
| --- | --- |
| `setup-flow` | Initialize or idempotently update `.agents/work-tracking.md` + `./AGENTS.md` (default) or Claude-only `.claude/work-tracking.md` + `CLAUDE.md`, opt-in imports, and workflow, non-native lifecycle, type, priority, and decision labels. |
| `triage` | Classify 1 ticket or a bounded batch (`<=10` tickets in topological waves) into `needs-info`, `ready:direct` (with a 3-line plan), `ready:lite`, or `ready:design`, recording `Blocked by` edges. |
| `backlog-audit` | Run a bounded single-repo dependency graph, open PR/WIP, conflict, and staleness audit without deep code reads; separates **Actionable Frontier**, **Active WIP (Open PR / In-Progress)**, and **Blocked Queue**; reports a compact summary, numbered fixes, and next steps by default (`detailed` for full queue tables). |
| `to-tickets` | Slice a finished design spec or inline Lite plan into vertical `ready:direct` tickets in topological order without mutating existing tickets (supports `--resume`). |
| `go-ahead` | *(Optional)* Orchestrate unblocked `ready:direct` ticket waves across isolated worktrees, run one read-only Adversarial PR Review pass, open one combined PR (`Closing Rule`, never auto-merging), and propose untriaged `bug`-only out-of-scope issues (supports `--resume`). |
| `implement` | *(Optional)* Implement one `ready:direct` ticket, or one `ready:lite` ticket with the plan file from your `Lite Planner` (`implement <id> --plan <plan-file>`), in the current session, run up to 3 fresh-context read-only review rounds with at most 2 fix passes, push the reviewed commit once to a ready or draft PR (`Closing Rule`), and squash-merge only on `implement --merge <PR>` with confirmation. |
| `handoff` | Print a git-grounded session handoff snapshot directly to chat first, and optionally preview a `[REDACTED]` secret-scrubbed remote ticket comment for approval before posting. |
| `autopilot` | *(Optional)* Deliver one bounded feature from a raw idea, tracker ticket, or `--resume` target via adaptive intent lock, auto-routing (`direct` \| `lite` \| `design`), Stage 1 Goldfish and Stage 2 cross-model `delegate-skills` Debate, `<= 5` sequential slices on `autopilot/<id>-<slug>`, 3-round host-subagent code review, and one manual-merge PR (`Closing Rule`). |

### Skill Selection Matrix

| Skill | Starting State | Scope & Execution Model |
| --- | --- | --- |
| `implement` | One triaged `ready:direct` ticket, or one `ready:lite` ticket with an existing user `--plan` file | Single-ticket implementation in the current session, up to 3 review rounds, 1 PR, and optional `implement --merge <PR>` |
| `go-ahead` | Multiple unblocked `ready:direct` tickets already sliced on the tracker | Topological parallel waves across isolated git worktrees, 1 PR review pass, and 1 combined manual-merge PR |
| `autopilot` | A raw feature idea, an untriaged or `needs-info` ticket, or a triaged feature needing end-to-end design, cross-model debate, and delivery | Adaptive intent intake, initial auto-route, Lite/Full design + Goldfish & Debate review, `<= 5` sequential slices on `autopilot/<id>-<slug>`, and 1 manual-merge PR |

### Pairing with Planners

By default, `kinasr-skills` pairs smoothly with [EGM (Elephant-Goldfish Model)](https://github.com/google/elephant-goldfish-model) for both full design (`ready:design`, the EGM design workflow) and light design (`ready:lite`, EGM Lite). You can swap `Lite Planner` and `Full Planner` in your work-tracking config to any free-text workflow hint—`triage`, `backlog-audit`, and `implement` print those configured hints verbatim and never hardcode or auto-invoke planner slash commands. For a `ready:lite` ticket, run the `Lite Planner` yourself, stop once its plan file is written, then pass that file to `implement <id> --plan <plan-file>`.

---

## Harness Support, Installation, Upgrades & Invocation

### Verification Status (Planned vs. Executed)

| Target | Status | Post-Release Plan | Notes |
| --- | --- | --- | --- |
| **Antigravity CLI (`agy`)** | Executed (`2026-11-26`, `v0.1.0`) — see [#6](https://github.com/Kinasr/skills/issues/6) | Maintained | Verified clean `agy plugin install`, `agy plugin validate --strict` (5 skills, 0 errors), and live GitHub (`gh`) smoke checks across all 5 skills including `invoke_subagent` wave `triage` (`glab` skipped — not installed). |
| **Antigravity App** | Unverified (manual copy) | Maintained | Interactive command forms remain unverified until tested. |
| **Antigravity for IDEs / Standalone IDE** | Unverified interactive command forms | — | Standalone Antigravity IDE lacks `invoke_subagent`; batch `triage` warns, names the top-priority single-ticket command, and halts; `go-ahead` names the top-ranked unblocked `ready:direct` ticket and halts; `implement` and `autopilot` halt before reading repository source (`autopilot` via its Zero-Code-Read Subagent Probe). |
| **Claude Code** | Executed (`2026-11-26`, `v0.1.0`) — see [#8](https://github.com/Kinasr/skills/issues/8) | Maintained | Verified `claude plugin marketplace add Kinasr/skills && claude plugin install kinasr-skills@kinasr-skills` (Claude Code `2.1.323`, 5 skills, 0 parse errors) and live GitHub (`gh`) Dry-Run + approved `Apply` smoke checks across all 5 skills, including opt-in `CLAUDE.md` `@AGENTS.md` imports and `Explore` subagent `triage`. |
| **Codex CLI, Cursor, generic `skills/`** | Deferred to [#2](https://github.com/Kinasr/skills/issues/2) | Tracked in [#2](https://github.com/Kinasr/skills/issues/2) | `npx skills add Kinasr/skills --list` discovery verified (`2026-11-27`, `6` skills); full multi-harness packaging and runtime checks remain tracked in [#2](https://github.com/Kinasr/skills/issues/2). |

*(Built-in local Markdown file tracking is also deferred to [#1](https://github.com/Kinasr/skills/issues/1). Release `v0.2.0` adds `go-ahead` ([design spec](docs/designs/go-ahead.md)) with cross-OS CI validation passing across 6 skills; live runtime smoke checks for `go-ahead` on Antigravity CLI and Claude Code are pending post-release execution. Release `v0.3.0` makes the `backlog-audit` default report compact and action-oriented (summary, numbered fixes, next steps) with an opt-in `detailed` view. Release `v0.4.0` adds Claude-only setup mode (`CLAUDE.md` + `.claude/work-tracking.md`) to `setup-flow`, with `.agents/` → `.claude/` config resolution and `CONFIG_CONFLICT` warnings across all 6 skills. Release `v0.4.1` adds the reviewed design for a proposed 7th skill, `implement` ([design spec](docs/designs/implement.md)); no skill behavior changes. Release `v0.5.0` adds `implement` as the 7th skill: one `ready:direct` or `ready:lite` ticket, a single approval gate, up to 3 fresh-context read-only review rounds with at most 2 fix passes, one push to a ready or draft PR, and squash-merge only on `implement --merge <PR>`; live runtime smoke checks for `implement` are pending post-release execution. Release `v0.5.1` records those smoke checks (14 of 15 pass; required-checks merge untested on a free private repo) and fixes what they found in `implement`: branch slugs are computed by a command so `--merge` no longer refuses over-long branches, the PR body holds only the skill's own sections, and merge-mode halts get a defined receipt. Release `v0.5.2` makes EGM Lite the default `Lite Planner` hint, and `implement` now hands `ready:lite` planning to that planner: without a plan it halts with `NEEDS_PLAN` and prints the hint, and `implement <id> --plan <plan-file>` uses the planner's plan file at the gate. Release `v0.6.0` adds `autopilot` as the 8th skill ([design spec](docs/designs/autopilot.md)): intent-locked autonomous design (Lite/Full with two-stage Goldfish review and cross-model `delegate-skills` Debate) and sequential single-PR delivery with static repository validation and unit tests passing across 8 skills; live runtime smoke checks for `autopilot` on Antigravity CLI and Claude Code are pending post-release execution.)*

### Installation & Invocation

#### Antigravity CLI (`agy`)

```sh
agy plugin install https://github.com/Kinasr/skills
```

Invoke skills manually using `/kinasr-skills:<skill>` (for example: `/kinasr-skills:setup-flow`, `/kinasr-skills:triage`, `/kinasr-skills:backlog-audit`, `/kinasr-skills:to-tickets`, `/kinasr-skills:go-ahead`, `/kinasr-skills:implement`, `/kinasr-skills:handoff`, `/kinasr-skills:autopilot`).

#### Antigravity App (Manual Folder Copy)

Copy `plugin.json`, `README.md`, `LICENSE`, and `skills/` into your local Antigravity plugins directory:

- **macOS / Linux:** `~/.gemini/config/plugins/kinasr-skills/`
- **Windows:** `%USERPROFILE%\.gemini\config\plugins\kinasr-skills\`

> **Note:** Standalone Antigravity IDE lacks `invoke_subagent` (so batch `triage` halts with a single-ticket fallback notice, `go-ahead` halts with a top-1 `ready:direct` fallback notice, and `implement` and `autopilot` halt before reading repository source — `autopilot` via its Zero-Code-Read Subagent Probe), and interactive command forms in both Antigravity App and the Antigravity for IDEs extension remain unverified until tested.

#### Claude Code

```sh
claude plugin marketplace add Kinasr/skills && claude plugin install kinasr-skills@kinasr-skills
```

Invoke skills manually using `/kinasr-skills:<skill>`.

#### Generic / Standalone (`npx skills`)

Each skill directory (`skills/<name>/`) is self-contained and discoverable via the open Agent Skills CLI (`npx skills`):

```sh
# List discovered skills without installing
npx skills add Kinasr/skills --list

# Install all 8 skills interactively (choose target agents and scope)
npx skills add Kinasr/skills

# Install all 8 skills globally without prompts
npx skills add Kinasr/skills -g -y

# Install a single skill (for example, go-ahead)
npx skills add Kinasr/skills --skill go-ahead
```

> **Note:** Do not combine `npx skills` standalone installs with `agy plugin install` or `claude plugin install` on the same harness, or bare skill names will collide.

### Manual Upgrades & Conflicting Local Skills

- **Manual directory upgrades:** Before copying an updated release into `~/.gemini/config/plugins/kinasr-skills/` (or `%USERPROFILE%\.gemini\config\plugins\kinasr-skills\`), **delete the existing plugin directory first** so obsolete files do not remain behind.
- **Conflicting standalone local skills:** Because this plugin uses bare skill names (`setup-flow`, `triage`, `backlog-audit`, `to-tickets`, `go-ahead`, `implement`, `handoff`, `autopilot`), back up or remove any conflicting pre-existing standalone local skills (such as `~/.gemini/config/skills/triage/` or `~/.claude/skills/triage/`) to prevent shadowing or command collisions.

---

## Repository Configuration

To avoid loading tracker schemas on every coding turn, configuration is split between a compact always-on block (`./AGENTS.md` by default, or `CLAUDE.md` in Claude-only mode) and an on-demand file (`.agents/work-tracking.md` or `.claude/work-tracking.md`).

### Always-On Passive Rules (`./AGENTS.md` or `CLAUDE.md`)

A standalone 4-line block (heading plus 3 rules):

```markdown
## Work Tracking
- **Closing Rule:** `Closes #<N>` in PR body | tracker key in branch/PR title
- **Pre-Implementation Check:** `ready:direct` means scope-ready only; verify all `Blocked by` items are closed and check merged upstream diffs before coding
- **Config:** `.agents/work-tracking.md`
```

In Claude-only mode, the same 4-line block is written to `CLAUDE.md` with `- **Config:** .claude/work-tracking.md`.

### Opt-In `CLAUDE.md` Pointer

In the default multi-agent mode, Claude Code ignores `AGENTS.md` whenever `CLAUDE.md` exists unless explicitly imported. During onboarding, `setup-flow` probes for existing `./CLAUDE.md` and `.claude/CLAUDE.md` files—and **only when one already exists and you opt in**—proposes prepending `@AGENTS.md` (in `./CLAUDE.md`) or `@../AGENTS.md` (in `.claude/CLAUDE.md`) without creating a new `CLAUDE.md`.

### Claude-Only Mode (`CLAUDE.md` + `.claude/work-tracking.md`)

If you use Claude Code exclusively, choose `claude-only` during `setup-flow`:

- **Passive rules target:** `setup-flow` prefers the `CLAUDE.md` (`./CLAUDE.md` or `.claude/CLAUDE.md`) that already contains `## Work Tracking` (preferring `./CLAUDE.md` and offering to remove a duplicate section from `.claude/CLAUDE.md` if both contain it), else an existing `./CLAUDE.md`, else an existing `.claude/CLAUDE.md`, or creates `./CLAUDE.md` if neither exists (with `- **Config:** .claude/work-tracking.md`), without creating `./AGENTS.md` or `.agents/`.
- **Legacy archive location:** Detected legacy tracking files archive to `.claude/archive/` instead of `.agents/archive/`.
- **Config precedence & `CONFIG_CONFLICT`:** All skills check `.agents/work-tracking.md` first and fall back to `.claude/work-tracking.md`. If both exist, `.agents/work-tracking.md` wins and skills emit one `CONFIG_CONFLICT` warning pointing to `setup-flow`.
- **Switching modes:** Re-running `setup-flow` to switch between `multi-agent` and `claude-only` prefills the new config from your existing values and offers to remove the stale counterpart config and `## Work Tracking` section.

### On-Demand Skill Configuration (`.agents/work-tracking.md` or `.claude/work-tracking.md`)

Read strictly on demand by the 8 skills (`Schema: 1`):

```markdown
# Work Tracking Config

Schema: 1

- **Tracker:** github
- **Tooling:** tool=gh; target=owner/repo; native_deps=false
- **Untriaged Signal:** missing workflow label
- **Workflow States:** needs-info, ready:direct, ready:lite, ready:design
- **Excluded Active/Terminal States:** in-progress, in-review, done, closed
- **Ticket Types:** bug, feature, enhancement, chore, docs, epic
- **Priority Labels:** none
- **Passive WIP Signal:** open linked PRs
- **Lite Planner:** EGM Lite workflow
- **Full Planner:** Elephant-Goldfish Model (EGM)
- **Specs Path:** docs/designs/
- **Linking Rule:** Blocked by <ID>, Parent: <ID>, Related to <ID>, Supersedes <ID>
- **Max Backlog Scan:** 150
- **Stale Days:** 30
```

*(**`Workflow States` (`needs-info, ready:direct, ready:lite, ready:design`) are fixed `Schema: 1` protocol constants** — non-customizable in `setup-flow` and retained in the config file for backward compatibility. On label-capable trackers, `setup-flow` initializes missing labels across `Workflow States`, non-native `Excluded Active/Terminal States` [such as `in-progress`, `in-review`, `done`, skipping native `open`/`closed`/`opened`], `Ticket Types`, configured `Priority Labels` [when non-`none`], and effective `Decision Label` [the configured `Decision Label` value when set and non-`none`, `needs-decision` when omitted, or skipped when explicitly `none`]. Optional `- **ID Pattern:** ...` can be added for custom tracker keys after regex validation. `autopilot` also reads two optional repo-shared `Schema: 1` policy keys without breaking existing configs: `- **Decision Label:** needs-decision` [default `needs-decision` kept outside `Workflow States`, or `none` to use `needs-info` alone] and `- **Max Debate Rounds:** 2` [positive integer cap for Stage 2 Debate]. Optional external Stage 2 cross-model Debate lanes—`debate` and optional `debate-2`, restricted in v1 to `claude`, `agy`, `opencode`, and `codex`—are resolved from global/agent `delegate-setup` config rather than stored in `.agents/work-tracking.md` or `.claude/work-tracking.md`.)*

### Label-Creation Ownership

- **Two-tier label-creation contract:** Interactive planning/triage skills (`setup-flow`, `triage`, `to-tickets`) may preview and create approved missing labels under `Propose -> Approve -> Apply` (`setup-flow` initializes full lifecycle labels; `triage` and `to-tickets` only preview/create the subset of labels each skill assigns, preserving zero-config ergonomics), whereas autonomous/execution and audit skills (`implement`, `autopilot`, `go-ahead`, `backlog-audit`) are probe-only and never create labels (warning/omitting or recording `SKIPPED (UNSUPPORTED)` with manual/setup guidance; `handoff` is label-free).

### Zero-Config Fallback (`gh` / `glab`)

When no config file resolves (`.agents/work-tracking.md` and `.claude/work-tracking.md` are both absent), skills inspect `git remote -v` and authenticated `gh`/`glab` CLIs:

- If multiple GitHub or GitLab remotes exist (e.g., `origin` and `upstream`), the skill prompts you to disambiguate before continuing.
- On a matched repository, standard defaults are inferred (`native_deps=false` unless native blocking queries probe available, fixed `Workflow States` `needs-info, ready:direct, ready:lite, ready:design`, `Excluded Active/Terminal States` `in-progress, in-review, done, closed`, `epic` exclusion from the Actionable Frontier, `Passive WIP Signal` `open linked PRs`, and `docs/designs/`), and target-repo workflow labels are probed during Preflight.
- If neither a config file nor a remote matches, tracking skills halt and instruct you to run `setup-flow`—except `handoff`, which runs local-only without a tracker.

---

## Local Validation

Requires **Node.js 20+** (zero external npm dependencies). Run the repository validator and test suite locally:

```sh
node scripts/validate-repo.mjs && node --test scripts/validate-repo.test.mjs
```

Automated CI runs both commands across `ubuntu-latest`, `macos-latest`, and `windows-latest` on every push and pull request.

---

## License

MIT License — see [LICENSE](LICENSE) (`Copyright (c) 2026 kinasr`).

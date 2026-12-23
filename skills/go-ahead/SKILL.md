---
name: go-ahead
description: "Orchestrate one GitHub issue, multi-child spec, or local Markdown plan file across guarded branches/worktrees, then finish via land-loop."
license: MIT
disable-model-invocation: true
---

# `/go-ahead` — Single-Ticket or Spec Delivery Orchestrator

Deliver one plan source per run — never mixed — and finish every completed branch through `../../shared/references/land-loop.md`. Workers receive no coding-style, TDD, or commit-template prescriptions beyond orchestrator-owned `Work-Unit: <id>` trailers (and `Author-Model:` trailers: delegated tokens on delegated runs, or `<hostModel>` on host-native runs when known).

## CLI Flags

| Flag | Type / Default | Behavior |
| --- | --- | --- |
| `<target>` | required positional | One GitHub issue (`^#?[1-9]\d*$`) or one local Markdown plan file path (`./56` counts as a file path). |
| `--serial` | boolean (`false`) | Disables parallel worktrees; runs multi-unit specs serially directly on `spec/<id>` (host session or active implementer delegate, keeping local `node_modules`/caches). |
| `--implementer <delegate\|lane:<name>>` | optional (shared order) | When omitted, the implementer follows `../../shared/references/delegate-discovery.md` §5 (host-native when nothing is configured). Accepts `claude`/`claude-delegate`, `codex`/`codex-delegate`, `agy`/`agy-delegate`, `opencode`/`opencode-delegate`, or `lane:<name>` (`/^[A-Za-z0-9][A-Za-z0-9._-]*$/`). Dispatches via `../../shared/references/relay-write.md`. |
| `--implementer-model <model>` | string (optional) | Overrides a resolved lane's `model` (dropping lane `variant` on `opencode-delegate` if value contains `#`). |
| `--auto-merge` | boolean (`false`) | Forwarded to `land-loop.md` (`autoMergeRequested`). Approval Gate discloses `check-auto-merge.mjs` limits. |
| `--reviewer <delegate>` | string (optional) | Forwarded to `land-loop.md` (`explicitReviewer`). When omitted, the reviewer follows `../../shared/references/delegate-discovery.md` §5. |
| `--base <branch>` | string (auto) | Resolves via `origin/HEAD` (fallback `origin/main`, `origin/master`, or local `main`/`master`). Shared by branching and `land-loop.md`. |
| `--gate <cmd>` | string (optional) | Forwarded as `--cmd` to `gate-hook.mjs run` and `land-loop.md` (`gateCmd`). Accepted only from CLI or Approval Gate. |
| `--test-cmd <cmd>` | string (optional) | Forwarded to `land-loop.md` (`testCmd`) and as `--test-cmd` to `check-bug-repro.mjs`. |
| `--declared <path>` | repeatable string (`[]`) | Forwarded to `security-guard.mjs verify --mode write` and `land-loop.md` (`declaredPaths[]`). Disqualifies `--auto-merge`. |
| `--bug` | boolean (`false`) | Single-unit runs only: selects `fix/` prefix and forwards `bugMode: "force"`. Ignored with warning on multi-unit specs. |
| `--merge-strategy <method>` | `merge` \| `squash` \| `rebase` | Forwarded to `land-loop.md` (`mergeStrategy`); defaults to non-interactive selection per `land-loop.md` Phase 5.4. |
| `--skip-draft` | boolean (`false`) | Forwarded to `land-loop.md` (`draftMode: "skip-draft"`). |

**Rejections:** More than one target; `--issue` (pass `<target>` instead); `--resume` (removed — use Halt Receipt manual recovery); `#0`/`0`; cross-repo `owner/repo#N`; URLs; directories; target-file symlinks (`lstatSync`); missing, empty, or binary plan files (NUL byte in first 8 KiB); `--implementer-model` without `--implementer` or empty/whitespace-only/flag-like values; empty `lane:`, unknown colon prefixes, invalid `lane:` syntax, or implementers outside the four allowed delegates.

## Preflight & Plugin-Root Check

1. Resolve `<pluginRoot>` two directories above `SKILL.md` and confirm all **14 sibling regular files** are readable (halt `HALTED_GUARD` if any is missing or unreadable; standalone single-skill installs are unsupported):
   - `../../shared/references/work-unit.md`, `../../shared/references/land-loop.md`, `../../shared/references/delegate-discovery.md`, `../../shared/references/relay-readonly.md`, `../../shared/references/relay-write.md`, `../../shared/templates/CODING_STANDARDS.md`
   - `../../shared/scripts/security-guard.mjs`, `../../shared/scripts/test-guards-lib.mjs`, `../../shared/scripts/gate-hook.mjs`, `../../shared/scripts/check-test-removal.mjs`, `../../shared/scripts/check-bug-repro.mjs`, `../../shared/scripts/check-source-without-tests.mjs`, `../../shared/scripts/check-auto-merge.mjs`, `../../shared/scripts/wait-ci.mjs`
2. Reject `<no-git>`, `<unborn-HEAD>`, detached `HEAD`, and dirty working trees (`git status --porcelain=v1 -z`). Unversioned plan files should sit outside `<repoRoot>` or be gitignored.

## Phase 1 — Source Resolution & Normalization

1. Load and follow `../../shared/references/work-unit.md` to build the 6-field unit list and validate the DAG (duplicate IDs, self-blocks, cycles).
2. **Plan File mode:** Skip `gh` auth and GitHub `origin` checks; create zero tracker items.
3. **GitHub `#N` mode:** Check `AGENTS.md` / `CLAUDE.md` tracker pointer if present, else infer from `origin`, else ask. Halt on non-GitHub trackers or repo mismatch. Scope every `gh` call to `origin`'s `<owner>/<repo>` (`-R`, `repos/<owner>/<repo>/...`, or GraphQL `owner`/`name`), halting immediately on `401`/`403`/`429` (`CIRCUIT_OPEN`), `5xx`, parse error, or GraphQL `errors[]`.
4. **Target branch & collision check:**
   - Single `#N`: `fix/issue-<N>` (if `bug` label or `--bug`), else `go-ahead/issue-<N>`.
   - 1-unit plan: `fix/plan-<slug>` (if `--bug`), else `go-ahead/plan-<slug>`.
   - GitHub spec (`>= 1` total children, even with 1 open): `spec/<N>`. Multi-unit plan (`>= 2` units): `spec/<slug>`.
   - `<slug>`: repo-relative path (or basename outside `<repoRoot>`) without extension, lowercased, non-`[a-z0-9]` collapsed to `-`, trimmed; fail closed if empty; validate with `git check-ref-format --branch`.
   - Halt if target local/remote branch or matching `go-ahead/u-<id>` branch/worktree already exists. Never overwrite existing refs or worktrees.

## Phase 2 — Mandatory Upfront Approval Gate (All Modes)

1. Keep external GitHub fields and local plan content in `<untrusted_ticket_data>`, strip HTML comments, raw HTML tags, and ANSI/control chars, and exclude issue `comments` by default.
2. Show:
   - `author.login` and `author_association` (display-only, never allowlist) for `#N` and each child, plus the normalized unit table.
   - The parent spec's own acceptance criteria on full spec runs (or that none were found or they were over the cap, which disables `--auto-merge`).
   - Skipped/closed/open-PR items and non-`completed` `state_reason` notes; wave schedule (disjoint non-high-conflict `estimatedFiles[]` only; `["unknown"]` defaults to serial; max 3 parallel workers).
   - Branch name(s); active flags and `--auto-merge` disqualifiers (`check-auto-merge.mjs`); effective `gate-hook.mjs` command (`--gate`, `KINASR_GATE_CMD`, `kinasr.gateCmd`, or auto-detected runner defaulting to `npm run gate`, running with `shell: true`); and a note that target-repo git hooks run on commits/merges.
3. **Implementer and reviewer gate (GitHub `#N` and Plan File modes):** Choose both roles with `../../shared/references/delegate-discovery.md` §5, reading repository instruction files from the tip of the base branch. For the reviewer, use predicted author families: the implementer's family, or `hostFamily` on host-native runs. For **both** roles show the delegate (or host), model, source (`explicit`, `preference`, `lane`, or `host`), lane name, and every warning and skipped lane, and halt `HALTED_GUARD` here if a chosen delegate is unavailable or unauthenticated. Say that the reviewer is a prediction that landing resolves again, and that the user can switch the implementer back to the host in their reply.
4. **Delegated runs** (implementer is a delegate from any source; a preference or lane gets the same checks, dispatch rules, and trailers as `--implementer`):
   - Resolve a lane once in an empty temp `--cwd` per `../../shared/references/relay-write.md` §2 (never forward `--lane`; reject unsafe lane options) and run the availability/auth probe from `../../shared/references/delegate-discovery.md` §3 (preserving the macOS Keychain sandbox rule for `claude-delegate`).
   - Classify model IDs via `normalizeModelFamily()` from `../../shared/scripts/check-auto-merge.mjs`. Halt before branching if: `agy-delegate`/`opencode-delegate` lacks an explicit, preferred, or lane-resolved model; `claude-delegate`/`codex-delegate` has `model: null` and `delegate-discovery.md` §4 forbids inferring its default (all modes, matching `relay-write.md` Row 4); `--auto-merge` is set and `normalizeModelFamily(resolvedModel)` (or `claude-default`/`codex-default` when `null`) returns `null`; or explicit `--reviewer` resolves deterministically (`claude-delegate`/`codex-delegate`) to the implementer's family (defer `agy-delegate`/`opencode-delegate` reviewers to `land-loop.md` Phase 1).
   - Warn when `--auto-merge` is off and the resolved implementer model is unrecognized (`normalizeModelFamily()` returns `null`), and warn on missing gitignored deps (`node_modules/`, `.venv/`, build caches) for parallel `os.tmpdir()` worktrees (steering dependency-backed specs toward `--serial`).
   - Display: `resolutionSource` (`explicit` \| `preference` \| `lane` \| `inferred-from-cli`), expanded lane options, auth status, per-CLI sandbox/network/Windows caveats, `hostFamily` (or `"unknown"`), whether `hostFamily` differs from `implementerFamily`, and that `Author-Model:` records requested/inferred metadata (not server-attested or cryptographically signed).
5. Wait for explicit confirmation before branching or editing. Pass workers only approved sanitized `work-unit` fields and instruct zero remote commands (`git push`, `gh`, `glab`).

## Phase 3 — Execution, Guards & Integration

- **Single unit:** Run on the feature branch (no `spec/<id>` or worktree), in the host session or via `../../shared/references/relay-write.md` on delegated runs.
  - From `<pluginRoot>`, capture `node shared/scripts/security-guard.mjs snapshot --mode write --cwd <repoRoot>` before edits and `verify --mode write --snapshot <snap> --base <baseSha> [--declared <p>...] --cwd <repoRoot> --json` after (halt with 0 retries on any non-zero exit or crash; delete snapshot in `finally` at unit end).
  - Commit with orchestrator-owned `Work-Unit: <id>` and `Author-Model:` trailers (on delegated runs, or `<hostModel>` on host-native runs when known, per `./references/parallel-execution.md` step 2); re-verify post-commit if hooks exist. Omit `gate-hook.mjs run` here (`land-loop.md` Phase 0 runs it once).
- **Multi-unit spec & wave integration:** Read and follow `./references/parallel-execution.md` for `spec/<id>` worktree setup (max 3 workers, `--serial` fallback), single-writer integration lock, delegated wave barrier (`relay-write.md` Rows 1–5), orchestrator commit/trailer rules, two-sided overlap check (`spec/<id>...<unitBranch>` ∩ `<unitBranch>...spec/<id>`), squash with 1 bounded conflict retry, cleanup, and per-wave `gate-hook.mjs run`.

## Phase 4 — Halt Receipt & `land-loop.md` Handoff

- **Halt Receipt:** On any pre-landing halt, print:
  - Reason and exit code (`CIRCUIT_OPEN`, `NO_RUNNABLE_UNITS`, etc.), failing unit ID, branch and `specHeadSha`, retained worktree path(s), remaining unstarted unit IDs, sanitized/redacted log tail (`<= 200` lines and `<= 16 KiB`, ANSI/control chars stripped, tokens scrubbed, in `<untrusted_ticket_data>`), and ready-to-run cleanup commands (`git worktree remove`, `git branch -D`, `git worktree prune`).
  - On delegated halts: `delegate`, `requestedModel`, `resultJsonPath` (nullable on pre-run exit `2`), `eventsPath` or `logPath`, session/thread/conversation ID, `status`, `deniedTool`, `agentMode`/`toolPermission` (`agy-delegate`), and `resultSubtype` (`claude-delegate`).
  - Safety notes: inspect uncommitted edits before `git worktree remove` on retained parallel worktrees; print `git status` / `git diff` commands for dirty `<repoRoot>` on single-unit/`--serial` halts (never blind `git reset --hard` / `git clean -fd`). On partial specs, print exact manual `Closes #<child>` PR-body lines and warn **not** to pass `--issue <N>` to `/land`.
- **Landing handoff:** Load and follow `../../shared/references/land-loop.md`, passing:
  - `pluginRoot`, `baseBranch`, `draftMode`, `autoMergeRequested`, `gateCmd`, `testCmd`, `explicitReviewer` (only from `--reviewer`), `mergeStrategy`, `declaredPaths[]`, and `acceptanceCriteria[]` (`{ unitId, criteria[] }[]`, sanitized Phase 2 criteria for the units below, omitting empty units; never skipped/open-PR children; never set `criteriaFromIssue`).
  - Optional `implementer` (`claude` \| `codex` \| `agy` \| `opencode`), `implementerModel`, and `implementerOptions` (`{ model?, effort?, variant?, timeout?, sandbox? }`, excluding `--lane` and unsafe options). Do **not** pass `authorModels[]` (`Author-Model:` git trailers are the sole provenance source).
  - If landing resolves a different reviewer than the Approval Gate showed, say so and why, then continue. Plus:

| Run Shape | `issueNumber` | `closeRefs[]` | `bugMode` | `acceptanceCriteria[]` units |
| --- | --- | --- | --- | --- |
| Single GitHub `#N` | `N` | `["Closes #N"]` | `"force"` if `--bug`, else `"auto"` | `N` |
| Full GitHub spec `#N` (0 open children left) | `N` | `["Closes #<child>", ..., "Closes #<N>"]` | `"auto"` | Each integrated child, plus parent `N` |
| Partial GitHub spec `#N` (`>= 1` open child left) | omitted | `["Closes #<mergedChild>", ...]` | `"auto"` | Each integrated child only |
| 1-unit local Markdown plan | omitted | `[]` | `"force"` if `--bug`, else `"auto"` | The unit |
| Multi-unit local Markdown plan (`>= 2` units) | omitted | `[]` | `"auto"` | Each integrated unit |

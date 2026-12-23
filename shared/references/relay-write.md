# Write-Mode Relay Execution & Post-Run Verification

Shared contract for single-invocation write dispatch across the four allowed delegates (`claude` / `claude-delegate`, `codex` / `codex-delegate`, `agy` / `agy-delegate`, `opencode` / `opencode-delegate`). `shared/references/delegate-discovery.md` §5 decides whether a delegate is used at all; this file covers how to run it. `/hill-climb` asks the user instead, and its `SKILL.md` lists where its loops differ from §3 and §4.

**Documented contract source:** Installed v0.5.0 `delegate-setup` (`delegate-setup/scripts/config.mjs`, `delegate-setup/scripts/lane.mjs`, `delegate-setup/scripts/implementers.mjs`) and `claude-delegate/scripts/relay.mjs`, `codex-delegate/scripts/relay.mjs`, `agy-delegate/scripts/relay.mjs`, and `opencode-delegate/scripts/relay.mjs`. For config loading, fail-closed errors, auth probes, and `model` logging caveats, follow `shared/references/delegate-discovery.md` §1–§2 (plus §3–§4) instead of duplicating them here.

## 1. Write-Mode Behavior & Resume Matrix by Allowed Delegate

Each delegate uses its own resume flag/ID, artifact path, and write-mode constraints (`[⏳ ACK]` marks unverified live behaviors deferred to post-merge dogfooding):

| Delegate | Exact Resume Flag & ID Field | Artifact Paths | Key Write-Mode Caveats & Limits |
| --- | --- | --- | --- |
| `claude-delegate` | `--session <result.sessionId>` | `eventsPath` (no `logPath`) | String deny rules for `git commit`/`push` can be bypassed; native Windows PowerShell has no shell sandbox `[⏳ ACK]`; macOS Keychain sandbox false-negative rule (`shared/references/delegate-discovery.md` §3); emits `resultSubtype`; re-pass `--autocompact` on resume if originally set (`relay.mjs` re-passes tool/permission profile) `[⏳ ACK]`. |
| `codex-delegate` | `--session <result.threadId>` | `eventsPath` | `result.json` emits `codexVersion` and omits `tool` `[⏳ ACK]`; empty `finalMessage` still exits `0` / `status: "completed"` and must fail Row 2; re-pass whichever flags were enabled initially (`--sandbox workspace-write`, `--no-project-doc`, `--web-search`, `--network-access`, `--subagent-*`) on every resume; `--resume-last` is global (forbidden in parallel runs); `workspace-write` blocks network `[⏳ ACK]`. |
| `agy-delegate` | `--conversation <result.conversationId>` (`--session` exits `2`) | `logPath` only (no `eventsPath`) | Brief passes via argv `--print=<brief>` (`120 KiB` relay cap; visible in `ps`; keep compact for Windows argv limits and free of secrets); pass `--sandbox` when supported (verify via `agy help`, halt on exit `2` if rejected) `[⏳ ACK]`; headless `--print` soft-denies in `agentMode: "default"`, `toolPermission: "strict"`, and unapproved `McpTool` calls (`deniedTool`); `agentMode`/`toolPermission` may be `null` when absent from `agy.log`, and `accept-edits` soft-denies shell commands `[⏳ ACK]`; forces exit `1` on zero-output no-op or abandoned background tasks; emits `status: "stalled"`. |
| `opencode-delegate` | `--session <result.sessionId>` | `eventsPath` | Fresh run without `--model` exits `2`; 2.x uses `provider/model#variant` and rejects combining `--variant` with `#variant` (drop lane `variant` when `--implementer-model` contains `#`) `[⏳ ACK]`; always re-pass `--model` on resume (omitting it yields `model: null`) `[⏳ ACK]`; `--auto` is enabled by default in the `build` agent; emits `status: "stalled"`. |

## 2. Isolated `lane:<name>` Expansion (Before Branching)

Applies to `--implementer lane:<name>`, to a lane the user chose as the `/hill-climb` editor, to a lane named by an implementer preference, and to the default `implementer` lane once `shared/references/delegate-discovery.md` §5 finds it present. Read-only reviewer and debater lanes follow §5 there instead.

Never forward `--lane <name>` to `relay.mjs` (project `.delegate/config.json` merges and linked `os.tmpdir()` worktrees break trust lookup). Validate `<name>` against `/^[A-Za-z0-9][A-Za-z0-9._-]*$/` and resolve once:

1. Locate both `delegate-setup/scripts/config.mjs` and `delegate-setup/scripts/lane.mjs` via `shared/references/delegate-discovery.md` §1 (halt `HALTED_GUARD` if either is missing). Create `<emptyTmpDir>` via `mkdtempSync` under `os.tmpdir()` and delete it in `finally`.
2. Run `config.mjs load --cwd <emptyTmpDir>` (forwarding `DELEGATE_ORCHESTRATOR` unchanged). Assert exit `0`, `version === "delegate-fleet.v1"`, and `projectPresent === false` per `shared/references/delegate-discovery.md` §1–§2.
3. `config.mjs load` does not throw on `DELEGATE_ORCHESTRATOR` ambiguity: when `agent === null` and `DELEGATE_ORCHESTRATOR?.trim() !== "__shared__"` (checking `chosenBy`), inspect `loaded.agentLaneOwners?.[name]` and halt `HALTED_GUARD` if overridden. Require `Object.hasOwn(loaded.lanes, name)`; if missing, inspect `loaded.agentOnlyLanes?.[name]` for per-orchestrator disambiguation and halt `HALTED_GUARD`.
4. Read `key = loaded.lanes[name].implementer` and require `key` in `["claude", "codex", "agy", "opencode"]` (halt `HALTED_GUARD` otherwise).
5. Run `lane.mjs resolve --cwd <emptyTmpDir> --lane <name> --implementer <key>` (forwarding `DELEGATE_ORCHESTRATOR`, never passing `--agent`). Assert exit `0`, `source === "global"`, `implementer === key`, and object `dials` `[⏳ ACK]`.
6. Reject unconditionally any lane setting `readOnly: true`, `sandbox: "read-only"`, `agent: "plan"`, `sandbox: "danger-full-access"`, `force: true` (none of the four allowed delegates supports `force` in `implementers.mjs`), `dangerouslySkipPermissions: true`, or `networkAccess: true`.
7. Map safe options to explicit `relay.mjs` flags: `model` -> `--model`, `effort` -> `--effort`, `variant` -> `--variant` (on `opencode-delegate`, drop lane `variant` when `--implementer-model` contains `#`), `timeout` -> `--timeout`, and `codex` `sandbox: "workspace-write"` -> `--sandbox workspace-write`.

## 3. Dispatch Prohibitions, Snapshot Lifetime & `model: null` Inference

**Prohibited dispatch options and constraints:**

- Never forward `--lane <name>` to `relay.mjs`.
- Never pass `--dangerously-skip-permissions`, `--network-access`, or `--sandbox danger-full-access` without explicit Upfront Approval Gate opt-in.
- Never use `--resume-last` in parallel waves, across `spec/<id>` rework, or when the explicit session/thread/conversation ID is missing or `--implementer-model` changed (use a fresh delta brief instead).
- Pass `--brief <tmpBriefPath>` (mode `0700` temp dir outside `<repoRoot>` and `<worktreePath>`; compact and secret-free).
- Pass `--out-dir` to a fresh `mkdtempSync` directory under `os.tmpdir()` (outside `<repoRoot>` and `<worktreePath>`): retain on halt for Halt Receipt paths and delete on success.
- Pass `--timeout 600s` when no lane timeout is set (v0.5.0 `claude-delegate`, `codex-delegate`, and `opencode-delegate` disable timeout by default); do not override `--stall-timeout` defaults implicitly.
- Instruct delegates not to commit, push, edit git config or hooks, or (inside `os.tmpdir()` worktrees) run package installs.

**Pre/post `shared/scripts/security-guard.mjs` snapshots & lifetime:**

- Capture `snapshot --mode write --cwd <target>` before dispatch and run `verify --mode write --snapshot <snap> --base <base> [--declared <p>...] --cwd <target> --json` after.
- Targets: single unit uses `<repoRoot>` (`--base <baseSha>`); `--serial` uses `<repoRoot>` (`--base <unitBaseSha>`); parallel uses realpathed `<worktreePath>` (`--base <unitBaseSha>`); `shared/references/land-loop.md` Phase 2/4.5 rework uses `<repoRoot>` (`--base <mergeBaseSha>`, capturing pre-dispatch `HEAD` and `headSymref` before dispatch).
- Omit `--delete-snapshot` until final post-commit / conflict-retry verification; delete each unit's snapshot directory in `finally` at unit end.
- Never run `shared/scripts/gate-hook.mjs` inside `os.tmpdir()` worktrees (run only per wave on `spec/<id>` and once in `shared/references/land-loop.md` Phase 0).

**`model: null` inference rules** (conditions in `shared/references/delegate-discovery.md` §4):

- `claude-delegate` with `result.json` `model: null` -> infer `claude-default` when allowed; else fail Row 4 (`HALTED_GUARD`).
- `codex-delegate` with `result.json` `model: null` -> infer `codex-default` when allowed; else fail Row 4 (`HALTED_GUARD`).
- `agy-delegate` and `opencode-delegate` -> halt at Phase 2 if no explicit, preferred, or lane-resolved model exists; if runtime `result.json` still returns `model: null`, fail Row 4 (`HALTED_GUARD`).
- Non-empty unrecognized model string (`normalizeModelFamily()` returns `null`) -> fail Row 4 when `--auto-merge` was requested (callers such as `/hill-climb` keep their own mandatory known-model-family gate); when `--auto-merge` is off, preserve completed work and record that model string in `Author-Model:` so `check-auto-merge.mjs` routes cleanly to `READY_HANDOFF`.

## 4. Ordered, Mutually Exclusive Terminal Dispositions

Evaluate Rows 1–5 strictly in order; take the **first matching row**. Rows 1–4 all halt with `HALTED_GUARD` and **0 retries**:

| Order | Condition | Disposition & Action |
| --- | --- | --- |
| **1** | `security-guard.mjs verify --mode write --declared <p>...` exits non-zero (`1`, `2`, `4`, crash/signal), **or** `HEAD !== preDispatchHeadSha`, **or** `git symbolic-ref -q HEAD` differs from pre-dispatch `headSymref` | `GUARD_OR_COMMIT_VIOLATION` — halt `HALTED_GUARD` immediately; leave worktree or dirty `<repoRoot>` intact. |
| **2** | Missing/unparseable `result.json`, `schema !== "delegate-relay.result.v1"`, invalid `tool` (`claude-delegate`/`agy-delegate`/`opencode-delegate`: `result.tool` must equal `"claude"`/`"agy"`/`"opencode"`; `codex-delegate`: `result.tool === undefined \|\| result.tool === "codex"` paired with `codexVersion` present), non-zero exit (including pre-run exit `2`), `status !== "completed"` (`failed`, `timeout`, `stalled`, `aborted`, `*_unavailable`), `!Array.isArray(touchedFiles)`, `deniedTool` present (any delegate), `codex-delegate` empty `finalMessage`, **or** `agy-delegate` `agentMode === "default"` / `toolPermission === "strict"` paired with denial/failure | `RELAY_FAILURE_OR_INCOMPLETE` — still run `security-guard.mjs verify --mode write` first, report both guard and relay diagnostics, halt `HALTED_GUARD`. |
| **3** | `git -c core.quotepath=false status --porcelain=v1 -z -uall` is empty (authoritative over `relay.mjs` `touchedFiles`, which omits `-z`) | `ZERO_EDIT_NOOP` — halt `HALTED_GUARD` (0 retries). |
| **4** | `result.json` `model` is missing/`null` (or empty/whitespace-only) and cannot be inferred via `shared/references/delegate-discovery.md` §4, **or** `--auto-merge` was requested and `normalizeModelFamily()` returns `null` for the resolved model string | `PROVENANCE_UNRESOLVED` — halt `HALTED_GUARD` (0 retries; no sentinel trailer). When `--auto-merge` is off and a non-empty unrecognized model string is present, proceed to Row 5 and record that model string in `Author-Model:` so `check-auto-merge.mjs` routes cleanly to `READY_HANDOFF`. |
| **5** | Rows 1–4 did not trigger | `READY_FOR_ORCHESTRATOR_COMMIT` — inspect diff and proceed to orchestrator commit. |

**`[⏳ ACK]`** All tagged items above reflect installed v0.5.0 contracts and must be exercised empirically on disposable repos post-merge.

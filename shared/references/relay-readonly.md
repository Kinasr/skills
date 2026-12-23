# Read-Only Relay Execution & Post-Run Verification

Shared contract for dispatching `relay.mjs --read-only` across installed `*-delegate` skills and verifying that the target workspace stayed unchanged.

**Documented contract source:** Installed v0.5.0 skill docs — `claude-delegate/SKILL.md`, `claude-delegate/references/dispatch-and-poll.md`, `agy-delegate/SKILL.md`, `agy-delegate/references/dispatch-and-poll.md`, `codex-delegate/SKILL.md`, `codex-delegate/references/dispatch-and-poll.md`, `opencode-delegate/SKILL.md`, and `opencode-delegate/references/dispatch-and-poll.md`.

## 1. `--read-only` Behavior by Installed Delegate

Each delegate enforces `--read-only` differently and emits a different subset of `result.json` fields:

| Delegate | Underlying `--read-only` Mode / Flags | Key Caveat | Documented `result.json` Tripwire Fields |
| --- | --- | --- | --- |
| `claude-delegate` | `plan` mode; tools restricted to `Read`, `Glob`, `Grep` | Local hooks still load outside the tool surface and can write | `touchedFiles`, `readOnlyViolation` (`true`/`false`/`null`) |
| `agy-delegate` | Passes `--sandbox --dangerously-skip-permissions` | Terminal sandbox covers shell commands only; Antigravity's direct file Edit tool can still modify the working tree. Inspect `readOnlyViolation`, `touchedFiles`, and baseline checks (or run in a disposable worktree). | `touchedFiles`, `readOnlyViolation` (`true`/`false`/`null`), `deniedTool` (when denied) |
| `codex-delegate` | `--sandbox read-only` | Rejects `--network-access` paired with read-only sandbox | `touchedFiles` only (omits `readOnlyViolation` and `deniedTool` by contract) |
| `opencode-delegate` | `--agent plan` without `--auto` | Never auto-approves permissions under `plan` | `touchedFiles` only (omits `readOnlyViolation` and `deniedTool` by contract) |

Always keep `--out-dir` outside the target repository (the default system temp directory) so relay artifacts do not pollute `touchedFiles` or git status.

Pass `--timeout 300s` whenever no lane or caller timeout is set (installed v0.5.0 `claude-delegate`, `codex-delegate`, and `opencode-delegate` disable `--timeout` by default).

## 2. Deterministic Pre/Post Baseline Verification (Runs Unconditionally)

Prefer running `--read-only` dispatches against a clean pre-run working tree (though dirty baselines are supported). Use `shared/scripts/security-guard.mjs` as the sole baseline verifier — do not fall back to manual shell checks if the script is missing or fails:

1. **Before dispatch:** From the plugin root (or substituting the installed plugin root path), run `node shared/scripts/security-guard.mjs snapshot --mode read-only --cwd <repo>` and keep the returned temp snapshot path in the orchestrator only (never pass it in the delegate prompt).
2. **Immediately after exit** (even on non-zero exit, timeout, or missing `result.json`): Run `node shared/scripts/security-guard.mjs verify --mode read-only --snapshot <path> --delete-snapshot --cwd <repo> --json`.

The script records and compares all 10 read-only baseline components:

1. `head` (`git rev-parse --verify HEAD`, or `null` when unborn)
2. `headSymref` (`git symbolic-ref -q HEAD`, detecting detached or retargeted `HEAD` at the same OID)
3. `statusPorcelainSha256` (`git status --porcelain=v1 -z -uall`)
4. `indexFlagsSha256` (`git ls-files -v -z`, detecting `--assume-unchanged` and `--skip-worktree` flips)
5. `diffHeadBinarySha256` (`git diff --binary <HEAD|emptyTreeOid>`)
6. `diffCachedBinarySha256` (`git diff --cached --binary`)
7. `untrackedFiles` (SHA-256 + size for regular files, `linkTarget` for symlinks, `"dir"` / `"other"` markers)
8. `refsSha256` (`git for-each-ref`, detecting created, moved, or deleted branches, tags, or stashes)
9. `infoFiles` (`info/exclude` and `info/attributes` via `git rev-parse --git-path`)
10. `securityConfig` + `hooks` (all `local`/`worktree` Git config keys with zero exclusions, plus non-`.sample` hooks inventory)

**Fail-closed rule:** If `shared/scripts/security-guard.mjs` is missing/unreadable or exits with any code other than `0` or `2` (for example `4` `ERROR`, `1`, a signal, or a crash), halt under Row 2 below and never report the run clean.

**Coverage limit:** Gitignored files are outside `git status` coverage; use a disposable worktree or container when stronger isolation is required.

## 3. Ordered, Mutually Exclusive Terminal Dispositions

Evaluate Rows 1–4 strictly in order; take the **first matching row** as the single terminal disposition:

| Order | Condition | Terminal Disposition & Required Action |
| --- | --- | --- |
| **1** | `readOnlyViolation === true`, **or** any `touchedFiles` entry beyond unchanged pre-run baseline paths, **or** `security-guard.mjs verify --mode read-only` exits `2` (`REVIEWER_WRITE`) | **Mutation / violation:** fail/abort, surface the guard `findings[]` / changed paths, and halt. Do not accept the relay output as read-only. |
| **2** | Missing/unparseable `result.json`, non-zero relay exit code, `status !== "completed"` (for example `failed`, `timeout`, `aborted`, `stalled`, or `*_unavailable` even with exit code `0`), **or** missing/unreadable `shared/scripts/security-guard.mjs`, **or** `security-guard.mjs` exits any code other than `0`/`2` (including `4` `ERROR`, `1`, signal, or crash), **or** `touchedFiles` is not an array (`null`, omitted, or non-array value) | **Incomplete / failed telemetry:** never report verified clean. Report both the failure and any completed guard output, then halt. |
| **3** | On `claude-delegate` or `agy-delegate`: `readOnlyViolation` is anything other than `false` (after Row 1 ruled out `true`). On `codex-delegate` or `opencode-delegate`: `readOnlyViolation` is an unexpected value other than omitted, `null`, or `false`. | **Incomplete telemetry:** never report verified clean. Flag the missing/unexpected tripwire and report the `security-guard.mjs` baseline status. |
| **4** | None of Rows 1–3 triggered; `touchedFiles` is an array matching either `[]` or exact unchanged pre-existing baseline paths (`[⏳ ACK]`); `readOnlyViolation` is `false` (`claude-delegate`/`agy-delegate`) or omitted/`null`/`false` (`codex-delegate`/`opencode-delegate`); and `security-guard.mjs verify --mode read-only` exits `0` (`CLEAN`) | **Verified clean within git-visible coverage** (or **unchanged relative to pre-run baseline** when started on a dirty tree). |

### Orthogonal `deniedTool` Annotation

Check `deniedTool` independently alongside the single terminal disposition above — it never overrides or skips Rows 1–3. When `deniedTool` is present on a **Row 4** outcome, report **verified clean with blocked tool** and surface the denied tool name to the user so they know the review or command was restricted.

## 4. Runtime Verification Tag

**`[⏳ ACK]`** Live `--read-only` enforcement behavior (including `agy-delegate` direct-edit writes, `readOnlyViolation`/`deniedTool`/`touchedFiles` emission across CLI versions, and whether `touchedFiles` reports `[]` or unchanged pre-existing paths on a dirty tree) is documented from installed v0.5.0 skill docs and must be exercised empirically on both clean and dirty disposable repos when wiring consuming skills.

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

## 2. Five-Part Pre/Post Baseline Snapshot (Runs Unconditionally)

Prefer running `--read-only` dispatches against a clean pre-run working tree. Before dispatch **and** immediately after exit (even on non-zero exit, timeout, or missing `result.json`), capture and compare all five checks:

1. `git rev-parse HEAD` (detects commits, ref updates, or `HEAD` moves even when the tree looks identical)
2. `git status --porcelain -z -uall` (expands untracked directories so new files inside an already-untracked folder are visible)
3. `git diff --binary HEAD` (detects further edits to already-dirty tracked files, including binary files)
4. `git diff --cached --binary` (detects further edits to already-staged files, including binary files)
5. SHA-256 content digests of every pre-existing untracked file reported by step 2 (detects overwrites to already-untracked files)

**Coverage limit:** Gitignored files are outside `git status` coverage; use a disposable worktree or container when stronger isolation is required.

## 3. Ordered, Mutually Exclusive Terminal Dispositions

Evaluate Rows 1–4 strictly in order; take the **first matching row** as the single terminal disposition:

| Order | Condition | Terminal Disposition & Required Action |
| --- | --- | --- |
| **1** | `readOnlyViolation === true`, **or** any `touchedFiles` entry beyond unchanged pre-run baseline paths, **or** any drift across the 5 baseline snapshots | **Mutation / violation:** fail/abort, surface the changed paths/diff, and halt. Do not accept the relay output as read-only. |
| **2** | Missing/unparseable `result.json`, non-zero exit code, `status !== "completed"` (for example `failed`, `timeout`, `aborted`, `stalled`, or `*_unavailable` even with exit code `0`), **or** any baseline snapshot error (e.g., unborn `HEAD`, git error), **or** `touchedFiles` is not an array (`null`, omitted, or non-array value) | **Incomplete / failed telemetry:** never report verified clean. Report both the failure and whatever baseline checks completed, then halt. |
| **3** | On `claude-delegate` or `agy-delegate`: `readOnlyViolation` is anything other than `false` (after Row 1 ruled out `true`). On `codex-delegate` or `opencode-delegate`: `readOnlyViolation` is an unexpected value other than omitted, `null`, or `false`. | **Incomplete telemetry:** never report verified clean. Flag the missing/unexpected tripwire and rely on the 5-part baseline check. |
| **4** | None of Rows 1–3 triggered; `touchedFiles` is an array matching either `[]` or exact unchanged pre-existing baseline paths (`[⏳ ACK]`); `readOnlyViolation` is `false` (`claude-delegate`/`agy-delegate`) or omitted/`null`/`false` (`codex-delegate`/`opencode-delegate`); and all 5 baseline snapshots match byte-for-byte | **Verified clean within git-visible coverage** (or **unchanged relative to pre-run baseline** when started on a dirty tree). |

### Orthogonal `deniedTool` Annotation

Check `deniedTool` independently alongside the single terminal disposition above — it never overrides or skips Rows 1–3. When `deniedTool` is present on a **Row 4** outcome, report **verified clean with blocked tool** and surface the denied tool name to the user so they know the review or command was restricted.

## 4. Runtime Verification Tag

**`[⏳ ACK]`** Live `--read-only` enforcement behavior (including `agy-delegate` direct-edit writes, `readOnlyViolation`/`deniedTool`/`touchedFiles` emission across CLI versions, and whether `touchedFiles` reports `[]` or unchanged pre-existing paths on a dirty tree) is documented from installed v0.5.0 skill docs and must be exercised empirically on both clean and dirty disposable repos when wiring consuming skills.

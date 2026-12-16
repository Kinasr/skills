# `go-ahead` Execution, Security Gates, Wave Integration & `--resume`

Sub-protocol for Phase 3 and `--resume`. Coding workers are strictly local-only and receive only human-approved sanitized Task Briefs plus compact Wave `k-1` merged diff summaries.

---

## 1. Preflight Baseline & Git-Native Common-Dir Snapshot

1. **Integration Branch & Baseline Check:**
   - **New run:** Record `<start-branch>`, then create and check out `integration_branch` (`go-ahead/<slug>-<YYYYMMDD>` on `github`/`gitlab`, or `go-ahead/<primary-key>-<slug>-<YYYYMMDD>` on `custom`) from `base_sha`.
   - **`--resume` re-entry:** Preserve and stay checked out on the existing `integration_branch` (do **not** create a new `-2` branch from `base_sha` or discard already-landed commits).
   - Record `git rev-parse HEAD` as initial `<pre-wave-sha>`.
   - If Gate 1 confirmed a verification command (`verification_cmd`, or `null` for `UNVERIFIED`):
     - On a new run, or on `--resume` when `verification_cmd` changed at Gate 1 or baseline was not yet measured on `base_sha`, run the Gate-1-confirmed `verification_cmd` once on `base_sha` (on `--resume`, check out `base_sha` in a detached temporary worktree — never switching in-place — and remove the temporary worktree unconditionally afterward) and verify `DIRTY_AFTER_VERIFY` (on a new run, if `git status --porcelain` is non-empty, list the dirty files, halt immediately without switching across dirty files, and print `git switch '<start-branch>'` and `git branch -D '<integration_branch>'` after cleaning):
       - **Pass:** record `baseline_status: "BASELINE_PASS"`, `baseline_signature: []`, and `VERIFIED_ON_CURRENT_DIFF`.
       - **Fail (`FAILED_ON_CURRENT_DIFF`):** record `baseline_status: "BASELINE_FAIL"` and `baseline_signature` (set of failing check/test names parsed from output, or last non-empty error line if none parse); pause and ask the user whether to proceed using `baseline_signature` or abort (on abort in a new run, run `git switch '<start-branch>'` and `git branch -D '<integration_branch>'`). When continuing with a failing baseline, Wave Integration Gates reject only *new* regressions relative to `baseline_signature` and surface `FAILED_ON_CURRENT_DIFF` at Gate 2.
       - **None confirmed:** record `baseline_status: "UNVERIFIED"`, `baseline_signature: []`, and `UNVERIFIED`.
     - On `--resume` where `verification_cmd` is unchanged and the user explicitly confirmed the recorded (or re-measured) `baseline_status`/`baseline_signature` for the active `base_sha` (including a baseline just re-measured and confirmed at `new_base_sha` in §5.4), reuse that confirmed baseline without re-running on `base_sha`.
2. **4-State Verification Freshness Precedence:**
   - `FAILED_ON_CURRENT_DIFF` > `STALE_PRE_EDIT` > `VERIFIED_ON_CURRENT_DIFF` > `UNVERIFIED` (capturing last `40` lines of output in `log_tail`).
3. **Git-Native Common-Dir Guard Snapshot:**
   - Locate common git dir via `git rev-parse --git-common-dir`.
   - Snapshot `git config --local --list` output and filenames plus byte sizes of all non-`.sample` files under `<git-common-dir>/hooks` (empty list if absent). Avoid platform-specific shell hash binaries. On `--resume`, capture and verify this snapshot before dispatching workers, running verification, or entering Phase 4.

---

## 2. 2-Tier Worktree Provisioning & Primary-Workspace Rule

1. **Tier 1 — Host-Native Isolation (Preferred):**
   - **Antigravity:** invoke coding workers with `Workspace: "share"` (never `Workspace: "inherit"` for concurrent writers).
   - **Claude Code:** invoke coding workers with `isolation: "worktree"`.
   - **Primary-Workspace Branching Invariant:** Keep `integration_branch` checked out in the primary workspace after each Wave `k` merge. Before launching Wave `k+1`, verify each host-native worktree starts from current post-Wave-`k` `integration_branch` HEAD (if the host branches from an older commit, create local branch `go-ahead-wt/<ticket-id>` at current `integration_branch` HEAD inside the worktree before coding).
2. **Tier 2 — Sequential Fallback (`concurrency = 1`):**
   - If host-native isolated worktrees cannot be provisioned under runtime limits, run one worker at a time:
     1. Create ephemeral branch `go-ahead-wt/<ticket-id>` from current `integration_branch` HEAD (`git checkout -b go-ahead-wt/<ticket-id>`).
     2. Dispatch one worker with its sanitized Task Brief.
     3. Verify `git status --porcelain` is clean before returning to `integration_branch` (after confirming edits are committed on `OK`, clean any leftover untracked build artifacts via `git clean -fd`; if aborted/rejected, run `git reset --hard && git clean -fd`), inspect `<integration-HEAD>..<worker-HEAD>`, check out `integration_branch`, and delete `go-ahead-wt/<ticket-id>` (`git branch -D`) if not merged/retained.
3. **Mandatory Ephemeral Cleanup:** Remove temporary worker worktrees (`git worktree remove` / `git worktree prune`) and `go-ahead-wt/*` branches after each wave settles and on any halt, preserving `integration_branch`.

---

## 3. Local-Only Worker Dispatch & Nullable JSON Envelope

Workers never receive raw `<untrusted_ticket_data>` and never run `git push`, `gh`, `glab`, or remote tracker writes. Workers execute local verification inside their worktree and **must commit all edits onto their isolated branch** before returning:

```json
{
  "ticket_id": "<string>",
  "execution_status": "OK | BLOCKED_EXTERNAL | PERMISSION_REQUIRED | ENV_SETUP_REQUIRED | ERROR",
  "branch_or_head_sha": "<string | null>",
  "modified_paths": ["<string>"],
  "verification": {
    "freshness": "FAILED_ON_CURRENT_DIFF | STALE_PRE_EDIT | VERIFIED_ON_CURRENT_DIFF | UNVERIFIED",
    "commands": ["<string>"],
    "log_tail": "<string | null>"
  },
  "summary": "<string | null>",
  "out_of_scope_bugs": [
    {
      "title": "<string>",
      "evidence": "<string>",
      "affected_paths": ["<string>"]
    }
  ],
  "blocker_detail": "<string | null>"
}
```

- Normalize malformed/non-JSON worker responses or `OK` returns with zero diff against `integration_branch` HEAD to `ERROR`.
- Missing untracked dependencies present in the primary workspace (such as `node_modules/`, `.venv/`, or `.env`) causing missing-module/environment failures return `ENV_SETUP_REQUIRED` (`0` retries consumed).

---

## 4. Pre-Merge Security Gates, Wave Integration Gate & Retries

Before executing Wave `k` merges, record `<pre-wave-k-sha>` (`git rev-parse HEAD` on `integration_branch`). Process each `OK` worker commit sequentially:

1. **Pre-Merge `STATE_DRIFT` Re-Check:** Re-read live tracker state (`<untrusted_ticket_data>`). If drifted (closed, lost `ready:direct`, entered excluded state, open linked PR WIP appeared, or new unresolved blocker/body change), skip merging as `SKIPPED (STATE_DRIFT)` and cascade `SKIPPED (UPSTREAM_UNRESOLVED)` transitively to downstream dependent waves.
2. **Git-Native Common-Dir Integrity Check:** Compare live `git config --local --list` and non-`.sample` hooks under `<git-common-dir>/hooks` against the Wave 1 snapshot. On any unexpected mismatch, **abort immediately without emitting a Resume Pointer** and instruct the user to inspect `.git/config` and `.git/hooks`.
3. **Segmented Diff Policy (`git diff --raw --no-abbrev -z --no-renames <integration-HEAD>..<worker-HEAD>`):**
   - Inspect every entry's path and new-mode field. `--no-renames` is required so a detected rename (one entry with two paths) cannot move a file into a protected path unseen; do not add `--name-status` because it overrides `--raw` and drops `120000`/`160000` modes.
   - **Hard-Blocked Security Invariants** (matching anywhere in tree/root): `.git/`, `.github/workflows/`, git hooks, `.env*`, git symlink mode `120000`, git submodule mode `160000`, `.agents/`, `.claude/` (incl. `.claude/CLAUDE.md` and `.claude/work-tracking.md`), `AGENTS.md`, `CLAUDE.md`. Unless pre-authorized in Gate 1, abort merge, clean ephemeral worker state, and **halt emitting a Resume Pointer**.
   - **Review-Gated Build/Lock Manifests** (root or nested): `package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.toml`, `Cargo.lock`, `go.mod`, `go.sum`, `pyproject.toml`, `requirements*.txt`, `Gemfile*`, `Makefile`. If not pre-authorized in Gate 1, quarantine the worker branch and prompt user per diff to approve merge or drop ticket (`SKIPPED (UPSTREAM_UNRESOLVED)` cascade if dropped).
   - **Worker Diff Secret & Key-File Scan:** Inspect `<integration-HEAD>..<worker-HEAD>` commit subjects and added `+` patch lines (`git log -p -m --no-renames <integration-HEAD>..<worker-HEAD>`) plus non-deleted (`A`/`M`/`C`/`R`/`T`) touched paths against key-file globs (`*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `*.p12`) and the five unified secret pattern categories (`./references/review-and-pr.md` §3). On match, abort merge, clean ephemeral worker state, print only commit/path/category (never the secret value), and **halt (`UNSAFE_TO_PUSH`) emitting a Resume Pointer**.
4. **Trial Single-Commit Squash Merge & Collision Requeue:**
   - Run `git merge --squash <worker-head>`:
     - On conflict with an earlier sibling in the same wave, abort (`git reset --merge`, or `git reset --hard HEAD && git clean -fd` if staged) and place the colliding ticket in `COLLISION_REQUEUE` (`0` retries consumed) to execute sequentially (`concurrency = 1`) after existing non-conflicting Wave `k` commits pass the Wave Integration Gate.
     - On clean squash, strip `\r`/`\n` from `<sanitized summary>` to a single line and pass `<ticket-id>: <sanitized summary>` via a temporary message file in `os.tmpdir()` (`git commit -F "<msg-file>"`, deleted unconditionally afterward) or programmatic stdin (`git commit -F -`, never shell heredocs or double-quoted `git commit -m "..."`) to avoid shell expansion.
5. **Wave Integration Gate & Bounded Retries (`<= 3` Attempts):**
   - After all non-conflicting Wave `k` merges land on `integration_branch`, run the Gate 1-confirmed verification command(s) **once** on `integration_branch` HEAD (`FAILED_ON_CURRENT_DIFF` baseline failures permitted only without new failure signatures) and verify `DIRTY_AFTER_VERIFY` (`git status --porcelain` empty; if untracked/dirty artifacts remain, clean/halt cleanly rather than leaving a dirty `integration_branch`).
   - Once green, execute any `COLLISION_REQUEUE` tickets sequentially (`concurrency = 1`) against the verified updated `integration_branch` HEAD, merge cleanly, and re-run the Wave Integration Gate.
   - **If any Wave Integration Gate fails:** use cumulative `git bisect` or incremental replay from `<pre-wave-k-sha>` (`commit 1`, `commit 1 + commit 2`, ...) so interaction regressions are caught, reset `integration_branch` excluding the failing commit (`git bisect reset` if bisecting, `git reset --hard <pre-wave-k-sha>`, and replay passing sibling commits), increment that ticket's implementation/test retry counter, and retry it in a fresh isolated worktree from updated `integration_branch` HEAD (with `40`-line failure tail) up to **3 attempts** total per ticket.
   - Generate a compact Wave `k` merged-diff summary for Wave `k+1` once the Wave Integration Gate is green.
6. **Halt Conditions:**
   - Halt immediately on `BLOCKED_EXTERNAL`, `PERMISSION_REQUIRED`, `ENV_SETUP_REQUIRED` (advise dependency setup or `concurrency = 1`), `UNSAFE_TO_PUSH`, or exhausting `3` implementation/test retries (or persistent `ERROR`). Clean up ephemeral worker worktrees/branches while preserving `integration_branch`, and emit a Resume Pointer JSON (except `INTEGRITY_CHANGED` / `REVIEWER_WRITE`, which halt immediately without emitting a Resume Pointer).
   - If all waves finish with `merged_tickets.length === 0`, skip Phase 4 and Gate 2 push/PR completely, print the skipped/halted summary (and surface any collected `out_of_scope_bugs` for optional `bug`-only Gate 2 filing or summary if non-empty), and stop.

---

## 5. Git-Grounded `--resume [<integration_branch> | path | json]` Reconciliation

Emit this minimal versioned fenced JSON **Resume Pointer** only on halt (excluding `INTEGRITY_CHANGED` and `REVIEWER_WRITE`), Gate 2 pause (`BLOCKERS_FOUND`), or partial Gate 2 apply:

```json
{
  "schema": 1,
  "skill": "go-ahead",
  "integration_branch": "<branch-name>",
  "base_sha": "<40-char-sha>",
  "default_branch": "<bare-default-branch>",
  "verification_cmd": "<string | null>",
  "baseline_status": "BASELINE_PASS | BASELINE_FAIL | UNVERIFIED",
  "baseline_signature": ["<string>"],
  "pre_authorized_paths": ["<string>"],
  "remaining_ticket_ids": ["<string>"],
  "landed_task_briefs": [
    {
      "ticket_id": "<string>",
      "approved_objective": "<string>",
      "acceptance_criteria": ["<string>"],
      "validated_spec_path": "<string | null>"
    }
  ],
  "out_of_scope_bugs": [
    { "title": "<string>", "evidence": "<string>", "affected_paths": ["<string>"] }
  ],
  "halt_reason": "<string>"
}
```

**On `--resume`:**
1. Parse supplied `<integration_branch>`, pointer file path, or inline/session fenced JSON. When JSON/path is provided, require `schema === 1` and `skill === "go-ahead"`, validate all ticket IDs (including `remaining_ticket_ids` and `landed_task_briefs[].ticket_id`) against `SKILL.md` Section 2 allowlists, validate `validated_spec_path` and `pre_authorized_paths` entries as clean repo-relative paths (`null` allowed for `validated_spec_path`), normalize `default_branch` to the bare branch name (stripping any leading `origin/`), and sanitize strings (`verification_cmd`, `baseline_signature`, `approved_objective`, `acceptance_criteria`, `out_of_scope_bugs`, `halt_reason`). When only `<integration_branch>` is provided without a pointer, resolve `base_sha` via `git merge-base origin/<default-branch> '<integration_branch>'` when `origin` exists (or `<default-branch>` when local-only), default `remaining_ticket_ids` to `[]` unless supplied or confirmed, re-discover candidate `verification_cmd` (`./references/wave-planning.md` §3.2) without executing it yet, and confirm/reconstruct sanitized `landed_task_briefs` (with author-trust screening) for landed tickets before Phase 4.
2. Verify `<integration_branch>` exists locally, `git status --porcelain` is clean, and `<base_sha>` is an ancestor of `<integration_branch>` HEAD, then explicitly check out `<integration_branch>` (`git checkout '<integration_branch>'`). Run `git diff --raw --no-abbrev -z --no-renames <base_sha>..HEAD` to inspect all touched paths and `120000`/`160000` modes, capture the `<git-common-dir>` Integrity Snapshot, and present live `git config --local --list` + non-`.sample` hooks under `<git-common-dir>/hooks`, any persisted `pre_authorized_paths` (plus any Hard-Blocked paths/modes in `<base_sha>..HEAD`), any non-`BASELINE_PASS` `baseline_status` + `baseline_signature` from an external Resume Pointer, and the parsed/discovered `verification_cmd` for explicit user confirmation **before** running any verification command (if the user declines to trust an external pointer's recorded `baseline_status`/`baseline_signature`, re-measure `verification_cmd` on `base_sha` in a detached temporary worktree and confirm the result; when `remaining_ticket_ids` is non-empty and not rebasing, `verification_cmd` confirmation can wait for Gate 1; halt if the user declines or spots unexpected config/hook/path changes).
3. Derive already-landed tickets from `<base_sha>..HEAD` commit subjects on `<integration_branch>`, excluding any net-reverted tickets (matching `^Revert "<ticket-id>:`). Even when a pointer JSON was supplied, reconcile `landed_task_briefs` against this git-derived set (pruning briefs for net-reverted tickets and reconstructing/confirming sanitized briefs with author-trust screening for any landed commit missing a brief).
4. If `origin` exists, `git fetch origin` and check whether `origin/<default-branch>` advanced beyond `base_sha`. If advanced:
   - First check `git ls-remote --heads origin 'refs/heads/<integration_branch>'`: if `origin/<integration_branch>` already exists, do **not** offer rebase (rebasing rewrites pushed history and breaks Gate 2's non-forced push); offer only continuing on existing `base_sha` or aborting.
   - Otherwise warn the user and offer three choices:
     - **Rebase onto `origin/<default-branch>`:**
       1. First confirm `verification_cmd` with the user (step 2), then measure `verification_cmd` at `new_base_sha = git rev-parse origin/<default-branch>` in a detached temporary worktree (removed unconditionally afterward) and verify `DIRTY_AFTER_VERIFY` **before** rebasing `integration_branch`. If `new_base_sha` enters `BASELINE_FAIL`, pause and ask the user whether to proceed with the new `baseline_signature` or abort (on abort, `integration_branch` and `base_sha` remain untouched).
       2. Only after `new_base_sha`'s baseline is confirmed, run `git rebase origin/<default-branch>`.
          - On conflict: immediately run `git rebase --abort` to restore the pre-rebase state, preserve `integration_branch`, and **halt cleanly**.
          - On clean rebase: update `base_sha = new_base_sha`, update `baseline_status` / `baseline_signature`, run the confirmed `verification_cmd` on the rebased `integration_branch` HEAD (checking `DIRTY_AFTER_VERIFY` and zero new regressions beyond `baseline_signature`; if already-landed commits regress against `new_base_sha`, halt cleanly with an updated `Resume Pointer` containing `base_sha: new_base_sha`), and re-derive landed vs. reverted tickets from `<new_base_sha>..HEAD`.
     - **Continue on existing `base_sha`:** Keep pinned `base_sha` and its persisted baseline unchanged.
     - **Abort:** Halt cleanly with zero changes.
5. Re-check live `STATE_DRIFT` on `remaining_ticket_ids` (cascading `SKIPPED (UPSTREAM_UNRESOLVED)` to dependents if drifted).
6. **Re-entry routing:**
   - If `remaining_ticket_ids` is non-empty: re-enter **Gate 1** (`./references/wave-planning.md`) -> **Phase 3 §1.1**, **preserving the existing `integration_branch`** (never creating a new `-2` branch from `base_sha`), resetting retry counters to `0`, and re-confirming any non-maintainer bodies, `verification_cmd` (re-measuring baseline on `base_sha` in a detached temporary worktree only if changed/absent), and Task Briefs before continuing waves (retaining `landed_task_briefs` and confirmed `pre_authorized_paths` for Phase 4 and Gate 2 §3.1).
   - If `remaining_ticket_ids` is empty (e.g., resuming after local `BLOCKERS_FOUND` fixes on `integration_branch`, or branch-only `--resume <integration_branch>`):
     - Confirm `verification_cmd`, any external-pointer `baseline_status`/`baseline_signature`, and any `pre_authorized_paths` with the user (step 2) before executing any command; if baseline was not yet measured on `base_sha` (or external-pointer baseline was not confirmed), measure it in a detached temporary worktree first (asking to proceed or abort if `BASELINE_FAIL`).
     - Run `git diff --raw --no-abbrev -z --no-renames <base_sha>..HEAD`; if any Hard-Blocked Security Invariants path/mode appears outside confirmed `pre_authorized_paths`, prompt interactively or halt (`UNSAFE_TO_PUSH`).
     - Run the confirmed `verification_cmd` on current `integration_branch` HEAD and verify `DIRTY_AFTER_VERIFY` and zero new regressions beyond `baseline_signature`. If `DIRTY_AFTER_VERIFY` triggers or a new failure appears outside `baseline_signature`, **halt cleanly** and emit an updated `Resume Pointer` (`remaining_ticket_ids: []`) rather than entering Phase 4.
     - Otherwise re-enter **Phase 4 -> Gate 2** (`./references/review-and-pr.md`) passing `<base_sha>..HEAD` diff, `landed_task_briefs`, resolved Passive Rules file, and verification freshness + command (where Phase 4 enforces `REVIEWER_WRITE` and Gate 2 enforces the pre-push `git log -p -m --no-renames <base_sha>..HEAD` secret scan).

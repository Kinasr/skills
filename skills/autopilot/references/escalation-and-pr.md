# `autopilot` Escalation, Pre-Push Verification, PR Creation, `--resume` & Receipt

Sub-protocol for pre-push verification, single manual-merge PR creation, Tier 1/Tier 2 escalation, phase-aware cross-session `--resume`, `CIRCUIT_OPEN` handling, and Execution Receipt output.

**Invariants:**
- Every remote command explicitly targets the resolved repository (`-R <owner>/<repo>` or `repos/<owner>/<repo>/...` on GitHub; `projects/<project>/...` on GitLab) and stops immediately on `CIRCUIT_OPEN`.
- Never force-push (`git push --force` or `--force-with-lease`), never auto-merge (`autopilot/*` PRs are manual-merge only and `implement --merge` rejects them), and never mutate Origin Ticket readiness labels across `READY`, `DRAFT`, `HOLD`, or escalation (except Idea Mode `epic` re-labeling on oversized multi-PR Epic halt in `./references/design-and-debate.md`).
- Quote branch names as single arguments (`'<branch>'`) in every shell command, run or printed, and pass all external or PR/issue text through temporary files (`--body-file`, `--input`, or stdin) cleaned up unconditionally afterward.

---

## 1. Unified Secret Patterns & `[REDACTED]` Scrubbing (Inline Contract)

All commit/history secret scans and outbound remote prose scrubbing use these five detection categories plus key-file globs:
1. API keys and tokens (`ghp_`, `gho_`, `glpat-`, `sk-`, `AKIA...`, bearer/OAuth tokens, `*_TOKEN`/`*_KEY`/`*_SECRET` values).
2. Passwords, passphrases, and credentialed URLs (`user:pass@host`).
3. Private key blocks (`-----BEGIN ... PRIVATE KEY-----` through `END`).
4. `Authorization`, `Cookie`, `Set-Cookie`, and `X-API-Key` header values.
5. `.env` secret `KEY=VALUE` assignments.
- **Key-file globs:** `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `*.p12` (`.env*` paths stay gated by `Sensitive Set`).
- **Outbound scrubbing:** Replace any matched secret in outbound Decision Ticket bodies, snapshots, or comments with `[REDACTED]`, and strip ANSI escapes, control characters, HTML comments, and unsafe raw HTML from all remote previews and payloads.

---

## 2. Pre-Push Verification (`READY` and `DRAFT`)

If `./references/execution-and-review.md` ended in `HOLD` (e.g., `SECURITY`, `REVIEW_FAILED`, `REVIEWER_WRITE`, `DIRTY_AFTER_VERIFY`, `SENSITIVE_DECLINED`, `INTEGRITY_CHANGED`, or `NO_CHANGES`), push nothing, keep the local branch (except `NO_CHANGES` when `HEAD === base_sha`, whose empty branch was already deleted), record `push branch` as `SKIPPED (UNSAFE_TO_PUSH)` where applicable, and jump to §6 (or §4 Tier 2 if remote escalation is triggered).

For `READY` or `DRAFT`, run these checks in order before any `git push`:

1. **Full-History & Net-Diff Secret Scan (`<base_sha>..HEAD`):**
   - Scan `git log -p --no-merges <base_sha>..HEAD`, `git log -p --cc <base_sha>..HEAD` (for historical merge conflict-resolution lines without re-scanning upstream commits), the net diff `git diff <base_sha>..HEAD`, and both `git log --raw --no-abbrev -z --no-renames --no-merges <base_sha>..HEAD` and `git diff --raw --no-abbrev -z --no-renames <base_sha>..HEAD` (for historical/deleted and net key-file globs) against the five unified secret pattern categories (§1) and key-file globs.
   - On any match: abort push immediately, update `<git-common-dir>/autopilot/<origin-id>/state.json` (`status: "halted"`, `halt_reason: "UNSAFE_TO_PUSH"`, keeping `branch_pushed` unchanged — `false` if never pushed), keep the branch unpushed, record `push branch` as `SKIPPED (UNSAFE_TO_PUSH)`, print the offending commit SHA (or `HEAD` for net-diff/merge matches), path, and pattern category (never print the secret value), and go to §6.
2. **Integrity Snapshot & Reviewed SHA Verification:**
   - Re-verify `<git-common-dir>` Integrity Snapshot (`git config --local --list` output and filenames + content digests via `git hash-object` / SHA-256 of all non-`.sample` files under `<git-common-dir>/hooks` and any configured `core.hooksPath`) against the persisted snapshot in `state.json`. On any mismatch, set outcome to `HOLD` (`halt_reason: "INTEGRITY_CHANGED"`), push nothing (`SKIPPED (UNSAFE_TO_PUSH)`), instruct the user to inspect `.git/config` and hooks, and go to §6.
   - Verify `git rev-parse HEAD` equals `state.json.reviewed_sha`. If `HEAD` moved after the last review round, set outcome to `HOLD` (`halt_reason: "UNSAFE_TO_PUSH"`, noting `HEAD !== reviewed_sha`), push nothing (record `push branch` as `ERROR`), advise `autopilot --resume <origin-id>` to restart review from Round 1, and go to §6.
3. **Live `STATE_DRIFT` Re-Check on Origin Ticket:**
   - Re-read the live Origin Ticket inside `<untrusted_ticket_data>...</untrusted_ticket_data>`.
   - Compare against `state.json.initial_readiness_label` and initial ticket state:
     - Origin Ticket remains open and is not in any `Excluded Active/Terminal States` entry;
     - If `initial_readiness_label` was non-null, the ticket still carries that exact readiness label;
     - If the ticket was originally untriaged (`initial_readiness_label === null`), it gained no `Excluded Active/Terminal States` label and no conflicting/multiple `Workflow States` readiness labels;
     - No new external open `Blocked by` items appeared beyond any already-resolved `<decision-id>`.
   - On drift, report `STATE_DRIFT` and ask the user:
     - Body-form `Closing Rule`: push and open the PR **without** the `Closing Rule` line (`Closes #<id>`), or halt.
     - Title-form `Closing Rule` (`custom` / key-tracked repos): push as-is, or halt.
   - If the user pushes past drift without `Closing Rule`, note the drift in the receipt (`SKIPPED (STATE_DRIFT)` on closing-rule omission or note detail). If the user halts, push nothing, keep the local branch, update `state.json` (`status: "halted"`, `halt_reason: "STATE_DRIFT"`), set outcome `HOLD`, record `push branch` as `SKIPPED (STATE_DRIFT)`, and go to §6.

---

## 3. Single Push & Inline-Adapted Manual-Merge PR Creation

1. **Single Non-Forced Push:**
   - Run `git push -u origin '<branch>'` (single-quoted `autopilot/<id>-<slug>`, never forced).
   - On `PUSH_REJECTED` (or non-`CIRCUIT_OPEN` push error): record `push branch` as `ERROR`, update `state.json` (`status: "halted"`, `halt_reason: "PUSH_REJECTED"`, keeping `branch_pushed` unchanged — `false` if never pushed), keep the branch, and go to §6.
   - On `CIRCUIT_OPEN` (HTTP `401`, `403`, `429`, expired auth, or unreachable API): stop remaining remote writes immediately, update `state.json` (`status: "halted"`, `halt_reason: "CIRCUIT_OPEN"`), record `push branch` and `create pr` as `SKIPPED (CIRCUIT_OPEN)`, keep the local branch, and go to §6.
   - On success, persist `state.json.branch_pushed = true` and record `push branch` as `APPLIED`.
2. **PR Title & Sanitization:**
   - Sanitize the Origin Ticket title: printable characters only (strip ANSI escapes, control characters, newlines, HTML comments, raw HTML).
   - Because squash merges turn PR titles into commit subjects, reword any closing keyword followed by an issue reference (`close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved` + `#<n>`, `<owner>/<repo>#<n>`, or issue URL) to `Follow-up to #<n>` (backticks do not prevent linking in titles), and strip `@` from bare `@name` mentions.
   - If the Origin Ticket title came from a non-maintainer and was not opted in (at Phase A Gate or `--resume` opt-in), substitute `Autopilot <id>`.
   - Format PR title:
     - GitHub / GitLab: `<sanitized title, <= 72 chars> (#<id>)` (or `Autopilot <id> (#<id>)`). On GitLab when outcome is `DRAFT`, prefix `Draft: ` (`Draft: <sanitized title, <= 72 chars> (#<id>)`).
     - `custom` / key-tracked repos: title-form `Closing Rule` `<KEY>: <sanitized title>` (or `<KEY>: Autopilot <id>`).
3. **Fixed 7-Section PR Body:**
   - Assemble the PR body with these exact seven sections in order (no host attribution, "generated with" lines, extra templates, or trailing text after the provenance footer).
   - In every section except section 1 (`Closing Rule`), sanitize HTML comments, raw HTML, ANSI/control characters, and non-repo link targets, and wrap closing keywords + issue references, bare `<owner>/<repo>#<n>` cross-repo references, and `@name` mentions in backticks so the PR closes or notifies nothing beyond `Closing Rule`:
     1. **`Closing Rule` line:** e.g. `Closes #<id>` (omitted when the user pushed past `STATE_DRIFT` without it, or when title-form `Closing Rule` is used).
     2. **`## Intent Summary`:** sanitized `Objective`, `AC1..ACn`, and `Constraints`.
     3. **`## Verification`:** `` `<Verification Freshness token>` — `<verification_cmd>` `` using `VERIFIED_ON_CURRENT_DIFF | FAILED_ON_CURRENT_DIFF | UNVERIFIED` (`STALE_PRE_EDIT` cannot reach PR creation because pre-push enforces `HEAD == reviewed_sha` after clean-tree verification). Note any `BASELINE_FAIL` failure signature caveat.
     4. **`## Decision Log`:** sanitized bullets from `<git-common-dir>/autopilot/<origin-id>/decision-log.md` (auto-links and references neutralized in backticks), or `- none` when empty.
     5. **`## Notes`:** sanitized and neutralized reviewer `## Notes` (risks/suggestions), or `- none` when empty.
     6. **`## Remaining Blockers` (`DRAFT` only):** each unresolved `R<r>-B<n>` blocker ID, category, affected path/line, and escalation/cap reason (sanitized and neutralized).
     7. **Provenance footer:**
        - Markdown/HTML trackers (GitHub, GitLab): `<!-- kinasr-skills: autopilot | <YYYY-MM-DDTHH:MM:SSZ> | <reviewed-short-sha> -->`
        - Non-HTML / plain-text / ADF trackers: `[kinasr-skills: autopilot | <YYYY-MM-DDTHH:MM:SSZ> | <reviewed-short-sha>]`
4. **File-Input `gh api` / `glab api` Dispatch:**
   - Write the JSON payload to a temporary file in `os.tmpdir()`, pass it via `--input "<tmp-pr-payload.json>"` (never pass title or body inline on a command line), and delete the temporary JSON file unconditionally afterward:
     - **GitHub:** `gh api repos/<owner>/<repo>/pulls --method POST --input "<tmp-pr-payload.json>"` with JSON fields `title`, `head` (`autopilot/<id>-<slug>`), `base` (`<default-branch>`), `body`, and `draft` (`true` for `DRAFT`, `false` for `READY`).
     - **GitLab:** `glab api --method POST projects/<project>/merge_requests --input "<tmp-pr-payload.json>"` with JSON fields `source_branch` (`autopilot/<id>-<slug>`), `target_branch` (`<default-branch>`), `title` (including `Draft: ` prefix on `DRAFT`), and `description`. Do **not** use `glab mr create` (which takes description inline).
     - **`custom` / missing PR CLI:** record `create pr` as `SKIPPED (MANUAL)` and print the prepared PR title, target branch, and PR body for manual creation.
   - On `CIRCUIT_OPEN` during PR creation: stop remaining remote writes, update `state.json` (`status: "halted"`, `halt_reason: "CIRCUIT_OPEN"`), record `create pr` as `SKIPPED (CIRCUIT_OPEN)`, print the manual PR command with prepared title/body, and go to §6.
   - On any other PR creation failure after push succeeded: record `create pr` as `ERROR`, print the prepared title/body and manual PR command, and go to §6.
5. **Read-Only Origin Ticket Labels & Manual-Merge Stop:**
   - Leave Origin Ticket readiness labels untouched across `READY`, `DRAFT`, `HOLD`, and escalation.
   - Update `state.json.status = "complete"` when PR creation succeeds, remind the user that `autopilot/*` PRs require manual merge, and go to §6.

---

## 4. Tier 1 Interactive Amendment vs. Tier 2 Remote Escalation

Triggered on `ESCALATE_INTENT` (from Stage 2 Debate, Phase B boundary check, or Slice execution), Stage 2 `DEADLOCK`, or explicit boundary conflict.

### Tier 1: Interactive In-Session Amendment (Always First)
1. Present the conflict, active phase, Locked Decision or Run Envelope boundary at stake, sanitized Debate delegate / reviewer evidence (zero raw `<untrusted_ticket_data>`), and `Option A` / `Option B` + recommendation in chat.
2. Offer three choices:
   - **Amend / Approve (`Option A`, `Option B`, or custom amendment):** Update local `<git-common-dir>/autopilot/<origin-id>/intent-contract.md` and `state.json` (`declared_sensitive_paths`, etc.), append `[<phase>] <choice> — <rationale>` to `decision-log.md`, and continue with **zero remote Decision Ticket**. If an updated `verification_cmd` was approved at Phase B or later, re-run baseline verification on `base_sha` first (directly when `HEAD === base_sha`, or in a detached temporary worktree in `os.tmpdir()` via `git worktree add --detach "<tmp-wt>" <base_sha>` when `HEAD !== base_sha`, checking `git status --porcelain` and unconditionally removing `"<tmp-wt>"` via `git worktree remove --force "<tmp-wt>"`, checking `BASELINE_PASS`/`BASELINE_FAIL`/`UNVERIFIED` and halting on `DIRTY_AFTER_VERIFY`) and persist `state.json.verification_cmd`, `baseline_status`, and `baseline_signature` atomically together only after baseline verification completes before continuing.
   - **Defer to remote Decision Ticket (`Tier 2`):** Execute the Tier 2 transaction below.
   - **Cancel / Hold locally (`HOLD`):** Reset any uncommitted slice or fix edits (`slice_start_sha` / `pre_fix_sha`), preserve committed work on the local branch, update `state.json` (`status: "halted"`, `halt_reason: <active escalation halt_reason>`, `pre_fix_sha: null`, `decision_id: null`), and go to §6.

### Tier 2: Remote Escalation Transaction (Deferral or `DEADLOCK`)
Determine `halt_reason`: `STAGE2_ESCALATE` (Stage 2 conflict deferral), `STAGE2_DEADLOCK` (Stage 2 `Max Debate Rounds` exhaustion), `PHASE_B_BOUNDARY` (Phase B `Sensitive Set` / verification change deferral), `EXECUTE_ESCALATE` (`phase === "execute"`), `REVIEW_ESCALATE` (`phase === "review"`), or the active execution/review halt reason.

1. **Integrity Check, Clean Working Tree & Secret-Checked WIP Push:**
   - First verify `<git-common-dir>` Integrity Snapshot (`git config --local --list` + content digests via `git hash-object` / SHA-256 under `<git-common-dir>/hooks` and any configured `core.hooksPath`) against `state.json`. On any mismatch, set `state.json.status = "halted"`, `state.json.halt_reason = "INTEGRITY_CHANGED"`, execute no `git reset`/`git push` (`SKIPPED (UNSAFE_TO_PUSH)`), and halt `HOLD` via §6.
   - If escalating from `execute` or `review` with uncommitted edits, reset working-tree edits back to `slice_start_sha` (`execute`) or `pre_fix_sha` (`review`) via `git reset --hard <sha>` followed by `git clean -fd` so same-machine `--resume` starts on a clean tree.
   - Scan `git log -p --no-merges <base_sha>..HEAD`, `git log -p --cc <base_sha>..HEAD`, net diff `git diff <base_sha>..HEAD`, `git log --raw --no-abbrev -z --no-renames --no-merges <base_sha>..HEAD`, and `git diff --raw --no-abbrev -z --no-renames <base_sha>..HEAD` against the unified secret patterns (§1) and key-file globs, and verify no unresolved `SECURITY` blocker exists.
   - If passing and zero `SECURITY` blocker exists, run `git push -u origin '<branch>'` (non-forced):
     - Success -> set `state.json.branch_pushed = true`, record `push branch` as `APPLIED`.
     - `PUSH_REJECTED` -> keep `state.json.branch_pushed` unchanged (`false` if never pushed), record `push branch` as `ERROR`, and note local-only branch recovery in the Decision Ticket.
     - `CIRCUIT_OPEN` -> stop remaining remote writes, set `state.json.prior_halt_reason = <determined halt_reason>`, `state.json.halt_reason = "CIRCUIT_OPEN"`, `branch_pushed: false` (unless already `true`), mark `push branch`, `create decision ticket`, and `link blocker` as `SKIPPED (CIRCUIT_OPEN)`, save `state.json`, and jump to §6 emitting the fenced 13-key `Resume Pointer` (`decision_id: null`, `halt_reason: "CIRCUIT_OPEN"`).
   - If a secret match or unresolved `SECURITY` blocker exists: do not push (`SKIPPED (UNSAFE_TO_PUSH)`), keep `state.json.branch_pushed` unchanged (`false` if never pushed), keep the branch unpushed, and note in the Decision Ticket that the branch remains local due to `UNSAFE_TO_PUSH`.
2. **Probe Labels & Create Decision Ticket:**
   - **Label probe (autonomous skills are probe-only and never create labels; interactive label creation is restricted to `setup-flow`, `triage`, and `to-tickets` under `Propose -> Approve -> Apply`):**
     - When `Decision Label` is non-`none` (default `needs-decision`): probe **both** `Decision Label` and `needs-info` on the tracker (`gh label list` exact match / `glab api projects/<project>/labels/<name>`). Apply whichever exist and emit a warning naming any absent label.
     - When `Decision Label` is `none`: probe and apply `needs-info` alone **without warning** (omit silently if `needs-info` is absent).
   - **Scrubbed Decision Ticket payload:** Scrub all prose against the five unified secret patterns to `[REDACTED]`, sanitize ANSI/control/HTML, write the payload to a temp file in `os.tmpdir()`, pass via `--body-file` / `--input` JSON payload, and delete the temp file afterward. Include:
     1. `Parent: <origin-ID>` (matching `Linking Rule`).
     2. Locked Decision or Run Envelope boundary at stake, conflict evidence, and Debate delegate / reviewer input.
     3. `Option A`, `Option B`, and recommendation.
     4. Collapsible `<details>` **Intent Contract & Decision Log Snapshot** holding (`[REDACTED]`-scrubbed): `Goal & User-Facing Behavior`, `Intent Summary`, `Locked Decisions`, `declared_sensitive_paths`, `decision-log.md` entries, plus `direct-plan.md` / `lite-plan.md` contents whenever present.
     5. Resume instruction: `autopilot --resume <origin-ID>`.
     6. Provenance footer (`<!-- kinasr-skills: autopilot | <YYYY-MM-DDTHH:MM:SSZ> | <short-sha|no-sha> -->` or `[kinasr-skills: ...]`).
     7. Trimmed 13-key fenced `Resume Pointer` JSON block (no extra local-only runtime fields; `"skipped_slices"` holds `[<int>]` defaulting to `[]`, and legacy 12-key pointers default `skipped_slices = []` on read):

        ```json
        {
          "schema": 1,
          "origin_id": "<origin-id>",
          "decision_id": "<decision-id>",
          "mode": "idea | ticket",
          "route": "direct | lite | design",
          "phase": "design | execute | review",
          "halt_reason": "<halt_reason>",
          "initial_readiness_label": "<string | null>",
          "branch": "autopilot/<id>-<slug>",
          "base_sha": "<40-char-sha>",
          "default_branch": "<default-branch>",
          "spec_path": "<Specs Path>/<slug>.md | null",
          "skipped_slices": []
        }
        ```

   - Record the returned `<decision-id>` in `state.json.decision_id` (updating the Decision Ticket's `decision_id` field if a placeholder was used on creation and the tracker allows body edits, or printing the populated 13-key JSON in chat).
   - On `CIRCUIT_OPEN`: stop remaining remote writes, set `state.json.prior_halt_reason = <determined halt_reason>` and `state.json.halt_reason = "CIRCUIT_OPEN"`, mark `create decision ticket` and `link blocker` as `SKIPPED (CIRCUIT_OPEN)`, save `state.json`, and jump to §6 with the fenced 13-key `Resume Pointer` (`decision_id: null`, `halt_reason: "CIRCUIT_OPEN"`).
3. **Link Blocker on Origin Ticket:**
   - Prepend `Blocked by <decision-ID>` (matching `Linking Rule`) to the Origin Ticket body via temp-file/JSON payload while preserving all existing Origin Ticket body content and leaving readiness labels unchanged. When `native_deps: true`, also add the native blocking dependency link.
   - On `CIRCUIT_OPEN`: stop remaining remote writes, set `state.json.prior_halt_reason = <determined halt_reason>` and `state.json.halt_reason = "CIRCUIT_OPEN"`, mark `link blocker` as `SKIPPED (CIRCUIT_OPEN)`, print the manual `Blocked by <decision-ID>` instruction, save `state.json` (`status: "halted"`), and jump to §6 with the fenced 13-key `Resume Pointer` (`halt_reason: "CIRCUIT_OPEN"`).
   - Persist `state.json` (`status: "halted"`, preserved `phase`, `halt_reason`, `prior_halt_reason: null`, `decision_id`, `branch_pushed`), emit the Execution Receipt (§6), and exit cleanly.

---

## 5. Phase-Aware Cross-Session `--resume <#id | branch>`

Preflight (`SKILL.md` §1) has already printed the Run Context Header (`Mode: resume`) and halted on any dirty working tree (`git status --porcelain` non-empty).

1. **Resolve Target, Validate Inputs & Verify Branch Presence:**
   - Resolve `<target>` in precedence order:
     1. Local or remote `autopilot/...` branch (`autopilot/<id>-<slug>`);
     2. Origin Ticket ID (`#<id>` / `<id>` / configured ID key);
     3. Decision Ticket ID (fetch inside `<untrusted_ticket_data>`, verify `Parent: <origin-ID>` and `Resume Pointer` JSON `schema === 1` to derive `<origin-id>` and `branch`, defaulting `skipped_slices = []` when reading legacy 12-key pointers).
   - Check local `<git-common-dir>/autopilot/<origin-id>/state.json` if present (if `<target>` already resolves `<origin-id>` locally and `state.json` exists, verify `<git-common-dir>` Integrity Snapshot — `git config --local --list` + content digests under `<git-common-dir>/hooks` and any configured `core.hooksPath` — **before** running `git fetch` or resolving remote refs; on mismatch, follow §5.2's `INTEGRITY_CHANGED` inspection / re-capture gate before running any git command that invokes hooks or transport).
   - Run `git fetch origin` (and resolve `<default-branch>` from `origin/HEAD`, fallback `origin/main` / `origin/master`), checking whether local `autopilot/<id>-<slug>` and/or remote `origin/<branch>` exist — **without** switching `HEAD` or creating a local branch yet.
   - **Strict `--resume` input validation (halt with zero writes on any failure):**
     - Validate parsed/discovered `branch` against `^autopilot/<validated-origin-id>-[a-z0-9-]{1,40}$` (rejecting quotes, whitespace, or shell metacharacters).
     - Validate `default_branch` against the resolved `origin` `<default-branch>`.
     - Validate `base_sha` against `^[0-9a-f]{40}$` and verify `git merge-base --is-ancestor <base_sha> <target-ref>` once `<target-ref>` is determined below.
     - Whenever `spec_path` is non-null, normalize and validate it as a repo-relative regular non-symlink file inside `<Specs Path>` (and verify any `Sensitive Set` `<Specs Path>` prefix is in `declared_sensitive_paths`) before §5.4.1 exemption or §5.4.5 commit.
   - Require the local `autopilot/<id>-<slug>` branch checkout on this machine **only** when `state.json.branch_pushed === false`, `halt_reason` is `UNSAFE_TO_PUSH | PUSH_REJECTED` (NOT `decision_id === null`), or on a fresh machine when `state.json` is absent and `origin/<branch>` does not exist on remote. If the required local branch is absent (or if `origin/<branch>` does not exist on a fresh machine), halt with zero writes and print the missing branch / original-machine checkout error.
   - Otherwise record the read-only `<target-ref>` (`'<branch>'` if local branch exists, else `'origin/<branch>'`) without mutating `HEAD` or running `git switch` / `git switch -c` until §5.4.5 after §5.4.4 confirmation.
   - Retain the paused run's persisted `base_sha` (from `state.json` or `Resume Pointer`, defaulting `skipped_slices = []` on legacy 12-key pointers) **without** overwriting it from `origin/<default-branch>`.
2. **Read-Only Base Drift Detection, Integrity Snapshot & Review Reset:**
   - **Base drift detection (read-only against `<target-ref>` — zero `git switch`, `git merge`, `git rebase`, or `verification_cmd` execution here):**
     - Compare `origin/<default-branch>` against `base_sha`.
     - If `origin/<default-branch>` moved past `base_sha`, evaluate `(state.json.branch_pushed === true || remote origin/<branch> exists) && git rev-list --count <base_sha>..<target-ref> > 0`:
       - When **true**: **disable `git rebase origin/<default-branch>`** (never rewrite pushed branch history) and record only **Merge `origin/<default-branch>`**, **Continue on existing `base_sha`**, or **Abort** as eligible options for the §5.4 confirmation gate.
       - When **false**: record **Rebase onto `origin/<default-branch>`**, **Continue on existing `base_sha`**, or **Abort** as eligible options for the §5.4 confirmation gate.
     - **Defer executing any `git switch`, `git merge`, or `git rebase` and any `verification_cmd` baseline until §5.4.5 after the §5.4.4 confirmation gate** (and after same-machine Integrity Snapshot verification).
   - **Integrity Snapshot check / preparation (`<git-common-dir>`):**
     - Same machine (`state.json` exists): compare live `git config --local --list` and filenames + content digests (`git hash-object` / SHA-256) of all non-`.sample` files under `<git-common-dir>/hooks` and any configured `core.hooksPath` against `state.json`. On any unexpected mismatch (`INTEGRITY_CHANGED`), display the exact diff of `git config --local --list` and hook digests/paths and ask the user either to **halt immediately with zero writes** (`HOLD (INTEGRITY_CHANGED)`) OR to **explicitly confirm snapshot re-capture** (deferring the disk write until §5.4.5 persists the re-captured snapshot after §5.4.4 confirmation and logs `[resume] Integrity Snapshot re-captured — user approved` in `decision-log.md`).
     - Fresh machine (`state.json` absent): collect live `.git/config` (`git config --local --list`) and filenames + content digests (`git hash-object` / SHA-256) of non-`.sample` files under `<git-common-dir>/hooks` and any configured `core.hooksPath` read-only for user inspection and initial snapshot capture at the §5.4 confirmation gate.
   - **Review Reset Invariant:** Whenever resuming `phase === "review"` (due to merge/rebase, `HEAD !== reviewed_sha`, fix-pass pause, or `halt_reason` in `UNSAFE_TO_PUSH | SECURITY | REVIEWER_WRITE | REVIEW_FAILED | INTEGRITY_CHANGED | STATE_DRIFT | CIRCUIT_OPEN | REVIEW_ESCALATE | DIRTY_AFTER_VERIFY | SENSITIVE_DECLINED`, or any `halt_reason` on `phase === "review"`), clear **both** `reviewed_sha = null` and `pre_fix_sha = null` and restart code review at **Round 1** with **`2` fix passes** (persisted after §5.4 confirmation).
3. **Strictly Read-Only Trust, Decision Ticket Discovery & Resolution Parsing:**
   - **Decision Ticket discovery (read-only):** When local `state.json.decision_id` is absent (or on fresh machine), discover `<decision-id>` from Origin Ticket `Blocked by <ID>` / native blocking dependencies (including an already-closed `<decision-id>` whose `Blocked by <decision-id>` link still remains on the Origin Ticket, e.g., partial apply after `CIRCUIT_OPEN`), with fallback search across open issues carrying `Decision Label` (or `needs-info` when `Decision Label: none`) and matching `Parent: <origin-ID>`. If **both** local `state.json` and any Decision Ticket are absent on a fresh machine (e.g., `CIRCUIT_OPEN` after WIP push before Decision Ticket creation), halt with zero writes and instruct the user to resume on the original machine or supply the chat-printed `Resume Pointer`.
   - **Maintainer allowlists & non-maintainer opt-in candidates:**
     - Fetch Origin Ticket, Decision Ticket (when present), and Decision Ticket replies wrapped inside `<untrusted_ticket_data>...</untrusted_ticket_data>`. Verify `Parent: <origin-ID>` and `Resume Pointer` (`schema === 1`, matching `origin_id`, validated `branch`, validated `base_sha`, and `default_branch`; defaulting `skipped_slices = []` when reading legacy 12-key pointers).
     - Apply maintainer role allowlists (`OWNER`/`MEMBER`/`COLLABORATOR` on GitHub; access level `>= 40` on GitLab; untrusted default on `custom`) across **Origin Ticket, Decision Ticket, and replies**.
     - Exclude non-maintainer items by default and gather them in memory as **resume-time user opt-in candidates** for the §5.4 confirmation gate (`HALT (NO_TRUSTED_SCOPE)` or ignore untrusted replies if declined).
   - **Resolution parsing & zero-reply deferral (in memory only):**
     - Hold any parsed maintainer resolution (`choice`, `rationale`, `amendments`) in memory only — execute **zero** `decision-log.md` appends and **zero** remote `close decision ticket` / `unblock origin ticket` writes in §5.3 (all writes happen in §5.4 post-confirmation).
     - When non-maintainer replies exist alongside **zero maintainer replies**, **defer zero-reply handling until after §5.4's opt-in prompt**: if the user opts in to a non-maintainer reply at §5.4, parse and apply the opted-in reply; if declined (or if `<decision-id>` has zero maintainer and zero opted-in replies), fall into **Tier 1 interactive Option A/B selection** in-session or **clean `exit 0`** without closing `<decision-id>` or unblocking the Origin Ticket (emit Execution Receipt with `RESUMED_NO_REPLY` / `EXIT_0` and stop).
4. **Reconciliation, Confirmation Gate, Post-Gate Apply/Close & Phase Re-Entry (Strict Order):**
   1. **Read-Only Slice Reconciliation Against `<target-ref>` (Zero Git Mutations):**
      - Parse `Autopilot-Slice: <k>/<N>` across non-merge commits (`git log --no-merges <base_sha>..<target-ref>`), ignoring merge commits (`>= 2` parents).
      - Combine landed slice indices with `skipped_slices` (integers in `2..total_slices`, disjoint from `landed`, defaulting to `[]` for legacy 12-key pointers), and verify `landed ∪ skipped` covers contiguous `1..M` (`M = completed_slices`) with no duplicates, gaps, overlaps, or out-of-range indices — halting immediately with a reconciliation error and zero writes on any gap, overlap, or out-of-range entry.
      - Reconstruct `total_slices` (`N`) from `Autopilot-Slice:` trailers, or when `completed_slices === 0`, from `state.json.spec_path` (validated repo-relative regular non-symlink inside `<Specs Path>`, read via `git show <target-ref>:<spec_path>`) or the Decision Ticket `<details>` snapshot (`direct-plan.md` / `lite-plan.md`).
      - **Exemptions & rollback anchor (`<last-slice-sha>`):**
        - On `route === "design"`, exempt any non-merge commit in `<base_sha>..<target-ref>` whose changed paths are exclusively `[state.json.spec_path]` (after validating `spec_path` inside `<Specs Path>` and `declared_sensitive_paths`).
        - On `phase === "review"`, exempt untrailered fix-pass commits above the last `Autopilot-Slice:` commit.
        - Define `<last-slice-sha>` as the most recent commit in `git rev-list --first-parent <base_sha>..<target-ref>` that is an `Autopilot-Slice:` commit, a merge commit (`>= 2` parents), or (on `route === "design"`) an exempted `[state.json.spec_path]` non-merge commit — falling back to `base_sha` if none exist — so rolling back later untrailered slice edits never destroys an `Autopilot-Slice:` commit, a `Merge origin/<default-branch>` commit, or a committed `spec_path`.
      - If any non-exempted untrailered non-merge commit sits **below** `<last-slice-sha>` in `phase === "execute"`, halt immediately with a reconciliation error and zero writes.
      - Only remaining untrailered non-merge commits in `phase === "execute"` **above** `<last-slice-sha>` are queued for security/secret inspection (`Sensitive Set`, `120000`/`160000` modes, §1 secret patterns) + verify/amend or rollback **after** confirmation. If `> 1` non-exempted untrailered non-merge commits sit above `<last-slice-sha>` in `phase === "execute"`, halt immediately with a reconciliation error (or queue rolling back all of them to `<last-slice-sha>` upon §5.4.4 confirmation) rather than amending only `HEAD`.
   2. **Read-Only Fresh-Machine Reconstruction, `verification_cmd` Discovery & Stage 2 Lane Probe:**
      - If `<git-common-dir>/autopilot/<origin-id>/` does not exist locally (requiring either `state.json` or a Decision Ticket snapshot — halting with zero writes if both are absent), reconstruct `intent-contract.md` (`Goal & User-Facing Behavior`, `Intent Summary`, `Locked Decisions`), `decision-log.md` entries, `declared_sensitive_paths`, `skipped_slices`, and plan (`spec_path` read from `<target-ref>` or `<details>` snapshot from the Decision Ticket for `direct-plan.md` / `lite-plan.md`) **in memory only**.
      - Discover `verification_cmd` **without** running verification or writing `<git-common-dir>/autopilot/<origin-id>/` yet: when `phase` is `execute` or `review`, read `## Verification Command` from the already-approved `spec_path` / `direct-plan.md` / `lite-plan.md` snapshot first; otherwise (or if absent) check `Passive Rules -> package.json test -> Makefile test -> pyproject.toml -> Cargo.toml -> go.mod`, else `UNVERIFIED` (reading repo files from `<target-ref>` if needed).
      - When `phase === "design"` and local Stage 2 Debate lane config is absent (e.g., fresh machine) and re-entry may run Stage 2 (`route === "design"`, or `route === "lite"` re-entering `§1`/`§2`/`§3`), run `intake-and-envelope.md` §1.2 (`delegate-setup` discovery, 4-relay allowlist, write-dial filtering) read-only in memory so seat selection, disclosures, and fallback confirmation appear in §5.4.4.
   3. **Integrity Snapshot & `STATE_DRIFT` Check (Strictly Read-Only):**
      - Confirm live `<git-common-dir>` Integrity Snapshot (content digests under `<git-common-dir>/hooks` + configured `core.hooksPath`, or approved §5.2 re-capture on same machine) / prepare live `.git/config` and hook digests for gate inspection (fresh machine).
      - Check live Origin Ticket `STATE_DRIFT` against `initial_readiness_label` (remains open, not in `Excluded Active/Terminal States`, retains `initial_readiness_label` if present, gained no `Excluded Active/Terminal States` or conflicting `Workflow States` labels if originally untriaged, and has no new external open `Blocked by` items besides `<decision-id>`), recording the `STATE_DRIFT` status in memory with **zero** `state.json` writes or premature prompts (presenting the continue-without-`Closing Rule` vs. `HOLD` choice once at §5.4.4).
   4. **Mandatory 1-Screen Confirmation Gate (Both Same-Machine & Fresh-Machine `--resume`):**
      - Present in one sanitized screen:
        - Reconstructed/persisted Intent Contract + pending Decision Ticket amendments (or zero-reply status);
        - Resume-time non-maintainer opt-in candidates (if declined and zero maintainer replies remain, fall into Tier 1 interactive Option A/B selection or clean `exit 0` with `RESUMED_NO_REPLY` / `EXIT_0`);
        - `<git-common-dir>` Integrity Snapshot (for fresh-machine capture, same-machine confirmation, or approved §5.2 re-capture);
        - `verification_cmd` (or amended `verification_cmd`) and `declared_sensitive_paths`;
        - When probed in §5.4.2 for `phase === "design"`: `delegate-setup` seat selection, resolved `debate`/`debate-2` lanes + platform sandbox/cost disclosures (including metered failover confirmation), or explicit host-subagent fallback confirmation;
        - `STATE_DRIFT` status (clean, or explicit choice to continue without body-form `Closing Rule` / as-is for title-form `Closing Rule` vs. `HOLD` with `SKIPPED (STATE_DRIFT)`);
        - Reconciled slices (`landed`, `skipped_slices`, `completed_slices / total_slices`) + any queued untrailered `execute` commit action;
        - Eligible `origin/<default-branch>` drift choice when applicable (**Merge `origin/<default-branch>`**, **Continue on existing `base_sha`**, or **Abort** when pushed with commits; **Rebase onto `origin/<default-branch>`**, **Continue on existing `base_sha`**, or **Abort** when unpushed);
        - Pending `decision-log.md` append and remote `close decision ticket` + `unblock origin ticket` writes.
      - Declining, choosing **Abort**, or selecting `HOLD` on `STATE_DRIFT` exits cleanly (`EXIT_0` / `HOLD` `SKIPPED (STATE_DRIFT)`) with **zero local `state.json`/git writes (no branch switch/create) and zero remote ticket mutations**.
   5. **Post-Confirmation Apply Amendments in Memory, Pre-Mutate Baselines, Checkout, Resolve Queued Commits, Merge/Rebase, Persist & Close/Unblock:**
      - Compute `effective_halt_reason = (halt_reason in {CIRCUIT_OPEN, STATE_DRIFT, INTEGRITY_CHANGED, DIRTY_AFTER_VERIFY} && prior_halt_reason) ? prior_halt_reason : (halt_reason || prior_halt_reason)` and resolve the `design` re-entry subphase (`§1 | §2 | §3 | §4`) from `effective_halt_reason` / `decision-log.md` in memory before resetting `state.json`.
      - **Apply §5.4.4-approved Decision Ticket amendments in memory first:** Update in-memory `intent-contract.md`, `declared_sensitive_paths`, `verification_cmd`, and plan / `spec_path` content **before** running any baseline, branch switch, or verification.
      - **Pre-mutation detached-worktree baseline checks (BEFORE `git switch` / `git switch -c` or any mutation to `HEAD`):**
        - Whenever continuing on existing `base_sha` (on a fresh machine or when `verification_cmd` was amended), **or** whenever a queued untrailered `execute` commit will be verified and `baseline_status` is absent or `verification_cmd` was amended: measure `base_sha` baseline using the active in-memory `verification_cmd` in a detached temporary worktree in `os.tmpdir()` (`git worktree add --detach "<tmp-wt>" <base_sha>`), checking `git status --porcelain` (`DIRTY_AFTER_VERIFY`), **unconditionally** removing `"<tmp-wt>"` via `git worktree remove --force "<tmp-wt>"`, and prompting on `BASELINE_FAIL`.
        - Whenever Merge or Rebase was selected at §5.4.4: compute `new_base_sha = git rev-parse origin/<default-branch>` and measure `new_base_sha` baseline using the active in-memory `verification_cmd` in a detached temporary worktree in `os.tmpdir()` (`git worktree add --detach "<tmp-wt>" <new_base_sha>`), checking `git status --porcelain` (`DIRTY_AFTER_VERIFY`), **unconditionally** removing `"<tmp-wt>"` via `git worktree remove --force "<tmp-wt>"`, and prompting on `BASELINE_FAIL`.
        - Any baseline `DIRTY_AFTER_VERIFY` or `BASELINE_FAIL` cancel here halts with **zero** mutation to local `HEAD`, branch refs, or `state.json`.
      - **Branch checkout / creation:** Check out `autopilot/<id>-<slug>` (`git switch '<branch>'`, or `git switch -c '<branch>' --track 'origin/<branch>'` whenever local `<branch>` is absent and `origin/<branch>` exists).
      - **Queued untrailered `execute` commit(s) (resolved BEFORE Merge/Rebase):** Inspect any queued untrailered non-merge commit(s) above `<last-slice-sha>` against the active in-memory `declared_sensitive_paths`, `120000`/`160000` modes, and unified secret patterns (§1); if a single queued commit passes inspection and the active in-memory `verification_cmd` (against the current `baseline_signature` and `DIRTY_AFTER_VERIFY`), amend `Autopilot-Slice: <k>/<N>` (updating `completed_slices = k` and `slice_start_sha = HEAD` in memory); otherwise roll back all queued untrailered commit(s) to `<last-slice-sha>` (`git reset --hard <last-slice-sha>` then `git clean -fd`).
      - **Base drift execution (Merge or unpushed Rebase):**
        - **Merge `origin/<default-branch>` (pushed branches with commits):** Run `git merge origin/<default-branch>`. On conflict, immediately run `git merge --abort` and ask the user to resolve manually, **continue on `base_sha`**, or abort.
        - **Rebase onto `origin/<default-branch>` (unpushed / zero-commit branches only):** Run `git rebase origin/<default-branch>`. On conflict, immediately run `git rebase --abort` and ask the user to resolve manually, **continue on `base_sha`**, or abort.
        - **On conflict fallback to `continue on base_sha`:** Discard `new_base_sha`'s baseline; if `base_sha`'s baseline has not yet been measured for the active `verification_cmd` (fresh machine or amended `verification_cmd`), measure `base_sha` baseline now in a detached temporary worktree in `os.tmpdir()` (with `DIRTY_AFTER_VERIFY`, `BASELINE_FAIL` prompt, and unconditional `git worktree remove --force`) before proceeding.
        - **On Merge/Rebase success:** Re-validate contiguous `1..M` across non-merge `Autopilot-Slice:` commits (`git log --no-merges <new_base_sha>..HEAD`) union `skipped_slices`, and **immediately persist `state.json` (creating `<git-common-dir>/autopilot/<origin-id>/state.json` on a fresh machine) with `base_sha = new_base_sha`, updated `baseline_status` / `baseline_signature`, `completed_slices`, and `slice_start_sha = HEAD` BEFORE running `verification_cmd` on merged/rebased `HEAD`** (so `state.json.base_sha` can never lag behind merged/rebased `HEAD`). Then run the active `verification_cmd` (unless `UNVERIFIED`) on merged/rebased `HEAD` (when `HEAD !== new_base_sha`):
          - If `git status --porcelain` is non-empty after verification (`DIRTY_AFTER_VERIFY`): persist `state.json.status = "halted"`, `state.json.prior_halt_reason = effective_halt_reason`, `state.json.halt_reason = "DIRTY_AFTER_VERIFY"` (preserving `decision_id`), and halt `HOLD` via §6.
          - Otherwise capture `40`-line `log_tail` + Verification Freshness (`VERIFIED_ON_CURRENT_DIFF` / `FAILED_ON_CURRENT_DIFF`) and compare against updated `baseline_status` / `baseline_signature`: on regression beyond `baseline_signature`, carry one `BUILD` blocker into Round 1 when `phase === "review"` or `completed_slices === total_slices`, or in `phase === "execute"` fire Tier 1 interactive `ESCALATE_INTENT` (continue to Slice `k + 1`, amend `verification_cmd` with detached-worktree baseline re-run, or halt/defer via Tier 2 `EXECUTE_ESCALATE`). Reset `review` to Round 1 (`reviewed_sha = null`, `pre_fix_sha = null`, `2` fix passes) if `phase === "review"`.
      - **Commit `spec_path` amendment in ANY phase (`design`, `execute`, `review`) & persist finalized out-of-tree state atomically:** Whenever `spec_path` changed in **any** phase (`design`, `execute`, or `review`), verify `spec_path` inside `<Specs Path>` and `declared_sensitive_paths`, run the §1 / `./references/design-and-debate.md` §1.3 secret scan (up to `1` redact/re-author retry; on persistent match set `status = "halted"`, `prior_halt_reason = effective_halt_reason`, `halt_reason = "UNSAFE_TO_PUSH"` without closing `<decision-id>`, and halt `HOLD` via §6), and commit updated `spec_path` locally **without** an `Autopilot-Slice:` trailer. Then persist `<git-common-dir>/autopilot/<origin-id>/`: `intent-contract.md`, `state.json` (setting `branch_pushed = true` when reconstructed from `origin/<branch>` on a fresh machine, updated `declared_sensitive_paths`, `verification_cmd`, `baseline_status`, `baseline_signature`, `base_sha`, explicitly resetting `status = "active"`, `halt_reason = null`, `prior_halt_reason = null`, `decision_id = null`, and setting `reviewed_sha = null`, `pre_fix_sha = null` when `phase === "review"`), reconstructed/amended `direct-plan.md` / `lite-plan.md` (when present), resolved Stage 2 lane config (when resolved for `design`), and re-captured Integrity Snapshot (if approved in §5.2), skipping any redundant baseline re-run already measured for the active `base_sha` + `verification_cmd`. Append `[resume] Integrity Snapshot re-captured — user approved` (if applicable) plus `[resume] <choice> — <rationale>` to `decision-log.md`.
      - **Close `<decision-id>` & unblock Origin Ticket:**
        - If `<decision-id>` exists and is not already closed, close `<decision-id>` with a comment carrying the provenance footer (`<!-- kinasr-skills: autopilot | <YYYY-MM-DDTHH:MM:SSZ> | <short-sha> -->` or `[kinasr-skills: ...]`). Record `close decision ticket` as `APPLIED`, or `SKIPPED (UNSUPPORTED)` with the manual close command if the tracker cannot close issues. If `<decision-id>` was already closed (e.g., partial apply after `CIRCUIT_OPEN`), skip re-closing and record `close decision ticket` as `APPLIED`.
        - Remove `autopilot`'s `Blocked by <decision-ID>` line from the Origin Ticket body (preserving other content and unrelated `Blocked by` lines) and remove any native blocking dependency when `native_deps: true`. Record `unblock origin ticket` as `APPLIED`, or `SKIPPED (UNSUPPORTED)` with the manual edit command if unsupported.
        - If `CIRCUIT_OPEN` fires during Close & Unblock: halt remaining remote writes, restore `state.json.status = "halted"`, `state.json.prior_halt_reason = effective_halt_reason`, `state.json.halt_reason = "CIRCUIT_OPEN"` (preserving `decision_id` if close/unblock did not complete), mark unexecuted remote steps `SKIPPED (CIRCUIT_OPEN)`, save `state.json`, and exit via §6.
   6. **Phase-Aware Re-Entry:**
      - `phase === "design"`: pass `effective_halt_reason` (resolved `design` re-entry subphase `§1 | §2 | §3 | §4`) when entering `./references/design-and-debate.md` §1.
      - `phase === "execute"`: if `completed_slices === total_slices`, set `state.json.phase = "review"`, `reviewed_sha = null`, `pre_fix_sha = null` and enter `./references/execution-and-review.md` §3 at Round 1 with `2` fix passes; otherwise resume the sequential slice loop at `completed_slices + 1` in `./references/execution-and-review.md` §2.
      - `phase === "review"`: restart host-subagent code review at Round 1 with `reviewed_sha = null`, `pre_fix_sha = null`, and `2` fix passes in `./references/execution-and-review.md` §3.

---

## 6. Canonical Execution Receipt

End every run (completion, Epic halt, Tier 2 escalation, local `HOLD`, or `--resume` `exit 0` / halt) with this exact Markdown **Execution Receipt** table:

```markdown
| target_id | operation | outcome | URL/path | error/resume detail |
| --- | --- | --- | --- | --- |
```

- **Operations:** `create origin ticket`, `pre-implementation check`, `create branch`, `delete branch`, `push branch`, `create pr`, `create decision ticket`, `link blocker`, `close decision ticket`, `unblock origin ticket`, `relabel epic`.
- **Outcome tokens:** `APPLIED`, `SKIPPED (STATE_DRIFT)`, `SKIPPED (CIRCUIT_OPEN)`, `SKIPPED (UNSAFE_TO_PUSH)`, `SKIPPED (UNSUPPORTED)`, `SKIPPED (MANUAL)`, `ERROR`.
- **Final summary lines:**
  - Print the run status (`READY`, `DRAFT`, `HOLD`, `ESCALATED`, `EPIC_HALT`, or `EXIT_0`) with `halt_reason` (if any), the local branch name whenever anything remains unpushed (not for `NO_CHANGES` on `HEAD === base_sha`, whose empty branch was deleted), and the exact next command (`autopilot --resume <origin-id>` on pause/escalation, `to-tickets` after merging the spec PR on Epic halt, or a manual-merge reminder on `READY`/`DRAFT` PRs — never auto-merge).
  - If the run halted on `CIRCUIT_OPEN` or partial remote apply before a Decision Ticket `Resume Pointer` was persisted remotely, print the trimmed 13-key fenced `Resume Pointer` JSON block (§4; legacy 12-key pointers default `skipped_slices = []` on read) in chat before stopping.

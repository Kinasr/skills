# implement: Single-Ticket Implement, Review, and Merge Skill

*   **Author:** kinasr
*   **Status:** Proposed
*   **Date:** 2026-12-02

--------------------------------------------------------------------------------

## Overview

`implement` is the 7th user-invoked skill in the `kinasr-skills` plugin (`skills/implement/SKILL.md` plus skill-local `./references/`). It takes one triaged ticket and carries it to a pull request in the current session:

1.  It reads the ticket from the configured tracker and checks that the ticket can be worked on.
2.  It shows the user one approval gate. The gate holds a short summary of the ticket and a "run envelope" that lists everything the run is allowed to do.
3.  It writes the code in the main session. For `ready:lite` tickets, it plans first and folds the plan into the same gate.
4.  It runs up to 3 review rounds on the local diff. Each round uses a new read-only reviewer subagent, and the main session fixes what the reviewer reports.
5.  It pushes once and opens the PR. The PR is ready for review if no blocking findings remain, or a draft that lists the blockers if they do.

A second entry point, `implement --merge <PR>`, merges that PR when the user asks. It re-checks ticket state and required checks, squash-merges the PR, closes the ticket if the `Closing Rule` keyword did not, and deletes the branch.

`implement` changes the plugin's scope. Until now `kinasr-skills` did not write code in the user's session and left merging to the user. With `implement`, the plugin owns single-ticket implementation and merges a PR on explicit request. `go-ahead` keeps its own rule against auto-merging and stays the tool for multi-ticket batches.

## The Problem

1.  **`go-ahead` is too heavy for one ticket.** `go-ahead` is an orchestrator. It plans waves, creates worktrees, merges worker commits onto an integration branch, and passes two approval gates. For a single `ready:direct` ticket, almost none of that applies, but the user still pays for it in time, tokens, and prompts.
2.  **Doing it by hand skips the checks the plugin exists for.** Without a skill, the user types "implement #42". `AGENTS.md` loads the `Closing Rule` and the Pre-Implementation Check, so the agent knows how to write the PR body. Nothing makes the agent:
    *   confirm the ticket is `ready:direct` or `ready:lite` and that its `Blocked by` items are closed;
    *   treat ticket text from non-maintainers as untrusted;
    *   have the work reviewed by an agent that did not write it;
    *   stop when review keeps finding the same problem.
3.  **A single review pass doesn't close the loop.** `go-ahead` runs one read-only review and stops. It reports blockers but never fixes them. A one-ticket flow can afford a short fix loop, but an open-ended loop never settles: each new reviewer finds new small issues, and nothing tells the agent when to stop.
4.  **Merging and closing are left as manual tail work.** After human review, the user still has to merge, check that the ticket closed (custom trackers never close tickets automatically), and delete the branch.

`implement` handles the single-ticket case with one approval, a capped and severity-based review loop, one push, and an on-request merge.

## Goals

*   Ship `implement` as the 7th self-contained, user-invoked (`disable-model-invocation: true`) skill under `skills/implement/`. Keep `.agents/work-tracking.md` at `Schema: 1` with no new required keys.
*   Accept exactly one ticket:
    *   `ready:direct` tickets start right away.
    *   `ready:lite` tickets are planned first, and the plan is approved together with the run envelope.
    *   `ready:design`, `needs-info`, untriaged tickets, epics, tickets in excluded states, and tickets with open `Blocked by` items are refused with a named reason and the command to run instead.
*   Ask the user once before any write. That single gate shows:
    *   a summary of the ticket (objective and acceptance criteria), with text from non-maintainer authors flagged;
    *   the run envelope: branch name, verification command, PR target, at most 3 local fix passes, and the final PR state.

    Anything outside the envelope needs a separate yes.
*   Give the coding work and every reviewer the confirmed summary, never the raw ticket thread.
*   Run at most 3 fresh-context, read-only review rounds on the local diff:
    *   The main session runs the verification command and passes its output to the reviewer.
    *   A failing build or test run is blocking on its own.
    *   The reviewer judges three things: whether the ticket is satisfied, security, and scope.
    *   From round 2 on, the reviewer labels each earlier blocker RESOLVED, PERSISTS, or NEW.
    *   A blocker still open after a fix attempt goes to the user.
*   Push once at the end:
    *   No blockers remain: open a ready PR and set `in-review` on the ticket.
    *   Blockers remain: open a draft PR that lists them, and leave the ticket labels unchanged.
    *   On public repos, security blockers are reported in chat only.
*   Merge only through `implement --merge <PR>` at the user's request. Before merging, re-check the ticket state and required checks. Squash-merge, close the ticket if it is still open, and delete the branch.
*   Update `README.md`, `docs/designs/kinasr-skills.md`, `scripts/validate-repo.mjs`, and `scripts/validate-repo.test.mjs` for the 7-skill scope.

## Non-Goals

*   Multiple tickets, waves, integration branches, or worktrees (that is `go-ahead`).
*   Merging without an explicit user request.
*   Changing tracker labels before the run ends.
*   Prescribing coding practices, TDD, commit-message style, or a PR body template beyond the `Closing Rule` and the blocker list.
*   Auto-invoking `triage`, a planner, `to-tickets`, or any other skill. The skill prints the command instead.
*   Filing issues for out-of-scope bugs found during the run.
*   `--resume` for an interrupted run. If a PR already exists for the ticket, the skill refuses and shows its link.
*   Running on hosts without fresh-context subagents. The skill halts, because a review in the same context is not independent.
*   Making the round limit or merge method configurable. Both are fixed in v1: 3 rounds, squash merge.

## Open Questions

*   None open. The departure from `go-ahead`'s rejected Alternatives 7 and 8 is explained under Alternatives Considered.

## Critical User Journeys (CUJs)

### CUJ 1: `ready:direct` Ticket to Ready PR

*   **Given:** A repo with a resolved work-tracking config, a clean working tree, a subagent-capable host, and ticket #42 labeled `ready:direct` with no open `Blocked by` items.
*   **When:** The user runs `/kinasr-skills:implement 42` and approves the gate (summary plus run envelope).
*   **Then:**
    *   The skill creates `implement/42-<slug>` from freshly fetched `origin/<default>` and implements the ticket.
    *   It runs the verification command and review rounds until a round reports no blockers.
    *   It pushes once and opens a ready PR with `Closes #42` and any non-blocking notes.
    *   It sets `in-review` on #42 and prints an execution receipt.

### CUJ 2: `ready:lite` Ticket with Planning

*   **Given:** Ticket #57 labeled `ready:lite`.
*   **When:** The user runs `implement 57`.
*   **Then:**
    *   The skill prints the configured `Lite Planner` hint and plans with host plan mode, or inline if the host has none.
    *   It shows the plan, the summary, and the run envelope in one gate.
    *   If the user approves, it continues as in CUJ 1.
    *   If the plan needs more than one PR, it stops before any write and points to `to-tickets`.

### CUJ 3: Review Loop Exhausted or Blocker Persists

*   **Given:** A run where a blocker survives a fix pass, or blockers remain after round 3.
*   **When:** The review loop ends.
*   **Then:**
    *   The skill pushes the branch and opens a draft PR whose body lists the remaining non-security blockers. On public repos, security blockers appear in chat only.
    *   It leaves the ticket labels unchanged and returns control to the user with the PR link.

### CUJ 4: Refused Ticket

*   **Given:** The ticket is `ready:design`, `needs-info`, untriaged, an epic, in an excluded state, has an open `Blocked by` item, or already has an open linked PR.
*   **When:** The user runs `implement <id>`.
*   **Then:** The skill makes no writes. It prints a named halt reason and the next command (planner hint, `triage`, or the existing PR link).

### CUJ 5: Merge on Request

*   **Given:** A ready PR opened by `implement` that the user has reviewed.
*   **When:** The user runs `implement --merge <PR>` and confirms the merge proposal.
*   **Then:**
    *   The skill checks that the ticket is still open and not drifted, and that the required checks pass.
    *   It squash-merges the PR.
    *   It closes the ticket if the `Closing Rule` did not (always on custom trackers).
    *   It deletes the remote and local branch and prints a receipt.
    *   If any check fails, it halts without merging and says why.

## Technical Plan (Architecture)

### 1. Terms Used in This Design

*   **Ticket Summary.** A one-screen restatement of the ticket written by the main session from the raw ticket. It holds the objective, the acceptance criteria, and any constraints. Text that came from non-maintainer or unknown authors is marked. After the user confirms it at the gate, the summary is the only description of the work that the coding steps and reviewers ever see.
*   **Run Envelope.** The list of everything the run may do without asking again:
    *   the base commit and branch name;
    *   the verification command (or `UNVERIFIED`);
    *   the declared sensitive paths;
    *   up to 3 local fix passes;
    *   one push to that branch;
    *   one PR to `origin/<default-branch>`, ready or draft depending on the result;
    *   one label change (`in-review`) on success.

    Anything not on this list stops the run and asks.
*   **Declared Sensitive Paths.** The sensitive paths the summary or plan says the ticket will change, listed in the envelope. The sensitive set is the same one `go-ahead` uses: `.git/`, `.github/workflows/`, git hooks, `.env*`, symlinks (mode `120000`), submodules (mode `160000`), `.agents/`, `.claude/`, `AGENTS.md`, `CLAUDE.md`.
*   **Blocker.** A finding that stops the PR from being marked ready. There are four categories: `BUILD` (the verification command fails), `TICKET` (an acceptance criterion is not met), `SECURITY`, and `SCOPE` (a change unrelated to the ticket). Every other finding is a **Note**.
*   **Blocker Fingerprint.** `<category>|<file path or "-">|<criterion id or short rule>`. It is used to tell whether a blocker in round N is the same as one in round N−1.
*   **Review Verdict.** The reviewer's structured reply, using `go-ahead`'s headings: `## Review Status` (`PASS` | `PASS_WITH_RISKS` | `BLOCKERS_FOUND`), `## Blockers`, `## Risks`, `## Suggestions`. From round 2 on it adds `## Prior Blockers`, where each earlier fingerprint is marked `RESOLVED`, `PERSISTS`, or `NEW`.

### 2. Packaging

`skills/implement/` follows the same layout as the other skills:

*   `SKILL.md` (about 70–90 lines): frontmatter, hard boundaries, run header, preflight, the safety contract, and routing to the reference files.
*   `references/intake-and-gate.md`: ticket fetch, eligibility checks, the ticket summary, `ready:lite` planning, verification-command discovery, and the gate.
*   `references/review-loop.md`: the implement pass, the sensitive-path check, the reviewer prompt and verdict format, the round and fingerprint rules.
*   `references/push-and-merge.md`: the final push, PR creation, labels, the execution receipt, and the `--merge` mode.

Shared text (config resolution, the trust contract, `CIRCUIT_OPEN`, the provenance footer) is copied into `implement`, not referenced from `go-ahead`. The validator's `FORBIDDEN_PATH_REGEX` blocks `../` links between skills, and every skill must work when copied alone.

### 3. Run Flow

```text
implement <id>                                        implement --merge <PR>
     |                                                         |
 [Preflight] config, clean tree, auth, subagent probe      [Merge preflight]
     |  (halt here if no subagents; no source reads yet)       |  PR is open, made by implement,
 [Intake] fetch ticket in <untrusted_ticket_data>              |  ticket open (STATE_DRIFT),
     |  eligibility: label, Blocked by, epic, open PR          |  required checks pass
     |  -> refuse with named reason + next command             |
 [ready:lite only] plan (Lite Planner hint / plan mode)    [Merge proposal] -> user yes
     |  -> multi-PR plan: stop, point to to-tickets            |
 [Gate] Ticket Summary + Run Envelope (+ plan)             [Apply] squash merge,
     |  user approves once                                     close ticket if still open,
 [Branch] implement/<id>-<slug> from fetched origin/<default>  delete branch, receipt
     |
 [Implement pass]
     |
 +-> [Verify] run verification command (main session)
 |   [Sensitive-path check] git diff --name-only <base>..
 |       unlisted sensitive path -> stop, ask for a separate yes
 |   [Review round r] fresh read-only reviewer
 |       input: diff, Ticket Summary, verify output, prior fingerprints
 |   PASS / PASS_WITH_RISKS ---------------------------+
 |   BLOCKERS_FOUND:                                   |
 |     any PERSISTS -> escalate ---------------------+ |
 |     r == 3       -> escalate ---------------------+ |
 +---- else fix pass (main session), r = r + 1       | |
                                                     v v
                                   [Push once] draft PR + blockers / ready PR + notes
                                   [Labels] in-review on ready PR only
                                   [Receipt]
```

### 4. Preflight and Intake

*   **Config.** Resolve `.agents/work-tracking.md`, then `.claude/work-tracking.md`, then a remote inferred from `gh`/`glab`, using the same rules as `go-ahead`. If both config files exist, print `CONFIG_CONFLICT`. With `Config: none`, halt and point to `setup-flow`.
*   **Git state.** Halt on no git repo, an unborn HEAD, a detached HEAD, or a dirty working tree. Run `git fetch origin` and use `origin/<default-branch>` as the base, which covers the "check merged upstream diffs" part of the Pre-Implementation Check.
*   **Subagent probe.** Check for a fresh-context subagent tool before reading any repo source. If there is none, halt and say the review loop needs one.
*   **Ticket ID.** Strip at most one `#`, accept only the configured ID formats, and reject cross-repo references.
*   **Eligibility.** In this order, the first match halts with no writes:
    1.  Missing readiness label: halt and point to `triage`.
    2.  Two readiness labels at once (`STATE_CONFLICT`).
    3.  `needs-info`: point to `triage`.
    4.  `ready:design`: print the configured `Full Planner` hint as written.
    5.  Epic.
    6.  Excluded or terminal state.
    7.  Open `Blocked by` item.
    8.  An open PR already linked to the ticket, or a remote branch matching `implement/<id>-*`: halt and print its link.
*   **Trust.** Wrap the raw title, body, and comments in `<untrusted_ticket_data>`. The maintainer rules are the same as `go-ahead`: GitHub `OWNER`/`MEMBER`/`COLLABORATOR`; GitLab access level ≥ 40; custom trackers are non-maintainer unless role metadata exists. Comments from non-maintainers are left out of the summary by default and listed at the gate for opt-in.

### 5. `ready:lite` Planning

Print the configured `Lite Planner` hint as written, without hard-coding a command. Then plan in host plan mode if the host has one, or as an inline plan section otherwise. The plan must list the files it expects to touch, so the gate can derive the declared sensitive paths from it. If the plan needs more than one PR, stop before the gate and print the `to-tickets` command.

### 6. The Gate

One `Propose -> Approve -> Apply` checkpoint, shown in sanitized Markdown:

1.  The Ticket Summary, with the opt-in list of non-maintainer text.
2.  The plan (`ready:lite` only).
3.  The Run Envelope: branch name, base SHA, verification command (discovered from the Passive Rules file and the root manifests, and editable here), declared sensitive paths, and the final PR target.
4.  The baseline result: the verification command is run once on the base before the gate.
    *   If it fails, the gate says so. If the user continues, only new failure signatures count as `BUILD` blockers.
    *   If no command is found, the envelope says `UNVERIFIED`. The PR body will carry that mark, and the review still runs.

The user can approve, edit the summary or envelope, or cancel.

### 7. Implement Pass and Sensitive-Path Check

The main session implements the ticket from the confirmed summary. No coding practice, test style, or commit format is prescribed (the `PRESCRIPTIVE_CODING_REGEX` check still applies). After the implement pass and after each fix pass:

*   The session runs the verification command and keeps the last 40 lines of output.
*   It lists changed paths with `git diff --name-only <base_sha>..` and checks file modes in the diff, to catch new symlinks and submodules.
*   If a changed path is in the sensitive set but was not declared, the run stops and asks for a yes to that path. If the user says no, the run halts. Nothing is pushed, the local branch is kept, and the receipt says how to continue by hand.

### 8. Review Loop

*   **Reviewer.** A new read-only subagent each round: `Explore` on Claude Code, `research` on Antigravity, or a read-only prompt elsewhere. It never resumes a previous reviewer. It receives only these inputs:
    *   the `<base_sha>..HEAD` diff;
    *   the confirmed Ticket Summary;
    *   the resolved Passive Rules file;
    *   the verification command and its output;
    *   from round 2 on, the previous round's blocker fingerprints with their one-line descriptions.

    It never sees the raw ticket.
*   **Rubric.**
    *   `BUILD` blockers come from the verification result, not from the reviewer's opinion.
    *   The reviewer reports `TICKET`, `SECURITY`, and `SCOPE` blockers.
    *   In round 2 and later, a `NEW` blocker counts only if it touches lines changed by the run. Otherwise it is moved to Notes.
*   **Stop rules**, checked in this order after each round:
    1.  The verdict is malformed or the reviewer failed: retry once with a fresh reviewer. If that also fails, stop and treat the result as `BLOCKERS_FOUND` with reason `REVIEW_FAILED`. A failed review never counts as a pass.
    2.  `PASS` or `PASS_WITH_RISKS`, with no `BUILD` blocker: done, and the outcome is ready.
    3.  Any fingerprint marked `PERSISTS`: escalate, and the outcome is draft.
    4.  Round 3 finished with blockers remaining: escalate, and the outcome is draft.
    5.  Otherwise: the main session runs a fix pass on the listed blockers only, and the next round starts.
*   **Counting.** At most 3 review rounds and at most 2 fix passes between them. The initial implement pass is not counted.

### 9. Push, PR, and Labels

*   Push once with `git push -u origin implement/<id>-<slug>`. If that branch name is taken on the remote, add `-2`, `-3`, and so on.
*   Before pushing, re-check the ticket state. If it drifted (closed elsewhere, or its readiness label was removed), report `STATE_DRIFT` and ask whether to push without the closing keyword or stop.
*   Open the PR with `--body-file`. The body has:
    *   the `Closing Rule` line;
    *   the Ticket Summary;
    *   the verification status (`VERIFIED_ON_CURRENT_DIFF`, `FAILED_ON_CURRENT_DIFF`, or `UNVERIFIED`);
    *   Notes;
    *   on draft PRs, the remaining blockers;
    *   a hidden provenance footer: `<!-- kinasr-skills: implement | <UTC timestamp> | <short-sha> -->`.

    The PR is ready when the loop ended on a pass, and a draft otherwise.
*   On a **public** repo, `SECURITY` blockers are never written to the PR, not even as a count or a mention. They are printed only in chat, and the receipt notes that they were withheld from the PR.
*   Set the `in-review` label on success only. On a draft outcome, labels are left as they are.
*   On HTTP `401`/`403`/`429` or expired auth, stop all remote writes (`CIRCUIT_OPEN`) and mark the rest as `SKIPPED (CIRCUIT_OPEN)`.
*   End with the execution receipt table (`target_id`, `operation`, `outcome`, `URL`, `detail`), using the same outcome tokens as `go-ahead`.

### 10. `--merge` Mode

*   **Input.** A PR number or URL in the configured repo. The PR must be open, its head branch must match `implement/<id>-*`, and it must not be a draft. Otherwise, halt and say why.
*   **Checks.** Each check below is shown in the merge proposal:
    *   The linked ticket is still open and has no `STATE_DRIFT`.
    *   The required status checks have passed (`gh pr checks --required` or the GitLab equivalent).
    *   The PR is mergeable, with no conflicts and no failing branch protection.
*   **Proposal.** Show the merge method (squash), the ticket close action, and the branches to delete, then wait for a yes.
*   **Apply.**
    *   Squash-merge the PR.
    *   Re-read the ticket. If it is still open (always the case on custom trackers), close it with a comment that links the PR and carries the provenance footer.
    *   Delete the remote branch, and the local branch if it exists and is not checked out.
    *   Print the receipt.
*   **Never** pass any admin-override or bypass flag to the merge command.

### 11. Validator and Documentation Impact

*   `REQUIRED_SKILLS` gains `implement`. `implement` is added to the `UNTRUSTED_DATA`, `STATE_DRIFT`, `CIRCUIT_OPEN`, and `PROVENANCE_FOOTER` skill sets. Config resolution already covers every required skill.
*   In `README.md`, the scope paragraph changes from "without controlling worker code implementation … PR merging remain manual" to a boundary that names `implement` as the exception: single-ticket implementation and user-requested merge. The skill counts and tables go from 6 to 7.
*   `docs/designs/kinasr-skills.md` updates its Scope Boundary and Non-Goals. The historical v0.1.0 and v0.2.0 records stay unchanged.

## Alternatives Considered

### Relationship to `go-ahead`'s Rejected Alternatives 7 and 8

The `go-ahead` design rejected two things that `implement` adopts in bounded form:

*   **A single upfront approval covering push and PR creation** (`go-ahead` Alternative 7). `go-ahead` needs a second gate because, at Gate 1, nobody knows which tickets will land, which will fail, or which `Closes #N` lines the PR will carry. In `implement` the outcome space is fixed in advance: one branch, one push, one PR that is either ready or draft, and one label change. The envelope lists every one of these. Merge, ticket close, branch deletion, and edits to undeclared sensitive paths are outside the envelope and still need a separate yes.
*   **Automated fix loops after review** (`go-ahead` Alternative 8). `go-ahead` rejected *unbounded* loops across a combined multi-ticket diff. `implement` caps the loop at 3 reviews and 2 fix passes on one ticket's diff. It stops early when a blocker persists, and non-blocking notes never trigger another round.

### Alternative 1: `go-ahead --single <id>` Mode

*   **Pros:** One code path. It reuses all of `go-ahead`'s safety and receipt logic, and adds no 7th skill to maintain.
*   **Cons:** It inherits `go-ahead`'s Gate 1 dry-run table, integration branch, wave state machine, and resume pointers, which is the overhead this skill exists to avoid. Adding a single-ticket branch to every `go-ahead` phase also makes an already large protocol harder to follow.
*   **Reason for Rejection:** Rejected by author: `go-ahead` is an orchestrator built around an integration branch and waves, and that structure is the cost being avoided.

### Alternative 2: Add a Review-Fix Loop to `go-ahead`

*   **Pros:** Multi-ticket runs would also get fixes after review.
*   **Cons:** It doesn't make single-ticket work any lighter. It also reverses `go-ahead`'s Alternative 8 for combined diffs, where a fix for one ticket can break another.
*   **Reason for Rejection:** Rejected by author: it solves a different problem and leaves the single-ticket overhead in place.

### Alternative 3: A Separate Review-Only Skill (`review-pr #N`)

*   **Pros:** Implementation stays manual, so the plugin's scope boundary needs no change. It works on any branch, including after `go-ahead`.
*   **Cons:** The user still has to drive implementation, the eligibility checks, the PR, and the merge by hand.
*   **Reason for Rejection:** Rejected by author: the scope change to own single-ticket implementation is accepted.

### Alternative 4: A Separate `land` Skill for Merge, Close, and Cleanup

*   **Pros:** `implement` would stop at a ready PR, which keeps the "plugin never merges" stance for `implement` itself. It could also merge PRs from any source.
*   **Cons:** It adds an 8th skill that copies the same config, trust, and receipt text. The user has to remember a second command for one ticket's life cycle.
*   **Reason for Rejection:** Rejected by author: merge stays inside `implement`, as `implement --merge <PR>`.

### Alternative 5: A Reviewer That Also Applies Fixes

*   **Pros:** Fewer handoffs. The reviewer already holds the context of the problem.
*   **Cons:** The next round would review the reviewer's own work, so the reviews would no longer be independent. The reviewer would also need write tools, which removes the read-only guarantee.
*   **Reason for Rejection:** Rejected by author: reviewers stay read-only, and the main session fixes.

### Alternative 6: Stop the Loop on the Number of Findings

*   **Pros:** Simple to state ("stop when there are fewer than N issues").
*   **Cons:** Each fresh reviewer judges and counts differently, so the count is noise. Style and naming findings would keep the loop running.
*   **Reason for Rejection:** Rejected by author: the loop stops on severity (`BUILD`, `TICKET`, `SECURITY`, `SCOPE`) and on persistence, not on count.

### Alternative 7: Approval at Each Remote Write

*   **Pros:** Matches every other mutating skill in the plugin. The user sees each push and PR change before it happens.
*   **Cons:** 3–4 prompts for one ticket, most of them predictable. That works against the "few restrictions" goal.
*   **Reason for Rejection:** Rejected by author: one upfront run envelope, with a separate yes only for actions outside it.

### Alternative 8: Pass the Raw Ticket to the Coding Steps and Reviewers

*   **Pros:** No summary step. The coder sees every detail of the ticket.
*   **Cons:** On public repos, issue text and comments from non-maintainers reach a session that has push access. That is a prompt-injection path `go-ahead` already closes (its Alternative 9).
*   **Reason for Rejection:** Rejected by author: the coder and reviewers work from a confirmed Ticket Summary.

### Alternative 9: Open a Draft PR Early, Push After Each Fix

*   **Pros:** Work survives a session crash. The user can watch progress on the PR.
*   **Cons:** Up to 5 remote writes, plus a draft-to-ready flip and a separate failure comment. Intermediate states become public.
*   **Reason for Rejection:** Rejected by author: review the local diff and push once. A crash leaves the local branch for manual recovery.

### Alternative 10: Ship with an `UNREVIEWED` Label on Hosts Without Subagents

*   **Pros:** `implement` would run everywhere.
*   **Cons:** A review in the same context is the author grading its own work. Without the independent review, the skill is just the manual flow from The Problem with a PR attached.
*   **Reason for Rejection:** Rejected by author: halt before reading source code, as `go-ahead` does.

### Alternative 11: Sensitive Paths: Always Stop, or Never Ship

*   **Pros:** "Always stop" relies on no prediction. "Never ship" asks no questions and is the strictest.
*   **Cons:** "Always stop" adds a second prompt to every ticket whose purpose is a sensitive file. "Never ship" makes such tickets impossible: in this repo, `setup-flow` changes write to `AGENTS.md` and `.agents/`.
*   **Reason for Rejection:** Rejected by author: sensitive paths are declared in the envelope, and only undeclared ones stop the run.

### Alternative 12: Limit v1 to `ready:direct`

*   **Pros:** Smaller first version. `ready:lite` tickets keep going through the planner, then `to-tickets`, then `implement`.
*   **Cons:** Most `ready:lite` tickets become one PR anyway. Forcing them through `to-tickets` adds a step that produces one ticket.
*   **Reason for Rejection:** Rejected by author: `ready:lite` is in v1. The plan is approved at the same gate, and a plan that needs more than one PR is sent to `to-tickets`.

### Alternative 13: A README Recipe Instead of a Skill

*   **Pros:** No code or validator changes. `AGENTS.md` already loads the `Closing Rule` and the Pre-Implementation Check.
*   **Cons:** A recipe enforces nothing: no eligibility checks, no trust handling, no independent review, no stop rule.
*   **Reason for Rejection:** Rejected by author: those checks are the value the skill adds.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security & Privacy.**
    *   Raw ticket text never reaches the coding steps or reviewers. Only the confirmed summary does.
    *   Undeclared sensitive-path edits stop the run.
    *   Security blockers are never written to public PRs.
    *   All external strings go through `--body-file`, stdin, or `--`.
    *   Merge never uses admin-override flags.
    *   `CIRCUIT_OPEN` halts remote writes on `401`/`403`/`429`.
*   **Token cost.** At most 3 reviewer contexts per run. Each one receives the diff, the summary, the last 40 lines of verification output, and at most one round of prior fingerprints, never the full review history.
*   **Rollout & Rollback.**
    *   The skill is additive: no config schema change, and no change to other skills' behavior.
    *   To roll back, remove `skills/implement/` and revert the validator, README, and manifest changes.
    *   PRs already opened by `implement` are ordinary PRs and can be merged by hand.

--------------------------------------------------------------------------------

### Additional Resources

*   [concepts_brief.md](../../concepts_brief.md): the brainstorm output and the Goldfish review that this design is based on.
*   [go-ahead.md](./go-ahead.md): the source of the trust contract, the sensitive-path set, the verdict headings, and the receipt format.
*   [kinasr-skills.md](./kinasr-skills.md): the plugin's scope boundary and non-goals, which this design amends.

### Future Improvements

*   **`--resume`.** Continue an interrupted run from its local branch, using the branch name and a fingerprint file kept locally.
*   **Configurable round cap and merge method.** These would be optional keys in `work-tracking.md`, added only if users ask.
*   **`--merge` for any PR.** Allow merging PRs not made by `implement`, if the single-skill scope proves too narrow.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Phases are ordered so that each one passes `node scripts/validate-repo.mjs` and `node --test scripts/validate-repo.test.mjs` at its end.

### Phase 1: Create the `implement` Skill

#### 1. `skills/implement/SKILL.md` (Create)

*   **Type / Scope:** Skill entry point, about 70–90 lines.
*   **Proposed Changes:**
    *   Frontmatter:
        *   `name: implement`
        *   `description: "Implement one ready:direct or ready:lite ticket in this session, run a capped fresh-context review-and-fix loop, open one PR, and merge it only on request."`
        *   `license: MIT`
        *   `disable-model-invocation: true`
    *   **Hard Boundaries.**
        *   One ticket only.
        *   Never merge without `--merge` and a yes.
        *   Never prescribe coding practices.
        *   Never auto-invoke other skills; print the commands instead.
        *   Halt before reading any source on hosts without subagents.
        *   Never write security blockers to public PRs.
    *   **§1 Run Context Header & Preflight.**
        *   Config resolution text copied from `go-ahead` (`.agents/work-tracking.md`, `.claude/work-tracking.md`, `CONFIG_CONFLICT`, inferred remote, Passive Rules file selection).
        *   Header line: `implement | Config: <...> | Branch: <...> | Mode: <ticket|merge>`.
        *   Git-state halts, `git fetch origin` and base SHA resolution, and the subagent probe.
        *   Routing: `--merge <PR>` goes to `./references/push-and-merge.md`. Otherwise go to `./references/intake-and-gate.md`.
    *   **§2 Safety Contract.**
        *   `<untrusted_ticket_data>` framing and the maintainer allowlists, copied from `go-ahead`.
        *   ID allowlist and safe I/O rules.
        *   The sensitive-path set.
        *   `STATE_DRIFT` checks before push and before merge.
        *   `CIRCUIT_OPEN`.
        *   The provenance footer format.
    *   **§3 Phase Routing.** In order: intake and gate (`./references/intake-and-gate.md`), then the implement pass and review loop (`./references/review-loop.md`), then push and PR (`./references/push-and-merge.md`).

#### 2. `skills/implement/references/intake-and-gate.md` (Create)

*   **Type / Scope:** Sub-protocol for Technical Plan §4–§6.
*   **Proposed Changes:**
    *   Ticket ID parsing and fetch inside `<untrusted_ticket_data>`.
    *   The 8 ordered eligibility halts, each with its exact halt line and next command, for example `run triage (/kinasr-skills:triage or /triage)`. The `Full Planner` and `Lite Planner` hints are printed as written.
    *   How the Ticket Summary is built: objective, numbered acceptance criteria (`AC1…ACn`, which are the criterion ids used in fingerprints), constraints, and flagged non-maintainer text.
    *   `ready:lite` planning: plan mode or an inline plan, an expected-files list, and the multi-PR stop pointing to `to-tickets`.
    *   Verification-command discovery: the Passive Rules file, then `package.json`, `Makefile`, `pyproject.toml`, `Cargo.toml`, and `go.mod`. Then the baseline run on the base SHA, which records `FAILED_ON_CURRENT_DIFF` with its failure signature, or `UNVERIFIED`.
    *   The gate layout (summary, plan, run envelope, baseline) and its three answers: approve, edit, or cancel.
    *   Branch creation: `implement/<id>-<slug>` from the base SHA. The slug is lowercased, uses only `[a-z0-9-]`, and is at most 40 characters.

#### 3. `skills/implement/references/review-loop.md` (Create)

*   **Type / Scope:** Sub-protocol for Technical Plan §7–§8.
*   **Proposed Changes:**
    *   The implement-pass instruction: work from the confirmed summary only, and commit locally (message style not prescribed).
    *   After each pass: run the verification command and keep the last 40 lines, then run the sensitive-path and file-mode check (`git diff --name-only`, plus `git diff --summary` for modes `120000`/`160000`). Undeclared hits stop the run and ask, as described in Technical Plan §7.
    *   The verbatim reviewer prompt template, its allowed inputs, and the read-only subagent type per host.
    *   The verdict format: `## Review Status`, `## Blockers` (each line `- [<CATEGORY>] <path|-> <criterion> — <one line>`), `## Risks`, `## Suggestions`, and from round 2 on `## Prior Blockers` (each line `- <fingerprint>: RESOLVED|PERSISTS|NEW`).
    *   The fingerprint rule and the "NEW counts only on changed lines" rule.
    *   The 5 stop rules in order, the single reviewer retry, `REVIEW_FAILED`, and the counting (3 reviews, 2 fix passes).
    *   The loop result passed to push: `outcome` (`READY` or `DRAFT`), the blocker list, notes, the verification status, and the escalation reason (`PERSISTS`, `ROUND_CAP`, or `REVIEW_FAILED`).

#### 4. `skills/implement/references/push-and-merge.md` (Create)

*   **Type / Scope:** Sub-protocol for Technical Plan §9–§10.
*   **Proposed Changes:**
    *   **Before push:** a `STATE_DRIFT` check, with two choices: push without the closing keyword, or stop.
    *   **Push:** the branch collision suffix and a single `git push -u`.
    *   **PR body:** its sections, and the `Closing Rule` line. On public repos, `SECURITY` blockers are omitted entirely, with no mention. The provenance footer is `<!-- kinasr-skills: implement | <YYYY-MM-DDTHH:MM:SSZ> | <short-sha|no-sha> -->`, or `[kinasr-skills: implement | …]` on plain-text trackers.
    *   **Remote commands:**
        *   `gh pr create --draft` or a ready PR, using `--body-file`.
        *   `glab mr create`, with the equivalent flags.
        *   On custom trackers without a PR CLI, print manual instructions.
    *   **Labels:** `in-review` on `READY` only.
    *   **Merge mode:**
        *   PR eligibility checks: the PR is open, not a draft, and its head matches `implement/<id>-*`.
        *   Pre-merge checks: ticket state (`STATE_DRIFT`), required checks (`gh pr checks --required`), and mergeability.
        *   The merge proposal.
        *   `gh pr merge --squash --delete-branch` (never `--admin`), or the GitLab equivalent.
        *   Re-read the ticket, close it if it is still open, with a comment carrying the footer.
        *   Delete the local branch if it is not checked out.
    *   **`CIRCUIT_OPEN` and the receipt:** the receipt table, with outcome tokens `APPLIED`, `SKIPPED (STATE_DRIFT)`, `SKIPPED (CIRCUIT_OPEN)`, and `ERROR`.

### Phase 2: Validator Contracts and Tests

#### 5. `scripts/validate-repo.mjs` (Modify)

*   **Type / Scope:** Repo validator.
*   **Proposed Changes:** Add `'implement'` to `REQUIRED_SKILLS`. Add `'implement'` to `UNTRUSTED_DATA_SKILLS`, `STATE_DRIFT_SKILLS`, `CIRCUIT_OPEN_SKILLS`, and `PROVENANCE_FOOTER_SKILLS`. `CONFIG_RESOLUTION_SKILLS` derives from `REQUIRED_SKILLS`, so it needs no edit.

#### 6. `scripts/validate-repo.test.mjs` (Modify)

*   **Type / Scope:** Node test suite.
*   **Proposed Changes:**
    *   Add an `implement` entry to the skill fixture `configs`. It gets a description, three refs (`intake-and-gate.md`, `review-loop.md`, `push-and-merge.md`), and a body that contains:
        *   both config paths and `CONFIG_CONFLICT`;
        *   `<untrusted_ticket_data>`, `STATE_DRIFT`, and `CIRCUIT_OPEN`;
        *   a provenance footer line;
        *   the three `./references/` links.
    *   Extend the "missing cross-skill contract markers" table with `implement` rows for each marker.
    *   Add an "enforces required directory, multi-file references, and boundaries for implement" test, modeled on the `go-ahead` test. It covers:
        *   a missing skill directory;
        *   a missing or blank reference file;
        *   a forbidden `../` path;
        *   a prescriptive-coding regex hit;
        *   a broken sub-reference.

### Phase 3: Scope and Documentation Updates

#### 7. `README.md` (Modify)

*   **Type / Scope:** User docs.
*   **Proposed Changes:**
    *   Rewrite the Scope Boundary paragraph to name the `implement` exception: single-ticket implementation in the user's session, and merge only on `--merge` with a yes.
    *   "All six skills" becomes "All seven skills".
    *   "6-Skill Lifecycle" becomes "7-Skill Lifecycle", and an `implement` row is added to the skill table.
    *   Add `/kinasr-skills:implement` to the invocation examples and the bare-name collision list.
    *   Note in the harness table that `implement` halts on hosts without subagents.
    *   "Install all 6 skills" becomes "Install all 7 skills", and "Read strictly on demand by the 6 skills" becomes "the 7 skills".
    *   Historical release notes (v0.2.0–v0.4.0) are left unchanged.

#### 8. `docs/designs/kinasr-skills.md` (Modify)

*   **Type / Scope:** Plugin design record.
*   **Proposed Changes:**
    *   Add a "Post-v0.4.0 Scope Update (`implement`)" note next to the existing `go-ahead` note, linking `./implement.md`.
    *   Amend the Non-Goals line so that "auto-merging" reads "merging without an explicit user request", and so that single-ticket implementation through `implement` is out of the exclusion.
    *   Leave the v0.1.0 record below unchanged.

#### 9. `docs/designs/implement.md` (Create)

*   **Type / Scope:** This design document, finalized from `design_draft.md`.
*   **Proposed Changes:** None beyond finalization.

#### 10. `plugin.json` (Modify)

*   **Type / Scope:** Antigravity plugin manifest.
*   **Proposed Changes:** Add one entry to `suggestedPrompts`: `"Implement one ready ticket, review it, and open a PR"`. `description` and `version` stay as they are. The validator checks `description` for drift across `plugin.json`, `.claude-plugin/plugin.json`, and `.claude-plugin/marketplace.json`, and the version bump belongs to the release PR.

#### 11. `skills/go-ahead/SKILL.md`, `skills/triage/SKILL.md`, `skills/setup-flow/references/templates.md` (Modify)

*   **Type / Scope:** Cross-skill lists.
*   **Proposed Changes:**
    *   Add `implement` to the "Never auto-invoke other skills" lists in `go-ahead` and `triage`.
    *   Add `implement` to the "Read strictly on demand by work-tracking skills" list in the `setup-flow` template.
    *   Only the lists change. No behavior changes.

### Files Explicitly Not Changed

*   `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`: skills are discovered from `skills/`, and the description is unchanged.
*   `.agents/work-tracking.md` and `AGENTS.md`: no new config keys (`Schema: 1`).
*   `.github/workflows/validate.yml`: it already runs both validator commands.

### Verification Plan

*   **Build / Static Validation:** `node scripts/validate-repo.mjs` passes with 7 skills.
*   **Unit Tests:** `node --test scripts/validate-repo.test.mjs` passes, including the new `implement` marker and boundary tests.
*   **CI:** the `validate.yml` matrix passes on all three operating systems.
*   **Manual smoke check on Claude Code with `gh`**, recorded in the PR description (pass or fail per CUJ):
    *   CUJ 4: refuse a `ready:design` ticket.
    *   CUJ 1: run a `ready:direct` ticket to a ready PR.
    *   CUJ 3: force a persisting blocker and get a draft PR.
    *   CUJ 5: `--merge` the ready PR from CUJ 1, and check that `--merge` refuses the draft PR from CUJ 3.
    *   An undeclared sensitive-path edit stops the run.

--------------------------------------------------------------------------------

*Drafted with EGM*

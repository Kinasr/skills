# `implement`: Single-Ticket Implement, Review, and Ship Skill

* **Author:** kinasr
* **Date:** 2026-12-02

> **Superseded where it differs from [implement.md](./implement.md).** This brief records the brainstorm. The design changed these decisions:
>
> 1. **Failure output.** The brief always leaves a draft PR. The design adds `HOLD`: when a `SECURITY` blocker remains or the review fails, nothing is pushed and the blockers are shown in chat.
> 2. **Blocker tracking.** The brief uses `RESOLVED` / `PERSISTS` / `NEW`, a changed-lines-only rule, and blocker identity by category, path, and acceptance criterion. The design numbers blockers `R<r>-B<n>` per round; the next reviewer marks each prior one `RESOLVED` or `PERSISTS` by judgment, and blockers count anywhere in the diff.
> 3. **Fix cycles.** The brief allows up to 3 fix pushes. The design allows at most 2 local fix passes and pushes once, only the reviewed commit.
> 4. **Branch collision.** The brief adds a `-2` suffix. The design halts and prints the cleanup command.
> 5. **Sensitive paths.** The brief needs a fresh yes for every sensitive-path edit. The design pre-approves the sensitive paths declared at the gate and stops only on undeclared ones (design Alternative 11).
> 6. **Merge method.** The brief says squash by default. The design fixes squash in v1, with no option.
> 7. **Non-maintainer comments.** The brief flags them in the summary. The design leaves them out by default and lists them at the gate for opt-in.
> 8. **Merge provenance.** The design's `--merge` accepts any same-repo PR on an `implement/<id>-*` branch, including one the user opened by hand after a `HOLD` run.

## Overview

`implement` is a proposed seventh skill for `kinasr-skills`. It takes one ticket from the configured tracker, writes the code in the current session, opens a pull request, and runs a bounded review-and-fix loop with fresh-context reviewer subagents. It is the light counterpart to `go-ahead`. `go-ahead` is built to orchestrate many `ready:direct` tickets across worktrees, waves, and an integration branch, which is too much overhead for a single ticket.

Target user: a maintainer who wants one triaged ticket turned into a reviewed PR without running the full orchestrator.

Behavior agreed so far:

- `ready:direct`: implement right away.
- `ready:lite`: plan first, wait for the user to approve the plan, then implement in the same session.
- `ready:design` and `needs-info`: refuse and print the command for the right next step (planner or `triage`).
- Review loop, at most 3 rounds. Each round a fresh read-only reviewer checks the diff against the ticket and reports. The main agent, not the reviewer, applies fixes. The loop stops when a round reports zero blocking findings.
- Blocking findings: failing tests or build, a security issue, the ticket not satisfied, or changes outside the ticket's scope. Non-blocking findings (style, naming, refactor ideas) are reported but never trigger another round. If the same blocker comes back, escalate early.
- Success: the PR is marked ready for human review.
- Failure after 3 rounds: the draft PR stays open, the remaining blockers are reported, the ticket is left as it is, and control returns to the user.
- Merge happens only when the user asks. After the merge, the ticket is closed if the `Closing Rule` keyword did not already close it, and the branch is cleaned up.

## Analysis

The review covered 7 lenses: design, codebase details, zoom-out, comprehension, implementation readiness, structure, and inventive catalyst. All 7 returned, and the main points follow.

### Blocking objections

1. **It changes the plugin's stated scope.** `README.md` says the plugin works "without controlling worker code implementation" and that PR merging stays manual. `docs/designs/kinasr-skills.md` lists this as a non-goal, and `go-ahead` has a hard "never auto-merge" rule. `implement` writes code and can merge on request, which makes it a deliberate boundary change. It needs:
   - its own design doc (`docs/designs/implement.md`);
   - a rewritten README scope paragraph;
   - updates to every "6 skills" string;
   - updates to `scripts/validate-repo.mjs` (`REQUIRED_SKILLS` and the per-skill marker sets) and its tests.
2. **Remote writes have no approval gate.** One run can push, open a draft PR, push fixes, post a comment, mark the PR ready, merge, close the ticket, and delete the branch. Only the `ready:lite` plan is gated today. Every existing mutating skill follows Propose -> Approve -> Apply and prints an execution receipt.
3. **Raw ticket text would drive the coding agent.** `go-ahead` never passes raw ticket text to a coder. It checks whether the author is a maintainer, has the user approve a cleaned-up Task Brief, and blocks edits to sensitive paths (`.github/workflows/`, `.env*`, `AGENTS.md`, `CLAUDE.md`, `.agents/`, `.claude/`). In `implement`, one session reads the ticket, holds push access, and writes code, which opens a prompt-injection path on public repos.

### Major gaps

4. **A read-only reviewer cannot check tests or the build.** The main agent has to run a verification command each round and hand the output to the reviewer. Three cases are undefined: the repo has no test command, tests already fail on the base branch, and whether CI on the PR has to pass.
5. **The loop may not converge, and recurrence is undefined.** Each fresh reviewer can raise new findings, so the target keeps moving. Nothing identifies a blocker across rounds, so "the same blocker came back" can't be detected. "3 rounds" could mean 3 reviews or 3 fix passes. Reviewer output that can't be parsed must never count as a pass.
6. **Entry checks and re-runs are underspecified.** Each of these needs a named halt:
   - the ticket has no readiness label, or has two;
   - the ticket is an epic or is in an excluded state;
   - a linked PR is already open;
   - a `Blocked by` item is still open;
   - the working tree is dirty or HEAD is detached;
   - no config is found.

   A failed run leaves a draft PR, which the next run would treat as work in progress. Without a resume path the risk is duplicate PRs.
7. **`ready:lite` doesn't fit the current triage contract.** Triage defines `ready:lite` as needing "brief scoping before slicing or implementation", and `to-tickets` slices those plans. The README says the configured `Lite Planner` hint is printed as written, never hard-coded. Some hosts have no plan mode, and a plan may show the work needs more than one PR.
8. **Merge is underspecified.** Open points:
   - whether it happens in the same session or a later call;
   - squash, merge, or rebase;
   - whether required checks and branch protection must pass;
   - whether ticket state is re-checked right before merging.

   `Closes #N` only closes the ticket on a merge to the default branch, and custom trackers never close tickets automatically.
9. **Disclosure.** Posting remaining security blockers as a PR comment on a public repo amounts to filing a public vulnerability report.

### Smaller points

- On hosts without subagents, the skill should either halt, as `go-ahead` does, or run and label the PR `UNREVIEWED`.
- Listing non-blocking findings in the PR body conflicts with `go-ahead`'s rule against prescribing PR body content.
- Shared text (config resolution, the safety contract) would be copied into a 7th skill, because the validator blocks references between skills. The copies can drift.
- "implement" is a generic name and may collide with user or host commands.

### Contradictions and how to resolve them

- **Light vs. safe with untrusted input.** Keep only a small part of `go-ahead`'s safety contract: the author-trust check plus a one-screen summary of the objective and acceptance criteria that the user confirms. The coder and every reviewer work from that summary, never the raw thread. For `ready:lite`, the plan approval serves as this confirmation.
- **Autonomy vs. approval on every write.** Use one upfront "run envelope" approval. It names the branch, the verification command, the PR target, up to 3 fix pushes to that branch only, and the final PR state. Anything outside it needs fresh approval: merge, ticket close, branch delete, or edits to a sensitive path.
- **Fresh reviewer vs. convergence.**
  - A red build is a blocker on its own; no reviewer needed.
  - The reviewer judges only three things: ticket satisfied, security, and scope.
  - From round 2, the reviewer receives the previous blockers and labels each one RESOLVED, PERSISTS, or NEW.
  - A NEW blocker counts only if it touches changed lines; anything else becomes a note.
  - Identify a blocker by its category, file path, and the criterion it fails. Any PERSISTS triggers escalation.
- **Early draft PR vs. fewer public writes.** Review the local diff first and push once at the end. On success the PR opens ready for review; on failure it opens as a draft whose body lists the blockers. That removes the separate failure comment and the draft-to-ready flip. The cost is lost work if the session dies, which a local branch plus a resume hint covers.

**Ideal final result:** The only inputs are the ticket and the repo's verification command. The user approves once before any write and decides once at merge. A green build plus a clean fresh review produce a ready PR that carries the `Closing Rule`. Nothing else asks the user anything or changes remote state.

## Goals vs. Non-Goals

* **In-Scope Goals:**
  - One ticket, one branch, one PR, in the current session.
  - The same tracker, label, readiness, and author-trust rules as `triage` and `go-ahead`.
  - A verification command that the main agent runs.
  - A review loop capped at 3 rounds, with a fixed blocking rubric and structured verdicts (PASS / PASS_WITH_RISKS / BLOCKERS_FOUND, reusing `go-ahead`'s terms).
  - Every remote write gated.
  - Defined end states, with ticket labels unchanged on failure.
  - Merge only on an explicit user request.
* **Out-of-Scope Non-Goals:**
  - Batches, waves, integration branches, worktrees.
  - Auto-merge.
  - Changing labels mid-run.
  - Prescribing TDD, coding style, or commit format.
  - Auto-invoking `triage`, a planner, or `to-tickets`; print the command instead.
  - Filing out-of-scope bug issues in v1.
  - Config schema changes: keep `Schema: 1` and hard-code 3 rounds.

## Alternatives Weighed

- **`go-ahead --single <id>` mode.** One code path and full reuse. Rejected by author: `go-ahead` is an orchestrator built around an integration branch and waves, and that overhead is what this skill avoids.
- **Add a review-fix loop to `go-ahead`.** Rejected by author for the same reason. It does not make single-ticket work lighter.
- **A reviewer subagent that also applies fixes.** Rejected during ideation: later rounds would then review that subagent's own work, so the reviews would no longer be independent.
- **Stop on the number of findings rather than their severity.** Rejected during ideation: each fresh reviewer judges "a lot" differently, so the loop would never settle.
- **Autonomous merge.** Rejected by author: merge happens only when the user asks.
- **A separate `land` skill for merge, close, and cleanup.** Rejected by author: merge stays inside `implement`.
- **A review-only skill (`review-pr #N`) that leaves implementation manual, keeping the scope boundary unchanged.** Rejected by author: the scope change is accepted.
- **Limit v1 to `ready:direct`.** Rejected by author: `ready:lite` is in v1, planned and approved in the same session; multi-PR plans are sent to `to-tickets`.
- **A README recipe instead of a skill.** Rejected by author: a recipe gives no approval gate, no confirmed ticket summary, and no bounded review loop.

## Key Decisions & Staging for Next Steps

**Decided:**
- Single ticket only. `ready:direct` runs right away; `ready:lite` plans first, waits for approval, then runs in the same session; `ready:design` and `needs-info` are refused with a pointer.
- The reviewer is a fresh, read-only subagent. The main agent applies fixes. At most 3 rounds.
- Blocking means failing tests or build, security, ticket not met, or out of scope. Non-blocking findings never trigger another round. A recurring blocker escalates early.
- Failure: the draft PR stays open, blockers are reported, the ticket is left as it is.
- Merge only on an explicit user request, then close the ticket if needed and clean up the branch.
- **Scope change accepted (2026-12-02).** `kinasr-skills` will own single-ticket implementation and user-requested merge. The README scope paragraph, `docs/designs/kinasr-skills.md` non-goals, the "6 skills" strings, and `scripts/validate-repo.mjs` will be updated alongside the skill. `go-ahead` keeps its own "never auto-merge" rule.
- **Merge stays inside `implement`.** No separate `land` skill. Because a human review usually happens later, `implement` needs a second entry point that starts from an existing PR (for example `implement --merge <PR>`), not only from a ticket.

- **One upfront approval (run envelope).** Before the first write, the user approves one envelope: branch name, verification command, PR target, up to 3 fix pushes to that branch only, and the final PR state. Anything outside it (merge, ticket close, branch delete, edits to sensitive paths) needs a fresh yes.
- **Confirmed ticket summary.** The coder and every reviewer work from a one-screen summary (objective and acceptance criteria) that the user confirms, never from the raw ticket thread. Ticket text from non-maintainer authors is flagged in the summary.
- **One gate, not two.** The summary and the envelope are shown together in a single approval. For `ready:direct` this is the only gate before coding. For `ready:lite` the plan approval and the envelope are one gate.

- **Push once, after local review.** Review rounds run on the local diff. One push at the end opens either a ready PR (success) or a draft PR whose body lists the blockers (failure). There is no separate failure comment and no draft-to-ready flip.
- **Verification command.** The skill finds the repo's test or build command and shows it in the approval gate. A repo with no tests gets an `UNVERIFIED` mark on the PR and still goes through review. CI is not awaited before review; merge requires the required checks to pass.
- **Rounds.** 3 reviews in total. From round 2 the reviewer receives the earlier blockers and labels each RESOLVED, PERSISTS, or NEW. A blocker is identified by category + file path + failed criterion. Any PERSISTS after a fix escalates to the user. A red build is a blocker without a reviewer. Unparseable reviewer output never counts as a pass.
- **`ready:lite` planning.** Print the configured `Lite Planner` hint and fall back to host plan mode. If the plan needs more than one PR, stop and point to `to-tickets`.
- **Re-runs.** If a draft PR already exists for the ticket, refuse and show its link. No `--resume` in v1.
- **Hosts without subagents.** Halt, as `go-ahead` does. A review in the same context is not independent.
- **Labels.** Set `in-review` on success; leave labels unchanged on failure.
- **Merge.** Squash by default. Before merging, re-check that the ticket is still open and the required checks pass. On custom trackers, close the ticket through the tracker.
- **Branch name.** `implement/<id>-<slug>`, with a `-2` suffix on collision, consistent with the `Closing Rule`.
- **Name and disclosure.** Keep the name `implement`. On public repos, security blockers are reported in chat only, never in a PR comment or body.

**Open, to settle before `/egm-draft`:** none.

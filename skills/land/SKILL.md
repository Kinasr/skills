---
name: land
description: "Guard, gate, run bounded cross-model review, open a PR, watch CI, and conditionally auto-merge one final branch."
license: MIT
disable-model-invocation: true
---

# `/land` — Guarded Branch Landing

Finish delivery on one final branch (a standalone feature/bug branch or an assembled `spec/<id>` branch). `/land` is tracker-optional, planner-agnostic, and never merges ticket worktree branches into `spec/<id>`.

## CLI Flags

| Flag | Type / Default | Behavior |
| --- | --- | --- |
| `--auto-merge` | boolean (`false`) | Conditionally merges to `baseBranch` after CI and `check-auto-merge.mjs` pass. |
| `--skip-draft` | boolean (`false`) | On unresolved `P0/P1` escalation, skips Draft PR creation and reports in chat only. |
| `--bug` | boolean (`false`) | Forces `check-bug-repro.mjs` (`bugMode: "force"`). |
| `--base <branch>` | string (auto) | Overrides `origin/HEAD` or the local default branch. |
| `--gate <cmd>` | string (optional) | Passed as `--cmd` to `gate-hook.mjs run`. |
| `--test-cmd <cmd>` | string (optional) | Forwarded as `--test-cmd` to `check-bug-repro.mjs`. |
| `--reviewer <delegate>` | string (optional) | Requests a specific installed delegate; fails closed if missing or unauthenticated. When omitted, the reviewer follows `../../shared/references/delegate-discovery.md` §5. |
| `--merge-strategy <method>` | `merge` \| `squash` \| `rebase` | Overrides automatic non-interactive merge-strategy selection. |
| `--declared <path>` | repeatable string (`[]`) | Explicit user-supplied Sensitive Set path (still disqualifies `--auto-merge`). |
| `--author-model <id>` | repeatable string (`[]`) | Unions supplied model IDs with `Author-Model:` trailers across `<mergeBaseSha>..HEAD` (never overrides or erases commit trailers; untrailered commits still add `--host-model`). Reject empty, whitespace-only, or flag-like values with `HALTED_GUARD`. |
| `--issue <N>` | positive integer (optional) | Links a numeric GitHub issue on `origin` for `Closes #<N>`, `bug` label lookup, escalation comments, and acceptance criteria read from an explicit section of the issue body (confirmed once before review). |

## Preflight & Plugin-Root Check

1. Resolve `<pluginRoot>` as two directories above this skill directory (`SKILL.md`). Confirm all **12 required sibling assets** exist as regular files before running any git or GitHub command:
   - `../../shared/references/land-loop.md`
   - `../../shared/references/delegate-discovery.md`
   - `../../shared/references/relay-readonly.md`
   - `../../shared/templates/CODING_STANDARDS.md`
   - `../../shared/scripts/security-guard.mjs`
   - `../../shared/scripts/test-guards-lib.mjs`
   - `../../shared/scripts/gate-hook.mjs`
   - `../../shared/scripts/check-test-removal.mjs`
   - `../../shared/scripts/check-bug-repro.mjs`
   - `../../shared/scripts/check-source-without-tests.mjs`
   - `../../shared/scripts/check-auto-merge.mjs`
   - `../../shared/scripts/wait-ci.mjs`
2. If any asset is missing or unreadable, halt immediately with `HALTED_GUARD` and instruct the user to reinstall the whole plugin (standalone single-skill installs are unsupported). When `Caller Contract.implementer` is set, also confirm `../../shared/references/relay-write.md` exists as a regular readable file (halt `HALTED_GUARD` if missing); standalone `/land` omits `implementer`, `implementerModel`, and `implementerOptions` and skips that conditional check.
3. Confirm you are in a git work tree on a non-base, non-detached branch with a committed `HEAD` and clean working tree. Otherwise halt with `HALTED_GUARD`.

## Execution

1. Build the intent-only Caller Contract from the parsed flags:
   - `pluginRoot`: resolved plugin root directory
   - `baseBranch`: `--base` value (if provided)
   - `closeRefs`: `["Closes #<N>"]` when `--issue <N>` is supplied, else `[]`
   - `issueNumber`: validated positive integer from `--issue` (reject cross-repo `owner/repo#N`)
   - `criteriaFromIssue`: `true` when `--issue <N>` is supplied, else `false` (standalone `/land` never sets `acceptanceCriteria[]` itself)
   - `draftMode`: `"skip-draft"` if `--skip-draft`, else `"draft"`
   - `autoMergeRequested`: boolean from `--auto-merge`
   - `bugMode`: `"force"` if `--bug`, else `"auto"`
   - `gateCmd`: `--gate` value (if provided)
   - `testCmd`: `--test-cmd` value (if provided)
   - `explicitReviewer`: `--reviewer` value (if provided)
   - `mergeStrategy`: `--merge-strategy` value (if provided)
   - `declaredPaths`: repeatable `--declared` values (never self-authored)
   - `authorModels`: repeatable `--author-model` values (reject empty, whitespace-only, or flag-like values with `HALTED_GUARD`; standalone `/land` omits `implementer`, `implementerModel`, and `implementerOptions`)
2. Read and follow `../../shared/references/land-loop.md` from Phase 0 through Phase 5.
3. Never force-push, never pass `--admin` or `--auto` to `gh pr merge`, and never author a `Test-Removal:` line without explicit justification text supplied by the user.

## Landing Receipt

At exit, print one concise Landing Receipt containing:
- `outcome` (`MERGED`, `READY_HANDOFF`, `PAUSED_P0_P1`, `HALTED_GUARD`, `HALTED_CI`, `HALTED_MERGE_RACE`, or `SKIPPED_UNSUPPORTED_HOST`)
- `prUrl`, `baseRef`, `mergeBaseSha`, `finalHeadSha`
- Guard exit codes (`security-guard`, `gate-hook`, `check-test-removal`, `check-bug-repro`, `check-source-without-tests`)
- Author provenance (`authorModels[]` with `provenanceSource: trailer | cli | host-default`, `authorFamilies`, `untraileredCommitCount`, and bounded `untraileredCommitShas` when non-zero)
- Reviewer `reviewerSource` (`explicit`, `preference`, `lane`, or `host`), `reviewerLane` when a lane was used, and skipped lanes with reasons
- Review passes table (`pass`, `modelId`, `family`, `fallback`, `reviewedSha`, `P0/P1/P2/P3`)
- Acceptance criteria when supplied or requested (`criteriaStatus`, `met` / `unmet` / `unverifiable` counts, and each `unmet` or `unverifiable` item)
- CI summary, `check-auto-merge.mjs` `{ eligible, reasons }`, `P2/P3` follow-up issue recommendations, and the next user action

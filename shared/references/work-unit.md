# Work-Unit Normalization (`work-unit`)

Normalized intermediate representation produced during `go-ahead` ingestion from either one GitHub issue (`#N`) or one local Markdown plan file. This is not a fixed Markdown syntax that users must author in local plan files.

Lifecycle filtering (`closed` and open-PR items) happens during ingestion before constructing runnable units. Closing lines (`closeRefs[]`) are derived only at `shared/references/land-loop.md` handoff.

## Schema (6 Neutral Fields)

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | Unique unit key (GitHub issue number string or slugified heading ID). Used in branch names (`go-ahead/u-<id>`) and `Work-Unit: <id>` commit trailers. |
| `title` | string | Yes | Sanitized single-line summary displayed at the Approval Gate and used in orchestrator commit messages (after closing-keyword and `Test-Removal:` neutralization). |
| `acceptanceCriteria` | `string[]` | Yes | Verifiable completion criteria passed in the approved worker brief and, for integrated units, to `shared/references/land-loop.md`. |
| `blockedBy` | `string[]` | Yes | Normalized dependency `id`s (or external `#M` markers) from native links, `Blocked by #M` / `Blocked by: #<n>, #<n>`, or plan text. Empty array when unblocked. |
| `estimatedFiles` | `string[]` | Yes | Predicted repo-relative file paths, or `["unknown"]` when omitted or ambiguous (defaults conservatively to serial scheduling). |
| `sourceLink` | string | Yes | GitHub issue URL for `#N` units; repo-relative path + heading anchor (or absolute path + heading if outside the repo) for local plan files. |

### Canonical Example

```yaml
id: "56"
title: "Slim go-ahead rewrite"
acceptanceCriteria:
  - "skills/go-ahead/SKILL.md stays within 120 lines"
  - "shared/references/work-unit.md defines 6 neutral fields"
blockedBy: ["55"]
estimatedFiles:
  - "skills/go-ahead/SKILL.md"
  - "shared/references/work-unit.md"
sourceLink: "https://github.com/Kinasr/skills/issues/56"
```

## Source Mapping Rules

### 1. GitHub Issue (`#N`)

Scope every GitHub call explicitly to `origin`'s `<owner>/<repo>`: pass `-R <owner>/<repo>` to `gh issue`/`gh pr` commands, pass explicit `repos/<owner>/<repo>/...` paths to `gh api` REST calls, and pass explicit `owner`/`name` variables to `gh api graphql` calls (never rely on the CLI's default repository). Apply pagination to list queries. Halt immediately on HTTP `401`/`403`/`429` (`CIRCUIT_OPEN`), `5xx`, malformed JSON, or GraphQL `errors[]` on every `gh` call — never treat an API failure as "0 children."

1. **Fetch `#N`:** Run `gh api repos/<owner>/<repo>/issues/<N>`. Halt on HTTP `404`, if the response contains `pull_request`, or if `state` is `"closed"`. Exclude issue `comments` by default.
2. **Discover children:** Query `gh api --paginate repos/<owner>/<repo>/issues/<N>/sub_issues`. Fall back to `#N`'s own-body task-list links (`- [ ] #M` and `- [x] #M` outside fenced code blocks and HTML comments) on **both** HTTP `404` and HTTP `200` with `[]`.
   - Reject cross-repo `owner/repo#M` strings.
   - Live-fetch every referenced `#M` via `gh api repos/<owner>/<repo>/issues/<M>` to reject pull requests and read live `state` and `state_reason` (plus `user.login` and `author_association` for display-only metadata at the Approval Gate).
   - **Zero total children (open or closed):** route as a Single Work Unit (`#N`).
   - **`>= 1` total children with `0` open:** halt with `all child issues closed` (never collapse into Single Work Unit mode).
   - Skip closed children as satisfied blockers, and surface any closed child or blocker with `state_reason !== "completed"` (such as `"not_planned"` or `"duplicate"`) at the Approval Gate.
3. **Check open linked PRs:** For each open child, query `gh api graphql` with explicit `owner`/`name` variables for `closedByPullRequestsReferences(first: 20, includeClosedPrs: false)` (paginating `pageInfo`, checking `errors[]`, and surfacing `isCrossRepository` and PR author). Fixed default: skip open-PR children. If `0` runnable units remain after skipping, halt with `NO_RUNNABLE_UNITS`.
4. **Resolve blockers:** For each open unit `<M>`, query `gh api --paginate repos/<owner>/<repo>/issues/<M>/dependencies/blocked_by`, falling back on HTTP `404` or `200 []` to plain-text blocker lines matching `Blocked by #K` or `Blocked by: #<n>, #<n>` (case-insensitive, optional colon, comma- and/or whitespace-separated `#<n>` list) outside fenced code blocks and HTML comments (still rejecting cross-repo `owner/repo#K`). Fixed default: halt on any open external blocker outside the spec.
5. **Validate DAG:** Run Kahn's topological sort or 3-color DFS over open units. Reject duplicate unit `id`s, self-blocks, and dependency cycles (printing the exact cycle path, such as `#12 -> #14 -> #12`) before creating any branch or worktree.
6. **Parent spec criteria:** On a spec run that will integrate every open child, apply the **Criteria Section Rule** in `shared/references/land-loop.md` to `#N`'s own body. Keep the result as separate run-level criteria under `unitId` `<N>`; it is not a work unit and is not sent to workers. If the list is over the cap, say so at the Approval Gate and again beside the Landing Receipt, because the parent's criteria were not checked. On a partial spec run (any open child skipped), do not collect it, because `#N` stays open.
7. **Sanitize & frame:** Keep all external fields wrapped in `<untrusted_ticket_data>` inside the coordinator. Strip HTML comments, raw HTML tags, and ANSI/control characters before displaying previews or populating worker briefs.

### 2. Local Markdown Plan File

- Requires no `gh` authentication, no GitHub `origin`, and creates zero tracker items.
- Reject missing paths, directories, target-file symlinks (`lstatSync` on the target path itself so parent symlinks such as `/tmp` to `/private/tmp` still work), empty files, and binary files (NUL byte in the first 8 KiB). Apply a reasonable size cap before parsing.
- Wrap plan content in `<untrusted_ticket_data>`, stripping HTML comments, raw HTML tags, and ANSI/control characters.
- Extract headings, checklists, acceptance criteria, prose dependencies (`blockedBy`), and mentioned paths (`estimatedFiles`, using `["unknown"]` when absent or ambiguous) into normalized 6-field work units. Halt if zero units can be extracted.
- Derive `sourceLink` from the repo-relative path + heading anchor (or absolute path + heading when outside the repo). No closing references are generated (`closeRefs: []`).
- Enforce the same acceptance-criteria cap as the **Criteria Section Rule** in `shared/references/land-loop.md`: `<= 50` criteria and `<= 16 KiB` in total (per unit and for plan-level criteria, if any). If over the cap, never truncate: disclose it to the user at the Approval Gate and again beside the Landing Receipt, use no criteria from that over-cap unit or source, and set `autoMergeRequested = false` (disabling `--auto-merge`).
- Run the same duplicate-ID, self-block, and cycle checks before proceeding to the Upfront Approval Gate.

# Backlog Audit Rules & Schemas

Reference specification for `backlog-audit` bounded discovery, prose dependency grammar, anomaly detection, queue classification, and `Propose -> Approve -> Apply` execution.

---

## 1. Bounded Discovery & Truncation Predicates

- **Explicit Repository Targeting:** Every CLI/API read call across §1.1–§1.5 must target the resolved repository explicitly (`gh ... -R <owner>/<repo>`, `gh api repos/<owner>/<repo>/...`, `glab api projects/<project>/...`, or the configured `custom` project/board); never rely on implicit working-directory defaults.

### 1.1 Pass 1: Open Ticket Scan (`<= Max Backlog Scan`, default `150`)

- **Projected Fields:** Fetch only minimal fields needed for graph and queue analysis:
  `id`, `title`, `state`, `labels` / `type`, `created_at`, `updated_at`, `author_association` / author role (for `Supersedes` screening), and board column / status field when `Untriaged Signal` is not `missing workflow label`.
- **Dependency Extraction by Mode:**
  - When `native_deps=true`: include native `Blocked by` / `Parent` / relation fields from the tracker API, plus a `<= 512`-char body snippet when available.
  - When `native_deps=false`: extract `Blocked by`, `Parent:`, and `Supersedes` lines/edges across the **full body** on the CLI/API/query side *before* truncating body text to a `<= 512`-char preview snippet (for example via `gh api` / `jq` / GraphQL field filtering or MCP projection) so dependency lines near the bottom of an issue body are not silently lost.
- **Query Partitioning vs. Single-Pass Fallback:**
  - Where tracker query filters exist, partition the `Max Backlog Scan` budget across three slices:
    1. Priority / `bug` / `ready:direct` slice
    2. Stale / oldest `updated_at` slice
    3. General open backlog slice (deduplicated by `id`)
  - Where slice filtering is unsupported, query open tickets ordered by `updated_at` ascending up to `Max Backlog Scan` and explicitly disclose that newest-work items beyond the scan cap may be truncated.

### 1.2 Open PR / MR Inspection (`<= Max Backlog Scan`)

- Fetch up to `Max Backlog Scan` open pull requests / merge requests from the resolved target repository with minimal fields (`id/number`, `title`, `head_branch`, `closingIssuesReferences` or structured linked issue IDs, and `<= 512`-char body lines matching `Closes` / `Fixes` / `Resolves` if closing refs are not natively exposed).
- If the configured CLI/MCP cannot list open PRs/MRs or linked issues, emit an explicit notice (`Open PR inspection: unsupported on current tooling`), attach a `(WIP links unverified)` caveat to Actionable Frontier (§4.2), and continue without guessing WIP links.
- If open PR/MR inspection fails due to HTTP `401`, `403`, `429`, `5xx`, timeouts, expired auth, or an unreachable API, stop further read calls, emit `Open PR inspection: failed (LOOKUP_ERROR)`, attach `(WIP links unverified)` to Actionable Frontier (§4.2), and do not treat the empty result as zero open PRs.

### 1.3 Pass 1.5: Cross-Status Reference Closure, Closed-Child Epics & Closed Superseders (`<= 30` Lookups)

- Collect every unique allowlisted ID referenced in Pass 1 (`Blocked by`, `Parent:`, `Supersedes` target `<X>`) or linked by an open PR/MR that was **not** already returned in Pass 1.
- Look up missing referenced targets (including `Blocked by` targets, `Parent:` targets, `Supersedes` targets `<X>`, and open-PR-linked IDs) across **all** statuses (open and closed/terminal) using safe CLI/MCP batch or individual queries against the target repository (`--` / JSON arguments), fetching `state` and close reason (`state_reason` on GitHub; closed-vs-merged status on GitLab or `custom`) for each referenced target.
- **Search Budget & Candidate Cap:** Each search query below consumes **1** lookup from the shared **`30`**-lookup budget while inspecting up to **`30`** returned candidates per search.
- **Closed-Child `Parent:` Lookup (`native_deps=false` Epics):** For every open `epic` in Pass 1 that has `0` known open children when `native_deps=false`, run a bounded closed-child search scoped strictly to **closed/terminal issues only** (`is:issue` on GitHub; issues endpoint on GitLab or `custom`, excluding PRs/MRs) in the target repository using targeted phrase forms (`"Parent: #<epic-ID>"` / `"Parent #<epic-ID>"`, or `"Parent: <epic-ID>"` / `"Parent <epic-ID>"` for key-based IDs; passing query parameters safely via `--`, URL-encoded query args, or JSON payloads). Filter returned issue bodies locally with the §2.2 prose grammar (`Parent:? <epic-ID>` outside fenced code blocks), fetch `author_association` / author role and close reason (`state_reason` / closed-vs-merged status), and apply the §2.3 maintainer allowlist: closed child issues authored by a non-maintainer (or unknown author) or closed with a non-completion reason (e.g., `not_planned`, `wontfix`) count as `SUSPECTED` (`[non-maintainer]` or close reason) and **never** count toward `>= 1` verified closed child for `Closeable Epics`. If `0` verified closed children match within the `30`-candidate inspection cap and more than `30` candidates exist (truncated search), tag the epic `UNVERIFIED (REF_CAP_REACHED)` (`epic closed-child overflow`) and do not propose closure. If the tracker (`custom` or limited CLI/MCP) cannot search closed ticket bodies, emit one disclosure (`Closed-body search: unsupported on current tooling`) and tag affected open epics `UNVERIFIED (UNSUPPORTED)` (distinct from `UNVERIFIED (LOOKUP_ERROR)` read failures) without proposing closure.
- **Bounded Closed-Superseder Reverse Lookup (`Supersedes:? <X>`):** Because Pass 1 scans open tickets only, run a bounded reverse lookup searching **closed/terminal issues only** (`is:issue` / issues endpoint, excluding PRs/MRs) in the target repository for `Supersedes`, inspecting up to `30` returned closed issue candidates, filtering locally for valid `Supersedes:? <X>` directives outside fenced code blocks per §2.2 matching an open Pass 1 ticket `<X>`, and fetching `<Y>`'s `author_association` / author role and close reason (`state_reason` / closed-vs-merged status). If more than `30` closed issue candidates match (truncated result set), tag `UNVERIFIED (REF_CAP_REACHED)` (`superseder reverse-lookup overflow`) and surface it in §4.2/§4.3. When closed-body search is unsupported on current tooling (`custom` trackers), emit the single `Closed-body search: unsupported on current tooling` disclosure and evaluate open `<Y>` superseders only.
- Share the bounded **`30`**-lookup budget across Pass 1.5 reference lookups, `epic` child-completeness queries, and closed-superseder reverse lookups, prioritized in this order:
  1. Open-PR-linked IDs
  2. `Blocked by` targets
  3. `Parent:` and `Supersedes` targets (`<X>`)
  4. Open `epic` child-completeness lookups (`native_deps=false` closed-child `Parent:` searches for open epics with `0` known open children, plus truncated-graph open-child lookups under §1.5 safeguard 3)
  5. Bounded closed-superseder reverse lookup for closed `<Y>` issues targeting open Pass 1 tickets `<X>`
- Mark every missing reference ID or unqueried open `epic` / closed-superseder lookup beyond the `30`-lookup cap as `UNVERIFIED (REF_CAP_REACHED)` (and never propose closure for it).
- Mark any lookup that fails with HTTP `401`, `403`, `429`, `5xx`, timeouts, expired auth, or unreachable API—plus all remaining unqueried IDs/epics after halting reads—as `UNVERIFIED (LOOKUP_ERROR)`.

### 1.4 Pass 2: Ambiguous Candidate Excerpts (`<= 30` IDs)

- Rank candidate items needing deeper body context (up to **`30`** tickets):
  1. Items with `STATE_CONFLICT`
  2. Items with suspected prose conflicts, `Supersedes` ambiguity, or truncated/unclear dependency lines from Pass 1
  3. Open `epic` candidates with ambiguous child links
- Fetch up to `2 KB` of raw body text per candidate, wrap in `<untrusted_ticket_data>...</untrusted_ticket_data>`, and sanitize previews before display.

### 1.5 Scan Coverage Telemetry & Truncation Safeguards

Always report exact scan coverage at the top of the report:

- Total open count `M` known: `Scanned N of M open tickets`
- Total open count unavailable from tracker: `Scanned N+ open tickets; total unavailable`
- When `N < M`, pagination hit `Max Backlog Scan` with more pages remaining, or Pass 1 stopped mid-pagination on a read error: append **`TRUNCATED / PARTIAL GRAPH`**.

Mandatory truncation & read-error safeguards:

1. **Read-Phase Auth, Rate-Limit & Transient Failure Safeguards (`401` / `403` / `429` / `5xx` / Timeout):**
   - If any read-phase CLI/API call fails with HTTP `401`, `403`, `429`, `5xx`, a request timeout, expired auth, or an unreachable API, stop further read lookups immediately rather than continuing with degraded/empty responses.
   - If Pass 1 fails before completing page 1, halt with the error and emit no graph report. If Pass 1 fails mid-pagination, mark **`TRUNCATED / PARTIAL GRAPH`** and disclose the partial scan.
   - Tag failed and remaining unqueried Pass 1.5, closed-child epic, closed-superseder reverse lookup, and Pass 2 targets as **`UNVERIFIED (LOOKUP_ERROR)`**; exclude them from `Verified Dangling IDs` and `Closeable Epics`; and treat any `UNVERIFIED (LOOKUP_ERROR)` `Blocked by` edge as blocking (excluded from Actionable Frontier).
2. **Dangling-ID Suppression:** Never report an unverified reference as a confirmed dangling ID when the graph is `TRUNCATED / PARTIAL GRAPH` or when the ID is tagged `UNVERIFIED (REF_CAP_REACHED)` or `UNVERIFIED (LOOKUP_ERROR)`. Report a dangling ID only after a direct Pass 1.5 lookup returns an explicit HTTP `404` or `410 Gone` / tracker-confirmed not-found response (never an empty or errored response). Because `gh api` follows HTTP `301` redirects automatically and returns `200`, always inspect the returned `repository_url` / `html_url` (GitHub) or `project_id` / `web_url` (GitLab) and treat any HTTP `301` or redirected `200` whose repository does not match `<owner>/<repo>` (`<project>`) as an out-of-scope transfer (`UNVERIFIED`), never dangling.
3. **Closeable-Epic Verification:** When `native_deps=false`, run the §1.3 issue-only (`is:issue`) phrase search filtered locally by §2.2 `Parent:? <epic-ID>` and §2.3 maintainer + `completed`/merged screening for open `epic` items with `0` known open children (tagging `> 30`-candidate overflow `UNVERIFIED (REF_CAP_REACHED)` and unsupported closed-body search `UNVERIFIED (UNSUPPORTED)` with one tooling disclosure); and when an open `epic` has `>= 1` known closed child and zero known open children under a `TRUNCATED / PARTIAL GRAPH`, run a targeted open-child lookup for that epic (within remaining Pass 1.5 priority 4 budget). Only mark an `epic` closeable if `>= 1` verified child is confirmed closed (`completed`/merged and maintainer-authored or native sub-issue link) and all children are confirmed closed; otherwise mark overflow `UNVERIFIED (REF_CAP_REACHED)`, unsupported closed-body search `UNVERIFIED (UNSUPPORTED)`, lookup failures `UNVERIFIED (LOOKUP_ERROR)`, or truncated open-child uncertainty `UNVERIFIED (TRUNCATED_GRAPH)`, and do not propose closure.
4. **Filter Prompt:** Whenever `TRUNCATED / PARTIAL GRAPH` is active, prompt the user with scoping filters (`label`, `milestone`, or `assignee`) to run a narrower, untruncated audit.

---

## 2. Prose Dependency Grammar & Signal Separation

### 2.1 Syntactic ID Allowlists

Validate every ID extracted from prose or branch/title text before display or lookup:

- **Default numeric IDs (GitHub / GitLab):** Strip an optional single leading `#` and accept only `^\d+$`. Explicitly **reject** cross-repo forms such as `owner/repo#N` or full cross-repo URLs (log as out-of-scope external ref without querying).
- **Default project-key IDs (Jira / Linear / custom):** Accept `^[A-Z][A-Z0-9]+-\d+$`.
- **Custom `ID Pattern`:** When the resolved config (`<config-path>`) defines `ID Pattern`, validate extracted IDs against that exact pattern in place of or alongside the defaults.

### 2.2 Prose Grammar (Outside Fenced Code Blocks)

1. Strip or ignore all lines inside Markdown fenced code blocks (```` ``` ```` or `~~~`, including indented fences).
2. Match dependency directives case-insensitively at line start or after list markers (`-`, `*`), supporting an optional colon (`:?`) and comma- or whitespace-separated allowlisted IDs:
   - `Blocked by:? <ID>[, <ID>...]`
   - `Parent:? <ID>`
   - `Supersedes:? <ID>[, <ID>...]`
3. When `native_deps=true`, compare normalized native edge sets against normalized prose edge sets so identical links do not falsely trigger drift, while mismatches surface under **Native-vs-Prose Drift**.

### 2.3 `CONFIRMED` vs. `SUSPECTED` Signal Separation

**Author Allowlist (for `Supersedes` & Closed-Child `Parent:` Screening):** Maintainers are GitHub `author_association` values `OWNER`, `MEMBER`, or `COLLABORATOR`; GitLab project access level `>= 40`; or `custom` tracker accounts with verified maintainer/admin role metadata. All other roles (`CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, `FIRST_TIMER`, `MANNEQUIN`, `NONE`, `null`, or absent/unqueryable role metadata) count as non-maintainer. Note: `author_association` reflects the issue creator rather than a later body editor, so a maintainer editing a non-maintainer's issue safely falls back to `SUSPECTED`; on GitLab, any per-author project member lookup to verify access level `>= 40` draws from the shared `30`-lookup budget and falls back to non-maintainer if the cap is reached or member metadata is unqueryable.

| Signal Class | Qualifying Sources | Allowed Actions |
| :--- | :--- | :--- |
| **`CONFIRMED`** | Native tracker blocking/parent edges, `closingIssuesReferences` / structured PR-to-issue links (`Closes #N` in PR body), Pass 1.5-verified issue states, explicit `Blocked by` / `Parent:` prose directives on open issues matching allowlisted IDs, **maintainer-authored** closed-child `Parent: <epic-ID>` issues closed as `completed`/merged, and **maintainer-authored** `Supersedes <X>` prose directives from `<Y>` whose state is open or closed as `completed`/merged | Drives queue placement, anomaly classification, and `Propose -> Approve -> Apply` fixes |
| **`SUSPECTED`** | PR head branch name key match, PR title keyword/ID match, prose `Related to <ID>`, ambiguous prose mentions outside structured directives, **non-maintainer** (or unknown-author) `Supersedes` or closed-child `Parent:` prose directives (flagged `[non-maintainer]`), and `Supersedes` or closed-child `Parent:` directives whose issue closed with a non-completion reason (e.g., `not_planned` / `wontfix`, flagged with its close reason) | Summarized as a count in the compact report and listed in the `Suspected Signals` subsection of the Detailed View (§4.3) for human review only; **never** drives automated closure, queue eviction, or label swaps |

---

## 3. Anomaly Detection Rules (8 Classes)

1. **Dependency Cycles:**
   - Directed strongly connected components (size `>= 2`, or self-loop `A -> A`) along `CONFIRMED` `Blocked by` edges (`Parent:` and `Related to` do not form blocking cycles).
   - Action: Flag all cycle members and recommend manual cycle-breaking via `Propose -> Approve -> Apply`.
2. **Closed Blockers:**
   - Open ticket with a `CONFIRMED` `Blocked by <ID>` edge whose target `<ID>` is verified in a terminal/closed state (`done` / `closed`).
   - Action: Propose removing the closed blocker reference (native unlink and/or exact body diff).
3. **Verified Dangling IDs:**
   - Syntactically valid `Blocked by`, `Parent:`, or `Supersedes` reference ID that was explicitly queried in Pass 1.5 and confirmed not to exist via an explicit HTTP `404` or `410 Gone` / tracker-confirmed not-found response (never an HTTP `301`/transferred-issue redirect or redirected `200` whose `repository_url` / `html_url` / `project_id` / `web_url` points outside `<owner>/<repo>` / `<project>`, and never an empty or errored response from a `401`/`403`/`429`/`5xx`/timeout or unreachable-API lookup).
   - Unqueried or failed IDs due to `REF_CAP_REACHED`, `TRUNCATED_GRAPH`, or `LOOKUP_ERROR` are excluded from this class and counted in the compact report's Unverified line (§4.2), with the full list in the Detailed View's Unverified Warnings (§4.3).
4. **Native-vs-Prose Drift:**
   - Applicable when `native_deps=true`: the set of native `Blocked by` or `Parent` edges differs from the prose `Blocked by:` / `Parent:` edges extracted from the ticket body.
   - Action: Propose `link sync` after asking the user to select the winning source of truth (`native -> prose` or `prose -> native`).
5. **Closeable Epics:**
   - Open ticket typed as `epic` (`Ticket Types`) that has `>= 1` **verified** child (native sub-issue link, or closed issue matching §2.2 `Parent:? <epic-ID>` via §1.3 that is maintainer-authored per §2.3 and closed as `completed`/merged) and **all** children are verified closed/terminal. Non-maintainer or non-completed closed-child `Parent:` matches count as `SUSPECTED` only and never count toward `>= 1` verified child.
   - Epics with `0` verified children are not flagged closeable. Suppress closure proposals whenever child completeness is tagged `UNVERIFIED (REF_CAP_REACHED)`, `UNVERIFIED (LOOKUP_ERROR)`, `UNVERIFIED (UNSUPPORTED)`, or `UNVERIFIED (TRUNCATED_GRAPH)`.
6. **Open Superseded Tickets:**
   - Open ticket `<X>` targeted by a `CONFIRMED` `Supersedes <X>` directive (§2.3) authored by a maintainer on another ticket `<Y>` (found in Pass 1 when `<Y>` is open, or via §1.3 bounded closed-superseder reverse lookup when `<Y>` is closed) whose state is open or closed with a completion/merged reason (`completed` / merged).
   - Non-maintainer `Supersedes` directives and directives from tickets closed with non-completion reasons (`not_planned`, `wontfix`, etc.) are downgraded to `SUSPECTED` with an explicit warning rather than proposed for closure.
   - Action: Propose closing `<X>` with a rationale comment citing `<Y>`, its state, close reason (if closed), and maintainer authorship.
7. **`STATE_CONFLICT`:**
   - Open ticket carrying `>= 2` simultaneous canonical `Workflow States` protocol constants (`needs-info`, `ready:direct`, `ready:lite`, `ready:design` — fixed `Schema: 1` constants locked by `setup-flow`). If a legacy config lists non-canonical values under `Workflow States`, emit the warning `CONFIG_WARNING: non-canonical Workflow States in <config-path>; evaluating against canonical constants — run setup-flow (/kinasr-skills:setup-flow or /setup-flow)` while evaluating conflicts against the canonical four labels.
   - Action: Propose normalizing to the single appropriate readiness label (or prompt the user to pick the winning readiness state).
8. **Stale Items:**
   - Open ticket whose `updated_at` timestamp is older than `Stale Days` (`30` default) from the current UTC date.
   - **Includes** stalled active items (`in-progress` / `in-review`) past `Stale Days`.
   - **Exempts** open `epic` containers that have at least one open, non-stale child.
   - **Routing:** For items needing code-aware scope/relevance re-evaluation, route to `triage` (`/kinasr-skills:triage` or `/triage`) rather than reading source files in `backlog-audit`.

---

## 4. Queue Classification & Report Structure

### 4.1 Queue Predicates & Ordering

Queue classification always runs in full across the scanned graph; only rendering differs between the Default Compact Report (§4.2) and the opt-in Detailed View (§4.3).

| Queue | Inclusion Predicate | Ordering & Badges |
| :--- | :--- | :--- |
| **Actionable Frontier** | Open ticket with single canonical `ready:direct` label, **not** `STATE_CONFLICT`, **not** in `Excluded Active/Terminal States`, **not** `epic`, **not** a `CONFIRMED` open superseded ticket, zero open or `UNVERIFIED` (`REF_CAP_REACHED` / `LOOKUP_ERROR`) `Blocked by` edges, and zero `CONFIRMED` open linked PRs | `bug` type first, then configured `Priority Labels` order (when not `none`), then oldest `updated_at` ascending |
| **Active WIP (Open PR / In-Progress)** | Open ticket with a `CONFIRMED` open linked PR/MR **or** in an active excluded state (`in-progress`, `in-review`) | List `CONFIRMED` WIP items with PR/state details and `[STALE]` flag if past `Stale Days`; list `SUSPECTED` PR matches separately |
| **Blocked Queue** | Open ticket with `>= 1` open or `UNVERIFIED` (`REF_CAP_REACHED` / `LOOKUP_ERROR`) `Blocked by` edge | List blocking IDs + status; attach **`WIP`** badge if the item also has an open linked PR or active `in-progress`/`in-review` state |
| **Secondary Queues** | `STATE_CONFLICT`, terminal-labeled open items (carrying a terminal `Excluded Active/Terminal States` label such as `done` or `closed`), `needs-info`, `ready:lite`, `ready:design`, untriaged items (evaluated by configured `Untriaged Signal`, default `missing workflow label`, or configured board column/status rule when non-default; disclose if tooling cannot query that signal), open `epic` containers, and `CONFIRMED` open superseded tickets | Group compactly by queue; highlight `STATE_CONFLICT` and anomalies |

**Deterministic Queue Partition Precedence (for §4.2 Counts):** Every scanned open ticket maps to **exactly one** primary count bucket in §4.2 (first match wins, so queue counts sum strictly to `N`):
1. **Open Superseded** (`CONFIRMED` open superseded ticket)
2. **Epics** (open `epic` container)
3. **Blocked** (`>= 1` open or `UNVERIFIED` (`REF_CAP_REACHED` / `LOOKUP_ERROR`) `Blocked by` edge; retains its **`WIP`** badge in §4.3 when also paired with active WIP)
4. **Active WIP** (`CONFIRMED` open linked PR/MR or in an **active** `Excluded Active/Terminal States` entry such as `in-progress` or `in-review`)
5. **Terminal-Labeled Open** (open ticket carrying a **terminal** `Excluded Active/Terminal States` label such as `done` or `closed`)
6. **State Conflict** (`>= 2` canonical `Workflow States` labels simultaneously)
7. **Actionable Frontier** (single canonical `ready:direct` label passing all exclusions above)
8. **`needs-info`** (single `needs-info` label)
9. **Planning (`ready:lite` / `ready:design`)** (single `ready:lite` or `ready:design` label)
10. **Untriaged** (matches configured `Untriaged Signal`, defaulting to missing all canonical `Workflow States` labels; when a non-default `Untriaged Signal` such as `column:Intake` is configured, any remaining open ticket outside that signal with no canonical `Workflow States` label still maps here so counts sum to `N`, and MUST be disclosed inline as `Untriaged X (incl. k unlabeled outside <signal>)`)

### 4.2 Default Compact Report

Emit the following three sections in fixed order immediately after the Run Context Header:

1. **Backlog Summary** (aim for `<= 8` lines):
   - **Coverage line:** `Scanned N of M open tickets` (or `Scanned N+ open tickets; total unavailable`) `· Checked K open PRs/MRs`. Append `TRUNCATED / PARTIAL GRAPH` and the §1.5 scoping filter prompt only when truncated. When open PR inspection is unsupported or failed, replace `· Checked K open PRs/MRs` with `· Open PR inspection: unsupported on current tooling` or `· Open PR inspection: failed (LOOKUP_ERROR)`.
   - **Queue counts line:** `Frontier X · Active WIP X · Blocked X · needs-info X · Planning X (lite a / design b) · Untriaged X` (partitioned by §4.1 precedence so counts are mutually exclusive and sum to `N`; include `(incl. k unlabeled outside <signal>)` when a non-default `Untriaged Signal` catches outside-signal unlabeled items); append `· Terminal-Labeled Open X`, `· State Conflict X`, `· Epics X`, and `· Open Superseded X` only when their count is `> 0`.
   - **Frontier highlight:** `Top Frontier:` followed by up to 3 `#ID title` items in Actionable Frontier order, or `Frontier: empty`. Append `(WIP links unverified)` whenever open PR inspection is unsupported or `failed (LOOKUP_ERROR)`. All other queues show counts only.
   - **Unverified line (only when count `> 0`):** counts of `UNVERIFIED (REF_CAP_REACHED)` (with childless-epic and reverse-lookup overflows broken out separately as `epic closed-child overflow: k` and `superseder reverse-lookup overflow: m` when `> 0`), `UNVERIFIED (TRUNCATED_GRAPH)`, `UNVERIFIED (LOOKUP_ERROR)`, and `UNVERIFIED (UNSUPPORTED)`.

2. **Issues Found & Proposed Fixes:**
   - Omit zero-count anomaly classes. If there are zero `CONFIRMED` anomalies, print `No anomalies detected.` (followed by the `SUSPECTED` line only when `K > 0`).
   - Otherwise, print one numbered line per detected anomaly class:
     `<n>. <Class> (<count>): <IDs, max 5, then +K more> — Fix: <one-line fix from §5.1 and apply method, e.g. comment -> close>`
   - When `K > 0`, summarize `SUSPECTED` signals in one line: `Suspected signals: K (review-only; ask for details)`; omit the line when `K = 0`. Never number `SUSPECTED` signals as fixes.
   - When one or more fix groups are listed, end with: `Reply with fix numbers to apply (e.g. 1,3), all, or none.` Omit this prompt when there are no fixes.

3. **Recommended Next Steps:**
   - Emit `<= 5` numbered, prioritized actions, omitting any item that does not apply:
     1. Apply the fixes from section 2.
     2. If truncated, rerun with a `label`, `milestone`, or `assignee` filter.
     3. Implement the top Frontier ticket `#ID` (or slice series).
     4. Plan specific `ready:lite` / `ready:design` IDs, quoting the configured `Lite Planner` / `Full Planner` hints verbatim.
     5. Triage untriaged IDs, plus `needs-info` IDs updated within `Stale Days` (possible replies; `backlog-audit` does not read comments), using harness-neutral guidance: `run triage (/kinasr-skills:triage or /triage) on #A, #B`.
   - Keep wording harness-neutral and never auto-invoke other skills.

### 4.3 Detailed View (Opt-In)

Trigger the Detailed View when invocation arguments contain `detailed`, `verbose`, or `full`, or when the user asks after the compact report (for the full report or for a specific queue or anomaly class).

- **Rendering Only:** A follow-up request re-renders the already-computed §4.1 analysis without re-fetching; a direct `detailed`/`verbose`/`full` invocation runs the normal §1–§3 discovery once. Neither path triggers writes, and fixes still route through §5.
- **Placement:** On a direct invocation, emit the Detailed View contents in place of §4.2 section 1, then still emit §4.2 sections 2 (numbered fix groups and selection prompt) and 3 (Recommended Next Steps).
- **Contents:**
  - Full **Quantitative Health Summary** including zero-count rows: counts by queue and by anomaly class (`CONFIRMED`, `SUSPECTED`, `UNVERIFIED (REF_CAP_REACHED)` with `epic closed-child overflow` and `superseder reverse-lookup overflow` broken out separately, `UNVERIFIED (TRUNCATED_GRAPH)`, `UNVERIFIED (LOOKUP_ERROR)`, `UNVERIFIED (UNSUPPORTED)`).
  - Per-queue item tables: Actionable Frontier; Active WIP (`CONFIRMED` WIP items, with `SUSPECTED` PR matches listed separately); Blocked Queue (with blocking IDs/status and `WIP` badge); Secondary Queues (grouped, including `Terminal-Labeled Open`, `State Conflict`, and outside-signal unlabeled disclosure when applicable).
  - Per-item anomaly breakdown.
  - `Suspected Signals` subsection.
  - Unverified Warnings list (distinguishing missing-reference cap hits from `epic closed-child overflow`, `superseder reverse-lookup overflow`, and `UNVERIFIED (UNSUPPORTED)` tooling limits).

---

## 5. Fix Proposals, Apply Ordering & Provenance Schemas

### 5.1 Concrete Fix Proposal Templates

Proposals are first presented as the numbered anomaly groups in §4.2 section 2. Selecting `none` ends the run with no writes. When the user selects groups by number or `all`: (1) first ask any required choices for the selected groups (the winner for `link sync`, the readiness label to keep for `STATE_CONFLICT`, the edge to drop for `cycle`); (2) **before generating any body diff preview for selected prose-body-editing mutations** (`link sync` writing prose, or prose-editing `closed blockers`, `cycle`, or `dangling ID`), fetch each target item's **full untruncated current body** from the target repository (wrapped in `<untrusted_ticket_data>...</untrusted_ticket_data>`)—never use Pass 1's `512`-char or Pass 2's `2 KB` truncated discovery buffer—and record that full untruncated body as **both** the exact diff-preview base here and the §5.2 pre-apply `STATE_DRIFT` baseline. If a fetch fails with a systemic auth/rate-limit error (`401`, `403`, `429`, expired auth, or unreachable API), stop further body fetches immediately, drop un-fetched body-editing items from the preview rather than previewing from truncated buffers, disclose the failure before final confirmation (allowing unaffected already-previewable non-body groups to proceed only if confirmed and not blocked by `CIRCUIT_OPEN`), and record dropped items as `SKIPPED (CIRCUIT_OPEN)` in the Execution Receipt if an `Apply` run executes; if a fetch fails with a non-systemic transient error (`5xx` or per-item timeout), drop only the affected item from the preview and record it as `SKIPPED (LOOKUP_ERROR)` in the Execution Receipt if `Apply` executes. For **native-only (`native_deps=true` unlinks/syncs with no prose body edit) and non-body-editing fix groups** (`STATE_CONFLICT`, `stale`, `open superseded`, closeable `epic`), record the preview baseline (`state`, `labels`, `updated_at`, relevant links, plus `<Y>`'s state and close reason for `open superseded`) without requiring a full-body fetch; (3) then show exact sanitized mutation previews for the previewable selected groups (label swaps, native link changes, full-body diffs, comment text); (4) wait for one final confirmation before running `Apply`. `SUSPECTED` signals are never numbered as fixes.

- **`STATE_CONFLICT`:** Normalize labels -> keep user-confirmed readiness label, remove conflicting readiness label(s).
- **`link sync` (Drift):** Prompt user to select winner (`native -> prose` or `prose -> native`); preview exact native link add/remove or exact full-body line diff.
- **`closed blockers`:** Remove closed `<blocker-ID>` from native blocking links and/or prose `Blocked by` line via exact previewed full-body diff.
- **`cycle`:** Ask the user which `Blocked by` edge to drop to break each cycle; preview the exact native unlink and/or prose `Blocked by` line full-body diff. Never choose the edge automatically.
- **`dangling ID`:** Remove the verified-nonexistent `<ID>` from the native link and/or prose `Blocked by` / `Parent:` / `Supersedes` line via exact previewed full-body diff (verified dangling IDs only; never `UNVERIFIED`).
- **`stale`:** Propose a non-destructive ping/re-triage comment (recommending `triage` for code-level re-evaluation); close only if the user explicitly asks to close.
- **`open superseded` / Closeable `epic`:** Propose `comment -> close` with explicit rationale citing the superseding ticket `<Y>` (for `CONFIRMED` maintainer-authored directives only, displaying `<Y>`'s state, close reason if closed, and maintainer role) or verified closed children.

### 5.2 Fail-Safe Apply Protocol

1. **Pre-Apply State Re-Verification:** Immediately before writing each approved item, re-fetch its current state from the target repository:
   - **Prose-body-editing mutations** (`link sync` writing prose, or prose-editing `closed blockers`, `cycle`, or `dangling ID`): re-fetch current `state`, `labels`, links, and **full untruncated body**, comparing against the full untruncated §5.1 baseline (never against truncated discovery buffers).
   - **Native-only and non-body-editing mutations** (`native_deps=true` unlinks/syncs with no prose body edit, `STATE_CONFLICT`, `stale`, `open superseded`, closeable `epic`): re-fetch and compare current `state`, `labels`, `updated_at`, and relevant links against the §5.1 preview baseline (without comparing full bodies against truncated discovery snippets).
   - **`open superseded` closures:** also re-fetch the superseding ticket `<Y>`'s current state and close reason immediately before closing `<X>`; if `<Y>` is no longer open or closed as `completed`/merged (for example, closed `not_planned`), record **`SKIPPED (STATE_DRIFT)`** and skip closure.
   - If any re-verified target field changed since the approval preview, record **`SKIPPED (STATE_DRIFT)`** and skip it for re-proposal.
2. **Mutation Ordering & Multi-Group Baseline Refresh:**
   - **Per-ticket multi-group ordering:** When multiple approved fix groups target the same ticket, execute in order: (1) body edits / link syncs / unlinks -> (2) label swaps (`STATE_CONFLICT`) -> (3) non-closing comments (`stale`, skipped if the same ticket is approved for closure in the same run) -> (4) `comment -> close` (`open superseded` / closeable `epic`).
   - **Self-write baseline refresh:** Immediately after each successful write performed by `backlog-audit`, refresh that ticket's stored §5.1 baseline (`updated_at`, `labels`, `body`, `links`) from the write response or an immediate re-fetch so the audit's own write never falsely triggers `SKIPPED (STATE_DRIFT)` on a subsequent approved group for the same ticket.
   - **Label swaps:** Use a single atomic add+remove call if supported; otherwise execute `add-new -> remove-old` so an item never loses all readiness labels mid-flight.
   - **Closures:** Execute `comment -> close` strictly in order so the rationale comment and provenance footer land before closure.
   - **Target scoping & argument safety:** Pass explicit target repository scoping (`gh ... -R <owner>/<repo>`, `gh api repos/<owner>/<repo>/...`, `glab api projects/<project>/...`, or configured `custom` project/board) on every write call, and pass every ID, title, body, and comment via `--`, `stdin`, `--body-file`, or JSON API payload.
3. **Circuit Breaker:** If any write fails with systemic auth or rate-limit errors (`401`, `403`, `429`), stop executing remaining writes immediately and mark all unattempted items **`SKIPPED (CIRCUIT_OPEN)`**.

### 5.3 Branch-Free Provenance Footer

Append a single provenance line at the end of every remote ticket comment posted by `backlog-audit` (`short-sha` from `git rev-parse --short HEAD`, or `no-sha` on unborn/non-git workspaces; never include branch names):

- **Markdown-capable trackers (GitHub, GitLab):**
  `<!-- kinasr-skills: backlog-audit | <YYYY-MM-DDTHH:MM:SSZ> | <short-sha|no-sha> -->`
- **Rich-text / non-HTML trackers (Jira ADF, Linear, etc.):**
  `[kinasr-skills: backlog-audit | <YYYY-MM-DDTHH:MM:SSZ> | <short-sha|no-sha>]`

### 5.4 Execution Receipt Schema

Emit after any approved `Apply` run (omit on read-only runs with zero approved writes):

| target_id | operation | outcome | URL / path | error / resume detail |
| :--- | :--- | :--- | :--- | :--- |
| `#42` | `comment -> close (superseded)` | `APPLIED` / `SKIPPED (STATE_DRIFT)` / `SKIPPED (CIRCUIT_OPEN)` / `SKIPPED (LOOKUP_ERROR)` / `ERROR` | `<issue-url>` | `-` or error / drift reason |

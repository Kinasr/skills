# Proposal Mode Execution & Report Contract

Proposal Mode (`--proposal`) stress-tests a raw Idea Brief inside empty temporary directories with **no repository access**, zero citation verification, structured JSON (`schema: 1`) output, always-on anchored `1`–`5` (+ `N/A`) **Rubric Scores** per selected **Criterion** (no composite overall score, no host chairperson verdict), the 4 steel-man "Strongest Case Against" critique buckets (`Flaws`, `Hidden Assumptions`, `Risks`, `Simpler Alternatives`), and `0`–`3` open-ended **Recommendations** per judge. Every review is **text/code-only — no UI screenshots**.

> **Path convention:** Resolve `<pluginRoot>` as the directory two levels above `SKILL.md` (parent of `skills`), joined with path segments `shared`, `references` or `scripts`, and the target filename. Commands below show `shared/...` relative to `<pluginRoot>` (no leading slash). Require Node.js 20+ and the same `TMPDIR` across `prepare`, `prepare-round2`, `verify`, and `cleanup`.

## 1. Round 1 Execution & Validation

1. **Source Idea Brief & Criteria:** Use the active conversation summary (or ask the user if none) and confirm both the Idea Brief and normalized `1`–`6` **Criteria** (default starters: `Feasibility`, `Risks`, `Hidden Assumptions`, `Simplicity`) in the Pre-Dispatch Gate. Ignore git status; never run a dirty-tree check or citation verification.
2. **Prepare empty workspaces:** Run:
   ```text
   node <resolved jury-workspace.mjs> prepare --mode proposal --seats <N> --json
   ```
   Creates `0700` empty temp directories (POSIX; `%TEMP%` ACLs on Windows). Record `runRoot` and the printed `cleanup` command. Rejects `--diff`, `--stage-diff`, `--target`, and `--host-seat`.
3. **Dispatch Round 1:** Send the Proposal Mode Round 1 prompt from `./judge-schema.md` (substituting `<IDEA_BRIEF>`, `<SELECTED_CRITERIA>`, and optional `--focus`). Dispatch delegate seats via `relay.mjs --read-only --cd <seatWorkspace>` with `--out-dir <seats/<seatId>/out>` outside `workspace/`, passing `--skip-git-repo-check` to `codex-delegate` (per `shared/references/relay-readonly.md` Rows 1–4, `<= 2` concurrent per `(confirmedFamily ?? delegateName)`, host process-group `--timeout`). Run host-subagent seats serially with no repository access. Save each reply verbatim to `out/raw.txt`.
4. **Verify workspace integrity:** Run:
   ```text
   node <resolved jury-workspace.mjs> verify --run-root <runRoot> --seat <seatId> --round 1 --json
   ```
   Apply the null-telemetry override because Proposal Mode runs outside Git: `touchedFiles: null` and `readOnlyViolation: null` are valid and do not trigger Rows 2–3, while non-`null` malformed values still fail Rows 2–3. Any file in `workspace/`, `readOnlyViolation === true`, or non-empty `touchedFiles` -> Row 1 `DISQUALIFIED_WRITE` (discard critiques, **Rubric Scores**, and **Recommendations**); Row 2–3 -> failed seat (discard all output); Row 4 -> clean survivor.
5. **Validate structured JSON (`schema: 1`):** For each clean survivor, run:
   ```text
   node <resolved verify-citations.mjs> --mode proposal-round1 --input <outDir>/raw.txt --seat <seatId> --criteria <c1> [--criteria <c2>...] --json
   ```
   - Exit `0` (`VALIDATED`): preserves the 4 critique buckets tagged by `criterion` (or `"other"`), validated `scores[]` (partial quarantine `INVALID_SCORE_VALUE`, `UNKNOWN_CRITERION`, `DUPLICATE_CRITERION`; omitted criteria marked `MISSING`), and `0`–`3` **Recommendations** (`J<seat>-REC-<N>`, criterion or `"general"`, excess quarantined as `RECOMMENDATION_CAP_EXCEEDED`).
   - Exit `1` (`MALFORMED_OUTPUT`): failed seat (unparseable JSON, wrong `schema`, missing/non-object `critiques`, missing/non-array bucket array, or missing/non-array `scores`); discard critiques, **Rubric Scores**, and **Recommendations**.
   - Run post-run `jury-workspace.mjs classify-panel` (`result.json` `model`, `--model ""` when absent).

## 2. Opt-In Round 2 (`--cross-examine`)

1. **Auto-skip rules** (record exact reason in Executive Summary):
   - `--cross-examine` was not passed.
   - Fewer than `2` clean Round 1 survivors (failed/`DISQUALIFIED_WRITE`/`MALFORMED_OUTPUT` seats excluded).
   - Zero surviving Round 1 **Recommendations** exist across the panel (Proposal Mode Round 2 evaluates peer recommendations only).
2. **Reuse empty workspaces:** Run:
   ```text
   node <resolved jury-workspace.mjs> prepare-round2 --run-root <runRoot> --seat <seatId> [--seat <seatId>...] --json
   ```
   Reuses verified `CLEAN` empty Round 1 workspaces after confirming they are still real non-symlink empty directories (fails closed with `SEAT_NOT_CLEAN` for non-empty/unreadable dirs or non-`CLEAN` `r1Status`, `INVALID_META` for symlinks/non-dirs or run-root escapes, and `SEAT_WORKSPACE_MISSING` for missing dirs) and creates `seats/<seatId>/out-r2/`.
3. **Peer-only dispatch:** For each surviving seat, build `out-r2/peer-recommendations.json` (array of `{ "id": "J<seat>-REC-<N>", "seatId": "<seatId>" }` for all surviving Round 1 entries excluding that seat's own) and `out-r2/own-recommendations.json` (array of ID strings `["J<seat>-REC-<N>", ...]` for that seat's own Round 1 entries). Wrap peer recommendations inside a per-run random `<untrusted_peer_findings_<hex8>>` ... `</untrusted_peer_findings_<hex8>>` nonce tag (escaping any literal closing tag, case-insensitive, inside untrusted fields) and dispatch the Proposal Mode Round 2 prompt from `./judge-schema.md`. Save replies verbatim to `out-r2/raw.txt`.
4. **Verify integrity & validate JSON:** Run `jury-workspace.mjs verify --run-root <runRoot> --seat <seatId> --round 2 --json` (verifies `workspace/` remains empty) + Rows 1–4, then:
   ```text
   node <resolved verify-citations.mjs> --mode proposal-round2 --input <outDirR2>/raw.txt --seat <seatId> --criteria <c1> [--criteria <c2>...] --recommendations <outDirR2>/peer-recommendations.json --own-recommendations <outDirR2>/own-recommendations.json --json
   ```
   Validates optional `revisedScores[]` (same partial quarantine rules; omitted criteria keep Round 1 scores) and optional `recommendationScores[]` (`1`–`5` integer value score, rationale, optional `overlapsWith` pointing to one of the judge's own Round 1 recommendation IDs; invalid, duplicate, unknown-ID, or self-scoring entries are partially quarantined without failing valid siblings).
5. **`ROUND_2_FAILED` fallback:** If Round 2 yields `0` clean survivors, keep Round 1 scores and recommendations intact and note `ROUND_2_FAILED` in the Executive Summary (while still listing Round 2 rows in Panel Status).

## 3. Deterministic Aggregation, Export & Cleanup

1. **Aggregate deterministically:** Build an aggregate input JSON matching the strict schema (unrecognized keys fail closed with exit `4`):
   - Top-level: `{ "schema": 1, "mode": "proposal", "criteria": string[], "round2Status": "skipped"|"completed"|"ROUND_2_FAILED", "seats": SeatInput[] }`.
   - Each `SeatInput`: `seatId`, `family`, `terminalState` (`"VALIDATED"` survives; others discarded), `scores`, `quarantinedScores`, `scoresByCriterion`, `recommendations`, and optional Round 2 fields: `round2TerminalState` (explicitly required whenever `round2Status === "completed"` and any R2 field is non-empty), `round2RevisedScores` (from R2 `revisedScores`), `round2RecommendationScores` (from R2 `recommendationScores`).
   Run:
   ```text
   node <resolved verify-citations.mjs> --mode aggregate --input <aggregateInputJson> --json
   ```
   Never compute medians, means, or recurrence counts in prose. Output is the exact `schema: 1` payload saved to `<out>/scores.json`.
   - **Per-Criterion Median & Range:** exact midpoint rounded to max 1 decimal for even counts; single numeric score tagged `(1/N — single judge)`; zero numeric scores -> `N/A`. Excludes `N/A`, `MISSING`, `QUARANTINED`, and failed/`DISQUALIFIED_WRITE` seats. Changed Round 2 revisions render as `R1 -> R2`.
   - **Peer Recommendation Means & Recurrence:** 1 decimal place, sorted highest Mean first; `[Recurring: K judges]` highlighted from peer-declared `overlapsWith` links without merging away individual entries.
2. **Export (`--out <dir>`) & cleanup:** When `--out <dir>` is set, write:
   ```text
   <out>/
   ├── report.md
   ├── scores.json
   ├── r1/<seatId>/   (raw.txt, verified.json, and result.json for delegate seats)
   └── r2/<seatId>/   (only when Round 2 ran: raw.txt, verified.json, and result.json)
   ```
   Run `jury-workspace.mjs cleanup --run-root <runRoot> --json` (`CLEANED` or `CLEANUP_INCOMPLETE` with surviving paths).
3. **Survivor thresholds:** `>= 2` survivors full panel; `1` survivor `DEGRADED (1/N judges survived — no panel consensus)` (skip Round 2); `0` survivors `HALTED_PANEL_FAILED`.

## 4. Proposal Mode Report Template

*(No composite overall score, no host approve/reject verdict. Default inline chat uses the host-edited digest layout below and omits verbose rationales unless `--full-inline` is set; `<out>/report.md` and `--full-inline` include per-judge score rationales, `R1 -> R2` revision rationales, peer recommendation rationales, and the full `Panel Status` table with `effort`. When Round 2 did not run, the host may add a non-binding `Recurring Themes` note at the top of `## Recommendations (For Human Review)` while keeping every raw **Recommendation** intact.)*

```markdown
## Verdict Summary (TL;DR)
- <3–5 concise bullets highlighting the biggest risks, hidden assumptions, and simpler alternatives; no composite overall score or approve/reject verdict>

## Panel
| Seat | Runner | Model & Effort | Family | Outcome |
| --- | --- | --- | --- | --- |
| seat-1 | `<runner>` | `<requested model + effort, or CLI default>` | `<family>` | `VALIDATED` / `TIMEOUT (excluded)` / `DISQUALIFIED_WRITE` |

Run Info: Proposal · `<Idea Brief summary>` · Criteria: `<c1, c2, ...>` · `<diversity badge>` · Survivors: `<K/N>` · Round 2: `<completed | skipped (<reason>) | ROUND_2_FAILED>` · Integrity: `empty-dir-check` · Cleanup: `<CLEANED | CLEANUP_INCOMPLETE>` · Saved Report / Scores: `<out>/report.md`, `<out>/scores.json` *(when `--out <dir>` was passed)*

## Criteria Scores
| Criterion | Median | Range | Per-Judge | Flags |
| --- | --- | --- | --- | --- |
| `<Criterion>` | `<median or N/A>` | `<min–max or N/A>` | `<seat-1: 4, seat-2: 3 -> 4, ...>` | `<MISSING/QUARANTINED or —>` |

*(In `--full-inline` and `<out>/report.md`, list per-judge score rationales and Round 2 `R1 -> R2` revision rationales below the table.)*

## Critiques
### Flaws
- **<seatId>/<model> (<family>) · `<criterion>` — <title>:** <concrete failure mode>
  > Host take: <optional brief synthesis; never drop or alter judge critiques>
### Hidden Assumptions
- **<seatId>/<model> (<family>) · `<criterion>` — <title>:** <unstated assumption and break condition>
### Risks
- **<seatId>/<model> (<family>) · `<criterion>` — <title>:** <risk and consequence>
### Simpler Alternatives
- **<seatId>/<model> (<family>) · `<criterion>` — <title>:** <simpler option>

## Recommendations (For Human Review)
*(Isolated from Critiques — never counted as issues or assigned `P0`–`P3`. When Round 2 did not run, include an optional non-binding `Recurring Themes` note above the raw entries.)*
- **`<id>` · `<criterion>` · Mean: `<meanDisplay>` `[Recurring: K judges]` — <title>** (`<seatId> (<family>)`)
  - Suggestion: <suggestion>
  - Rationale: <rationale>
  - Peer Scores *(when Round 2 completed)*: `<peerSeatId>: <score>` *(include peer rationales in `--full-inline` and `<out>/report.md`)*

## Panel Status *(included in `--full-inline` and `<out>/report.md`)*
| seatId | round | runner | requested | effort | resolvedModel | family | terminalState | exitCode | duration | guardStatus/codes | deniedTool | notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
```

*(Note below Panel / Panel Status: `resolvedModel` in `<out>/report.md` may reflect the requested alias/flag rather than a server-resolved model version.)*

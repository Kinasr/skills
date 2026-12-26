# Jury: Cross-Model Review Panel with Verified Citations ([Kinasr/skills #44](https://github.com/Kinasr/skills/issues/44))

* **Author:** kinasr
* **Status:** Implemented
* **Date:** 2026-12-20

---

## `#84` Addendum

`Kinasr/skills#84` makes the user choose the whole panel on every run. This `#44` record stays historical, with these items updated by `#84`:

* **Seat assembly (§3.3):** Without `--judges`, `/jury` asks how many judges (`2`-`5`) and the runner, model, and effort of each one. There is no default count. Auto-discovery of a default panel and automatic host-subagent fill-in are removed, because they could spend money or send content to a provider the user did not choose.
* **`--judges`:** Counts as the user's answer, so the panel is not asked again. Only a model that is missing and that the CLI cannot run without is asked for.
* **No defaults from configuration:** Lanes are shortcuts the user can pick, never a preselection. Written preferences and the shared selection order in [delegate-discovery.md](../../shared/references/delegate-discovery.md) §5 do not apply. Lane options such as `readOnly: true` follow the read-only lane rules there.
* **Repeated CLIs:** Several seats may use the same CLI with different models. Shared or unknown families are flagged before approval with the existing diversity badges.
* **Host subagents (CUJ 3):** A choice for any number of seats instead of a fallback. Their serial, read-only, and disclosure rules are unchanged.
* **Halts:** The run stops before any workspace exists when the host cannot ask, fewer than `2` seats can be formed, or a chosen CLI is missing or logged out. Nothing is substituted.

## Evaluation Flow Addendum (Criteria, Rubric Scores & Recommendations)

Supersedes the `#44` `zero numeric scores` ban and fixed 6-category finding enum while keeping the `#44` record below historical. Vocabulary follows [CONTEXT.md](../../CONTEXT.md), and the scoring trade-off is recorded in [ADR-0001](../adr/0001-jury-anchored-rubric-scores.md).

* **Modes scope:** Applies to both Artifact Mode (`git` and `nongit`, keeping deterministic citation verification) and Proposal Mode (`--proposal`, citation-free).
* **Criteria selection & CLI:**
  * Add repeatable `--criteria <name>` (`1`–`6` criteria) while keeping `--focus <text>` for free-form scope guidance.
  * When `--criteria` is omitted, `/jury` asks explicitly before the Pre-Dispatch Gate, offering mode-appropriate starter defaults (Artifact: `Correctness, Security, Architecture, Maintainability`; Proposal: `Feasibility, Risks, Hidden Assumptions, Simplicity`), common extras (`Usability, Accessibility, Performance, Scalability`), and free-form custom input.
  * Normalization: trim and collapse whitespace, reject case-insensitive duplicates and the reserved `"other"` name, match judge outputs case-insensitively, and canonicalize back to the user's labels.
* **Anchored Rubric Scores (always-on, per-Criterion only):**
  * Integer `1`–`5` anchored scale (`1` Critical/Unacceptable, `2` Weak/Major Gaps, `3` Adequate/Notable Issues, `4` Strong/Minor Issues, `5` Solid/No Significant Issues) plus `N/A` (excluded from Median/Range). Always-on with no `--no-scores` flag.
  * Per-Criterion only: deterministic Median (exact midpoint rounded to max 1 decimal for even counts; `1` numeric score tagged `(1/N — single judge)`; `0` numeric scores -> `N/A`), Range, and per-judge scores. Zero composite overall score and zero host chairperson verdict.
* **Finding mapping, partial quarantine & evidence integrity (Artifact Mode):**
  * Replace the fixed 6-value `category` enum in `verify-citations.mjs` with `criterion`, validated against the run's `--criteria` list plus `"other"` as an escape hatch for out-of-scope defects.
  * Partial score quarantine (`INVALID_SCORE_VALUE`, `UNKNOWN_CRITERION`, `DUPLICATE_CRITERION`) and `MISSING` for omitted criteria preserve valid findings and sibling scores; whole-seat `MALFORMED_OUTPUT` triggers only on unparseable JSON or a missing/non-array top-level `scores` field.
  * Raw judge scores are never altered or capped. `DISQUALIFIED_WRITE` and failed seats drop both findings and scores. `SURVIVED_ZERO_VERIFIED` seats are excluded from Artifact Mode Median/Range (raw scores displayed with a warning tag).
  * Deterministic `SCORE_EVIDENCE_TENSION` flags trigger on two conditions: (a) score `>= 4` with an own verified (or Round 2 agreed) `P0` on that criterion; (b) score `<= 2` with `0` verified findings on that criterion.
* **Round 2 score revision (`--cross-examine`):** Accept optional `revisedScores[]` with rationale; the report shows `R1 -> R2` when changed and computes final Median/Range on post-Round 2 scores.
* **Proposal Mode structured output:** Judges emit structured JSON (`schema: 1`) validated deterministically (schema, `1`–`5` scores, and Median/Range; zero citation checks), retaining the 4 steel-man "Strongest Case Against" critique buckets (`Flaws`, `Hidden Assumptions`, `Risks`, `Simpler Alternatives`) with each item tagged by `criterion`.
* **Recommendations & Round 2 peer scoring:**
  * Round 1 always includes a fixed open-ended improvement prompt (`0`–`3` Recommendations per judge: `title`, `criterion` or `"general"`, `suggestion`, `rationale`; no required `file:line` citation), rendered in a dedicated `## Recommendations (For Human Review)` section separate from Findings (never counted as issues or `P0`–`P3`).
  * `--cross-examine` is enabled in both Artifact and Proposal modes (`jury-workspace.mjs` `prepare-round2` and `verify --round 2` extend to support `proposal` mode; Artifact Mode Round 2 no longer auto-skips on `0` contested findings when peer recommendations exist).
  * In Round 2, peers score each other's `J<seat>-REC-<N>` recommendations `1`–`5` (`1` Low value/YAGNI .. `5` Must-consider; no self-scoring; wrapped in `<untrusted_peer_findings_<hex8>>` nonce framing) with optional `overlapsWith` pointing to their own Round 1 recommendation ID. The verifier deterministically computes Mean (1 decimal, sorted DESC, excluding `SURVIVED_ZERO_VERIFIED` in Artifact Mode) and highlights `[Recurring: K judges]`. When Round 2 does not run, the host may add a non-binding `Recurring Themes` note while keeping every raw entry intact.
* **Report layout & stateless `--out` export:**
  * Place `## Criteria Scores` directly after `## Executive Summary` (`Criterion | Median | Range | Per-Judge | Verified Findings | Flags` in Artifact Mode; without `Verified Findings` in Proposal Mode).
  * Default Concise Inline Digest renders compact tables only; `--full-inline` and `<out>/report.md` also include per-judge score and recommendation rationales plus `R1 -> R2` notes.
  * `--out <dir>` also writes `<out>/scores.json` (`schema: 1`) containing aggregated criteria scores and the recommendations summary.

## Overview

`/jury` is a user-invoked, tracker-optional, planner-agnostic skill (`skills/jury/SKILL.md`, `<= 120` lines, `disable-model-invocation: true`, plus `artifact-mode.md` and `judge-schema.md`) backed by two Node.js 20+ CLI helpers with zero external (npm) dependencies (`shared/scripts/verify-citations.mjs` and `shared/scripts/jury-workspace.mjs`, with cross-OS unit tests) in `Kinasr/skills`. It dispatches `2` to `5` independent fresh-context judges (default `3`) in parallel to review a committed git artifact or stress-test a raw idea, returning findings grounded in deterministic citation verification and transparent agreement counts—with zero numeric scores and no host merit ruling.

`/jury` complements existing `kinasr-skills` workflows:

* `/land` runs one cross-model reviewer on a branch diff inside a review-fix-PR-merge loop.
* `/debate` runs a 1-on-1 (host + 1 debater) Devil's Advocate / YAGNI pass to compress open planning questions into three decision buckets.
* `/jury` runs a multi-judge panel across two separated modes:
  1. **Artifact / Code Review Mode (`git` only in v1):** reviews committed branch diffs (`--diff [base]`) or repository files/subsystems/design docs, enforcing read-only standalone local clones (`shared/scripts/jury-workspace.mjs`) and deterministic `file:line` + verbatim quote verification (`shared/scripts/verify-citations.mjs`).
  2. **Proposal / Idea Critique Mode (`--proposal`, "Strongest Case Against"):** stress-tests a raw idea or pre-doc discussion summary before documentation is written, running each judge inside an empty temporary directory with no repository access, no citation verifier, and no git dirty-tree check to surface flaws, hidden assumptions, risks, and simpler alternatives.

UI screenshots / multimodal review and standalone non-git file staging are deferred to v1.1 (`## Future Improvements`). Every v1 review is **text/code-only — no UI screenshots**.

## The Problem

1. **Single-model blind spots and unverified review claims:** A single model reviewing a diff, subsystem, or design spec can miss defects that an independent model catches. In manual multi-model reviews, LLMs frequently fabricate `file:line` citations, misquote code, or miscount diff hunk line numbers, forcing humans to verify every claim by hand.
2. **Noisy numeric scoring and ungrounded chairperson rulings:** Numeric scores averaged across correlated model variants mostly reflect variant noise rather than issue severity, and letting the host serve as a tie-breaking chairperson reintroduces single-model bias.
3. **Unsafe parallel execution and silent cleanup failures:** Running multiple read-only CLI delegates concurrently against one live checkout risks cross-judge contamination and mutations to uncommitted work (for example, `agy-delegate`'s file edit tool or `claude-delegate` local hooks outside tool sandboxes, documented in `shared/references/relay-readonly.md`). Linked `git worktree`s share `<repoRoot>/.git`, where a ref or config write affects every sibling judge's read-only check and concurrent `worktree remove` / `prune` calls contend on `.git/worktrees/` lockfiles. Relying on prompt prose alone to create, verify, and delete `N` parallel workspaces leaves orphaned temp directories and drops diagnostics on timeouts or failures.
4. **Unbounded token spend and single-vendor lock-out:** Without seat caps, finding caps, per-provider concurrency caps, and a single upfront approval gate, multi-judge reviews—especially with Round 2 cross-examination—can trigger excessive session spend and `429` rate-limit errors. Conversely, failing closed whenever only one model family is available blocks developers in single-vendor environments who still want `>= 2` independent fresh-context reviews with explicit correlation disclosure.

`/jury` separates Artifact Review from Proposal Critique, isolates every git delegate inside its own standalone ephemeral local clone, checks every Round 1 and Round 2 citation through one deterministic verifier, clusters overlapping findings deterministically without host merit judgment, and requires one Pre-Dispatch Gate before dispatching judges.

## Goals

* Ship `skills/jury/SKILL.md` (`<= 120` logical lines, `disable-model-invocation: true`) plus two references (`artifact-mode.md`, `judge-schema.md`, folding Proposal Mode into `SKILL.md` and `judge-schema.md`), with an 8-file preflight check verifying required sibling `shared/` assets.
* Ship `shared/scripts/verify-citations.mjs` and its cross-OS unit tests (zero external (npm) dependencies, Node.js 20+) as the deterministic parser, schema validator, citation verifier, and overlap-bucket clusterer (`--mode round1|round2|cluster`), returning untruncated `schema: 1` envelopes via `buildJsonEnvelope` (`extra`), line-count bijection (`1–3` trimmed lines, allowing literal `...` source syntax), per-finding quarantine, `realpathSync` containment checks, closed reason codes, and exit codes `0`, `1` (`MALFORMED_OUTPUT`), and `4` (never exit `2`).
* Ship `shared/scripts/jury-workspace.mjs` and its cross-OS unit tests (zero external (npm) dependencies, Node.js 20+) implementing `prepare`, `prepare-round2`, `verify`, `cleanup`, `validate-out-dir`, and `classify-panel` under one temp root (`os.tmpdir()/kinasr-jury-<runId>/`, `0700` on POSIX, `%TEMP%` user ACLs on Windows), tracking external `security-guard.mjs` snapshot paths in `meta.json` and cleaning them on rollback, `verify` `finally`, and `cleanup` (reporting `CLEANUP_INCOMPLETE` on failure).
* Support Artifact Mode (`git`, failing closed on dirty working trees) and Proposal Mode (`--proposal`, ignoring git status), with bare `/jury` dirty-repo disambiguation.
* Discover seats dynamically via `shared/references/delegate-discovery.md` and reuse `normalizeModelFamily` from `shared/scripts/check-auto-merge.mjs` (9 families), supporting `2–5` seats (default `3`), same-family panels, and read-only host-subagent fill-in (up to `2` total seats in a separate non-overlapping serial phase on clean `<repoRoot>`), with transparent diversity disclosure (`Cross-family`, `Same-family: correlated`, `Indeterminate`).
* Keep opt-in Round 2 `--cross-examine` in Artifact Mode reusing verified `CLEAN` Round 1 clones, using real Round 1 finding IDs (`J<seat>-R1-<N>`, no `F1..Fk` anonymization, aligned with [issue #44](https://github.com/Kinasr/skills/issues/44)), peer-only evaluation (`<= 30` claims, skip self-review), nonce-tagged `<untrusted_peer_findings_<hex8>>` framing, symmetric `verify-citations.mjs` verification (`MISSING_CITATION` / `UNVERIFIED_REBUTTAL`), auto-skip when ineligible, and `ROUND_2_FAILED` fallback to the Round 1 report.
* Enforce operational caps (`<= 20` findings/judge, `<= 2` concurrent seats per `(confirmedFamily ?? delegateName)`, `180s` default timeout `--timeout 30..1800`, survivor thresholds `>= 2` / `1` `DEGRADED` / `0` `HALTED_PANEL_FAILED`), single Pre-Dispatch Gate (including `text/code-only — no UI screenshots`), inline full report delivery (even when `--out <dir>` is set), and zero numeric scores.
* Maintain repository parity: add `'jury'` to `REQUIRED_SKILLS` in `scripts/validate-repo.mjs`, register both new test files in `.github/workflows/validate.yml`, `README.md`, and `scripts/validate-repo.test.mjs`, keep zero `PLANNER_TERMS` across `skills/**` and `shared/**` (including `.mjs` and `.test.mjs`), zero `shared/scripts/*.test.mjs` references in Markdown, and keep `plugin.json`, `.claude-plugin/plugin.json`, and `.claude-plugin/marketplace.json` consistent at version `0.7.0`.

## Non-Goals

* UI screenshots and multimodal review in v1 (deferred to v1.1; see `## Future Improvements`).
* Standalone non-git file staging in v1 (deferred to v1.1; see `## Future Improvements`).
* Numeric scoring rubrics, weighted averages, or host chairperson verdicts.
* Simulated Round 1 anonymity, Round 2 `F1..Fk` anonymization, or silently substituting missing/unauthenticated delegates.
* Running Artifact Mode against dirty uncommitted git working trees (`--head-only` or live dirty-tree fallback).
* `"measured"` runtime benchmark citation tags in v1.
* Deleted-line base-ref citations (`--base-root` / `"side": "base"`) in v1.
* Personal subscription tier labels or hardcoded model version IDs.
* Dynamic `429` stderr-scraping backoff, `git archive` / `--depth 1` / free-disk clone checkers, or refactoring `MODEL_FAMILY_RULES` out of `shared/scripts/check-auto-merge.mjs`.
* Auto-fixing code, opening pull requests, writing default output artifacts inside `<repoRoot>`, or single-skill installs (`npx skills add --skill jury`) without sibling `shared/`.

## Critical User Journeys (CUJs)

### CUJ 1: Clean Git Branch Diff Review (Default Round 1, Cross-Family Panel)

* **Given:** A developer is on a clean committed feature branch in a git repository with 3 distinct authenticated model families discoverable via `delegate-discovery.md`.
* **When:** The developer invokes `/jury --diff main` and approves the single Pre-Dispatch Gate.
* **Then:** `jury-workspace.mjs prepare` creates 3 standalone ephemeral local clones under `os.tmpdir()/kinasr-jury-<runId>/` (`0700` on POSIX), captures external `security-guard.mjs --mode read-only` snapshots (recorded in `meta.json`), and writes `diff-numbered.patch`. All 3 judges run in parallel (`<= 2` concurrent per `(confirmedFamily ?? delegateName)`, `180s` timeout, `<= 20` findings each). Each judge's `raw.txt` passes through `verify-citations.mjs --mode round1`, `jury-workspace.mjs verify` confirms zero writes and cleans each external snapshot in `finally`, `verify-citations.mjs --mode cluster` groups verified findings deterministically, telemetry populates the Panel Status table, and `jury-workspace.mjs cleanup` deletes the run root. The full report prints inline in chat with zero files written to `<repoRoot>`.

### CUJ 2: Opt-In Round 2 Cross-Examination (`--cross-examine`)

* **Given:** A developer runs Artifact Mode on a clean branch diff or design document (`docs/designs/foo.md`) with `--cross-examine`, and Round 1 produces `>= 2` clean survivors (`CLEAN` or `SURVIVED_ZERO_VERIFIED` — excluding failed seats) with at least one contested or single-judge verified finding.
* **When:** Round 1 verification and clustering finish.
* **Then:** `/jury` calls `jury-workspace.mjs prepare-round2` to reuse the verified `CLEAN` Round 1 clones (no double-cloning) with fresh `out-r2/` directories and new external snapshots. Each eligible surviving seat receives up to `30` peer-only Round 1 findings (real `J<seat>-R1-<N>` IDs, skipping self-review) wrapped in a per-run nonce tag `<untrusted_peer_findings_<hex8>>` (closing tag escaped). Every Round 2 `DOWNGRADE` and `FALSE_POSITIVE` counter-citation passes through `verify-citations.mjs --mode round2 --claims <json>`; missing or failed citations route to `unverifiedRebuttals[]` (`MISSING_CITATION` / `UNVERIFIED_REBUTTAL`) and cannot override Round 1 findings. If Round 2 yields `0` clean survivors, the report falls back to the full Round 1 output with a `ROUND_2_FAILED` header note. If `< 2` Round 1 survivors remain or zero contested/single-judge findings exist, Round 2 is skipped and disclosed in the header.

### CUJ 3: Single-Family Environment & Host-Subagent Fallback

* **Given:** A developer operates in a single-vendor environment with `< 2` authenticated delegates configured.
* **When:** The developer invokes `/jury src/auth/` on a host supporting fresh-context subagents (e.g., Claude Code) vs. a host without subagents (e.g., standalone Antigravity IDE).
* **Then:** On a host with subagents, `/jury` fills up to `2` total seats with fresh-context read-only host subagents running in a **separate non-overlapping serial phase** directly on clean `<repoRoot>` (no clone created, wrapped per seat in `security-guard.mjs --mode read-only`), discloses `Same-family: correlated (<family>)` (or `Indeterminate`), `.env`/gitignored file visibility, and missing `relay.mjs` tripwires in the Pre-Dispatch Gate and report header, and halts the entire panel if a host-subagent seat triggers `guardExitCode === 2`. On a host lacking subagents where `< 2` seats can be formed, `/jury` fails closed with `delegate-setup` instructions.

### CUJ 4: Proposal / Idea Critique Mode (`--proposal`) & Bare `/jury` in a Dirty Repo

* **Given:** A developer is inside a git repository with uncommitted edits and wants to stress-test a raw idea before writing a spec.
* **When:** The developer invokes `/jury --proposal` (or bare `/jury` with no arguments and selects Proposal Mode before the dirty-tree check runs).
* **Then:** `/jury` skips git dirty-tree checks and `verify-citations.mjs`, **rejects** `--diff`, `--cross-examine`, and file targets if supplied, and uses `jury-workspace.mjs prepare --mode proposal` to create empty temporary directories (`0700` on POSIX) for each seat. Judges independently return the strongest case against the idea (flaws, hidden assumptions, risks, simpler alternatives) with zero numeric scores or verdict. `jury-workspace.mjs verify` confirms each directory stayed empty before `cleanup`, and the consolidated critique prints inline in chat.

### CUJ 5: Dirty-Tree Refusal, Seat-Local Write Disqualification & Degraded Survival

* **Given:** Either (a) a developer invokes `/jury --diff main` on a dirty git working tree, or (b) during a 3-judge Artifact Mode run, Seat 2 writes a file inside its standalone clone while Seats 1 and 3 stay clean.
* **When:** Preflight (a) or post-run `jury-workspace.mjs verify` (b) runs.
* **Then:** In (a), `/jury` exits fail-closed (`DIRTY_WORKTREE`, exit `1`) explaining that standalone clones review committed `HEAD` only and prints `git commit` / `git stash push -u` guidance. In (b), `<repoRoot>` and Seats 1 and 3 remain isolated; `jury-workspace.mjs verify` catches Seat 2's mutation (`guardExitCode === 2` mapped to `jury-workspace.mjs` exit `1`), captures bounded (`<= 4 KiB`) forensic `git status --porcelain=v1`, `git diff --stat`, and guard `findings[]` codes before deletion, marks Seat 2 `DISQUALIFIED_WRITE` (discarding its findings), deletes its external snapshot and the run root during `cleanup`, and emits the full Jury Report from the 2 clean survivors (or `DEGRADED (1/N judges survived — no panel consensus)` if 1 survives, or `HALTED_PANEL_FAILED` if 0 survive).

### CUJ 6: Clean Git Review & Optional Out-of-Repo Export (`--out <dir>`)

* **Given:** A developer runs `/jury --diff main --out /tmp/jury-export` on a clean committed repository.
* **When:** The Pre-Dispatch Gate runs, judges complete, and verification finishes.
* **Then:** `jury-workspace.mjs validate-out-dir` resolves the nearest existing ancestor via `realpathSync`, checks symlinks strictly below that ancestor (avoiding macOS `/var` -> `/private/var` false rejections), confirms the path lies outside `<repoRoot>` and any enclosing git repository worktree, and requires the directory to be missing or empty (no regular files). After verification and clustering, `/jury` writes `report.md`, `r1/<seatId>/` (`raw.txt`, `verified.json`, and `result.json` when applicable), and `r2/<seatId>/` (when Round 2 ran) to `/tmp/jury-export`, deletes the temp run root via `cleanup`, and **prints the full report inline in chat**.

---

## Technical Plan (Architecture)

### 1. Component Architecture, File Boundaries & Glossary

`/jury` keeps the entrypoint thin (`skills/jury/SKILL.md`, `<= 120` lines), separates mode/schema/report templates into two skill-local references (`artifact-mode.md`, `judge-schema.md`, with Proposal Mode folded into `SKILL.md` and `judge-schema.md`), and puts all filesystem isolation, hashing, citation parsing, and clustering into Node.js CLI scripts.

```text
  User: /jury [targets...] [--diff [base]] [--proposal] [--judges <name>...]
              [--cross-examine] [--focus <text>] [--timeout <sec>] [--out <dir>]
                                      │
                                      ▼
                     skills/jury/SKILL.md (<= 120 lines)
                       • 8-file whole-plugin preflight check
                       • CLI parsing, bare dirty-repo disambiguation, --help first
                       • Seat discovery (reads shared/references/delegate-discovery.md)
                       • Single Combined Pre-Dispatch Gate
                       • Proposal Mode workflow + report template (no verifier)
                                      │
                ┌─────────────────────┴─────────────────────┐
                ▼                                           ▼
  Artifact Mode                               Proposal Mode (--proposal)
  • skills/jury/references/artifact-mode.md   • skills/jury/references/judge-schema.md
    (dispatch, raw.txt, report template)        (Proposal prompt & output template)
  • skills/jury/references/judge-schema.md                  │
    (Round 1 & Round 2 schemas)                             │
                │                                           │
        ┌───────┴───────────────────────┐                   │
        ▼                               ▼                   ▼
  shared/scripts/verify-citations.mjs   shared/scripts/jury-workspace.mjs
  • --mode round1 | round2 | cluster    • prepare | prepare-round2 | verify
  • imports: test-guards-lib.mjs ONLY   • cleanup | validate-out-dir | classify-panel
                                        • imports: security-guard.mjs,
                                          test-guards-lib.mjs, check-auto-merge.mjs
                                          (transitively imports check-test-removal.mjs)
```

*(Note: `shared/references/delegate-discovery.md` and `shared/references/relay-readonly.md` are read by the host orchestrator at runtime; no `.mjs` script imports Markdown docs. Proposal Mode invokes `jury-workspace.mjs` only and never invokes `verify-citations.mjs`.)*

**Plugin-root resolution & validator pointer rules:**
* Resolve `<pluginRoot>` as the directory two levels above `SKILL.md` (the parent of `skills/`), then join path segments `shared`, `references`/`scripts`, and the target filename. Do not write a leading slash before `shared/` in Markdown: `scripts/validate-repo.mjs` (`LEFT_DELIM_REGEX`, lines 346–348) rejects `/shared/...`.
* Relative `../../shared/...` pointers are allowed **only** inside `skills/jury/SKILL.md` (`scripts/validate-repo.mjs:345`). Reference files under `skills/jury/references/` use `shared/...` without `../../`.
* Bare `references/` and `scripts/` pointers are banned by `FORBIDDEN_PATH_REGEX` (`scripts/validate-repo.mjs:19-20`). Use `./references/...` inside `SKILL.md`.
* No Markdown file under `skills/` or `shared/` may reference `shared/scripts/*.test.mjs` (`scripts/validate-repo.mjs:355-357`).

**Glossary of repository terms (defined once):**
* `PLANNER_TERMS`: regex list in `scripts/validate-repo.mjs:8-17` banning planner-specific names anywhere under `skills/**` and `shared/**` (including `.mjs` and `.test.mjs` files).
* `planner-agnostic` / `tracker-optional`: skills work regardless of planning chain or issue tracker (rules in `AGENTS.md`).
* `go-ahead`: existing `kinasr-skills` implementation-delivery skill (`skills/go-ahead/SKILL.md`).
* `delegate-setup` / `projectPresent === false` / `DELEGATE_ORCHESTRATOR`: shared delegation configuration loader documented in `shared/references/delegate-discovery.md`. Discovery runs `config.mjs` from an empty `mkdtempSync` `--cwd` and asserts `projectPresent === false` to prevent repository-local config poisoning.
* `relay.mjs` and Rows 1–4: delegation runner contract documented in `shared/references/relay-readonly.md`. Row 1 covers read-only write violations (`readOnlyViolation === true`, unexpected `touchedFiles`, or `guardExitCode === 2`); Rows 2–4 cover incomplete telemetry, timeout, and CLI error/exit outcomes.
* `touchedFiles`: list of file paths modified during a delegate run, reported by `relay.mjs` `result.json` when available.
* `tripwires`: runtime write/permission checks emitted by `relay.mjs` (`result.json` fields such as `deniedTool`, `readOnlyViolation`, `touchedFiles`).
* `requested-vs-resolved caveat` & `[⏳ ACK]`: documented caveat in `delegate-discovery.md` noting that requested model aliases may differ from server-resolved models; `[⏳ ACK]` marks `v0.5.0` delegate CLI behaviors not yet empirically verified across all installed runners.
* `security-guard.mjs` codes: `--mode read-only` returns `EXIT_CODES.CLEAN` (`0`) or `EXIT_CODES.REVIEWER_WRITE` (`2`, with `status: "REVIEWER_WRITE"` per `security-guard.mjs:1345-1348`; `READONLY_REFS_DRIFT` at lines `2041-2048` carries `category: "read-only"`).
* `pre-push` shims / `kinasr.securityGuardPath` / `kinasr.gateHookPath` / `install-hook`: Git hook configuration created by `security-guard.mjs install-hook` (see `README.md` `## Security Guard`).

### 2. CLI Surface, Mode Routing & Bare `/jury` Disambiguation

| Flag / Argument | Type / Default | Behavior |
| --- | --- | --- |
| `[targets...]` | optional positional paths | Explicit repository files/directories inside `<repoRoot>` (`git` Artifact Mode). Missing paths or paths outside `<repoRoot>` fail closed (never fall back to Proposal Mode). |
| `--diff [base]` | optional flag (`base` optional) | Artifact Mode branch diff. When `base` is omitted, `SKILL.md` resolves `origin/HEAD` -> `main` -> `master` before invoking `prepare --diff <resolvedBase>` (since `parseArgs` requires a value for value flags). Fails closed outside a git repo or on a dirty tree. |
| `--proposal` | boolean (`false`) | Proposal / Idea Critique Mode. Ignores git status, skips `verify-citations.mjs`, and **rejects** `--diff`, `--cross-examine`, and `[targets...]` with a usage error. |
| `--judges <name>` | optional, repeatable | Repeatable lane name (`delegate-setup`) or installed `*-delegate` CLI name only (no comma lists, no `<delegate>:<model-alias>` colon syntax that collides with `normalizeModelFamily`). Fails closed if `< 2` or `> 5` seats, or if any named judge is missing/unauthenticated. |
| `--cross-examine` | boolean (`false`) | Artifact Mode only. Enables opt-in Round 2 cross-examination over real-ID peer Round 1 findings (`<= 30`). |
| `--focus <text>` | optional string | Pre-fills or narrows the review focus in the Pre-Dispatch Gate. |
| `--timeout <sec>` | integer `30..1800` (default `180`) | Per-seat wall-clock timeout in seconds, enforced by host process-group kill. |
| `--out <dir>` | optional path | Exports `report.md`, `r1/<seatId>/`, and optional `r2/<seatId>/` to an out-of-repo directory validated via `validate-out-dir`, **and** prints the full report inline in chat. |
| `--help`, `-h` | boolean | Handled **before** `allowPositionals` validation so help works with any invocation. |

**Artifact Mode `--diff` & `[targets...]` rules:**
* `git`-mode `--target` paths are validated via `normalizeRepoPath` and confirmed to exist in `HEAD` inside `<repoRoot>` (rejecting `..`, absolute paths, symlinks, and missing paths).
* On `--diff <base>`, if the diff between `<effectiveBase>` and `HEAD` is empty (`0` changed files), `/jury` reports `EMPTY_DIFF` and exits without creating clones or spending judge tokens.
* Untouched `HEAD` files remain citable during `--diff` reviews (for example, calling functions or missing guards in an adjacent module), because `verify-citations.mjs` verifies against the full standalone `HEAD` clone.

**Proposal Mode idea sourcing:**
* Inside active chat, use the current discussion summary as the Idea Brief (confirmed inside the Pre-Dispatch Gate).
* Outside active chat context (or if no idea is present), ask the user for a brief proposal summary before provisioning empty directories.

**Bare `/jury` routing (no flags, no targets):**
1. Outside a git repository: enters Proposal Mode.
2. Inside a clean git repository: defaults to `--diff` against the resolved default base if `HEAD` is ahead of base; if `HEAD` matches base, asks the user for target paths or `--proposal`.
3. Inside a **dirty** git repository: asks the user whether they want Proposal Mode (ignores git status) or Artifact Mode **before** running the dirty-tree fail-closed check.

### 3. Seat Discovery, Diversity Disclosure & Concurrency Controls

1. **Dynamic discovery:** Follow `shared/references/delegate-discovery.md` (empty `mkdtempSync` `--cwd`, assert `projectPresent === false`, delete temp dir in `finally`; fail closed on unexecutable `config.mjs`, malformed JSON, `DELEGATE_ORCHESTRATOR` errors, or unauthenticated delegates).
2. **Canonical 9-family classifier:** `jury-workspace.mjs classify-panel` imports `normalizeModelFamily()` directly from `shared/scripts/check-auto-merge.mjs:154-174` (which evaluates `MODEL_FAMILY_RULES` at lines `43–57`: `anthropic`, `google`, `openai`, `meta`, `mistral`, `deepseek`, `qwen`, `xai`, `cohere`). Unrecognized or empty (`--model ""` -> `null`) model IDs return `null` (`INDETERMINATE_MODEL_FAMILY`) and never count as confirmed distinct families.
3. **Seat assembly (`2..5` seats, default `3`, IDs `seat-1`..`seat-N`):**
   * **Explicit `--judges`:** Resolve each repeatable token (`delegate-setup` lane -> installed `*-delegate` CLI), verify availability and auth fail-closed, and reject panels with `< 2` or `> 5` seats without padding.
   * **Auto-discovered default panel:**
     * Group authenticated delegates by confirmed family (at most 1 seat per confirmed distinct family first). When `> 3` confirmed families exist, sort deterministically by `(confirmedFamily ASC, delegateName ASC)` and pick the first `3`.
     * When exactly `2` confirmed families exist across `3` authenticated delegates, stop at **`2` seats** rather than duplicating one family.
     * When `< 2` confirmed families exist and `>= 2` authenticated delegates exist (same-family or indeterminate), select **`2` seats** to limit correlated spend while disclosing correlation.
   * **Host-subagent fill-in (kept in v1):** Only when `--judges` is omitted and `< 2` authenticated delegates exist:
     * If the host supports fresh-context read-only subagents (e.g., Claude Code), fill remaining seats up to **`2` total seats** with fresh-context read-only host subagents.
     * If the host lacks subagents (e.g., standalone Antigravity IDE), fail closed with `delegate-setup` instructions.
     * **Host-subagent execution model:** Host-subagent seats run in a **separate non-overlapping serial phase** directly on clean `<repoRoot>` (no clone created, wrapped per seat in `security-guard.mjs --mode read-only` snapshot/verify). The Pre-Dispatch Gate warns that host subagents can see `.env`/gitignored files on `<repoRoot>`, lack `relay.mjs` `result.json` tripwires, and must not run while the user edits `<repoRoot>`. Because `<repoRoot>` is shared, any `guardExitCode === 2` during a host-subagent seat **halts the entire panel immediately** (never continues as a surviving seat).
4. **Pre-run and post-run `classify-panel`:** Run `classify-panel` before dispatch (requested models) and again after Round 1 (passing `result.json` resolved `model` where present, using `--model ""` when absent). Display all four badge forms:
   * `Cross-family: K confirmed families` (append `+ M indeterminate` when `M > 0`)
   * `Same-family: correlated (<family>)`
   * `Same-family: correlated (<family>) + M indeterminate`
   * `Indeterminate: potentially correlated`
   Agreement labels reflect surviving judges and diversity, e.g., `3/3 judges (3 families)`, `2/2 judges (same family: anthropic)`, `2/3 judges (1 confirmed family + 1 indeterminate)`.
5. **Concurrency & caps:**
   * **Concurrency key:** `(confirmedFamily ?? delegateName)`, capped at **`<= 2` concurrent in-flight seats** per key.
   * **Caps:** `<= 20` findings/judge (`--max-findings`), `<= 30` Round 2 peer claims (highest reported severity first), `180s` default timeout (`--timeout 30..1800`).

### 4. Single Combined Pre-Dispatch Gate

Before calling `prepare` or dispatching any judge, `/jury` prints one approval table containing:

* **Mode, Scope & Media:** Artifact (`--diff <base>..HEAD` or target list) vs. Proposal (idea brief), plus `text/code-only — no UI screenshots`.
* **Panel Seats & Diversity:** `seatId`, runner (`*-delegate` or `host-subagent`), requested lane/delegate, confirmed family, diversity badge, and `.env`/gitignored visibility warning if any host-subagent seat is present.
* **Review Focus & Non-Goals:** Editable default dimensions (bugs/edge cases, security/safety, architecture/YAGNI, maintainability/tests for Artifact Mode; flaws, hidden assumptions, risks, simpler alternatives for Proposal Mode) plus any `--focus` override.
* **Session, Timeout & Disk Budget:** `N` sessions for Round 1 (or up to `2N` with `--cross-examine`), `--timeout <sec>`, and `N × repo` temporary disk note for git clones (zero personal subscription labels).
* **Output Path:** Inline chat (default) or validated `--out <dir>` (which still prints the full report inline).
* **Approval:** Single-token confirmation (`go`/`yes`), or edit focus/seats before dispatch.

### 5. Workspace Isolation & Lifecycle (`shared/scripts/jury-workspace.mjs`)

```text
<os.tmpdir()>/kinasr-jury-<runId>/          (mode 0700 on POSIX; %TEMP% ACLs on Windows)
├── meta.json                               (schema: 1, mode, repoRoot, headSha, baseSha, seats[])
├── diff-numbered.patch                     (Artifact --diff mode only: HEAD line-numbered hunks)
└── seats/
    └── <seatId>/                           (seat-1 .. seat-5)
        ├── workspace/                      (standalone clone | empty dir)
        ├── out/                            (Round 1 relay.mjs --out-dir & raw.txt)
        └── out-r2/                         (Round 2 relay.mjs --out-dir & raw.txt, reused clone)

External (created by security-guard.mjs runSnapshot(); tracked in meta.json):
<os.tmpdir()>/kinasr-security-guard-<rand>/snapshot.json
```

**`meta.json` (`schema: 1`):**

```json
{
  "schema": 1,
  "runId": "20261220T120000Z-a1b2c3d4",
  "mode": "git",
  "repoRoot": "/abs/path/to/repo",
  "baseSha": "abc123...",
  "headSha": "def456...",
  "effectiveBase": "789012...",
  "diffPath": "diff-numbered.patch",
  "seats": [
    {
      "seatId": "seat-1",
      "workspace": "seats/seat-1/workspace",
      "outDir": "seats/seat-1/out",
      "outDirR2": null,
      "r1SnapshotPath": "/tmp/kinasr-security-guard-xyz/snapshot.json",
      "r2SnapshotPath": null,
      "r1Status": "PENDING",
      "r2Status": null
    }
  ]
}
```

**Shared conventions:** Node.js 20+, zero external (npm) dependencies, `TMPDIR` must match across `prepare`, `prepare-round2`, `verify`, and `cleanup`. `--json` emits `schema: 1` envelopes via `buildJsonEnvelope` / `emitResult` / `emitErrorResult` from `shared/scripts/test-guards-lib.mjs` (passing full payloads via `extra`). Exit codes: `0` OK, `1` fail/dirty/integrity/cleanup violation, `4` CLI/runtime error (never exit `2`; `security-guard.mjs`'s exit `2` is mapped to `jury-workspace.mjs` exit `1` + `status: "DISQUALIFIED_WRITE"`). Requires **Git `>= 2.31`**.

**Subcommands:**

1. **`prepare --mode git|proposal --seats <2..5> [--cwd <repo>] [--diff <resolvedBase>] [--stage-diff] [--target <path>...] [--json]`**
   * Creates `runRoot` (`chmodSync(..., 0o700)` guarded with `process.platform !== 'win32'`) and `meta.json`. Output always includes `runRoot` and a copy-pasteable `node <pluginRoot>/shared/scripts/jury-workspace.mjs cleanup --run-root <runRoot>` command (written without `/shared/` inside skill Markdown). On any partial failure, rollback deletes any created external `snapshotPath` dirs and `runRoot`.
   * **`git` mode:**
     * Calls `resolveRepoContext`, checks `HEAD^{commit}` (rejects unborn `HEAD`), and checks `git status --porcelain=v1 -z -uall` (fails closed with exit `1`, code `DIRTY_WORKTREE`, and `git commit` / `git stash push -u` guidance on dirty or untracked non-ignored paths).
     * Validates each `--target` via `normalizeRepoPath` and checks existence inside `<repoRoot>`.
     * When `--diff <resolvedBase>` is supplied, calls `resolveBaseHead` (rejects unreachable/missing base in shallow repos with a clear error) and calls `buildNumberedDiff(repoRoot, effectiveBase, headSha)` — passing **`effectiveBase`** (not `baseSha`) and `--end-of-options`, reusing `listChangedFiles` and `getFileModesAtRef` for `160000` gitlink detection, handling `\ No newline at end of file`, binary/mode-only/deleted-file hunks, and empty diffs (`EMPTY_DIFF` exit `1` so no clones are provisioned).
     * Checks `git rev-parse --is-shallow-repository`. Uses `git clone --local --no-hardlinks --no-checkout --no-recurse-submodules -- <repoRoot> <seatWorkspace>` when non-shallow, or `--no-local` when shallow (local `upload-pack` over pipe, zero hardlinks, zero network). Runs `git -C <seatWorkspace> remote remove origin` before checkout so no origin remote points back at `<repoRoot>`, then checks out via `git -C <seatWorkspace> checkout --detach <headSha>` (**no `--`** before `<headSha>`) with `filter.lfs` and configured `filter.*` drivers disabled.
     * When `--diff` exceeds `128 KiB` (or `--stage-diff` is passed), writes `seats/<seatId>/workspace/.jury-diff.patch` before `runSnapshot()` and sets `diffStaged: true` in `meta.json` and stdout.
     * Calls `runSnapshot({ cwd: seatWorkspace, mode: 'read-only' })` per seat and stores the returned external `snapshotPath` in `meta.json` (`r1SnapshotPath`). Never passes `snapshotPath` to judges. Signal-safe rollback drains late snapshots even if a signal arrives during `await runSnapshot`.
   * **`proposal` mode:** Creates `N` empty `seats/<seatId>/workspace/` dirs (`chmodSync` guarded on `win32`).
2. **`prepare-round2 --run-root <dir> --seat <seatId> [--seat <seatId>...] [--json]`**
   * Reuses verified `CLEAN` Round 1 standalone clones (never double-clones). Rejects unknown or non-`CLEAN` seats.
   * Creates `seats/<seatId>/out-r2/`, captures a fresh `runSnapshot({ cwd: seatWorkspace, mode: 'read-only' })`, stores `r2SnapshotPath` in `meta.json`, and rolls back newly created external snapshots on error.
3. **`verify --run-root <dir> --seat <seatId> [--round 1|2] [--json]`**
   * **`git` mode:** Reads `r1SnapshotPath` or `r2SnapshotPath` (note: `runVerify` with `deleteSnapshot: true` is **non-idempotent**; record `r1Status`/`r2Status` in `meta.json` to reject duplicate `verify` calls with `ALREADY_VERIFIED`). Calls `await runVerify({ cwd: seatWorkspace, mode: 'read-only', snapshotPath, deleteSnapshot: true })` and inspects `result.guardExitCode`:
     * `0` -> `status: "CLEAN"`, exit `0`.
     * `SECURITY_EXIT_CODES.REVIEWER_WRITE` (`2`) -> `status: "DISQUALIFIED_WRITE"`, exit `1`.
     * Caught `GuardError` (`NOT_A_GIT_REPO` / `BARE_REPO_UNSUPPORTED`) inside a standalone clone -> `status: "DISQUALIFIED_WRITE"`, exit `1` (isolated to the offending seat, never panel-wide exit `4`).
     * **`finally` cleanup:** always removes the external `snapshotPath` directory using `cleanupSnapshotDir` containment logic enhanced from `shared/scripts/check-auto-merge.mjs:201-211` (`basename === 'snapshot.json'`, parent prefix `kinasr-security-guard-`, `lstatSync` non-symlink, and `foldCase(realpathSync(parentOfParent)) === foldCase(realpathSync(os.tmpdir()))`).
     * **Bounded forensic capture on `DISQUALIFIED_WRITE`:** runs `git status --porcelain=v1` and `git diff --stat` with `GIT_DIFF_SUFFIX` (`--no-ext-diff --no-textconv`) and disabled `filter.*` (passing `-c filter.<name>.clean= -c filter.<name>.smudge= -c filter.<name>.process= -c filter.<name>.required=false` for configured filter drivers), catching exit `128`, truncating/sanitizing via `truncateLogTail` / `sanitizeLogLines` (`<= 4 KiB`), and attaching guard `findings[]` codes.
   * **`proposal` mode:** Confirms `fs.readdirSync(seatWorkspace).length === 0`; any entry yields `status: "DISQUALIFIED_WRITE"` (exit `1`).
4. **`cleanup --run-root <dir> [--json]`**
   * Validates `lstatSync(runRoot)` is not a symlink, `foldCase(realpathSync(dirname)) === foldCase(realpathSync(os.tmpdir()))`, and basename starts with `kinasr-jury-`.
   * Cleans any surviving external `r1SnapshotPath` / `r2SnapshotPath` dirs recorded in `meta.json` using the enhanced `cleanupSnapshotDir` guard.
   * Removes `runRoot` via `fs.rmSync(realRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })`.
   * Returns `status: "CLEANED"` (exit `0`) or `status: "CLEANUP_INCOMPLETE"` (exit `1`, including `META_UNREADABLE` when `meta.json` is missing/corrupt and external snapshots could not be enumerated) with surviving paths and a copy-pasteable delete command.
   * `SIGINT`/`SIGTERM` handlers run **only** while `prepareRun` or `cleanupRun` is actively executing (this script does not stay resident during judge dispatch and cannot catch mid-run judge interrupts).
5. **`validate-out-dir --path <dir> [--repo-cwd <repo>] [--json]`**
   * Walks up to the nearest existing ancestor, resolves `ancestorReal = fs.realpathSync(ancestor)`, and checks `lstatSync` symlinks **strictly below** that ancestor (allowing macOS `/var` -> `/private/var`).
   * Unconditionally runs `git -C <ancestorReal> rev-parse --show-toplevel` (and checks `--repo-cwd` if supplied). Rejects any path where `foldCase(resolved) === foldCase(top)` or `foldCase(resolved).startsWith(foldCase(top) + path.sep)`.
   * Rejects regular files and non-empty directories (target must be missing or an empty directory). No FIFO/POSIX-mode/`nonEmpty` re-validation ceremony.
6. **`classify-panel --model <id> [--model <id>...] [--json]`**
   * Accepts repeatable `--model` (`--model ""` encodes `null` / `INDETERMINATE_MODEL_FAMILY`). Reuses `normalizeModelFamily` (`shared/scripts/check-auto-merge.mjs:154-174`). Emits `families[]`, `confirmedFamilies[]`, `indeterminateCount`, and the diversity badge from §3.

### 6. Deterministic Citation Verifier & Overlap Clustering (`shared/scripts/verify-citations.mjs`)

**CLI:**
`node shared/scripts/verify-citations.mjs --mode round1|round2|cluster [--root <seatWorkspace>] --input <file> [--claims <json>] [--seat <seatId>] [--surviving-judges <N>] [--max-findings 20] [--json]`

**Shared conventions:** Imports `EXIT_CODES`, `GuardError`, `SCHEMA_VERSION`, `MAX_TEXT_BLOB_BYTES` (`2 MiB`), `buildJsonEnvelope`, `emitResult`, `emitErrorResult`, `normalizeRepoPath`, `stripTrailingLineEnd`, `parseArgs`, `isMainModule`, and `sanitizeSingleLine` from `./test-guards-lib.mjs`. Passes untruncated arrays (`verified`, `unverified`, `quarantined`, `evaluations`, `unverifiedRebuttals`, `clusters`) via `buildJsonEnvelope`'s `extra` field while keeping top-level `findings: []` so the `MAX_FINDINGS = 50` slice never truncates jury outputs. Exit codes: `0` processed, `1` `MALFORMED_OUTPUT` (explicit `EXIT_CODES.FAIL`, overriding `GuardError`'s default `4` at `test-guards-lib.mjs:139`), `4` CLI/runtime error (never exit `2`). Non-`--json` output emits a one-line status header (`STATUS: verify-citations — <summary>`) followed by one line per unverified/quarantined item (`seatId | path:lines | reasonCode | title`).

**Severities & categories:**
* `P0`: Critical outage, data loss, exploitable security vulnerability, or broken integrity invariant.
* `P1`: High-impact bug, missing validation/guard, or significant behavioral defect.
* `P2`: Moderate defect, edge-case flaw, brittle coupling, or missing key test coverage.
* `P3`: Minor maintainability, clarity, or low-risk polish issue.
* `category`: `"bug" | "security" | "architecture" | "performance" | "maintainability" | "test"`.

**Round 1 schema (`schema: 1`):**

```json
{
  "schema": 1,
  "findings": [
    {
      "severity": "P0 | P1 | P2 | P3",
      "category": "bug | security | architecture | performance | maintainability | test",
      "title": "Short plain-English summary",
      "explanation": "Concrete mechanism and impact",
      "citation": {
        "path": "relative/path/from/root.mjs",
        "startLine": 42,
        "endLine": 44,
        "quote": "verbatim 1-3 line snippet (no L<n> | diff prefixes)"
      }
    }
  ]
}
```

**Round 2 schema (`schema: 1`, real Round 1 IDs — no `F1..Fk` anonymization):**

```json
{
  "schema": 1,
  "evaluations": [
    {
      "claimId": "Jseat-2-R1-1",
      "verdict": "AGREE | DOWNGRADE | FALSE_POSITIVE",
      "proposedSeverity": "P2",
      "rationale": "Concrete evidence for verdict",
      "citation": {
        "path": "relative/path/from/root.mjs",
        "startLine": 42,
        "endLine": 42,
        "quote": "verbatim 1-3 line counter-evidence"
      }
    }
  ]
}
```

* `AGREE`: requires no `citation` (optional `citation` is ignored) and no `proposedSeverity` (stray `proposedSeverity` quarantined as `SCHEMA_INVALID`).
* `DOWNGRADE`: requires `proposedSeverity` strictly lower than the claimed severity in `--claims <json>` (e.g., `P1` -> `P2`) **and** a verified `citation`.
* `FALSE_POSITIVE`: requires a verified `citation` (stray `proposedSeverity` quarantined as `SCHEMA_INVALID`).
* Missing `citation` on `DOWNGRADE`/`FALSE_POSITIVE` -> `unverifiedRebuttals[]` with `tag: "UNVERIFIED_REBUTTAL"`, `reasonCode: "MISSING_CITATION"`. Failed citation -> `unverifiedRebuttals[]` with `tag: "UNVERIFIED_REBUTTAL"` and the underlying citation `reasonCode`. Unknown `claimId` (not present in `--claims`), duplicate `claimId`, or self-review -> `quarantined[]` with `SCHEMA_INVALID`. Verifier ignores `envelope.seatId` and trusts only caller-supplied `--seat <seatId>`.

**Verification algorithm:**
1. **`extractJsonEnvelope(inputPath, maxInputBytes = 262144)`:** Check `fs.statSync(inputPath).size <= maxInputBytes` before reading, then re-check `Buffer.byteLength(rawText, 'utf8') <= maxInputBytes`. Parse raw JSON directly; if that fails, match **a single** top-level ```` ```json ... ``` ```` fenced block (no line-based nested-backtick scanner). Zero/multiple fences, invalid JSON, `schema !== 1`, or missing target array exit `1` (`MALFORMED_OUTPUT`, `EXIT_CODES.FAIL`).
2. **Evaluation order:**
   * Step A — **Cap:** Keep items `0 .. maxFindings - 1` (`20` default in Round 1; `>= 30` / matched to `--claims` length in Round 2); route extras to `quarantined[]` (`FINDING_CAP_EXCEEDED`).
   * Step B — **Schema:** Validate required fields, enums, and types per item (`SCHEMA_INVALID`). In Round 2, validate `claimId` against `--claims` and `proposedSeverity` ordering for `DOWNGRADE`.
   * Step C — **Citation check (`verifyCitation`):**
     * Reject non-string/empty `path`, `.jury-diff.patch`, `a/./b`, `a//b`, and trailing `/` (explicitly, because `normalizeRepoPath` allows those three). Failures from `normalizeRepoPath` map to `PATH_OUTSIDE_ROOT`.
     * Walk segments **strictly below** `realRoot = fs.realpathSync.native(rootDir)` using `lstatSync` (`SYMLINK_REJECTED`). Map `ENOTDIR` to `FILE_NOT_FOUND`. Confirm `foldCase(realpathNative(fullPath))` starts with `foldCase(realRoot) + path.sep` (`PATH_OUTSIDE_ROOT`) and canonicalize `normalizedPath` via `path.relative(realRoot, realFull)` on case-insensitive filesystems.
     * Check regular file (`FILE_NOT_FOUND`), `size <= MAX_TEXT_BLOB_BYTES` (`FILE_TOO_LARGE`), and zero NUL bytes in first `8 KiB` (`BINARY_OR_UNREADABLE`).
     * Strip line-1 UTF-8 BOM (`\uFEFF`), normalize `\r\n` and lone `\r` to `\n` in **both** file and quote, strip one trailing EOF newline via `stripTrailingLineEnd`, split into 1-indexed `fileLines`.
     * Require integer `1 <= startLine <= endLine <= fileLines.length` (`LINE_OUT_OF_BOUNDS`), `1 <= (endLine - startLine + 1) <= 3` (`SPAN_TOO_LONG`), and `quote.length <= 1000` (`QUOTE_TOO_LONG`).
     * Reject quotes containing `L<n> | ` diff prefixes (`QUOTE_MISMATCH`). Require `quoteLines.length === lineCount`, at least one non-blank line overall (interior blank lines inside a 2–3 line quote are allowed), and `quoteLines[i].trim() === fileLines[startLine - 1 + i].trim()` for every line (`QUOTE_MISMATCH`). Literal `...args` code matches verbatim; fabricated `...` elisions fail `QUOTE_MISMATCH`.
3. **Closed reason-code table:**

| `reasonCode` | Bucket | Trigger |
| --- | --- | --- |
| `FINDING_CAP_EXCEEDED` | `quarantined` | Item index `>= maxFindings` (Round 1) or `> claims.length` / `30` (Round 2) |
| `SCHEMA_INVALID` | `quarantined` | Missing/invalid field, enum, `claimId`, or invalid `proposedSeverity` |
| `PATH_OUTSIDE_ROOT` | `unverified` / `unverifiedRebuttals` | Empty/non-string path, `./`/`//`/trailing `/`, `..`, absolute/drive path, or `realpathSync` escape |
| `SYMLINK_REJECTED` | `unverified` / `unverifiedRebuttals` | Any path segment below `realRoot` is a symlink |
| `FILE_NOT_FOUND` | `unverified` / `unverifiedRebuttals` | Missing file, non-regular file, or `ENOTDIR` |
| `FILE_TOO_LARGE` | `unverified` / `unverifiedRebuttals` | Target file exceeds `MAX_TEXT_BLOB_BYTES` (`2 MiB`) |
| `BINARY_OR_UNREADABLE` | `unverified` / `unverifiedRebuttals` | NUL byte in first `8 KiB` or unreadable file |
| `LINE_OUT_OF_BOUNDS` | `unverified` / `unverifiedRebuttals` | Non-integer or out-of-range `startLine` / `endLine` |
| `SPAN_TOO_LONG` | `unverified` / `unverifiedRebuttals` | `endLine - startLine + 1 > 3` |
| `QUOTE_TOO_LONG` | `unverified` / `unverifiedRebuttals` | `quote.length > 1000` characters |
| `QUOTE_MISMATCH` | `unverified` / `unverifiedRebuttals` | Line-count mismatch, `L<n> | ` prefix, or trimmed line inequality |
| `MISSING_CITATION` | `unverifiedRebuttals` | `DOWNGRADE` or `FALSE_POSITIVE` omitted `citation` |

4. **Untruncated `extra` envelope shapes:**
   * `round1`: `{ mode: 'round1', verified, unverified, quarantined, counts: { verified, unverified, quarantined, totalInput }, reasonCounts }`
   * `round2`: `{ mode: 'round2', evaluations, unverifiedRebuttals, quarantined, counts: { verifiedRebuttals, agreed, unverifiedRebuttals, quarantined, totalInput }, reasonCounts }`
   * `cluster`: `{ mode: 'cluster', clusters, survivingJudges, accountedFor, totalVerified }`
   * Error envelope (exits `1` / `4`): `{ schema: 1, check: 'verify-citations', status: 'MALFORMED_OUTPUT' | 'ERROR', summary, base: null, head: null, findings: [], totalFindings: 0, truncated: false, error: { code, message } }`.

5. **Deterministic overlap-bucket clustering (`--mode cluster`, ~25 lines):**
   * Input: JSON array of verified Round 1 findings tagged with `id` (`J<seat>-R1-<N>`), `seatId`, `family`, `severity`, `citation`, `title`, `explanation`.
   * Group transitively (union-find or sorted sweep) when two findings share identical `citation.path` and overlapping `[startLine, endLine]` ranges (`a.startLine <= b.endLine && b.startLine <= a.endLine`; zero `±Δ` tolerance knob).
   * Assign distinct surviving-judge agreement `k` (`1 <= k <= N`) and tier label:
     * `N = 2`: `k = 2` -> `Consensus`, `k = 1` -> `Single-Judge`
     * `N = 3`: `k = 3` -> `Consensus`, `k = 2` -> `Majority`, `k = 1` -> `Single-Judge`
     * `N = 4`: `k = 4` -> `Consensus`, `k = 3` -> `Majority`, `k = 2` -> `Split`, `k = 1` -> `Single-Judge`
     * `N = 5`: `k = 5` -> `Consensus`, `k = 3..4` -> `Majority`, `k = 2` -> `Split`, `k = 1` -> `Single-Judge`
   * Mark `contested = true` when `k < N` OR the cluster contains `> 1` distinct reported severity (`P0`–`P3`).
   * Sort deterministically by `(agreementCount DESC, highestSeverity P0..P3, path ASC, startLine ASC, clusterId ASC)`. Assert `accountedFor === totalVerified`.
   * Separate seat status `SURVIVED_ZERO_VERIFIED` (`0` verified, `> 0` unverified/quarantined) from `CLEAN` (`0` findings, `0` unverified/quarantined); both count as clean survivors for panel survival thresholds (since neither failed or mutated).

### 7. Execution Flow, Dispatch / Raw-Output Contract & Report Format

```text
  Pre-Dispatch Gate Approved
             │
             ▼
  jury-workspace.mjs prepare (runRoot, clones or empty dirs, external snapshots, diff-numbered.patch)
             │
             ├──► Delegate Seats (parallel, <= 2 per (confirmedFamily ?? delegateName), --timeout)
             └──► Host-Subagent Seats (IF any: separate non-overlapping serial phase on <repoRoot>)
             │
             ▼
  Per-Seat Post-Run Check (all seats, before cleanup):
    1. relay-readonly.md Rows 1–4 + jury-workspace.mjs verify
       • jury-workspace.mjs exit 1 / security-guard.mjs exit 2 -> DISQUALIFIED_WRITE
         (host-subagent on shared <repoRoot>: halt entire panel immediately)
       • Row 2–4 incomplete telemetry / timeout -> failed seat
    2. verify-citations.mjs --mode round1 (Artifact Mode only)
       • exit 1 -> MALFORMED_OUTPUT (failed seat)
       • exit 4 -> halt fail-closed
       • exit 0 -> CLEAN (0 total) | SURVIVED_ZERO_VERIFIED (0 verified, >0 dropped) | VERIFIED
    3. Post-run classify-panel (using result.json model where present) + Panel Status row
             │
             ▼
  Survivor Check:
    • 0 survivors -> cleanup -> HALTED_PANEL_FAILED (diagnostics)
    • 1 survivor  -> cleanup -> DEGRADED (1/N) report (skip Round 2)
    • >= 2 survivors:
        ├─ Assign J<seat>-R1-<N>, run verify-citations.mjs --mode cluster
        ├─ If --cross-examine AND Artifact Mode AND contested clusters > 0:
        │    • prepare-round2 (reuse CLEAN Round 1 clones, new external snapshots)
        │    • Select <= 30 peer-only claims (highest severity first, real IDs, skip self-review)
        │    • Wrap peer text in <untrusted_peer_findings_<hex8>> (closing tag escaped)
        │    • Dispatch -> verify -> verify-citations --mode round2 --claims <json>
        │    • 0 Round 2 survivors -> fall back to Round 1 report with ROUND_2_FAILED note
        └─ Optional --out <dir> export -> jury-workspace.mjs cleanup -> Full Report Inline
```

**Dispatch, `diff-numbered.patch`, `raw.txt` & timeout contract (`artifact-mode.md`):**
* Link `shared/references/relay-readonly.md` Rows 1–4. Map **all** Row 1 triggers (`readOnlyViolation === true`, unexpected `touchedFiles`, and `guardExitCode === 2`) to per-seat `DISQUALIFIED_WRITE` (or panel halt for shared `<repoRoot>` host-subagent seats).
* Pass prompts referencing the judge schema from `skills/jury/references/judge-schema.md`. When `--diff` is active, inline `diff-numbered.patch` in the prompt if `<= 128 KiB`; if `> 128 KiB` (or `--stage-diff` is passed), `prepare` copies `diff-numbered.patch` into `seats/<seatId>/workspace/.jury-diff.patch` **before** `runSnapshot()` so it is part of the read-only baseline, and instructs the judge to read `.jury-diff.patch` without copying `L<n> | ` prefixes into `citation.quote` (`verifyCitation` rejects `.jury-diff.patch`).
* **`raw.txt` extraction:** for `*-delegate` runners, save the assistant reply text from `relay.mjs` `result.json` (`finalMessage` / stdout reply file inside `outDir`) to `outDir/raw.txt`; for host subagents, save the returned message text verbatim to `outDir/raw.txt`.
* **Timeout:** enforce `--timeout <sec>` via host process-group termination (SIGTERM then SIGKILL grace) on the spawned delegate process; record `TIMEOUT` in Panel Status on expiry.

**Report sections (printed inline in chat, and saved as `report.md` if `--out <dir>` is set):**
1. **Executive Summary (Markdown table):** Mode, media (`text/code-only — no UI screenshots`), target/commits, diversity badge, survivor ratio (`K/N`), integrity method (`git-security-guard` | `empty-dir-check`), Cleanup Status (`CLEANED` / `CLEANUP_INCOMPLETE`), Round 2 status (`skipped` | `completed` | `ROUND_2_FAILED`), and cluster/drop/quarantine counts.
2. **Clustered Verified Findings (Artifact Mode):** Grouped by tier (`Consensus`, `Majority`, `Split`, `Single-Judge`), showing severity range when judges differ (e.g., `P1–P2`), every judge's raw severity + verified `file:line` quote inline, and side-by-side verified Round 2 verdicts (`AGREE`, `DOWNGRADE`, `FALSE_POSITIVE`) plus `UNVERIFIED_REBUTTAL` notes.
3. **Unverified / Dropped Citations & Quarantined Items:** One-line entries (`seatId | path:lines | reasonCode | title`).
4. **Proposal Mode Report Layout (`--proposal`):** Executive Summary table, grouped critiques (`Flaws`, `Hidden Assumptions`, `Risks`, `Simpler Alternatives`) preserving seat attribution with zero scores or verdict, survivor thresholds (`>= 2` full panel, `1` `DEGRADED`, `0` `HALTED_PANEL_FAILED`), and Panel Status table.
5. **Panel Status & Telemetry (Markdown table):** Columns: `seatId`, `round`, `runner`, `requested`, `resolvedModel` (with requested-vs-resolved caveat), `family`, `terminalState`, `exitCode`, `duration`, `guardStatus/codes`, `deniedTool`, `verified`, `unverified`, `quarantined`, `notes` (bounded forensic excerpt when disqualified).
6. **Optional `--out <dir>` layout:** `report.md`, `r1/<seatId>/{raw.txt, verified.json, result.json}`, and `r2/<seatId>/...` (omitting `result.json` for host-subagent seats).

---

## Alternatives Considered

### Alternative A: Linked Detached `git worktree`s with Two-Tier Blast-Radius Classification

* **Pros:** Faster clone creation and smaller temp disk footprint because linked worktrees share `<repoRoot>/.git/objects`.
* **Cons:** In `shared/scripts/security-guard.mjs` (`--mode read-only`, lines `1345–1348`), exit `2` always emits `status: "REVIEWER_WRITE"` (never `"GIT_INTEGRITY_DRIFT"`), and `READONLY_REFS_DRIFT` (`lines 2041–2048`) carries `category: "read-only"`. Shared `<repoRoot>/.git` lets one judge's ref/config write break attribution across sibling judges, and concurrent `worktree remove` / `prune` contends on `.git/worktrees/` lockfiles.
* **Decision:** Rejected for v1. Standalone ephemeral local clones isolate git mutations to the offending seat and allow `fs.rmSync` teardown without `.git/worktrees/` lock contention.

### Alternative B: Single `<repoRoot>` Read-Only Bracket Halting the Entire Panel on Any Exit `2`

* **Pros:** Zero clone overhead and lowest disk usage.
* **Cons:** Parallel delegates sharing one checkout can contaminate each other's reads, break attribution, and discard surviving judges' outputs on one write violation.
* **Decision:** Rejected for delegate seats (kept only for the non-overlapping serial host-subagent fallback phase when `< 2` authenticated delegates exist).

### Alternative C: Numeric Scoring Rubrics, Simulated Anonymity & Chairperson-as-Judge

* **Pros:** Yields a single summary number and tie-breaking verdict.
* **Cons:** Scores from correlated variants mostly measure noise; simulated anonymity fails due to model style fingerprints; host chairperson rulings reintroduce single-model bias.
* **Decision:** Rejected per [Kinasr/skills #44](https://github.com/Kinasr/skills/issues/44). Deviations from earlier `#44` text: Round 2 `--cross-examine` uses real `J<seat>-R1-<N>` IDs (no `F1..Fk` anonymization), the project-fingerprint rubric is dropped in favor of one Pre-Dispatch Gate focus table, and default gitignored output files are replaced by inline chat output plus optional out-of-repo `--out <dir>`.

### Alternative D: UI Screenshots & Standalone Non-Git Staging in v1

* **Pros:** Adds visual UI checks and non-git file review immediately.
* **Cons:** Installed `v0.5.0` delegates lack verified cross-CLI image transport and sandbox access; non-git staging adds path-collision, cross-drive Windows, and dual-cap complexity (`2 MiB` vs. `10 MiB`).
* **Decision:** Deferred both to v1.1 (`## Future Improvements`).

### Alternative E: Blanket Literal `...` Ban & Whole-Seat `MALFORMED_OUTPUT` on One Bad Finding

* **Pros:** Fewer lines of validation code.
* **Cons:** Banning `...` drops valid JS/TS spread, Python `Ellipsis`, and Go variadic citations; failing an entire seat over one bad item collapses 2-judge panels into `DEGRADED`.
* **Decision:** Rejected. Exact line-count bijection rejects fabricated elisions while accepting literal `...`, and per-finding quarantine keeps valid siblings.

### Alternative F: Prompt-Only Parallel Workspace Lifecycle

* **Pros:** One fewer helper script under `shared/scripts/`.
* **Cons:** Coordinating `N` clones, external `security-guard.mjs` snapshots, forensic diffs, and cross-OS cleanup in prompt prose diverges across OSes and drops diagnostics.
* **Decision:** Rejected. `shared/scripts/jury-workspace.mjs` keeps lifecycle steps deterministic and unit-testable.

### Alternative G: Hardcoded Provider Roles & Single-Family Lock-Out

* **Pros:** Fixed panel layout when every user has the same subscriptions.
* **Cons:** Breaks outside one host/provider setup and locks out single-vendor environments.
* **Decision:** Rejected. Dynamic `delegate-discovery.md` + `normalizeModelFamily` + host-subagent fallback with explicit correlation badges work across setups.

### Alternative H: Dirty-Tree `--head-only`/Serial Fallback, Host Semantic Checks & `"measured"` Tags

* **Pros:** Skips commit/stash before reviewing uncommitted work and allows unanchored runtime figures.
* **Cons:** Risks mutating uncommitted work, reintroduces host merit judgment, and bypasses deterministic citation checking.
* **Decision:** Rejected. Artifact Mode requires a clean committed git tree, verification stays deterministic in `verify-citations.mjs`, and `"measured"` tags are omitted.

### Alternative I: `skills/jury/scripts/` or Extracting `model-family.mjs` Out of `check-auto-merge.mjs`

* **Pros:** Places `/jury` scripts inside `skills/jury/` or separates `MODEL_FAMILY_RULES` into its own module.
* **Cons:** `scripts/validate-repo.mjs` (`FORBIDDEN_PATH_REGEX`) rejects `./scripts/` inside skill directories; extracting `model-family.mjs` modifies `check-auto-merge.mjs` unnecessarily.
* **Decision:** Rejected. Both scripts live in `shared/scripts/`, and `jury-workspace.mjs` imports `normalizeModelFamily` directly from `shared/scripts/check-auto-merge.mjs`.

---

## Risks & Limits

| Risk / Limit | Mitigation / Disclosure |
| --- | --- |
| **Same-UID absolute-path writes:** Ephemeral clones isolate git metadata and working trees, not OS UID permissions; a delegate outside a sandbox could write an absolute path outside its clone. | `git remote remove origin` removes the clone's origin pointer to `<repoRoot>`. Relay sandboxes and `security-guard.mjs` provide detection/containment within their documented limits (`shared/references/relay-readonly.md`). |
| **Gitignored / `.env` visibility skew:** Delegate clones contain committed files only; host-subagent fallback seats run on `<repoRoot>` and see gitignored/`.env` files. | Pre-Dispatch Gate discloses this whenever host-subagent seats are active; delegates do not receive `.env` files. |
| **Mid-run interrupts:** `jury-workspace.mjs` is not running during judge dispatch, so `SIGINT`/`SIGTERM` handlers cover only active `prepare`/`cleanup` calls. | `prepare` prints `<runRoot>` and a copy-pasteable `cleanup` command up front; `cleanup` reports `CLEANUP_INCOMPLETE` with surviving paths if deletion fails. |
| **`N × repo` disk usage:** `git clone --local --no-hardlinks` duplicates tracked objects and working files per seat. | Pre-Dispatch Gate displays `N × repo` disk note; max `5` seats (default `3`). |
| **Requested-vs-resolved model & `v0.5.0` `[⏳ ACK]`:** Delegates may route aliases to different server-resolved models; live CLI flags beyond `v0.5.0` remain unverified. | Post-run `classify-panel` uses `result.json` `model` when reported and prints the requested-vs-resolved caveat in Panel Status. |
| **`INDETERMINATE_MODEL_FAMILY` correlation risk:** Unknown model IDs could share a vendor with another seat. | Unrecognized/`null` models never count as confirmed distinct families and trigger explicit correlation warnings. |
| **Caps (`quote.length <= 1000`, `2 MiB` file cap, `256 KiB` output cap):** Very long lines or huge generated files cannot be cited verbatim. | Closed reason codes (`QUOTE_TOO_LONG`, `FILE_TOO_LARGE`, `MALFORMED_OUTPUT`) surface rejections transparently. |
| **Non-idempotent `verify` (`deleteSnapshot: true`):** Calling `verify` twice on one seat fails after snapshot deletion. | `meta.json` tracks `r1Status` / `r2Status` and rejects duplicate `verify` calls with `ALREADY_VERIFIED`. |

---

## Non-Functional Requirements

* **Security & Privacy:** Config loads run from an empty `mkdtempSync` `--cwd` (`projectPresent === false`). Clones omit `origin` remotes and live under `os.tmpdir()/kinasr-jury-<runId>/` (`0700` on POSIX, `%TEMP%` ACLs on Windows). Peer Round 1 findings passed into Round 2 are wrapped in `<untrusted_peer_findings_<hex8>>` (closing tag escaped). `verify-citations.mjs` enforces `normalizeRepoPath`, segment-walk `lstatSync` symlink rejection below `realRoot`, `realpathSync` + `foldCase` containment, `256 KiB` input cap, `2 MiB` file cap, and NUL-byte rejection. `cleanup` refuses paths outside `os.tmpdir()/kinasr-jury-*` and `cleanupSnapshotDir` validates external `kinasr-security-guard-*` dirs against `os.tmpdir()`. `validate-out-dir` refuses any path inside a git repository.
* **Performance, Cost & Concurrency:** Default `3` seats (`2..5`), `<= 20` findings/judge, `<= 30` Round 2 peer claims, `<= 2` concurrent seats per `(confirmedFamily ?? delegateName)`, `180s` default timeout (`30..1800`), `<= 128 KiB` inline diff cap (else staged `.jury-diff.patch` before `runSnapshot()`), and `fs.rmSync(..., { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })`.
* **Rollout, Compatibility & Rollback:** Zero edits to `security-guard.mjs`, `check-auto-merge.mjs`, `land-loop.md`, or existing skills (`/land`, `go-ahead`, `/debate`). Plugin manifests stay at version **`0.7.0`** during `#44` implementation (no version bump in this PR; `.claude-plugin/marketplace.json` carries no `version` field). Reverting `/jury` removes `skills/jury/`, the two new script/test pairs, and reverts entries in `validate-repo.mjs`, `validate-repo.test.mjs`, `validate.yml`, `README.md`, and the 3 manifests.

---

## Open Questions

None.

---

## Additional Resources

* [Kinasr/skills #44 — `feat(jury): add cross-model review panel with verified citations`](https://github.com/Kinasr/skills/issues/44)
* [Delegate Discovery (`shared/references/delegate-discovery.md`)](../../shared/references/delegate-discovery.md)
* [Read-Only Relay (`shared/references/relay-readonly.md`)](../../shared/references/relay-readonly.md)
* [Security Guard (`shared/scripts/security-guard.mjs`)](../../shared/scripts/security-guard.mjs) & [Spec](security-guard.md)
* [Auto-Merge & Model Family Rules (`shared/scripts/check-auto-merge.mjs`)](../../shared/scripts/check-auto-merge.mjs) & [Land Spec](land.md)
* [Shared Guard Helpers (`shared/scripts/test-guards-lib.mjs`)](../../shared/scripts/test-guards-lib.mjs)
* [Repository Validator (`scripts/validate-repo.mjs`)](../../scripts/validate-repo.mjs) & [CI Workflow](../../.github/workflows/validate.yml)

---

## Future Improvements

* **Standalone non-git file staging (v1.1):** Deterministic `sourcePath -> stagedRelPath` mapping (handling cross-directory collisions and Windows drives), unified file-byte caps, `sourceMutated` blast-radius policy, and symlink/deletion handling.
* **UI screenshots and multimodal review (v1.1):** Empirically verify image-attachment flags and sandbox access across installed delegates, stage images outside git clones, disclose non-vision seats, and render visual findings in a separate `Visual Findings` section.
* **Deleted-line base-ref citations (v1.1):** Evaluate opt-in base-ref verification only if real-world reviews show `HEAD`-anchor framing is insufficient.
* **Empirical `[⏳ ACK]` verification:** Exercise live auth probes, resolved model-ID extraction, and `--read-only` tripwires across future delegate CLI releases beyond `v0.5.0`.
* **Optional verified-measurement runner:** Execute deterministic benchmark scripts outside judge sandboxes and let judges cite saved output files via standard `file:line` checks.

---

## Detailed Implementation Plan

Ordered into **4 green incremental phases** (14 files total; `proposal-mode.md` is folded into `skills/jury/SKILL.md` and `skills/jury/references/judge-schema.md`). Every phase leaves `node scripts/validate-repo.mjs` and `node --test` passing. Reminder: `PLANNER_TERMS` scans `.mjs` and `.test.mjs` files under `shared/**` and `skills/**` as well as Markdown.

### Phase 1: Citation Verifier & Clustering

#### 1. `shared/scripts/verify-citations.mjs` (Create)
* **Scope:** Node.js 20+ ES module CLI/library, zero external (npm) dependencies.
* **Implementation:**
  * Import `EXIT_CODES`, `GuardError`, `SCHEMA_VERSION`, `MAX_TEXT_BLOB_BYTES`, `buildJsonEnvelope`, `emitResult`, `emitErrorResult`, `normalizeRepoPath`, `stripTrailingLineEnd`, `parseArgs`, `isMainModule`, `sanitizeSingleLine` from `./test-guards-lib.mjs`.
  * Export `extractJsonEnvelope(inputPath, maxInputBytes = 262144)`: `statSync` + UTF-8 `Buffer.byteLength` cap, raw JSON or single top-level ```` ```json ... ``` ```` fence, throwing `GuardError('MALFORMED_OUTPUT', ..., EXIT_CODES.FAIL)`.
  * Export `verifyCitation(citation, rootDir)`: enforce empty/non-string/`./`/`//`/trailing-`/` rejection, `normalizeRepoPath` -> `PATH_OUTSIDE_ROOT`, segment `lstatSync` strictly below `realRoot` (`SYMLINK_REJECTED`, `ENOTDIR` -> `FILE_NOT_FOUND`), `foldCase` containment, `FILE_TOO_LARGE` (`MAX_TEXT_BLOB_BYTES`), `BINARY_OR_UNREADABLE`, BOM + `\r\n`/lone-`\r` normalization in both file and quote, `stripTrailingLineEnd`, `LINE_OUT_OF_BOUNDS`, `SPAN_TOO_LONG`, `QUOTE_TOO_LONG`, `L<n> | ` rejection, interior blank lines allowed, literal `...args` allowed, `QUOTE_MISMATCH`.
  * Export `verifyRound1Output`, `verifyRound2Output` (with `--claims`, `AGREE` no citation, `DOWNGRADE` lower `proposedSeverity` + verified citation, `FALSE_POSITIVE` verified citation, `MISSING_CITATION`, `UNVERIFIED_REBUTTAL`), and `clusterFindings` (~25-line transitive interval overlap, `N = 2..5` tier labels, deterministic sort, `accountedFor === totalVerified`).
  * Export `runCli(argv)` handling `--help` before `allowPositionals`, `--mode round1|round2|cluster`, `--root`, `--input`, `--claims`, `--max-findings`, `--json`; pass untruncated arrays via `buildJsonEnvelope`'s `extra`; exits `0`, `1`, `4` only.

#### 2. `shared/scripts/verify-citations.test.mjs` (Create)
* **Scope:** Cross-OS `node --test` suite.
* **Coverage:** Raw JSON vs. single fence vs. multiple fences vs. `> 256 KiB` (UTF-8 multi-byte boundary) vs. `schema !== 1` vs. empty `findings: []`; cap-then-schema evaluation order; `> 50` untruncated output via `extra`; 1–3 line bijection, literal `...args`, fabricated `...`, interior blank line, lone `\r`, BOM, EOF newline, `L<n> | ` rejection, `SPAN_TOO_LONG`, `QUOTE_TOO_LONG`; `a/./b`, `a//b`, trailing `/`, `..`, absolute/drive paths, NUL, symlink escape (skip `EPERM` on Windows), `ENOTDIR`, binary, `FILE_TOO_LARGE`; Round 2 `AGREE` (no citation / ignored optional citation), `DOWNGRADE` (valid lower severity, invalid equal/higher severity), `FALSE_POSITIVE`, `MISSING_CITATION`, `UNVERIFIED_REBUTTAL`, unknown `claimId`; `--mode cluster` transitive overlap, `N = 2..5` tiers, sort tie-breakers, `accountedFor === totalVerified`; exit `4` errors and never exit `2`.

### Phase 2: Workspace Lifecycle & Isolation Helper

#### 3. `shared/scripts/jury-workspace.mjs` (Create)
* **Scope:** Node.js 20+ ES module CLI/library, zero external (npm) dependencies.
* **Implementation:**
  * Import `runSnapshot`, `runVerify`, `EXIT_CODES as SECURITY_EXIT_CODES` from `./security-guard.mjs`; `normalizeModelFamily` from `./check-auto-merge.mjs`; `EXIT_CODES`, `GuardError`, `SCHEMA_VERSION`, `GIT_DIFF_SUFFIX`, `truncateLogTail`, `sanitizeLogLines`, `buildJsonEnvelope`, `emitResult`, `emitErrorResult`, `normalizeRepoPath`, `parseArgs`, `isMainModule`, `sanitizeSingleLine`, `runGit`, `resolveRepoContext`, `resolveBaseHead`, `listChangedFiles`, `getFileModesAtRef` from `./test-guards-lib.mjs`.
  * Implement enhanced `cleanupSnapshotDir(snapshotPath)` (`basename === 'snapshot.json'`, parent prefix `kinasr-security-guard-`, `lstatSync` non-symlink, `foldCase(realpathSync(parentOfParent)) === foldCase(realpathSync(os.tmpdir()))`).
  * Export `buildNumberedDiff(repoRoot, effectiveBase, headSha)` (passing `effectiveBase`, `--end-of-options`, `GIT_DIFF_SUFFIX`, `listChangedFiles` + `getFileModesAtRef` for `160000`, `\ No newline at end of file`, binary/mode-only/deleted hunks, empty diff).
  * Export `prepareRun`, `prepareRound2Run`, `verifySeat` (`await runVerify`, `NOT_A_GIT_REPO`/`BARE_REPO_UNSUPPORTED` -> `DISQUALIFIED_WRITE` exit `1`, `ALREADY_VERIFIED` check, `finally` `cleanupSnapshotDir`, forensic `GIT_DIFF_SUFFIX` + disabled `filter.*` + `<= 4 KiB` via `truncateLogTail`/`sanitizeLogLines`), `cleanupRun` (`fs.rmSync(..., { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })`, `CLEANUP_INCOMPLETE` exit `1`, scoped `SIGINT`/`SIGTERM` handlers), `validateOutDir` (nearest-ancestor `realpathSync`, symlinks strictly below ancestor, unconditional `git -C <ancestorReal> rev-parse --show-toplevel`, `foldCase` segment boundary, missing-or-empty dir, reject regular files), `classifyPanel` (`--model ""` -> `null`), and `runCli(argv)` (`--help` first, exits `0`/`1`/`4`). Guard `chmodSync(..., 0o700)` with `process.platform !== 'win32'`. Run `checkout --detach <headSha>` (no `--`) and `remote remove origin` after clone.

#### 4. `shared/scripts/jury-workspace.test.mjs` (Create)
* **Scope:** Cross-OS `node --test` suite.
* **Coverage:** `git` prepare -> verify `CLEAN` -> mutate Seat 2 -> `DISQUALIFIED_WRITE` (exit `1`, forensic diff `<= 4 KiB`, Seat 1 `CLEAN`, external snapshot cleaned, `<repoRoot>` untouched); corrupted seat `.git` -> `GuardError` caught as `DISQUALIFIED_WRITE`; duplicate `verify` -> `ALREADY_VERIFIED`; dirty tree (`DIRTY_WORKTREE`), unborn `HEAD`, detached `HEAD`, linked worktree source, shallow clone source (using `file://` URL fixture so `--depth 1` works + `--no-local`), missing shallow `--base`, `remote remove origin` verified, `buildNumberedDiff` (`L<n>`, `[DEL]`, `160000`, `\ No newline`, binary, empty diff); `prepare-round2` clone reuse and non-`CLEAN` rejection; `proposal` empty-dir pass and stray-file fail; `cleanup` path guard + external snapshot cleanup + `CLEANUP_INCOMPLETE` handling; `validate-out-dir` (in-repo, ancestor symlink like `/var`, leaf symlink, regular file, non-empty dir); `classify-panel` (`--model ""` -> `null`, all 4 badges); exit `4` errors and never exit `2`.

### Phase 3: Skill Entrypoint & References

*(No bare `references/` or `scripts/`, no `/shared/`, no `shared/scripts/*.test.mjs`, zero `PLANNER_TERMS`.)*

#### 5. `skills/jury/SKILL.md` (Create)
* **Scope:** `<= 120` logical lines; YAML frontmatter: `name: jury`, `description`, `license: MIT`, `disable-model-invocation: true`.
* **Contents:** CLI inputs/flags (`--diff [base]` default resolution, repeatable `--judges`, `--timeout 30..1800`, `--out` printing full report inline too); `<pluginRoot>` resolution note (two directories above `SKILL.md`, joined with `shared` segments without leading slash); **8-file preflight** checking `../../shared/references/delegate-discovery.md`, `../../shared/references/relay-readonly.md`, `../../shared/scripts/security-guard.mjs`, `../../shared/scripts/test-guards-lib.mjs`, `../../shared/scripts/check-auto-merge.mjs`, `../../shared/scripts/check-test-removal.mjs`, `../../shared/scripts/verify-citations.mjs`, and `../../shared/scripts/jury-workspace.mjs`; bare `/jury` dirty-repo disambiguation; seat discovery (`delegate-discovery.md`, `classify-panel`, host-subagent fill-in rules); Single Combined Pre-Dispatch Gate (incl. `text/code-only — no UI screenshots` and `N × repo` disk note); Proposal Mode procedure + report template (folded in from removed `proposal-mode.md`); links to `./references/artifact-mode.md` and `./references/judge-schema.md`.

#### 6. `skills/jury/references/artifact-mode.md` (Create)
* **Scope:** Skill-local Artifact Mode procedure using `shared/...` pointers (no `../../`).
* **Contents:** `jury-workspace.mjs prepare` / `prepare-round2` / `verify` / `cleanup` / `validate-out-dir` / `classify-panel` invocations; `relay.mjs` dispatch contract linking `shared/references/relay-readonly.md` Rows 1–4 (`diff-numbered.patch` `<= 128 KiB` inline else `.jury-diff.patch` before `runSnapshot()`, `raw.txt` extraction per runner, host process-group `--timeout`, all Row 1 triggers mapped to `DISQUALIFIED_WRITE`); separate non-overlapping serial host-subagent `<repoRoot>` phase (exit `2` halts panel); `verify-citations.mjs --mode round1|round2|cluster` invocations; `SURVIVED_ZERO_VERIFIED` vs. `CLEAN`; Round 2 reuse/peer-only/nonce-tag/`ROUND_2_FAILED` fallback; `--out <dir>` export + full inline report templates (Executive Summary table, Clustered Findings, Unverified/Quarantined 1-liners, Panel Status table).

#### 7. `skills/jury/references/judge-schema.md` (Create)
* **Scope:** Skill-local judge prompt and JSON schema templates using `shared/...` pointers (no `../../`).
* **Contents:** Round 1 Artifact Mode prompt (`P0`–`P3`, `category` enum, `HEAD` anchoring, `1–3` line verbatim quotes, no `L<n> | `, `<= 20` findings, `schema: 1` JSON); Round 2 `--cross-examine` prompt (`<untrusted_peer_findings_<hex8>>` closing tag escaped, real `J<seat>-R1-<N>` IDs, `AGREE` / `DOWNGRADE` + `proposedSeverity` / `FALSE_POSITIVE`, `schema: 1` JSON); Proposal Mode "Strongest Case Against" prompt (zero numeric scores, no verdict).

### Phase 4: Repo Validation, CI, Docs & Manifests

#### 8. `scripts/validate-repo.mjs` (Modify)
* Update `REQUIRED_SKILLS` (line 6) to `['go-ahead', 'land', 'debate', 'jury']`.

#### 9. `scripts/validate-repo.test.mjs` (Modify)
* Add a live positive test (mirroring `skills/debate` at lines `125–131`) confirming `validateSkillDir` passes on `skills/jury` and `--warn-skill-lines 120` emits zero stderr warnings.
* Add a negative test confirming missing `skills/jury` throws `Missing required skill directory: skills/jury` (include `go-ahead`, `land`, and `debate` in the fixture so `jury` is the missing skill).

#### 10. `.github/workflows/validate.yml` (Modify)
* Append `shared/scripts/verify-citations.test.mjs` and `shared/scripts/jury-workspace.test.mjs` to line 23 (`node --test`).

#### 11. `README.md` (Modify)
* Update `/jury` row (line 23) from Planned to Shipped linking `skills/jury/SKILL.md`, `shared/scripts/verify-citations.mjs`, `shared/scripts/jury-workspace.mjs`, and `docs/designs/jury.md`.
* Add `/kinasr-skills:jury` to line 79 (Antigravity CLI list).
* Add `install-hook` re-run caveat under `### Manual Upgrades` (lines `102–104`).
* Add `## /jury` section (modes, flags, caps, chooser vs. `/debate` and `/land`, whole-plugin upgrade note).
* Append both new test files to line 268 (`## Local Validation`).

#### 12. `plugin.json` (Modify)
* Add `/jury` entry to `suggestedPrompts`. Keep `version` at `"0.7.0"` and omit `$schema`.

#### 13. `.claude-plugin/plugin.json` (Modify)
* Add `"jury"` to `keywords`. Keep `version` at `"0.7.0"` and fields aligned with `plugin.json`.

#### 14. `.claude-plugin/marketplace.json` (Modify)
* Verify `name`, `owner.name`, `plugins[0].name`, `plugins[0].source: "./"`, and `plugins[0].description` remain aligned with `plugin.json` (no `version` field in this file).

### Verification Plan

* **Repository validation:**
  ```sh
  node scripts/validate-repo.mjs --warn-skill-lines 120
  ```
  Must exit `0` with empty stderr (`--warn-skill-lines 120` is optional locally and not passed in `.github/workflows/validate.yml:21`).
* **Cross-OS unit test suite (9 files):**
  ```sh
  node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs shared/scripts/check-test-removal.test.mjs shared/scripts/check-source-without-tests.test.mjs shared/scripts/check-bug-repro.test.mjs shared/scripts/gate-hook.test.mjs shared/scripts/check-auto-merge.test.mjs shared/scripts/verify-citations.test.mjs shared/scripts/jury-workspace.test.mjs
  ```
* **Manual harness smoke checks before release (5 checks):**
  1. `/jury --diff main` on a clean branch: standalone clones created, `<= 2` concurrency per key, verified citations, zero `<repoRoot>` changes, `CLEANED` teardown (including external snapshots).
  2. `/jury --diff main --cross-examine`: clones reused via `prepare-round2`, real `J<seat>-R1-<N>` peer-only claims in nonce tag, unverified dismissal tagged `UNVERIFIED_REBUTTAL`, auto-skip when `0` contested clusters exist.
  3. Host-subagent fallback (`< 2` delegates configured): non-overlapping serial phase on `<repoRoot>`, `.env`/gitignored warning shown, `Same-family: correlated` badge displayed, `guardExitCode === 2` halts panel.
  4. Dirty-repo bare `/jury` prompt fires before `DIRTY_WORKTREE`; `--proposal` completes in empty temp dirs without touching git state.
  5. Simulated clone write triggers `DISQUALIFIED_WRITE` (forensic diff `<= 4 KiB`), clean survivors emit report, and `--out /tmp/jury-export` writes `report.md` + `r1/<seatId>/` while printing the full report inline.

---

*Drafted with EGM*

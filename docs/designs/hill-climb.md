# hill-climb: Guardrailed Quantitative Optimization Loop (Kinasr/skills #45)

* **Author:** kinasr
* **Status:** Implemented
* **Date:** 2026-12-20

--------------------------------------------------------------------------------

## `#84` Addendum

`Kinasr/skills#84` lets the user choose who makes the edits. This `#45` record stays historical, with these items updated by `#84`:

* **Editor choice (§3):** The Pre-Loop Approval Gate asks on every run, before `init`, whether the host agent or exactly one delegate edits for the whole run. Lanes are shortcuts only, and no lane, written preference, or installed CLI is preselected. The run halts if the host cannot ask or the chosen CLI is unavailable.
* **Allowed delegates:** The four in [relay-write.md](../../shared/references/relay-write.md), with a model whose family is known or can be inferred. The gate shows the maximum number of sessions, which is `--max-loops`.
* **Delegate loops:** Each loop is a fresh session inside the isolated worktree. Its brief never contains the log directory or the snapshot path, and its summary becomes the loop's hypothesis as untrusted text.
* **Differences from the write-mode relay contract:** `eval-loop`'s own snapshot and `HEAD` checks are the security check, and a completed session with no edits is a non-winning `NO_OP` loop instead of a halt.
* **Failed sessions:** Partial edits are never evaluated and the host does not take over. The orchestrator verifies the loop's snapshot, then runs `finish --abort`, which keeps earlier accepted loops.
* **`eval-loop --author-model <id>` (§2, §6 Stage 7):** Optional and repeatable. Accepted commits get one `Author-Model:` trailer per distinct value, and the JSON output adds `authorModels`. Values must be single-line model IDs without spaces, or `eval-loop` exits `4` with `INVALID_ARGS` and the loop stays active. After committing, the script reads the trailers back with landing's separator setting; if a hook changed them, the candidate is rejected as `COMMIT_HOOK_MUTATED` and reverted. Without the flag, commits and output are unchanged.
* **Why trailers matter:** Without them, landing credits untrailered commits to the host's family and could pick a reviewer from the family that wrote the code.
* **Unchanged:** Benchmark, guardrail, freeze, revert, and statistics rules are the same for every editor.

## Overview

`/hill-climb` (`skills/hill-climb/SKILL.md`, `<= 120` lines, `disable-model-invocation: true` [explicit manual invocation only], `license: MIT`) adds a tracker-optional, planner-agnostic skill (assuming no specific planning chain per `AGENTS.md` and `PLANNER_TERMS`) for "known goal, unknown path" optimization against an objective numeric metric (code, query, test, or CI latency; bundle size; memory footprint; or evaluation score). In v1 it ships **Quantitative Mode only** and defers **UI Mode** to v1.1 because cross-CLI image-attachment transport is not yet verified for the repo's `*-delegate` skills (sibling CLI relay wrappers for cross-model delegation).

Each run executes sequentially inside a temporary linked `git worktree` outside `<repoRoot>` on branch `hill-climb/<slug>` cut from `baseSha`. State (`state.json`) and `experiment-log.md` persist outside `<repoRoot>` and `.git/` under the user cache directory (or `--log-dir`). A zero-dependency Node 20+ CLI, `shared/scripts/hill-climb-gate.mjs` (importing shared utilities from `shared/scripts/test-guards-lib.mjs` and `SECRET_RULES` from `shared/scripts/security-guard.mjs`), exposes five subcommands (`init`, `begin-loop`, `eval-loop`, `finish`, `status`) handling command storage, metric parsing, MAD noise-threshold acceptance math, exact-path file freezing, ephemeral `check-test-removal.mjs` checks, `security-guard.mjs` wrapping, selective ignored-artifact reverts, worktree teardown, and conditional receipts. Winning commits remain on `hill-climb/<slug>` for human review and `/land`; the skill never auto-merges.

> **Issue `#45` scope delta:** [#45](https://github.com/Kinasr/skills/issues/45) originally listed UI Mode from day one, `<git-common-dir>/hill-climb/<slug>/experiment-log.md`, stop names `MAX_LOOPS_REACHED`/`PATIENCE_PLATEAU`, and `median / p95`. Before closing `#45`, split UI Mode into a follow-up issue and amend `#45`'s acceptance criteria to match this specification (user cache log path, `MAX_LOOPS`/`PATIENCE_EXHAUSTED`, and `median` + `1.4826 * MAD` without `p95`).

## The Problem

Existing `Kinasr/skills` tools cover known-plan delivery ([go-ahead.md](go-ahead.md), [#56](https://github.com/Kinasr/skills/issues/56)), PR landing and review-fix loops ([land.md](land.md), [#55](https://github.com/Kinasr/skills/issues/55)), and open-question triage (`debate`, [#57](https://github.com/Kinasr/skills/issues/57)). None supports iterative hypothesis-driven search where the implementation path is unknown up front.

Four failure modes occur in unguarded AI-agent optimization loops:

1. **Metric gaming and weakened guardrails:** Agents edit benchmark scripts, fixtures, or test files, altering measured timings or suppressing failures instead of changing target code.
2. **Noise chasing:** Agents accept improvements smaller than run-to-run measurement dispersion (`σ`), committing non-improvements. Greedy selection across loops also introduces repeated-selection bias (winner's curse).
3. **Repeated failed ideas:** Without a persistent log surviving rollbacks, agents lose track of already-rejected hypotheses and retry them.
4. **Leftover branch changes and stale artifacts:** Failed attempts and leftover gitignored build outputs (`dist/`, `target/`, `.next/`) remain in the checkout or skew later benchmark runs.

## Goals

* Ship a planner-agnostic `skills/hill-climb/SKILL.md` (`<= 120` lines) covering Quantitative Mode only, with a whole-plugin preflight check (verifying sibling `shared/scripts/` files exist and are readable alongside `skills/hill-climb/`) for `hill-climb-gate.mjs`, `security-guard.mjs`, `check-test-removal.mjs`, and `test-guards-lib.mjs`.
* Ship `shared/scripts/hill-climb-gate.mjs` and `shared/scripts/hill-climb-gate.test.mjs` as zero-dependency Node 20+ files with five subcommands (`init`, `begin-loop`, `eval-loop`, `finish`, `status`), importing helpers from `test-guards-lib.mjs` and `SECRET_RULES` from `security-guard.mjs` (`tier === 'prefix'` cloning plus PEM block truncation) while leaving `security-guard.mjs`, `gate-hook.mjs` (local gate runner), and `check-bug-repro.mjs` (bug reproduction checker) unchanged.
* Isolate runs inside a temporary linked `git worktree` outside `<repoRoot>` on `hill-climb/<slug>`, failing closed on dirty trees, unborn or detached `HEAD`, bare/non-git repos, Git `< 2.31`, invalid refs, ancestor/descendant/local/remote/case branch collisions, and existing `state.json`.
* Support optional `--setup-cmd` once before Loop 0, record newly created ignored paths via `git status --ignored=matching --porcelain=v1 -z`, and revert rejected candidates via `git reset --hard <bestSha>` plus anchored, escaped `git clean -ffdx -e /<escaped-path>` followed by post-revert verification (`HEAD === bestSha`, branch symref, clean status, unchanged `--freeze` manifest).
* Persist `state.json` (`schemaVersion: 1`) and `experiment-log.md` outside `<repoRoot>` and `.git/` (`$XDG_CACHE_HOME` / `~/.cache` on POSIX, `%LOCALAPPDATA%` on Windows, or `--log-dir`) with `0700`/`0600` permissions, `tier === 'prefix'` + PEM redaction, bounded tails, and a short-lived `O_EXCL` per-command `.lock` mutex.
* Capture `security-guard.mjs snapshot --mode write --json` before `--setup-cmd` and before each loop, verify `--mode write` (forwarding user-confirmed `--declared <path>`), delete the parent `kinasr-security-guard-*` dir in `finally`, and halt immediately (0 retries, exit `4`) on any non-zero exit (`1`, `2`, `4`).
* Freeze exact repo-relative file or directory paths via `--freeze` over non-ignored entries (`git ls-files --cached --others --exclude-standard -z -- <roots>` with `lstatSync` symlink/special-file checks and `executable: null` on `win32`).
* Assert `HEAD === bestSha` and `git symbolic-ref -q HEAD === refs/heads/hill-climb/<slug>` in `begin-loop`, `eval-loop` entry, and before Stage 7 commit; check candidate edits via ephemeral `git commit-tree -p <bestSha>` + `check-test-removal.mjs` (`PR_BODY` stripped, empty absolute `--pr-body-file`, rejecting `justified === true`); and check pre-commit tree equality (`tree === candTreeSha`) before committing winners directly without `--no-verify`.
* Accept wins using `median` and pure `1.4826 * MAD` (`0` when `MAD === 0` or `--runs 1`), `σ = Math.max(bestSigma, candSigma)`, `effectiveThreshold = Math.max(k * σ, minDelta)` (strict `>` `0` when `0`), defaults `--max-loops 10`, `--patience 3`, `--cmd-timeout-ms 120000`, `--k 2`, `--warmup 1`, `--runs 5`, and a bounded redacted `recentAttempts` digest in `begin-loop`.
* Provide single-owner idempotent teardown via `finish` (Windows retry fallback to `CLEANUP_INCOMPLETE`), returning exit `0` on cleanly completed runs (`>= 1` win keeps branch for review/`/land`; `0` wins deletes branch and links `experiment-log.md`), and register `hill-climb` in `scripts/validate-repo.mjs` (`REQUIRED_SKILLS`), `scripts/validate-repo.test.mjs`, `.github/workflows/validate.yml`, and `README.md`, keeping the 8 shared fields between `plugin.json` and `.claude-plugin/plugin.json` and the 5 mirrored fields in `.claude-plugin/marketplace.json` synchronized (`scripts/validate-repo.mjs:156-203`).

## Non-Goals

* UI Mode (screenshot capture, 3-direction human pick, cross-model blind A/B vision review) — deferred to v1.1.
* Paired confirmation (`--no-confirm`, A-then-B / ABBA re-measurement) — deferred to v1.1 (see `## Future Improvements`).
* Parallel optimization loops, auto-merging, or automatically invoking `/land`.
* OS-level containment against a same-UID host agent with shell access to the cache directory or `gitCommonDir`.
* Custom Node 20 glob matching for `--freeze` or `--freeze-exclude` bypass flags.
* Custom multi-language skip-marker parsing (`.skip`, `xit`, `@pytest.mark.skip`, `t.Skip()`, `#[ignore]`) in v1 *(subsequently added to `check-test-removal.mjs` in `#88`)*.
* Automatic freezing of all compiler, bundler, or framework config files.
* Optional screening futility stopping, `--resume` checkpoints, or cross-ecosystem dependency-error parsing.
* Modifying `security-guard.mjs`, `gate-hook.mjs`, `check-bug-repro.mjs`, `check-test-removal.mjs`, `test-guards-lib.mjs`, `go-ahead`, `land`, or `debate`.

## Critical User Journeys (CUJs)

### CUJ 1: Winning Quantitative Optimization and `/land` Handoff

* **Given:** A clean git repo (Git `>= 2.31`, Node 20+) with no colliding `hill-climb/<slug>` branch, worktree, or `state.json`. The user invokes `/hill-climb` with `--direction min`, `--bench-cmd`, `--guardrail-cmd`, optional `--setup-cmd`/`--parity-cmd`, explicit `--freeze` paths, and optional repeatable `--declared <path>` (e.g., for `.github/workflows/`).
* **When:** The user approves the Pre-Loop Approval Gate, and the agent runs `init`, loops `begin-loop` -> edit inside `<worktreePath>` -> `eval-loop --hypothesis`, and calls `finish` when `STOPPED`.
* **Then:** Only candidates passing all 7 stages and clearing `effectiveThreshold` commit onto `hill-climb/<slug>`. `finish` removes the worktree, returns exit `0`, lists any `--declared` paths (noting `--declared` disqualifies `--auto-merge` in `/land`), and prints `git checkout hill-climb/<slug>` -> review -> `/land`.

### CUJ 2: Deterministic Metric Run with Zero Winning Loops

* **Given:** A deterministic metric (e.g., bundle size) run with `--runs 1 --warmup 0 --direction min` and optional `--min-delta`.
* **When:** Loop 0 establishes `σ = 0` and no candidate beats `effectiveThreshold` (or `> 0` when `--min-delta` is `0`) before `--patience` or `--max-loops` ends the run.
* **Then:** Each candidate reverts selectively with `git clean -ffdx -e`, `finish` removes the worktree, deletes `hill-climb/<slug>`, exits `0` (`acceptedLoops: 0`), and links `experiment-log.md` without suggesting branch checkout.

### CUJ 3: Candidate Rejection, Selective Revert, and Patience Exhaustion

* **Given:** A running session where candidates hit `NOISE`, `REGRESSION`, `GUARDRAIL_FAILED`, `PARITY_FAILED`, `REJECTED_TAMPER`, or `METRIC_PARSE_ERROR`.
* **When:** `eval-loop` executes in fail-fast order (`security-guard.mjs` -> `--freeze` -> ephemeral `commit-tree` + `check-test-removal.mjs` -> `--guardrail-cmd` -> `--parity-cmd` -> `--bench-cmd`).
* **Then:** The first failing stage stops the loop before running benchmarks, logs the redacted outcome and bounded tail in `experiment-log.md`, runs selective `git clean -ffdx -e` (keeping setup-created ignored paths while removing candidate-created build artifacts), verifies revert state, increments `noImproveCount`, and exits `1`.

### CUJ 4: Immediate Halt on Security Guard, Drift, or Incomplete Teardown

* **Given:** A run where `security-guard.mjs` exits `1` (`BLOCKED`), `2` (`GIT_INTEGRITY_DRIFT`), or `4` (`ERROR`), `HEAD`/symref or post-revert checks fail (`REVERT_FAILED`), Loop 0 fails, or a locked Windows file blocks worktree removal after retries.
* **When:** `init` / `eval-loop` returns `HALTED` (exit `4`) and the host invokes `finish` (or `SIGINT`/`SIGTERM` triggers in-process `finish`).
* **Then:** Active snapshot parent directories are deleted in `finally`, Loop 0 failures without `--setup-cmd` include the `--setup-cmd` hint, and `CLEANUP_INCOMPLETE` skips `git branch -D` while printing exact paths and OS-appropriate manual cleanup commands.

## Technical Plan (Architecture)

### 1. Component Boundaries & Data Flow

* **`skills/hill-climb/SKILL.md` (`<= 120` lines):** Runs whole-plugin regular+readable preflight for the four sibling scripts, presents the Pre-Loop Approval Gate, proposes one hypothesis per loop using `begin-loop`'s `recentAttempts` digest, edits strictly inside `<worktreePath>`, invokes `hill-climb-gate.mjs` subcommands, and renders the receipt. In single-agent runs the host passes `--log-dir` on each command and treats `state.json` as read-avoided by instruction; if edits are delegated to a subagent prompt, `<logDir>` and `snapshotPath` are omitted from that prompt.
* **`shared/scripts/hill-climb-gate.mjs` (zero-dependency Node 20+ CLI):** Imports helpers from `shared/scripts/test-guards-lib.mjs` (`EXIT_CODES`, `GuardError`, `cmpStr`, `stripTrailingLineEnd`, `normalizeRepoPath`, `isMainModule`, `truncateLogTail`, `sanitizeSingleLine`, `sanitizeLogLines`, `parseArgs`, `buildJsonEnvelope`, `emitResult`, `emitErrorResult`, `runGit`, `checkGitVersion`, `resolveRepoContext`) and `SECRET_RULES` from `shared/scripts/security-guard.mjs` (cloning `tier === 'prefix'` rules only plus PEM truncation). Invokes `security-guard.mjs` and `check-test-removal.mjs` via `process.execPath` subprocesses resolved relative to `import.meta.url`.
* **Worktree & Cache Directory:** Linked worktree on `hill-climb/<slug>` inside a `0700` `mkdtempSync` directory (`hc-wt-` prefix) under `fs.realpathSync(os.tmpdir())` (or `--worktree-dir` for Windows `MAX_PATH` avoidance). Persistent cache directory at `$XDG_CACHE_HOME/kinasr-hill-climb/<repoHash>-<slug>/` (fallback `~/.cache/...`) on POSIX or `%LOCALAPPDATA%\kinasr-hill-climb\<repoHash>-<slug>\` on Windows (or `--log-dir`), mode `0700` dir / `0600` files, containing `state.json`, `experiment-log.md`, and transient per-command `.lock`.

```text
Main Checkout (<repoRoot>, untouched)
   |  Approval Gate + init (preflight, worktree, optional --setup-cmd, Loop 0)
   v
+----------------------------------------+    +------------------------------------+
| Host Agent (skills/hill-climb)         |    | Out-of-Repo Cache (<logDir>, 0700) |
| - Hypothesis per loop (recentAttempts) |    | - state.json (schemaVersion: 1)    |
| - Edits files inside <worktreePath>    |    | - experiment-log.md (with tails)   |
+--------------------+-------------------+    | - .lock (per-command O_EXCL mutex) |
                     | init/begin/eval/finish +-----------------^------------------+
                     v                                          | atomic wx+rename
+---------------------------------------------------------------+------------------+
| shared/scripts/hill-climb-gate.mjs (test-guards-lib.mjs + prefix SECRET_RULES)   |
| - Subprocesses: security-guard.mjs (write [--declared]), check-test-removal.mjs  |
| - Shell cmds (shell: true, timeout + in-process kill): setup/guard/parity/bench  |
| - Git: direct winning commit (no --no-verify) OR selective git clean -ffdx -e    |
+--------------------+-------------------------------------------------------------+
                     v
       Temporary Linked Worktree (<worktreePath>, hill-climb/<slug> from baseSha)
```

### 2. CLI Surface, Subcommands, Export Contracts & Exit Codes

#### `init` Flags

Raw `argv` is pre-validated before calling `parseArgs` (`test-guards-lib.mjs:330-345`): strip `argv[0]`, normalize `--flag=value`, reject duplicate single-value or boolean flags, reject unknown flags, and enforce per-subcommand allowlists. Configuration flags are accepted at `init` only and locked in `state.json`.

| Flag | Required | Default | Rules |
| --- | --- | --- | --- |
| `--direction min\|max` | Yes | — | Optimization direction. |
| `--bench-cmd <cmd>` | Yes | — | `shell: true`; must exit `0` and emit `METRIC=<number>` on `stdout`. |
| `--guardrail-cmd <cmd>` | Yes | — | Correctness check run before `--bench-cmd`. |
| `--slug <name>` | No | derived | Derived from `--bench-cmd` first script basename (fallback `run-<YYYYMMDD-HHMMSS>`); lowercased `[a-z0-9-]`, collapsed/trimmed hyphens, max 48 chars, rejects empty or Windows reserved names `^(?:CON\|PRN\|AUX\|NUL\|COM[1-9]\|LPT[1-9])(?:\..*)?$` (case-insensitive), validated via `git check-ref-format --branch`. |
| `--setup-cmd <cmd>` | No | `null` | Runs once before Loop 0. |
| `--parity-cmd <cmd>` | No | `null` | Optional behavioral equivalence check run after `--guardrail-cmd`. |
| `--freeze <path>` | No | `[]` | Repeatable exact repo-relative file or dir; validated via local exact-path validator (`security-guard.mjs:334-358`: no `\0`, empty, leading `/`, `:`, `[*?[\]{}]`, `..`, trailing `/`, `//`, `/./`), plus existing, non-symlink, and non-ignored check at `init`. |
| `--declared <path>` | No | `[]` | Repeatable exact path validated with the same exact-path rules at `init` and forwarded to `security-guard.mjs verify --mode write` (needed for `.github/workflows/` CI edits). |
| `--target <number>` | No | `null` | Finite target (`<=` for `min`, `>=` for `max`). |
| `--min-delta <number>` | No | `0` | Finite `>= 0` minimum improvement floor. |
| `--k <number>` | No | `2` | Finite `>= 0` dispersion multiplier. |
| `--warmup <int>` | No | `1` | Integer `>= 0` discarded warmup runs. |
| `--runs <int>` | No | `5` | Integer `>= 1` measured runs per batch. |
| `--max-loops <int>` | No | `10` | Integer `>= 1` maximum candidate loops. |
| `--patience <int>` | No | `3` | Integer `>= 1` consecutive non-winning loops before `PATIENCE_EXHAUSTED`. |
| `--cmd-timeout-ms <int>` | No | `120000` | Integer `>= 1000` per-command timeout. |
| `--log-dir <path>` | No | cache dir | Strictly outside `<repoRoot>`, `<gitCommonDir>`, and `<worktreePath>` (and must not contain them). |
| `--worktree-dir <path>` | No | temp dir | Optional parent dir (for Windows `MAX_PATH`) outside `<repoRoot>`, `<gitCommonDir>`, and `<logDir>` (and must not contain them). |

Global flags on all subcommands: `--help`/`-h` and `--json` (JSON output is the default via `buildJsonEnvelope`, `README.md:181`). Non-`init` subcommands require `--log-dir <path>`.

#### Subcommands on `shared/scripts/hill-climb-gate.mjs`

| Subcommand | Extra Flags | JSON `extra` Payload Fields |
| --- | --- | --- |
| `init` | All `init` flags | `logDir`, `worktreePath`, `branch`, `baseSha`, `baseline`, `setupIgnoredPaths`, `freezeCount`, `warnings[]`, `status`, `stopReason`, `haltCode` |
| `begin-loop` | — | `loop`, `bestMedian`, `bestSigma`, `noImproveCount`, `remainingLoops`, `recentAttempts[]` (up to last 10 entries, `<= 4 KiB`, redacted `{ loop, hypothesis, verdict, reasonCode, delta }`) |
| `eval-loop` | `--hypothesis "<text>"` (required, non-empty) | `loop`, `verdict`, `reasonCode`, `bestSha`, `bestMedian`, `candMedian`, `sigma`, `effectiveThreshold`, `delta`, `metricMatchCount`, `flags[]`, `status`, `stopReason`, `haltCode` |
| `finish` | `--abort` (optional bool) | `status`, `stopReason`, `acceptedLoops`, `branch`, `branchDeleted`, `logPath`, `declaredPaths[]`, `cleanupPath`, `manualCommands[]`, `nextStep` |
| `status` | — | `status`, `stopReason`, `haltCode`, `branch`, `baseSha`, `bestSha`, `bestMedian`, `bestSigma`, `counters`, `logPath` |

#### Exported Function Contracts

| Export | Parameters | Return / Error Contract |
| --- | --- | --- |
| `parseMetricFromLine` | `(rawLine)` | Strips ANSI/`\r`. Returns `{ matched: false }` if line does not start with `METRIC=`; `{ matched: true, valid: true, value }` (normalizing `-0` to `0`, requiring `Number.isFinite`); or `{ matched: true, valid: false, raw }` on malformed/non-finite `METRIC=` lines (including `1e309`). |
| `computeDistributionStats` | `(samples)` | Throws `GuardError('EMPTY_SAMPLES')` if empty. Returns `{ min, max, median, mad, sigma, sigmaMethod }` (`"single-run-zero" \| "mad" \| "zero-spread"`), with `sigma = 1.4826 * mad` (`0` when `n === 1` or `mad === 0`). |
| `classifyCandidate` | `({ direction, bestMedian, bestSigma, candMedian, candSigma, k, minDelta, target })` | Returns `{ verdict: "ACCEPTED" \| "NOISE" \| "REGRESSION", targetMet, sigma, effectiveThreshold, improvement }`. |
| `normalizeSlug` | `(rawSlug, benchCmd)` | Returns valid slug string (`<= 48` chars); throws `GuardError('INVALID_SLUG')` on empty, reserved Windows name, or `git check-ref-format --branch` failure. |
| `assertOutsidePath` | `(candidatePath, forbiddenRoots, label)` | Resolves `path.resolve(candidatePath)` then deepest existing ancestor `fs.realpathSync`, folds case on `win32`, checks both directions with trailing `path.sep`; returns canonical path or throws `GuardError('INVALID_PATH_CONTAINMENT')`. |
| `buildFreezeManifest` | `(worktreePath, roots)` | Validates/deduplicates roots, lists non-ignored files via `git ls-files --cached --others --exclude-standard -z -- <roots>`, checks `lstatSync` on entries and parent dirs, returns `{ roots, entries: { [relPath]: { kind: "file", executable: bool \| null, sha256 } } }`; throws `GuardError('INVALID_FREEZE_PATH')`. |
| `verifyFreezeManifest` | `(worktreePath, manifest)` | Re-walks `manifest.roots` identically; returns `{ ok, added[], deleted[], modified[], typeOrModeChanged[] }`. |
| `runCli` | `(argv, { stdout, stderr, env, cwd })` | Returns exit code `0 \| 1 \| 4` (matches `check-test-removal.mjs:641`). |

#### Exit Codes

Exit `2` stays reserved for `shared/scripts/security-guard.mjs` (`GIT_INTEGRITY_DRIFT`: git config/hooks/`info/*` drift; `REVIEWER_WRITE`: read-only mutation — see [security-guard.md](security-guard.md)).

* **`0`:** Clean success (`init` baseline ready or Loop 0 `TARGET_MET`, `eval-loop` `ACCEPTED`/`TARGET_MET`, `status`, and cleanly completed `finish` whether `>= 1` or `0` wins — callers inspect `acceptedLoops` in JSON).
* **`1`:** `eval-loop` rejected candidate and verified clean selective revert (`NOISE`, `REGRESSION`, `GUARDRAIL_FAILED`, `PARITY_FAILED`, `REJECTED_TAMPER`, `METRIC_PARSE_ERROR`).
* **`4`:** CLI/config/preflight error, stale `.lock`, Loop 0 failure, any non-zero `security-guard.mjs` exit (`1`/`2`/`4`), `REVERT_FAILED`, `HALTED`, or `CLEANUP_INCOMPLETE` (distinguished by `error.code` / `haltCode`).

### 3. Preflight Invariants & Pre-Loop Approval Gate

* **Preflight (`init`):** Non-bare repo, Git `>= 2.31` (`checkGitVersion`), committed non-detached `HEAD`, clean `git status --porcelain=v1 -z -uall`, `git check-ref-format --branch hill-climb/<slug>`, no existing local/remote/case-insensitive branch, no ancestor (`hill-climb`) or descendant (`hill-climb/<slug>/*`) ref collision via `git for-each-ref`, no existing worktree registration, `%LOCALAPPDATA%` set on Windows when `--log-dir` is omitted, bidirectional path containment (`assertOutsidePath`), `chmod 0700` only on newly created directories, no pre-existing `state.json`, and exclusive `O_EXCL` `.lock` mutex acquired at entry and deleted in `finally` (if stale `.lock` survives `SIGKILL`, fail closed printing the lock path for manual removal).
* **Pre-Loop Approval Gate (`skills/hill-climb/SKILL.md`):** Displays branch, `baseSha`, `<worktreePath>`, `<logDir>`, verbatim commands (disclosing `shell: true`, inherited host env, and target-repo hooks `post-checkout`, `pre-commit`, `commit-msg`), worst-case invocation totals (`(1 + maxLoops)` guardrail + `(1 + maxLoops)` optional parity + `(1 + maxLoops) * (warmup + runs)` benchmarks — warning on paid API/LLM evals), expanded `--freeze` file count/list, `--declared` paths (noting `--declared` disqualifies `--auto-merge` in `/land`), statistical flags, warning that setup-created ignored outputs are excluded from revert, and the `check-test-removal.mjs` scope summary (linking [test-guards.md](test-guards.md)).

### 4. `state.json`, `experiment-log.md`, Atomic Persistence & Redaction

```json
{
  "schemaVersion": 1,
  "status": "INITIALIZING | READY | LOOP_ACTIVE | STOPPED | HALTED | CLEANUP_INCOMPLETE",
  "stopReason": null,
  "haltCode": null,
  "repoRoot": "<realpath>",
  "gitCommonDir": "<realpath>",
  "repoHash": "<16-hex SHA-256 of win32-lowercased realpath(gitCommonDir)>",
  "branch": "hill-climb/<slug>",
  "worktreePath": "<realpath>",
  "logDir": "<realpath>",
  "baseSha": "<oid>",
  "bestSha": "<oid>",
  "config": {
    "direction": "min",
    "benchCmd": "",
    "guardrailCmd": "",
    "parityCmd": null,
    "setupCmd": null,
    "declaredPaths": [],
    "target": null,
    "minDelta": 0,
    "k": 2,
    "warmup": 1,
    "runs": 5,
    "maxLoops": 10,
    "patience": 3,
    "cmdTimeoutMs": 120000
  },
  "setupIgnoredPaths": [],
  "freezeManifest": { "roots": [], "entries": {} },
  "baseline": { "samples": [], "median": 0, "mad": 0, "sigma": 0, "sigmaMethod": "mad", "wallMs": 0 },
  "best": { "median": 0, "sigma": 0 },
  "counters": { "loop": 0, "acceptedLoops": 0, "noImproveCount": 0 },
  "activeLoop": null,
  "history": []
}
```

* Closed enums: `stopReason` is `null | "TARGET_MET" | "PATIENCE_EXHAUSTED" | "MAX_LOOPS" | "HALTED" | "INTERRUPTED" | "ABORTED"`; `haltCode` is `null | "LOOP0_FAILED" | "SETUP_DIRTY_TREE" | "SECURITY_GUARD" | "REVERT_FAILED" | "CLEANUP_INCOMPLETE"`. `activeLoop` is `null | { loop, snapshotPath, startedAt }`. `baseline.wallMs` is total measured-batch duration in Loop 0. Each `history[]` entry holds `{ loop, hypothesis, verdict, reasonCode, median, sigma, delta, sha, wallMs }`.
* **`experiment-log.md`:** Append-only Markdown table (`| Loop | Hypothesis | Diff Summary | Verdict | Reason | Best -> Cand | Sigma | Flags | Duration | Commit |`) with `diff --shortstat` summary, followed on failures by bounded redacted fenced tail blocks (no separate `loops/` directory).
* **Atomic writes & redaction:** Write `state.json` via `flag: 'wx', mode: 0o600` temp file + `fs.renameSync` (rejecting symlinked `state.json`/`experiment-log.md` via `lstatSync`). Clone only `tier === 'prefix'` rules from `SECRET_RULES` (`security-guard.mjs:155-276`) plus multi-line PEM truncation (`-----BEGIN ... PRIVATE KEY-----` through `END`). Apply a local ANSI stripper before `sanitizeSingleLine` (for `--hypothesis`); pass `{ maxLines: 199, maxBytes: 16369 }` to `truncateLogTail` (accounting for the 1-line/15-byte `[...truncated]\n` marker) before `sanitizeLogLines` (which prefixes lines with `| `).

### 5. `init` (Setup + Loop 0) and `begin-loop` Lifecycle

* **`init`:** Run preflight -> create `<logDir>` (`0700` if new) and acquire `.lock` -> create empty `0700` `mkdtempSync` wrapper dir (`hc-wt-`) -> write `state.json` (`INITIALIZING`) -> `git worktree add -b hill-climb/<slug> <worktreePath> <baseSha>` -> capture pre-setup ignored paths via `git status --ignored=matching --porcelain=v1 -z` -> capture `security-guard.mjs snapshot --mode write --json --cwd <worktreePath>` -> run optional `--setup-cmd` -> run `security-guard.mjs verify --mode write --snapshot <snap> --base <baseSha> [--declared <p>...] --cwd <worktreePath> --json` (deleting `snapshot.json` and parent `kinasr-security-guard-*` dir under `os.tmpdir()` in `finally`) -> assert empty `git status --porcelain=v1 -z -uall` (else `SETUP_DIRTY_TREE`, exit `4`) -> save exact post-minus-pre `setupIgnoredPaths[]` (emit warning if any entry basename matches `dist`, `build`, `target`, `.next`, or `out`) -> build `freezeManifest` -> run Loop 0 (`--guardrail-cmd`, optional `--parity-cmd`, `--bench-cmd` warmup + runs). Any Loop 0 failure sets `HALTED` (`LOOP0_FAILED`, exit `4`) and appends the `--setup-cmd` hint when omitted. If `--target` is met at Loop 0, set `STOPPED` (`stopReason = "TARGET_MET"`, `acceptedLoops = 0`) and return `0` for the host to call `finish`. Otherwise set `READY`, initialize `best` from `baseline`, and return `0`.
* **`begin-loop`:** Assert `status === "READY"`, `HEAD === bestSha`, `git symbolic-ref -q HEAD === refs/heads/hill-climb/<slug>`, and clean status. Capture fresh `security-guard.mjs snapshot --mode write --json --cwd <worktreePath>` (avoiding `GIT_HISTORY_REWIND`, where `verifyWriteMode` rejects a snapshot whose `head` is not an ancestor of `HEAD` after rollback), save `activeLoop`, set `LOOP_ACTIVE`, and return the compact JSON payload including `recentAttempts[]`.

### 6. `eval-loop` 7-Stage Fail-Fast Pipeline, MAD Acceptance & Direct Commit

Preconditions: `status === "LOOP_ACTIVE"`, `activeLoop !== null`, `HEAD === bestSha`, and `git symbolic-ref -q HEAD === refs/heads/hill-climb/<slug>` (else `HALTED` / `REVERT_FAILED`, exit `4`). Strip `PR_BODY` (prevents `check-test-removal.mjs` justification bypass), `NODE_TEST_CONTEXT` (prevents nested `node:test` TAP corruption), and ambient `GIT_*` vars (except `GIT_INDEX_FILE` in Stage 3) from child environments. Always delete `activeLoop.snapshotPath` and its enclosing `kinasr-security-guard-*` dir (verified under `os.tmpdir()`) in `finally`.

1. **Stage 1 — `security-guard.mjs verify --mode write`:** Verifies tracked/staged/untracked writes, secrets, sensitive paths (`--declared`), and shared `gitCommonDir` config/hooks/`info/*` (skipping gitignored files and `refsSha256`). Any non-zero exit (`1` `BLOCKED`, `2` `GIT_INTEGRITY_DRIFT`, `4` `ERROR`) sets `HALTED` (`SECURITY_GUARD`, 0 retries, exit `4`).
2. **Stage 2 — `--freeze` manifest check:** Re-runs `verifyFreezeManifest`; any added, deleted, modified, mode-changed, or symlinked non-ignored entry rejects as `REJECTED_TAMPER`.
3. **Stage 3 — Ephemeral `commit-tree` + `check-test-removal.mjs`:** Uses a non-existent `GIT_INDEX_FILE` inside a `0700` temp dir (`git read-tree <bestSha>`, `git add -A`, `git write-tree` -> `candTreeSha`; zero diff vs. `bestSha^{tree}` short-circuits to `NOISE` with `reasonCode: "NO_OP"`), runs `git commit-tree <candTreeSha> -p <bestSha> -m "hill-climb-eval"` (with fallback `GIT_AUTHOR_*`/`GIT_COMMITTER_*` env if unset) -> `candCommitSha`, and calls `check-test-removal.mjs --exact-base --base <bestSha> --head <candCommitSha> --pr-body-file <absEmptyTmpFile> --cwd <worktreePath> --json` (deleting temp index dir and empty file in `finally`). Rejects `exit !== 0 || status !== "PASS" || findings.length > 0 || justified === true` as `REJECTED_TAMPER`.
4. **Stage 4 — `--guardrail-cmd`:** Timeout + in-process process-tree kill (`windowsHide: true`, fallback `child.kill('SIGKILL')`); failure -> `GUARDRAIL_FAILED`.
5. **Stage 5 — Optional `--parity-cmd`:** Same execution contract; failure -> `PARITY_FAILED`.
6. **Stage 6 — `--bench-cmd` screening (single-batch; paired confirmation deferred to v1.1):** Discards warmup stdout (non-zero/timeout -> `METRIC_PARSE_ERROR` on candidate, `LOOP0_FAILED` on Loop 0). Streams measured `stdout` only with `StringDecoder('utf8')`, flushes final EOF line, requires exit `0`, runs `parseMetricFromLine` (any malformed/non-finite `METRIC=` line including `1e309` fails immediately with `METRIC_PARSE_ERROR`), takes last match (warning if `metricMatchCount > 1`). Computes `median`, `MAD`, `sigma = Math.max(bestSigma, candSigma)`, `effectiveThreshold = Math.max(k * sigma, minDelta)`, signed `improvement` (`min`: `bestMedian - candMedian`; `max`: `candMedian - bestMedian`); wins as `"ACCEPTED"` (`effectiveThreshold === 0 ? improvement > 0 : improvement >= effectiveThreshold`), `"REGRESSION"` (`effectiveThreshold === 0 ? improvement < 0 : improvement <= -effectiveThreshold`), else `"NOISE"`.
7. **Stage 7 — Direct winning commit:** Assert `HEAD === bestSha` and branch symref -> re-verify `--freeze` -> verify via temp `GIT_INDEX_FILE` + `git write-tree` that the working tree still equals `candTreeSha` (else `GUARDRAIL_FAILED`, `reasonCode: "POST_BENCH_TREE_MUTATED"`) -> stage `git add -A`, sanitize `--hypothesis` (strip `/^[ \t]{0,3}Test-Removal:[ \t]*(.+)$/i` lines and neutralize GitHub closing keywords `close[sd]?|fix(?:e[sd])?|resolve[sd]?` + `#N`), commit `hill-climb(loop-<N>): <sanitizedHypothesis>` without `--no-verify`. Non-zero exit -> `GUARDRAIL_FAILED` (`COMMIT_HOOK_FAILED`); `HEAD^{tree} !== candTreeSha` -> `GUARDRAIL_FAILED` (`COMMIT_HOOK_MUTATED`). On success, update `bestSha`, `best`, `acceptedLoops += 1`, `counters.loop += 1`, `noImproveCount = 0`, `activeLoop = null`, annotate implausible jumps (`bestMedian > 0 && candMedian > 0 && (candMedian / bestMedian > 10 || bestMedian / candMedian > 10)` or `candBenchWallMs < 0.1 * baseline.wallMs`), append `experiment-log.md`, transition to `STOPPED` (`TARGET_MET` or `MAX_LOOPS`) else `READY`, exit `0`.

> **Note:** On candidate rejections (Stages 2–7), run selective revert + verification, increment `counters.loop` and `noImproveCount`, clear `activeLoop = null`, transition to `STOPPED` (`PATIENCE_EXHAUSTED` or `MAX_LOOPS`) else `READY`, and exit `1`.

### 7. Selective Revert, Idempotent Teardown (`finish`), Signals & Conditional Receipt

* **Selective revert:** Run `git reset --hard <bestSha>` then `git clean -ffdx` with leading-`/`-anchored, gitignore-escaped `-e /<escaped-path>` (trailing `/` for dirs) for every `setupIgnoredPaths[]` entry. Immediately verify `HEAD === bestSha`, branch symref, empty `git status --porcelain=v1 -z -uall`, and unchanged `freezeManifest`; any mismatch sets `HALTED` (`REVERT_FAILED`, exit `4`).
* **Single teardown owner & signals:** `init` and `eval-loop` return terminal status (`STOPPED`/`HALTED`); the host always calls idempotent `finish` (with `--abort` setting `stopReason = "ABORTED"` if still active). `SIGINT`/`SIGTERM` kill live in-process child handles only (never cross-process PID killing), delete active snapshot parent dir, set `stopReason = "INTERRUPTED"`, and invoke `finish` inline.
* **`finish` teardown & conditional receipt:**
  1. Delete any active snapshot parent dir, assert `worktreePath` containment and non-symlink, run `git worktree remove --force <worktreePath>`, retry `fs.rmSync` (`maxRetries: 5, retryDelay: 100`) if present, remove enclosing `mkdtempSync` wrapper dir, and run `git worktree prune` only once absent.
  2. If still present: set `status = "CLEANUP_INCOMPLETE"` (preserving `stopReason = "INTERRUPTED"` if set), skip `git branch -D`, return exit `4` with OS-appropriate manual commands (`rm -rf` vs. PowerShell `Remove-Item -Recurse -Force` + `git worktree prune`).
  3. If clean and `acceptedLoops >= 1`: keep `hill-climb/<slug>`, return exit `0` with summary, `experiment-log.md` path, any `--declared` paths (noting `--auto-merge` disqualification), and `git checkout hill-climb/<slug>` -> review -> `/land`.
  4. If clean and `acceptedLoops === 0`: run `git branch -D hill-climb/<slug>`, return exit `0` with summary and `experiment-log.md` path (no branch-checkout prompt).

## Alternatives Considered

### Alternative 1: Ship UI Mode in v1

* **Pros:** Delivers both modes from `#45` in one release.
* **Cons:** Cross-CLI image-attachment transport is unverified across `*-delegate` skills, and adding UI instructions risks exceeding the 120-line `SKILL.md` warning threshold.
* **Reason for Rejection:** Defer UI Mode to v1.1 until multimodal delegate transport is verified.

### Alternative 2: Store Logs Under `<git-common-dir>` or `os.tmpdir()`

* **Pros:** Co-locates artifacts with git metadata or temp worktree cleanup.
* **Cons:** `.git/` restricts editor/sandbox access; `os.tmpdir()` risks losing `experiment-log.md` on reboot or temp pruning before review.
* **Reason for Rejection:** Persist `state.json` and `experiment-log.md` in `$XDG_CACHE_HOME` / `~/.cache` (POSIX) or `%LOCALAPPDATA%` (Windows).

### Alternative 3: Custom Node 20 Glob Matcher or Skip-Marker Parser

* **Pros:** Supports `--freeze` globs and detects `.skip`/`#[ignore]`/`t.Skip()`.
* **Cons:** Node 20 lacks `fs.globSync`; custom glob and multi-language skip parsers add cross-platform bugs and false positives.
* **Reason for Rejection:** Restrict `--freeze` to exact repo-relative non-ignored paths (`security-guard.mjs:334-358` convention) and document `check-test-removal.mjs` limits explicitly.

### Alternative 4: Export `redactSecrets(text)` from `security-guard.mjs` vs. Local Re-Implementation

* **Pros:** Full generic secret redaction using one shared implementation.
* **Cons:** Modifies `security-guard.mjs` (outside `#45` scope); re-implementing ~125 lines locally duplicates security parsing.
* **Reason for Rejection:** Keep `security-guard.mjs` unchanged and clone only `tier === 'prefix'` rules from `SECRET_RULES` plus multi-line PEM truncation, documenting omitted generic rules.

### Alternative 5: Mean, Raw Sample `σ`, or Type-7 IQR Fallback

* **Pros:** Familiar formulas or extra dispersion fallback when `MAD === 0`.
* **Cons:** Cold-start spikes distort mean and raw sample `σ`; Type-7 IQR adds extra states and still collapses to `0` on coarse ties such as `[99, 100, 100, 100, 101]` or `[100, 100, 100, 100, 500]`.
* **Reason for Rejection:** Use `median` and pure `1.4826 * MAD` (`0` when `MAD === 0` or `--runs 1`), paired with `--min-delta >= 1` tick guidance.

### Alternative 6: Paired Confirmation in v1 (A-then-B, ABBA, or Second Worktree)

* **Pros:** Reduces winner's curse and thermal drift across loops.
* **Cons:** A-then-B fails to cancel linear drift; ABBA and second worktrees add switching/setup/disk overhead and push `eval-loop` up to 20 sequential commands (risking shell-tool timeouts).
* **Reason for Rejection:** Defer paired confirmation to v1.1 and document single-batch winner's curse/drift in `## Risks & Limits`.

### Alternative 7: Unconditional `git clean -fdx` or Plain `git clean -ffd`

* **Pros:** `-fdx` removes untracked and gitignored files (excluding nested git repos, which need `-ffdx`, and locked Windows files); `-ffd` preserves setup dependencies without tracking ignored paths.
* **Cons:** `-fdx` wipes `node_modules`/`.venv` created by `--setup-cmd`; `-ffd` leaves candidate-created `dist/`/`target/` outputs across reverts.
* **Reason for Rejection:** Use selective `git clean -ffdx -e /<escaped-path>` over `setupIgnoredPaths[]` plus post-revert verification.

### Alternative 8: Session-Spanning PID `.lock` and Cross-Process PID Killing

* **Pros:** Attempts to detect overlapping runs and reap orphaned child groups post-`SIGKILL`.
* **Cons:** `init` exits before `begin-loop` runs (making session PIDs dead), and killing saved PIDs later risks terminating recycled unrelated OS PIDs.
* **Reason for Rejection:** Use a short-lived `O_EXCL` per-command `.lock` mutex and restrict process-tree killing strictly to live in-process child handles.

### Alternative 9: Host-Executed Winning Commits or Hook Re-Evaluation

* **Pros:** Lets the host handle `pre-commit` formatting failures without losing wins.
* **Cons:** Opens a drift window between benchmarked code and committed code, or re-opens Stages 1–7 inside one loop.
* **Reason for Rejection:** `eval-loop` commits winning trees directly without `--no-verify` and asserts `HEAD^{tree} === candTreeSha` (separating Stage 4–6 dirty trees via pre-commit `git write-tree`).

### Alternative 10: Revert-and-Continue on `security-guard.mjs` Exit `1`

* **Pros:** Keeps runs alive if a candidate touches an undeclared sensitive path.
* **Cons:** Diverges from `go-ahead` fail-closed semantics and repeats sensitive writes.
* **Reason for Rejection:** Halt immediately (0 retries, exit `4`) on any non-zero `security-guard.mjs` exit (`1`, `2`, `4`), and support repeatable user-confirmed `--declared <path>`.

### Alternative 11: Refactor `gate-hook.mjs` / `check-bug-repro.mjs` in `#45`

* **Pros:** Removes process-tree helper duplication across three scripts.
* **Cons:** Expands `#45` regression scope to shipped scripts outside `/hill-climb`.
* **Reason for Rejection:** Keep a minimal local helper (~25 lines) in `hill-climb-gate.mjs` and defer 3-way extraction to `## Future Improvements`.

## Risks & Limits

* **Accidental-drift threat boundary:** Out-of-repo `state.json`, frozen hashes, and ephemeral `commit-tree` checks guard against unintentional agent drift, not OS-level containment against a same-UID process with shell access to `<logDir>`, git hooks, or `gitCommonDir`. *Mitigation:* Disclose boundary in `SKILL.md` and Approval Gate; keep human review and `/land` mandatory.
* **Log-redaction boundary:** Only `tier === 'prefix'` rules from `SECRET_RULES` plus multi-line PEM blocks are redacted; `tier === 'generic'` heuristic rules (such as credentialed URLs or `KEY=VALUE` assignments) are omitted because `isExcludedGenericValue` is private in `security-guard.mjs`. *Mitigation:* Store logs with `0700`/`0600` permissions outside `<repoRoot>` and keep tails bounded.
* **Test-removal and `security-guard.mjs` blind spots:** `check-test-removal.mjs` covers deleted/renamed test files, net assertion drops, and net-added skip directives (`NET_SKIP_DIRECTIVES_ADDED`, added in `#88`) across JS/TS, Python, Go, and Rust only (ignores JSON/YAML/TOML/CI files). `security-guard.mjs` skips gitignored files, binaries (NUL byte in first 8 KiB), truncates scans of untracked text files after 2 MiB (`stderr` warning, `security-guard.mjs:1787-1801`), and omits `refsSha256` in write mode. *Mitigation:* Pass strict test dirs to `--freeze` and rely on `--guardrail-cmd` / `--parity-cmd`.
* **Ignored artifacts & setup mutations:** Gitignored files inside frozen dirs (such as `tests/__pycache__/`) are excluded from `freezeManifest`. In-place edits inside excluded `setupIgnoredPaths[]` (such as `node_modules`) and build artifacts created by `--setup-cmd` are not reverted. *Mitigation:* `init` warns on common build-output names and discloses this at the Approval Gate.
* **Statistical limits (single-batch acceptance):** Without v1.1 paired confirmation, greedy selection over many loops can accumulate winner's curse or thermal drift. When `MAD === 0` (including `--runs 1` or coarse integer ties like `[99, 100, 100, 100, 101]`), `σ = 0`. *Mitigation:* Set `--min-delta` to at least one timer tick on coarse/integer metrics; implausible jumps (`> 10x` or `< 10%` Loop 0 wall-clock) are annotated in `experiment-log.md` for human review.
* **Host timeouts, flaky guardrails, and hooks:** At defaults (`--warmup 1`, `--runs 5`, `--cmd-timeout-ms 120000`), one `eval-loop` runs up to 8 sequential commands (16 min worst-case), which can hit agent shell-tool timeouts. Flaky `--guardrail-cmd` suites burn patience. Repos with `commitlint` hooks reject Stage 7 unless subjects conform. *Mitigation:* Adjust `--runs`/`--cmd-timeout-ms` at Approval Gate; disclose `post-checkout`, `pre-commit`, and `commit-msg` hooks upfront.
* **Windows, stale `.lock`, and host limits:** Deep `%TEMP%` paths can hit Windows `MAX_PATH` during `npm ci` (`--worktree-dir` mitigates). Locked handles trigger `CLEANUP_INCOMPLETE` with manual commands. `SIGKILL` can leave a stale `.lock` requiring manual removal (printed on fail-closed exit `4`). Downstream `/land` halts on standalone Antigravity IDE (`README.md:88`).

## Non-Functional Requirements

* **Security:** `0700` dirs / `0600` files on POSIX, `lstatSync` symlink rejection on state/log files, `PR_BODY` / `NODE_TEST_CONTEXT` / ambient `GIT_*` stripping, and explicit `shell: true` + git-hook disclosures at the Approval Gate.
* **Performance, Cost & Token Economics:** Sequential execution only (no parallel loops; host CPU, memory, TCP ports, and DBs remain shared with external processes). Approval Gate reports total worst-case invocations: `(1 + maxLoops)` guardrail + `(1 + maxLoops)` parity + `(1 + maxLoops) * (warmup + runs)` benchmarks. `stdout` streams line-by-line; `experiment-log.md` tails cap at `<= 200` lines / `<= 16 KiB` (`truncateLogTail` `{ maxLines: 199, maxBytes: 16369 }`); JSON envelopes omit full `history[]` so orchestrator context avoids growing quadratically with loop count `L`.
* **Cross-Platform & Plugin Compatibility:** Zero external npm dependencies on Node 20+ and Git `>= 2.31` across Ubuntu, macOS, and Windows (`.github/workflows/validate.yml:14,19`). `skills/hill-climb/SKILL.md <= 120` lines, zero symlinks, zero `PLANNER_TERMS`, atomic `wx` + `renameSync` writes, and manifest field parity per `scripts/validate-repo.mjs:156-203` (8 shared fields between `plugin.json` and `.claude-plugin/plugin.json`, 3 required fields unique to `.claude-plugin/plugin.json`, and 5 mirrored fields in `.claude-plugin/marketplace.json`).

## Additional Resources

* Issue [#45](https://github.com/Kinasr/skills/issues/45) (target feature; amend acceptance criteria before closing)
* Related issues & designs: [#44](https://github.com/Kinasr/skills/issues/44) (related design for deferred UI Mode), [#52](https://github.com/Kinasr/skills/issues/52) (`scripts/validate-repo.mjs`), [#53](https://github.com/Kinasr/skills/issues/53) ([security-guard.md](security-guard.md)), [#54](https://github.com/Kinasr/skills/issues/54) ([test-guards.md](test-guards.md)), [#55](https://github.com/Kinasr/skills/issues/55) ([land.md](land.md)), [#56](https://github.com/Kinasr/skills/issues/56) ([go-ahead.md](go-ahead.md)), [#57](https://github.com/Kinasr/skills/issues/57) (`debate`)
* Repository docs & CI: [README.md](../../README.md), [.github/workflows/validate.yml](../../.github/workflows/validate.yml)

## Future Improvements

* **v1.1 UI Mode (follow-up issue from `#45`):** Add once cross-CLI image-attachment transport is verified across `*-delegate` skills (aligned with `/jury`, [#44](https://github.com/Kinasr/skills/issues/44)) in a separate reference file (`skills/hill-climb/references/ui-mode.md`, using bare `shared/...` script pointers per `scripts/validate-repo.mjs:345`): `--capture-cmd` outside worktree, 3-direction human pick, deterministic guardrails, position-swapped blind A/B vision review (`2/2` win rule, human final screenshot review).
* **v1.1 Paired confirmation (`ABBA`):** Counterbalanced sub-blocks inside the single worktree when single-batch `k * σ` shows winner's curse or thermal drift in real runs.
* **Screening futility stopping:** Optional early stop once `Math.floor(runs / 2) + 1` samples individually fail to beat `bestMedian` by `minDelta` (`FUTILITY_STOP`), if default 5-run batches prove costly.
* **Shared process-tree helper extraction:** Extract `killProcessTreeSync`, `WIN_CMD_NOT_FOUND_REGEX` (matches Windows missing-command stderr), and tail buffering from `gate-hook.mjs`, `check-bug-repro.mjs`, and `hill-climb-gate.mjs` into `test-guards-lib.mjs`.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Phase 1: Core Gate Script & Test Suite

*Checkpoint: `node --test shared/scripts/hill-climb-gate.test.mjs` exits `0` with all isolated temp-repo tests passing.*

#### 1. `shared/scripts/hill-climb-gate.mjs` (Create)

* **Type / Scope:** Zero-dependency Node 20+ CLI
* **Rationale:** Enforces the script-scoped tamper, arithmetic, git-isolation, revert, and teardown checks outside LLM prose, within the accidental-drift threat boundary in `## Risks & Limits`.
* **Proposed Changes:**
  * Import helpers from `./test-guards-lib.mjs` (`EXIT_CODES`, `GuardError`, `cmpStr`, `stripTrailingLineEnd`, `normalizeRepoPath`, `isMainModule`, `truncateLogTail`, `sanitizeSingleLine`, `sanitizeLogLines`, `parseArgs`, `buildJsonEnvelope`, `emitResult`, `emitErrorResult`, `runGit`, `checkGitVersion`, `resolveRepoContext`) and `SECRET_RULES` from `./security-guard.mjs`; do not import from `./gate-hook.mjs` or `./check-bug-repro.mjs`.
  * Export functions (`parseMetricFromLine`, `computeDistributionStats`, `classifyCandidate`, `normalizeSlug`, `assertOutsidePath`, `buildFreezeManifest`, `verifyFreezeManifest`, `runCli`) matching the contracts in `Technical Plan` Section 2, guarded by `isMainModule`.
  * Pre-validate raw `argv` (strip `argv[0]`, normalize `--flag=value`, reject duplicate single/bool flags, enforce per-subcommand allowlists) before `parseArgs`; lock config flags after `init`.
  * Implement 5 subcommands (`init`, `begin-loop`, `eval-loop`, `finish`, `status`) with exit codes `0`, `1`, and `4`, `schemaVersion: 1` atomic `state.json` (`flag: 'wx', mode: 0o600` + `fs.renameSync`, `lstatSync` symlink check), `O_EXCL` per-command `.lock` mutex, and `experiment-log.md` table + bounded redacted tails (clone `tier === 'prefix'` rules + multi-line PEM truncation; local ANSI stripper before `sanitizeSingleLine`; `truncateLogTail` `{ maxLines: 199, maxBytes: 16369 }` before `sanitizeLogLines`).
  * Implement `init` per `Technical Plan` Section 5 (preflight, `hc-wt-` `mkdtempSync` before initial `state.json`, optional `--worktree-dir`, `snapshot` before `--setup-cmd` and `verify` after, parent `kinasr-security-guard-*` cleanup in `finally`, `SETUP_DIRTY_TREE` exit `4`, exact post-minus-pre `setupIgnoredPaths[]` + build-output warning, non-ignored `freezeManifest` rejecting empty directories/symlinks/gitignored roots with `executable: null` on `win32`, Loop 0 baseline + `--setup-cmd` hint + immediate `TARGET_MET`).
  * Implement `begin-loop` (`HEAD === bestSha`, branch symref, fresh `snapshot --mode write --json`, `recentAttempts[]` digest) and 7-stage `eval-loop` per `Technical Plan` Section 6:
    * Entry precondition (`LOOP_ACTIVE`, `HEAD === bestSha`, symref) and env stripping (`PR_BODY`, `NODE_TEST_CONTEXT`, ambient `GIT_*`).
    * Stage 1: `security-guard.mjs verify --mode write [--declared ...]` (parent snapshot dir deleted in `finally`; exit `1`/`2`/`4` -> `HALTED`, exit `4`).
    * Stage 2: non-ignored `--freeze` manifest check (`REJECTED_TAMPER`).
    * Stage 3: non-existent `GIT_INDEX_FILE` in `0700` temp dir, zero-diff `NO_OP`, `git commit-tree` with identity fallback, `check-test-removal.mjs --exact-base --pr-body-file <absEmptyTmpFile>` (sibling script via `import.meta.url`; cleanup in `finally`).
    * Stages 4–5: `--guardrail-cmd` (`GUARDRAIL_FAILED`) and optional `--parity-cmd` (`PARITY_FAILED`) with `--cmd-timeout-ms`, `windowsHide: true`, and in-process process-tree kill + `child.kill('SIGKILL')` fallback.
    * Stage 6: streaming stdout-only `METRIC=<number>` (`StringDecoder('utf8')`, EOF flush, `Number.isFinite`, warmup failure codes, `metricMatchCount > 1` warning) + pure `1.4826 * MAD` classification.
    * Stage 7: `HEAD === bestSha` + symref, `--freeze` re-check, pre-commit temp `GIT_INDEX_FILE` + `git write-tree` (`POST_BENCH_TREE_MUTATED`), direct `git commit` with neutralized `Test-Removal:`/closing keywords (`COMMIT_HOOK_FAILED`, `COMMIT_HOOK_MUTATED`), implausible-jump annotation, `counters.loop += 1`, stop transitions (`TARGET_MET`, `MAX_LOOPS`, `PATIENCE_EXHAUSTED`).
  * Implement selective revert (`git reset --hard` + anchored escaped `git clean -ffdx -e /<escaped-path>` + `REVERT_FAILED` check), in-process `SIGINT`/`SIGTERM` teardown, and idempotent `finish` (containment + non-symlink check before `git worktree remove --force`, `fs.rmSync` `maxRetries: 5, retryDelay: 100`, wrapper dir removal, conditional `git worktree prune`, `CLEANUP_INCOMPLETE` fallback, and 3-branch conditional receipt).

#### 2. `shared/scripts/hill-climb-gate.test.mjs` (Create)

* **Type / Scope:** Zero-dependency `node:test` unit and isolated temp-repo integration suite
* **Rationale:** Verifies arithmetic, parsing, path containment, `--freeze`, guard integration, selective reverts, direct commits, and retried teardown with `CLEANUP_INCOMPLETE` fallback across Ubuntu, macOS, and Windows on Node 20.
* **Proposed Changes:**
  * **Unit tests:** `parseMetricFromLine` (integers, decimals, scientific notation, negatives, `-0`, ANSI/`\r`, `1e309`/`NaN`/`Infinity`/`0x10`/units/empty, malformed line after valid line); `computeDistributionStats` (odd/even median, MAD, `MAD === 0`, `runs === 1`, empty error); `classifyCandidate` (`min`/`max`, `--target`, `effectiveThreshold === 0` strict `>`, `NOISE` vs. `REGRESSION`); `normalizeSlug` (derivation, 48-char cap, `COM1`–`COM9`/`LPT1`–`LPT9`/dotted forms, empty error); `assertOutsidePath` (prefix collision `/repo` vs. `/repo-logs`, reverse containment, symlinks, `win32` case folding).
  * **Preflight & config tests:** dirty `-uall`, bare/non-git, Git `< 2.31`, unborn/detached `HEAD`, local/remote/case/ancestor/descendant branch collisions, existing `state.json`, stale `.lock`, unset `%LOCALAPPDATA%`, `--log-dir`/`--worktree-dir` containment, duplicate/unknown/post-`init` flag rejections, `--declared` & `--freeze` invalid paths/empty dirs, `begin-loop` invalid status/`HEAD`/dirty tree.
  * **Setup, revert & `--freeze` tests:** pre/post-setup `security-guard.mjs` catching hook/config mutations, monorepo nested ignored dir (`packages/app/node_modules/`) preservation vs. candidate `dist/` purge, `REVERT_FAILED` halt, `--freeze` ignoring `__pycache__` while catching edit/delete/mode-flip/symlink-swap/shadowing non-ignored file (Windows `EPERM` skip matching `scripts/validate-repo.test.mjs:97-108`).
  * **Guard, commit, timeout & teardown tests:** ephemeral `commit-tree` + `check-test-removal.mjs` (deleted test, assertion drop, `Test-Removal:`/`PR_BODY` blocked, `NO_OP`); `security-guard.mjs` exit `1`/`2`/`4` immediate `HALTED` + exit-`4` parent snapshot dir deletion + `--declared` on `.github/workflows/`; `GUARDRAIL_FAILED` and `PARITY_FAILED`; `metricMatchCount > 1` warning + implausible-jump flag; Stage 7 `--freeze` re-check, candidate extra-commit drift, `POST_BENCH_TREE_MUTATED`, `COMMIT_HOOK_FAILED`, `COMMIT_HOOK_MUTATED`; `--cmd-timeout-ms` process-tree kill; Loop 0 failure `--setup-cmd` hint & immediate `TARGET_MET`; rejection-path `PATIENCE_EXHAUSTED`/`MAX_LOOPS`; `recentAttempts` digest; `status` read-only JSON, `finish` idempotency, 0-win branch deletion vs. kept branch vs. `CLEANUP_INCOMPLETE` (plus leftover-worktree assertion after every test); `tier === 'prefix'` + PEM redaction + `lastIndex` safety + POSIX `0700`/`0600` + symlinked `state.json`/`experiment-log.md` rejection.

### Phase 2: Skill Definition, Validator & CI Registration

*Checkpoint: `node scripts/validate-repo.mjs --warn-skill-lines 120` exits `0` with empty `stderr`, and the 8-file `node --test` command passes.*

#### 3. `skills/hill-climb/SKILL.md` (Create)

* **Type / Scope:** Skill definition (`<= 120` lines)
* **Rationale:** Planner-agnostic runtime instructions for Quantitative Mode delegating deterministic invariants to `shared/scripts/hill-climb-gate.mjs`.
* **Proposed Changes:**
  * Frontmatter (`name: hill-climb`, quoted `description` — quoted scalars permit `: ` per `scripts/validate-repo.mjs:311`, `license: MIT`, `disable-model-invocation: true`).
  * CLI flags table plus one usage example for missing required flags.
  * Whole-plugin preflight check resolving `<pluginRoot>` two directories above `SKILL.md` and verifying all four sibling scripts are regular and readable (`!isSymbolicLink() && isFile()`).
  * Pre-Loop Approval Gate listing branch, `baseSha`, `<worktreePath>`, `<logDir>` (delegated-prompt note), verbatim commands (`shell: true`, env, hooks `post-checkout`/`pre-commit`/`commit-msg`), worst-case invocation totals, expanded `--freeze` list, `--declared` paths, and statistical flags (`--direction`, `--k`, `--min-delta`, `--target`, `--warmup`, `--runs`, `--max-loops`, `--patience`, `--cmd-timeout-ms`).
  * Loop instructions (`init` -> `begin-loop` -> edit inside `<worktreePath>` -> `eval-loop --hypothesis` -> `finish`), invoking `node <pluginRoot>/shared/scripts/hill-climb-gate.mjs` and handling Loop 0 `TARGET_MET` and exits `1`/`4`.
  * Threat-model summary, `check-test-removal.mjs` scope-limit note, one-line v1.1 UI Mode note (no `./references/ui-mode.md`, no `shared/scripts/*.test.mjs`, no `FORBIDDEN_PATH_REGEX` tokens `../`/`./scripts/`/`references/`/`scripts/` outside `shared/...`, zero `PLANNER_TERMS`), and conditional receipt format.

#### 4. `scripts/validate-repo.mjs` (Modify)

* **Type / Scope:** Repository validator
* **Rationale:** Enforces presence and structural compliance of `skills/hill-climb/`.
* **Proposed Changes:** Update `REQUIRED_SKILLS` at line `6` to `['go-ahead', 'land', 'debate', 'hill-climb']`.

#### 5. `scripts/validate-repo.test.mjs` (Modify)

* **Type / Scope:** Validator unit tests
* **Rationale:** Mirrors `debate`/`land` coverage and asserts zero line-budget warnings on `skills/hill-climb/SKILL.md` (`--warn-skill-lines 120`).
* **Proposed Changes:** Add live `validateSkillDir` (exported by `scripts/validate-repo.mjs`) + `--warn-skill-lines 120` empty-`stderr` test for `skills/hill-climb` (matching lines `125-131`), and a `missingHillClimb` negative test creating `go-ahead`, `land`, and `debate` so `validateRepo` fails specifically on `skills/hill-climb` (matching lines `384-388`, `604-608`).

#### 6. `.github/workflows/validate.yml` (Modify)

* **Type / Scope:** GitHub Actions CI workflow
* **Rationale:** Runs `hill-climb-gate.test.mjs` and `--warn-skill-lines 120` across Ubuntu, macOS, and Windows on Node 20 without running `validateRepo` twice.
* **Proposed Changes:** Replace line `21` (`node scripts/validate-repo.mjs`) with `node scripts/validate-repo.mjs --warn-skill-lines 120` (matching `README.md:270`), and append `shared/scripts/hill-climb-gate.test.mjs` to line `23`.

### Phase 3: Documentation, Manifests & Spec Status

#### 7. `README.md` (Modify)

* **Type / Scope:** Repository documentation
* **Rationale:** Updates shipped inventory, usage docs, and local test command for v1 Quantitative Mode.
* **Proposed Changes:** Update row at line `24` (`Shipped (#45)`, links to `skills/hill-climb/SKILL.md`, `shared/scripts/hill-climb-gate.mjs`, `docs/designs/hill-climb.md`, UI Mode deferred), add `/kinasr-skills:hill-climb` at line `79`, insert ``## `/hill-climb` `` between ``## `/land` `` (line `249`) and `## Local Validation` (line `263`, matching ``## `go-ahead` `` and ``## `/land` ``), and append `shared/scripts/hill-climb-gate.test.mjs` at line `268`.

#### 8. `plugin.json` and `.claude-plugin/plugin.json` (Modify)

* **Type / Scope:** Plugin discovery manifests
* **Rationale:** Surfaces `/hill-climb` in suggested prompts and keywords while preserving manifest parity.
* **Proposed Changes:** Append `"Run /hill-climb to optimize a numeric metric in an isolated worktree"` to `plugin.json:suggestedPrompts` (lines `12-17`) and add `"hill-climb"` and `"optimization"` to `.claude-plugin/plugin.json:keywords` (lines `12-18`). Keep the 8 shared fields (`name`, `displayName`, `license`, `version`, `description`, `homepage`, `repository`, `author.name`) identical between `plugin.json` and `.claude-plugin/plugin.json`, and keep `name`, `owner.name`, and `plugins[0].{name, source, description}` aligned in `.claude-plugin/marketplace.json` (`scripts/validate-repo.mjs:156-203`).

#### 9. `docs/designs/hill-climb.md` (Modify)

* **Type / Scope:** Design specification
* **Rationale:** Tracks review/implementation state alongside `go-ahead.md`, `land.md`, `security-guard.md`, and `test-guards.md`.
* **Proposed Changes:** Update `Status` to `Approved` / `Implemented` as `#45` merges.

#### Unchanged Files Boundary

* `shared/scripts/gate-hook.mjs`, `shared/scripts/check-bug-repro.mjs`, `shared/scripts/security-guard.mjs`, `shared/scripts/check-test-removal.mjs`, `shared/scripts/test-guards-lib.mjs`, `skills/go-ahead/SKILL.md`, `skills/land/SKILL.md`, `skills/debate/SKILL.md`, and `.claude-plugin/marketplace.json` remain unchanged in `#45`.

### Verification Plan

* **Repository Validation & Line Budget:** `node scripts/validate-repo.mjs --warn-skill-lines 120` (exit `0`, empty `stderr`, confirming every shipped `SKILL.md`, including `skills/hill-climb/SKILL.md`, is `<= 120` lines, plus frontmatter, `REQUIRED_SKILLS`, zero symlinks, zero `PLANNER_TERMS`, valid `../../shared/scripts/` pointers, and manifest parity).
* **Unit & Integration Tests (Ubuntu, macOS, Windows on Node 20):** `node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs shared/scripts/check-test-removal.test.mjs shared/scripts/check-source-without-tests.test.mjs shared/scripts/check-bug-repro.test.mjs shared/scripts/gate-hook.test.mjs shared/scripts/check-auto-merge.test.mjs shared/scripts/hill-climb-gate.test.mjs` — all unit and isolated temp-repo integration tests pass on all three OS runners with zero leftover temp worktrees (asserted in `hill-climb-gate.test.mjs`).
* **Static Analysis & Linting:** No JS linter or static analyzer is configured (no `package.json` or external dependencies). `scripts/validate-repo.mjs` checks repository structure, shared pointers, symlinks, manifests, and `PLANNER_TERMS`.
* **Manual Smoke Checks (Disposable Repo):**
  1. Winning quantitative loop with `--setup-cmd`, `--runs 5`, and an injected prefix secret token (e.g., fake `ghp_...`): confirm `hill-climb/<slug>` holds only winning commits, worktree is removed, `experiment-log.md` records summary rows with the injected token redacted, and receipt prints `git checkout hill-climb/<slug>` -> review -> `/land`.
  2. Deterministic `--runs 1 --warmup 0` 0-win run: confirm exit `0`, `hill-climb/<slug>` deleted, and receipt links `experiment-log.md` without suggesting branch checkout.
  3. `--freeze` edit + shadowing non-ignored file + candidate-created `dist/` output after `--setup-cmd` created `node_modules`: confirm `REJECTED_TAMPER`, `dist/` removed, and setup-created `node_modules` preserved.
  4. Undeclared `.github/workflows/` edit vs. `--declared`: confirm immediate `HALTED` (0 retries, exit `4`) without `--declared`, and pass + receipt listing `--declared` path (and `--auto-merge` disqualification note) when declared.

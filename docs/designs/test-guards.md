# Test Guards: Deterministic Checks Replacing `tdd` (`Kinasr/skills` #54)

*   **Author:** kinasr
*   **Status:** Draft
*   **Date:** 2026-12-19

---

## Objective

Replace the removed prose `tdd` skill with separate, zero-dependency Node.js 20+ deterministic check scripts under `shared/scripts/` (backed by one shared helper library `shared/scripts/test-guards-lib.mjs`), copyable hook, CI, and review-time standards templates under `shared/templates/`, validator support for `shared/templates/`, and local/CI/`/land` documentation in `README.md`.

Each check runs fast with built-in `node:*` modules only (requiring Git 2.31+ for git-backed checks), works on Linux, macOS, and Windows, emits deterministic exit codes and bounded `schema: 1` JSON output (`--json`), and stays planner-agnostic and tracker-optional so developers, GitHub Actions CI, and `/land` (#55) can invoke every check directly without coupling to any specific planner or issue tracker.

### The Problem

1. **Prose TDD instructions do not prevent silent test regressions:** Models governed only by prose instructions routinely delete or weaken assertions to make failing tests pass, ship source changes with no corresponding test changes, claim work is complete without running the gate command, or submit bug fixes with regression tests that already pass on the unfixed base commit.
2. **No shared deterministic guardrail scripts exist:** `shared/scripts/security-guard.mjs` (#53) covers secrets, key files, Sensitive Set paths, symlink/submodule modes, and Git config/hook integrity, leaving test-suite integrity and gate enforcement uncovered for local hooks, CI, and `/land` (#55).
3. **No shared copyable template location exists:** `scripts/validate-repo.mjs` currently recognizes only `shared/references/*.md` and `shared/scripts/*.mjs` under `shared/`. Downstream skills and `README.md` need a validated `shared/templates/` directory for `CODING_STANDARDS.md`, hook configs, and reusable CI workflow templates.

### Goals & Non-Goals

*   **Goals:**
    *   Deliver separate per-check ES module scripts under `shared/scripts/`: `check-test-removal.mjs`, `check-source-without-tests.mjs`, `check-bug-repro.mjs`, and `gate-hook.mjs`, sharing hardened Git, diff, config, and multi-language classification utilities in `shared/scripts/test-guards-lib.mjs`.
    *   Provide built-in defaults for **JS/TS**, **Python**, **Go**, and **Rust** test-file classification and assertion counting, with configurable JSON/CLI overrides for custom repositories.
    *   Ship copyable templates under `shared/templates/`: `claude-stop-hook.json`, `pre-push-gate.sh`, `test-guards.yml`, and `CODING_STANDARDS.md`.
    *   Extend `scripts/validate-repo.mjs` to validate `shared/templates/` pointers (`.md`, `.json`, `.sh`, `.yml`, `.yaml`), keep zero symlinks and zero planner-only terms across `shared/**`, update `.github/workflows/validate.yml` with explicit Windows-safe test paths, and link `shared/templates/CODING_STANDARDS.md` and `docs/designs/test-guards.md` from `README.md`.
*   **Non-Goals:**
    *   Full AST parsing per language (no tree-sitter, TypeScript compiler, or Python/Go/Rust binaries required — line/token-aware regex scanning handles common idioms fast with zero dependencies, and config overrides cover repository-specific helpers).
    *   Requiring any external npm dependency, tracker CLI (`gh`/`glab`), or specific test runner.
    *   Replacing `security-guard.mjs` (#53) or creating a standalone `test-guards` skill (this ticket delivers the shared scripts and templates consumed directly and by `/land` #55).
    *   Hard-failing PRs on source-without-tests (that check warns with exit `0` by design).

### Component Architecture

```text
  Local Dev / Claude Code      CI (GitHub Actions)       /land (#55)
     │                            │                         │
     │ Stop / pre-push hook       │ reusable workflow       │ --json CLI calls
     ▼                            ▼                         ▼
  ┌─────────────────────┐  ┌──────────────────────┐  ┌─────────────────────────┐
  │ gate-hook.mjs       │  │ check-test-removal   │  │ check-source-without-   │
  │ run / claude-stop / │  │ .mjs                 │  │ tests.mjs               │
  │ pre-push /          │  │ (exit 0 / 1 / 4)     │  │ (exit 0 PASS|WARN / 4)  │
  │ install-hook        │  └──────────┬───────────┘  └────────────┬────────────┘
  └─────────────────────┘             │                           │
  ┌─────────────────────┐             └─────────────┬─────────────┘
  │ check-bug-repro.mjs │                           ▼
  │ (exit 0 / 1 / 4)    ├────────────────► test-guards-lib.mjs
  └─────────────────────┘                  (hardened git, diff parser,
                                            config loader, multi-lang
                                            classifiers & assertion regexes)

  shared/templates/
   ├── CODING_STANDARDS.md     (review-time standards linked from README.md)
   ├── claude-stop-hook.json   (Claude Code Stop hook config snippet)
   ├── pre-push-gate.sh        (POSIX pre-push shim reference matching gate-hook.mjs)
   └── test-guards.yml         (reusable GitHub Actions workflow template)
```

### Shared Helper Library (`shared/scripts/test-guards-lib.mjs`)

Imports only built-in `node:*` modules (`node:child_process`, `node:fs`, `node:os`, `node:path`). Exports:

1. **Exit Codes & Schema:**
   * `EXIT_CODES = { OK: 0, FAIL: 1, ERROR: 4 }` (mirrors `security-guard.mjs` convention; `2` stays reserved for Git integrity drift).
   * `SCHEMA_VERSION = 1`.
   * `MAX_FINDINGS = 50` (deterministic truncation with `truncated: boolean` and `totalFindings: number`).
2. **Hardened Git Execution:**
   * Reuses the hardened prefix flags from `security-guard.mjs`: `--no-optional-locks`, `--no-replace-objects`, `-c core.quotepath=false`, `-c color.ui=never`, `-c core.fsmonitor=false`, `-c diff.noprefix=false`, `-c diff.mnemonicPrefix=false`, `-c diff.relative=false`, `-c diff.ignoreSubmodules=none`, `-c log.showSignature=false`.
   * Uses `spawnSync` with `maxBuffer: 64 * 1024 * 1024` (64 MiB), `encoding: 'utf8'`, `windowsHide: true`, and explicit argument arrays (never shell string interpolation for file paths, refs, or config values).
   * Helper functions: `resolveRepoRoot(cwd)`, `resolveBaseHead(cwd, { base, head })` (defaults `head` to `'HEAD'`, `base` to explicit `--base` else fails with exit `4` if missing — never guesses silently when comparing refs), `listChangedFiles(cwd, base, head)` using `git diff --name-status --no-renames -z <base> <head>`, `getFileDiff(cwd, base, head, filePath)` using `git diff --unified=0 --no-ext-diff --no-textconv --no-renames <base> <head> -- <filePath>`, `getFileAtRef(cwd, ref, filePath)` using `git show <ref>:<filePath>`, and `getCommitTrailers(cwd, base, head)` using `git log --format=%B%x1e <base>..<head>`.
   * Path normalization: POSIX `/` separators, strips leading `./`, rejects empty paths, NUL bytes, absolute paths, and `..` traversal segments.
3. **Config Loading (`--config <path>`):**
   * Optional JSON config file (default: none — built-in defaults apply out of the box). Rejects unreadable/malformed JSON or invalid regex/pattern entries with exit `4`.
   * Supported keys (all optional, validated strictly):
     * `testPatterns`: array of regex strings matching repo-relative POSIX paths (overrides or extends built-in test-file matchers depending on `extendDefaults: boolean`, default `true`).
     * `sourcePatterns`: array of regex strings matching repo-relative POSIX paths.
     * `ignorePatterns`: array of regex strings excluded from both source and test classification (e.g., docs, markdown, lockfiles, generated files, snapshots).
     * `assertionPatterns`: `{ js?: string[], python?: string[], go?: string[], rust?: string[], custom?: string[] }` (array of regex strings counted per line; `custom` applies to any test file regardless of extension).
     * `gateCmd`: string (used by `gate-hook.mjs`, default `npm run gate`).
     * `testCmd`: string (used by `check-bug-repro.mjs`).
     * `reproTimeoutMs`: positive integer (default `300000`, 5 minutes).
   * All custom regex strings are checked for compilation errors and rejected with exit `4` if invalid; `RegExp` flags are locked to non-stateful (`'m'` or none — never `'g'`/`'y'` when used with `.test()`).
4. **Built-in Multi-Language Defaults (JS/TS, Python, Go, Rust):**
   * **Ignored non-source paths** (never trigger `source-without-tests`): `*.md`, `*.txt`, `*.rst`, `*.json`, `*.yaml`, `*.yml`, `*.toml`, `*.lock`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `go.sum`, `poetry.lock`, `LICENSE*`, `.gitignore`, `.gitattributes`, `.editorconfig`, `.github/**`, `.agents/**`, `.claude/**`, `docs/**`, `*.snap`, `*.svg`, `*.png`, `*.jpg`, `*.jpeg`, `*.gif`, `*.ico`, `*.pdf`, `*.woff*`, `*.ttf`.
   * **Built-in Test File Patterns:**
     * **JS/TS:** `(^|/)(__tests__|tests?)/.*\.(mjs|cjs|js|jsx|mts|cts|ts|tsx)$`, `\.(test|spec)\.(mjs|cjs|js|jsx|mts|cts|ts|tsx)$`.
     * **Python:** `(^|/)test_[^/]*\.py$`, `_test\.py$`, `(^|/)tests?/.*\.py$` (excluding `(^|/)conftest\.py$` and `(^|/)__init__\.py$` so shared fixture/package helper edits do not trigger false deleted-test failures or count as tests).
     * **Go:** `_test\.go$`.
     * **Rust:** `(^|/)tests/.*\.rs$`, `_test\.rs$`. *(Note: Rust unit tests inside `src/*.rs` with `#[cfg(test)]` are handled specifically: in `check-test-removal.mjs`, any `.rs` file whose diff removes `#[test]` / `#[tokio::test]` / assertion macros is inspected; in `check-source-without-tests.mjs`, a modified `.rs` file containing `#[cfg(test)]` in its added diff lines counts as also changing tests so idiomatic Rust inline tests do not falsely warn.)*
   * **Built-in Source File Patterns:**
     * **JS/TS:** `\.(mjs|cjs|js|jsx|mts|cts|ts|tsx)$` (not matching test patterns or ignored paths).
     * **Python:** `\.py$` (not matching test patterns or ignored paths).
     * **Go:** `\.go$` (not matching `_test.go`).
     * **Rust:** `\.rs$` (not matching test patterns).
   * **Built-in Assertion Patterns (comment-stripped line scan per language):**
     * Strip single-line comments (`//` for JS/TS/Go/Rust, `#` for Python) and skip blank lines and pure `import`/`use`/`from` lines before counting so commented-out assertions or imports do not distort net counts.
     * **JS/TS:** `\bexpect\s*\(`, `\bassert(?:\.[A-Za-z0-9_]+)?\s*\(`, `\bshould(?:\.[A-Za-z0-9_]+)?\s*\(`.
     * **Python:** `^\s*assert\b`, `\bself\.assert[A-Za-z0-9_]*\s*\(`, `\bpytest\.raises\s*\(`, `\bpytest\.warns\s*\(`, `\bpytest\.approx\s*\(`.
     * **Go:** `\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(`, `\bassert\.[A-Za-z0-9_]+\s*\(`, `\brequire\.[A-Za-z0-9_]+\s*\(`.
     * **Rust:** `\bassert!\s*\(`, `\bassert_eq!\s*\(`, `\bassert_ne!\s*\(`, `\bdebug_assert(?:_eq|_ne)?!\s*\(`, `#\[should_panic\b`.
     * **Count semantics:** For each hunk line (`+` added / `-` removed, excluding `+++`/`---` file headers), sum occurrences of matching assertion tokens across that language's regex set (matching non-overlapping hits per line with a per-call global clone, so two `expect(...)` calls on one line count as `2`, and refactoring `expect(a).toBe(1)` to `expect(a).toEqual(1)` yields `removed=1, added=1, net=0`).
5. **Argument Parsing & Output Formatting:**
   * Strict manual `argv` parser (supports `--flag value` and `--flag=value`; rejects unknown flags or missing values with exit `4`).
   * Deterministic `--json` envelope:
     ```json
     {
       "schema": 1,
       "check": "<check-name>",
       "status": "PASS | WARN | FAIL | SKIPPED | ERROR",
       "summary": "<one-line human summary>",
       "base": "<ref|null>",
       "head": "<ref|null>",
       "findings": [],
       "totalFindings": 0,
       "truncated": false
     }
     ```
   * Human-readable text output by default (one concise header line + bulleted findings); `--json` writes only valid JSON to `stdout` and errors/notices to `stderr`.
   * `--help` exits `0` with usage summary.

### Per-Check CLI Contracts

#### 1. `shared/scripts/check-test-removal.mjs` (`AC1`, `AC2`)

Detects deleted test files and changed test files with net-removed assertions, requiring a non-empty `Test-Removal: <reason>` justification in either the PR body or a commit trailer in `<base>..<head>`.

*   **CLI Flags:**
    * `--base <ref>` (required unless `--help`)
    * `--head <ref>` (default `HEAD`)
    * `--cwd <dir>` (default `process.cwd()`)
    * `--config <path>` (optional JSON config)
    * `--pr-body <text>` (optional PR body text; avoid shell-quoting issues in CI by preferring `--pr-body-file` or `PR_BODY` env var)
    * `--pr-body-file <path>` (optional file containing PR body)
    * `--json` (emit JSON envelope)
    * `--help`
*   **Justification Extraction (`Test-Removal: <reason>`):**
    * Scans: (1) `--pr-body` / `--pr-body-file` / `process.env.PR_BODY` (only when `--pr-body` and `--pr-body-file` are omitted), and (2) every commit message in `git log --format=%B%x1e <base>..<head>`.
    * Matches lines (case-insensitive key `Test-Removal`, optional leading whitespace stripped, `\r\n` normalized) of the form `^Test-Removal:\s*(.+)$` outside fenced code blocks (`` ``` `` / `~~~`).
    * Rejects empty or placeholder-only reasons (`""`, `"-"`, `"n/a"`, `"none"`, `"tbd"`, `"todo"`, `"<reason>"`).
    * Records the source (`pr-body` or `commit:<short-sha>`) and trimmed reason (capped at 200 chars in JSON output) in `justifications[]`.
*   **Detection Rules:**
    * Runs `git diff --name-status -M90% -z <base> <head>` to detect pure file moves (`R90..R100`) separately from genuine deletions (`D`) so clean `git mv` refactors do not trigger false positives while assertion losses during renames are still caught.
    * Computes per-file `{ status, path, language, removedAssertions, addedAssertions, netDelta }`:
      * Status `D` on a test file: flagged as `DELETED_TEST_FILE` (with `removedAssertions` counted from `base`).
      * Status `M` or `R90..R100` on a test file (or `.rs` file with removed Rust assertion macros / `#[test]`): flagged as `NET_ASSERTIONS_REMOVED` when `removedAssertions > addedAssertions`.
    * Never compensates deleted assertions in one file with added assertions in an unrelated newly added file (`A`), so deleting tests for module A while adding tests for module B still requires justification.
*   **Exit Codes:**
    * `0` (`PASS`): No deleted test files and no net-removed assertions, OR at least one violation exists and at least one valid `Test-Removal: <reason>` justification was provided (JSON includes `justified: true` and `justifications[]`).
    * `1` (`FAIL`): One or more `DELETED_TEST_FILE` or `NET_ASSERTIONS_REMOVED` findings exist and no valid `Test-Removal: <reason>` justification was found.
    * `4` (`ERROR`): Invalid arguments, missing `--base`, unreadable config/PR body file, or Git failure.

#### 2. `shared/scripts/check-source-without-tests.mjs` (`AC1`, `AC4`)

Warns (non-blocking, exit `0`) when source files are added or modified in `<base>..<head>` without any test file being added or modified in the same diff.

*   **CLI Flags:**
    * `--base <ref>` (required unless `--help`)
    * `--head <ref>` (default `HEAD`)
    * `--cwd <dir>` (default `process.cwd()`)
    * `--config <path>` (optional JSON config)
    * `--json`
    * `--help`
*   **Logic:**
    * Lists changed files via `git diff --name-status --no-renames -z <base> <head>`.
    * Ignores pure deletions (`D`) when counting "tests changed" (deleting a test does not satisfy adding/updating tests for changed source) and ignores deleted-only source files (deleting dead source code should not warn about missing new tests; only `A`, `M`, `C`, `T` count as `changedSourceFiles` and `changedTestFiles`).
    * Also treats a modified `.rs` file whose added diff lines contain `#[cfg(test)]` or `#[test]` / `#[tokio::test]` as contributing to `changedTestFiles`.
    * If `changedSourceFiles.length > 0 && changedTestFiles.length === 0`: emit `status: "WARN"`, list up to `MAX_FINDINGS` source files, and exit **`0`** (non-blocking).
    * Otherwise: emit `status: "PASS"` and exit **`0`**.
*   **Exit Codes:**
    * `0` (`PASS` or `WARN`).
    * `4` (`ERROR`): Invalid arguments, missing `--base`, unreadable config, or Git failure.

#### 3. `shared/scripts/check-bug-repro.mjs` (`AC1`, `AC3`)

Verifies repro-first discipline for `bug` PRs: added or modified test files in `<base>..<head>` must **pass on `HEAD`** and **fail on `base_sha`** when overlaid onto a disposable detached `git worktree` at `base_sha`.

*   **CLI Flags:**
    * `--base <ref>` (required unless `--help`)
    * `--head <ref>` (default `HEAD`)
    * `--cwd <dir>` (default `process.cwd()`)
    * `--ticket-type <type>` (optional; e.g. `bug`, `feature`, `chore`. When provided and `type.toLowerCase() !== 'bug'`, skips cleanly with `status: "SKIPPED"` and exit `0`. When omitted, runs unconditionally so callers/CI can invoke it directly on bug PRs.)
    * `--test-cmd <cmd>` (optional test command string executed via shell with `TEST_FILES` env var and optional `{files}` placeholder replacement; if omitted, resolves from config `testCmd` else auto-detects per repository markers.)
    * `--extra-path <path>` (repeatable; repo-relative fixture/helper path from `HEAD` also copied onto the `base_sha` worktree, rejecting absolute paths and `..` traversal.)
    * `--timeout-ms <ms>` (positive integer, default `300000`)
    * `--config <path>` (optional JSON config)
    * `--json`
    * `--help`
*   **Auto-Detected Test Commands (when `--test-cmd` and config `testCmd` are omitted):**
    1. JS/TS (`package.json` present): if `scripts.test` exists and is not the npm placeholder `echo "Error: no test specified"`, use `node --test {files}` when tests use `node:test` (detected via `node:test` import in changed test files), else `npm test`.
    2. Python (`pyproject.toml`, `pytest.ini`, or `setup.cfg` present): `pytest {files}`.
    3. Go (`go.mod` present): `go test <unique-package-dirs>` (e.g., `./pkg/foo`).
    4. Rust (`Cargo.toml` present): `cargo test`.
    5. None matched: exit `4` with a clear message asking for `--test-cmd`.
    * **Argument Safety:** Auto-detected runners (`node --test`, `pytest`, `go test`, `cargo test`) invoke binaries directly via `spawnSync(bin, args, { shell: false })` with zero shell involvement. Explicit user `--test-cmd` strings run via the platform shell (`shell: true`) with `TEST_FILES` (newline-separated) and `TEST_FILES_JSON` (JSON array) env vars; when `{files}` appears in `--test-cmd`, each path is platform-quoted (`'...'` with `'` escaped on POSIX, `"..."` with `"` escaped on Windows) and paths containing shell metacharacters (`` ` ``, `$`, `;`, `|`, `&`, `<`, `>`, newline) are rejected with exit `4` directing callers to read `TEST_FILES`.
*   **Repro Execution Sequence:**
    1. Require `--base` and `--head` to resolve via `git rev-parse --verify <ref>^{commit}`.
    2. Find added/modified test files (`A`, `M`, `C`, `T`) via `git diff --name-status --no-renames -z <base> <head>`.
    3. If zero added/modified test files exist: emit `status: "FAIL"` with finding `NO_TEST_FILES_CHANGED` and exit `1` (a bug PR with no new or updated test cannot prove repro-first).
    4. **Step A — Verify tests PASS on `HEAD`:**
       * When `--cwd` has a clean working tree and matches `<head_sha>`, run tests directly in `--cwd` so pre-installed dependencies (`node_modules`, `.venv`, Cargo cache) are reused without copying or symlinking. Otherwise create a disposable detached `git worktree` at `<head_sha>` in `fs.mkdtempSync(path.join(os.tmpdir(), 'kinasr-repro-head-'))` (cleaned up in `finally`) and pass `NODE_PATH` pointing to `<cwd>/node_modules` if present.
       * Run the test command on `HEAD`. If exit code !== `0` (or timed out): emit `status: "FAIL"` with finding `HEAD_TESTS_FAILED` (including bounded 40-line `logTail`) and exit `1`.
    5. **Step B — Verify tests FAIL on `base_sha` with ONLY PR test files (+ `--extra-path`) overlaid:**
       * Create a disposable detached `git worktree` at `<base_sha>` in `fs.mkdtempSync(path.join(os.tmpdir(), 'kinasr-repro-base-'))`.
       * Inside `try { ... } finally { removeWorktree(repoRoot, baseWorktree); }`:
         * For each added/modified test file (and each `--extra-path`), read exact blob bytes from `<head_sha>` via `git show` (binary Buffer) and write to the corresponding path inside `<baseWorktree>` (creating parent directories as needed; rejecting traversal and symlinks). Pass `NODE_PATH` pointing to `<cwd>/node_modules` when `<cwd>/node_modules` exists and `<baseWorktree>/node_modules` does not.
         * Run the exact same test command inside `<baseWorktree>`.
         * **Pass condition:** test command exits **non-zero** (including assertion failures and syntax/import/compile errors caused by calling the missing fix). Runner-not-found (`result.error?.code === 'ENOENT'`, exit `127`/`126`) and timeouts (`result.signal` / `ETIMEDOUT`) return `ERROR` (exit `4`) so a missing binary never masquerades as a valid repro failure.
         * **Fail condition:** test command exits `0` on `base_sha`: emit `status: "FAIL"` with finding `BASE_TESTS_PASSED` and exit `1`.
         * **Success:** exit `0`, `status: "PASS"`, summary noting tests passed on `HEAD` and failed on `base_sha` (with bounded `logTail` from both runs).
    6. **Windows-safe Worktree Cleanup (`finally`):**
       * Run `git worktree remove --force <dir>`.
       * Always follow with `fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })` and `git worktree prune` if removal left a stale directory/admin entry (handles Windows transient file locks cleanly).
*   **Exit Codes:**
    * `0` (`PASS` or `SKIPPED` when `--ticket-type` is non-`bug`).
    * `1` (`FAIL`: `NO_TEST_FILES_CHANGED`, `HEAD_TESTS_FAILED`, or `BASE_TESTS_PASSED`).
    * `4` (`ERROR`: invalid flags, missing `--base`, unknown test runner / auto-detect failure, `ENOENT`/timeout, invalid `--extra-path`, or Git failure).

#### 4. `shared/scripts/gate-hook.mjs` (`AC1`, `AC5`)

Single zero-dependency CLI covering gate execution, Claude Code `Stop` hook integration, cooperative Git `pre-push` gate hook, and hook installation.

*   **Subcommands:**
    * `run [--cmd <cmd>] [--config <path>] [--cwd <dir>] [--json]`: executes the configured gate command (`--cmd` > `KINASR_GATE_CMD` > `git config --local kinasr.gateCmd` > config `gateCmd` > default `npm run gate`). Exits `0` if gate passes, `1` if gate fails (with bounded 40-line `logTail`), `4` on invalid flags or missing runner/repo error.
    * `claude-stop [--cmd <cmd>] [--config <path>] [--cwd <dir>]`: reads Claude Code hook JSON payload from `stdin`.
      * **Loop guard:** If payload JSON has `stop_hook_active === true`, immediately exits `0` (allows stop without looping infinitely!).
      * Otherwise runs the resolved gate command with `stdio: ['ignore', 'pipe', 'pipe']`. On pass (exit `0`), exits `0` silently. On failure (exit non-`0`), writes JSON to `stdout`: `{ "decision": "block", "reason": "<concise failure summary + bounded logTail>" }` and exits `0` (matching Claude Code `Stop` hook JSON blocking protocol, while `--exit-code-block` optionally exits `2` for stderr-mode hooks).
      * When `stdin` is empty, treats `stop_hook_active` as `false` and runs the gate; when `stdin` is non-empty invalid JSON, emits a clear error to `stderr` and exits `4`.
    * `pre-push [--cmd <cmd>] [--config <path>] [--cwd <dir>]`: reads Git `pre-push` ref lines from `stdin`.
      * If `stdin` contains only branch deletions (all-zero local OIDs) or is empty, exits `0` immediately without running the gate.
      * Otherwise runs the resolved gate command (bypassed cooperatively by humans via `git push --no-verify`). Exits `0` on pass, `1` on gate failure, `4` on config/exec error.
    * `install-hook [--cmd <cmd>] [--print] [--force] [--cwd <dir>]`: installs the cooperative POSIX `pre-push` gate shim (matching `shared/templates/pre-push-gate.sh`, carrying sentinel `# kinasr-gate-hook-shim`) into the repository's active hooks directory (`git rev-parse --git-path hooks`, refusing global `core.hooksPath` outside the repo unless `--force` — matching `security-guard.mjs` M5 hardening).
      * Sets `git config --local kinasr.gateHookPath <resolved-script-path>`, and sets `git config --local kinasr.gateCmd <cmd>` only when `--cmd` is passed.
      * Warns (on `stderr`, still exiting `0`) when installed from a versioned plugin cache path or when an existing non-sentinel `pre-push` hook blocks installation without `--force`.
      * `--print` writes the shim to `stdout` without modifying any repo (works outside git repos too).
      * If a `security-guard` `pre-push` hook (`# kinasr-security-guard-shim`) already exists, refuses to overwrite silently without `--force` and prints guidance on chaining both hooks.

### Copyable Templates (`shared/templates/`)

1. **`shared/templates/CODING_STANDARDS.md` (`AC6`):**
   * Concise review-time standards document linked from `README.md` covering all 5 required rules:
     1. **Test at the highest seam:** Prefer verifying behavior through the public boundary (CLI, HTTP route, exported API, user flow) rather than mocking internal private helpers.
     2. **One test per invariant:** Each behavioral contract gets one clear, named test; avoid duplicating assertions across overlapping unit tests for the same invariant.
     3. **Delete or update obsolete tests only with `Test-Removal:`:** Any deleted test file or net-removed assertion requires a `Test-Removal: <reason>` line in the PR body or a commit trailer explaining why the contract changed or was redundant.
     4. **No tautological assertions:** Expected values must come from an independent source (specification, literal worked example, fixture, or invariant) — never by recomputing the production formula inside the test.
     5. **No mock drift:** Mocks, stubs, and fakes must mirror real responses, official docs, generated types, or contract tests — never invented shapes detached from the real dependency.
   * Must contain zero planner-only terms and zero `FORBIDDEN_PATH_REGEX` triggers (`validate-repo.mjs` scans all `shared/**/*.md`).

2. **`shared/templates/claude-stop-hook.json` (`AC5`):**
   * Valid JSON snippet matching Claude Code `settings.json` `hooks.Stop` schema:
     ```json
     {
       "hooks": {
         "Stop": [
           {
             "hooks": [
               {
                 "type": "command",
                 "command": "node \"<plugin-root>/shared/scripts/gate-hook.mjs\" claude-stop",
                 "timeout": 300
               }
             ]
           }
         ]
       }
     }
     ```
   * Note: zero secret values, clean placeholder `<plugin-root>`.

3. **`shared/templates/pre-push-gate.sh` (`AC5`):**
   * Minimal POSIX `sh` shim matching the shim embedded in `gate-hook.mjs` (`# kinasr-gate-hook-shim` sentinel, `set -eu`, checks `node` on `PATH`, resolves `$KINASR_GATE_HOOK` then `git config --local kinasr.gateHookPath`, converts path with `cygpath -w` on Windows Git Bash, fails closed otherwise, `exec node "$GATE_HOOK_PATH" pre-push "$@"`).
   * Note: tested directly in `gate-hook.test.mjs` to ensure `PRE_PUSH_GATE_SHIM` inside `gate-hook.mjs` equals `shared/templates/pre-push-gate.sh` byte-for-byte (preventing drift!).

4. **`shared/templates/test-guards.yml` (`AC5`):**
   * Reusable GitHub Actions workflow (`on: workflow_call` with inputs `base_sha`, `head_sha`, `ticket_type`, `test_cmd`, `pr_body`, `config_path`, `plugin_ref`) running:
     * `check-test-removal.mjs` (passing PR body safely via `env: PR_BODY` + `--base`/`--head` — never interpolating `${{ github.event.pull_request.body }}` directly into a shell command string to prevent script injection!).
     * `check-source-without-tests.mjs` (non-blocking warning step).
     * `check-bug-repro.mjs` (gated on `ticket_type == 'bug'`).
   * Uses `permissions: contents: read` and `actions/checkout@v4` (`fetch-depth: 0`) + `actions/setup-node@v4` (Node 20).

### Validator, CI & Documentation Integration (`AC6`, `AC7`)

1. **`scripts/validate-repo.mjs`:**
   * Extend `SHARED_CANDIDATE_REGEX` to `/shared[\/\\](references|scripts|templates)(?:[\/\\]|$)/gim`.
   * Add `CONCRETE_TEMPLATE_TAIL = /^([A-Za-z0-9._-]+\.(?:md|json|sh|yml|yaml))(?![A-Za-z0-9_/\\-]|\.[A-Za-z0-9._/\\-])/;` so `shared/templates/<file>` pointers resolve via `assertContainedRegularFile` just like `shared/references/` and `shared/scripts/`.
   * Existing `shared/**` traversal in `validateRepo` already runs `assertNoSymlinks`, `assertNonEmptyRegularFile`, `assertNoPlannerTerms`, and `validateMarkdownPaths(..., { isSharedFile: true })` on every file under `shared/`.
2. **`scripts/validate-repo.test.mjs`:**
   * Add tests verifying valid `shared/templates/` pointers (`.md`, `.json`, `.sh`, `.yml`, `.yaml`), missing template rejection, traversal rejection, invalid extension rejection, and `PLANNER_TERMS` rejection in `shared/templates/`.
3. **`.github/workflows/validate.yml`:**
   * Update the `Run unit tests` step to list every test file explicitly (no shell glob expansion, safe on `windows-latest`):
     `node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs shared/scripts/check-test-removal.test.mjs shared/scripts/check-source-without-tests.test.mjs shared/scripts/check-bug-repro.test.mjs shared/scripts/gate-hook.test.mjs`
4. **`README.md`:**
   * Add a `## Test Guards` section documenting:
     * All four scripts and `shared/scripts/test-guards-lib.mjs` with local CLI examples, exit codes, JSON contract, and `/land` usage.
     * `shared/templates/CODING_STANDARDS.md` link (`[CODING_STANDARDS.md](shared/templates/CODING_STANDARDS.md)`), design spec link (`[design spec](docs/designs/test-guards.md)`), and links to `claude-stop-hook.json`, `pre-push-gate.sh`, and `test-guards.yml`.
     * Local hook installation, coexistence note with `security-guard`'s `pre-push` hook, and rollback instructions (`delete <hooks-dir>/pre-push` and `git config --local --unset kinasr.gateHookPath`).
     * Updated Local Validation command listing all test files explicitly.

### Risks & Trade-Offs

*   **Regex assertion counting vs. full AST parsing:** Regex counting with comment stripping can miss assertions inside multi-line template helpers or miscount unusual string literals containing `expect(`. *Mitigation:* Zero npm dependencies and instant execution across 4 languages outweigh AST parser weight; repos with custom assertion helpers configure `assertionPatterns.custom`, and human/PR review handles edge cases via `Test-Removal:`.
*   **Repro-first worktree dependency resolution:** A fresh `base_sha` detached worktree does not include gitignored directories like `node_modules` or `.venv`. *Mitigation:* Run `HEAD` tests directly in `--cwd` when `--cwd` is clean and matches `head_sha`, pass `NODE_PATH` pointing to `<cwd>/node_modules` for the `base_sha` worktree when present, and let callers pass custom `--test-cmd` (e.g., activating `.venv` or setting env vars).
*   **Shell injection in GitHub Actions / `--test-cmd`:** Interpolating PR bodies or filenames directly into shell strings is unsafe. *Mitigation:* `check-test-removal.mjs` accepts `--pr-body-file` and `PR_BODY` env var (used in `shared/templates/test-guards.yml`); `check-bug-repro.mjs` runs auto-detected runners with `shell: false` and explicit argument arrays, and passes `TEST_FILES` / `TEST_FILES_JSON` env vars to custom `--test-cmd`.
*   **Existing `pre-push` hook collision (`security-guard.mjs` vs. `gate-hook.mjs`):** Both write `<hooks-dir>/pre-push`. *Mitigation:* Both use distinct sentinels (`# kinasr-security-guard-shim` and `# kinasr-gate-hook-shim`) and refuse to overwrite an unrecognized hook without `--force`, with README instructions showing a two-line wrapper hook when developers want both on `pre-push`.
*   **`PLANNER_TERMS` scan over `shared/**`:** `scripts/validate-repo.mjs` fails on any substring hit in ANY file under `shared/**` (including comments and tests). *Mitigation:* Zero planner-specific terms in any file under `shared/scripts/` or `shared/templates/`.
*   **Windows CI compatibility:** Shell globs, POSIX symlinks, CRLF line endings, and git worktree file locks behave differently on Windows. *Mitigation:* Explicit test file list in `.github/workflows/validate.yml`, `process.execPath` in tests, `\r\n` -> `\n` normalization, `/` path normalization, and `rmSync` with `maxRetries` after `git worktree remove --force`.

---

## Planned Touched Files

- `docs/designs/test-guards.md`
- `shared/scripts/test-guards-lib.mjs`
- `shared/scripts/check-test-removal.mjs`
- `shared/scripts/check-test-removal.test.mjs`
- `shared/scripts/check-source-without-tests.mjs`
- `shared/scripts/check-source-without-tests.test.mjs`
- `shared/scripts/check-bug-repro.mjs`
- `shared/scripts/check-bug-repro.test.mjs`
- `shared/scripts/gate-hook.mjs`
- `shared/scripts/gate-hook.test.mjs`
- `shared/templates/claude-stop-hook.json`
- `shared/templates/pre-push-gate.sh`
- `shared/templates/test-guards.yml`
- `shared/templates/CODING_STANDARDS.md`
- `scripts/validate-repo.mjs`
- `scripts/validate-repo.test.mjs`
- `.github/workflows/validate.yml`
- `README.md`

---

## Verification Command

```sh
node scripts/validate-repo.mjs && node --test scripts/validate-repo.test.mjs shared/scripts/*.test.mjs
```

---

## Ordered Slices

1. **Slice 1 — Shared helper library & test-removal justification check (`AC1` partial, `AC2`):**
   - **Target files:** `shared/scripts/test-guards-lib.mjs`, `shared/scripts/check-test-removal.mjs`, `shared/scripts/check-test-removal.test.mjs`
   - **Goal:** Implement hardened Git/diff/config/multi-language classifier & comment-stripped assertion counter helpers in `test-guards-lib.mjs`, plus `check-test-removal.mjs` (deleted test files, rename-aware net-removed assertions, `Test-Removal: <reason>` extraction from PR body/file/`PR_BODY`/commit trailers outside code fences, `--json`, exit codes `0`/`1`/`4`) and comprehensive `node --test` unit tests across JS/TS, Python, Go, Rust, config overrides, renames, placeholder rejection, and error cases.

2. **Slice 2 — Source-without-tests warning check (`AC1` partial, `AC4`):**
   - **Target files:** `shared/scripts/check-source-without-tests.mjs`, `shared/scripts/check-source-without-tests.test.mjs`
   - **Goal:** Implement non-blocking `check-source-without-tests.mjs` (exit `0` with `status: "WARN"|"PASS"` across JS/TS, Python, Go, Rust including inline Rust `#[cfg(test)]`, ignoring docs/config/lockfiles/pure deletions, `--config`, `--json`, exit `4` on usage/git errors) and `node --test` unit tests.

3. **Slice 3 — Bug repro-first check (`AC1` partial, `AC3`):**
   - **Target files:** `shared/scripts/check-bug-repro.mjs`, `shared/scripts/check-bug-repro.test.mjs`
   - **Goal:** Implement `check-bug-repro.mjs` (`--ticket-type` gating, added/modified test detection, `HEAD` pass check, isolated detached `os.tmpdir()` `base_sha` worktree overlay of PR test files + `--extra-path`, `NODE_PATH` reuse, auto-detect test commands with `shell: false` plus custom `--test-cmd` with `TEST_FILES`/`TEST_FILES_JSON`, `ENOENT`/timeout -> exit `4`, Windows-safe unconditional worktree cleanup, `--json`, exit codes `0`/`1`/`4`) and `node --test` unit tests covering passing repro, already-passing-on-base fail, failing-on-HEAD fail, no-tests fail, non-bug skip, `--extra-path`, and worktree cleanup.

4. **Slice 4 — Gate hook runner/installer & copyable templates (`AC1` complete, `AC5`, `AC6` partial):**
   - **Target files:** `shared/scripts/gate-hook.mjs`, `shared/scripts/gate-hook.test.mjs`, `shared/templates/claude-stop-hook.json`, `shared/templates/pre-push-gate.sh`, `shared/templates/test-guards.yml`, `shared/templates/CODING_STANDARDS.md`
   - **Goal:** Implement `gate-hook.mjs` (`run`, `claude-stop` with `stop_hook_active` loop guard and JSON block output, `pre-push` skipping empty/delete-only pushes, `install-hook` cooperative POSIX shim with `--print`/`--force`, `kinasr.gateCmd`/`KINASR_GATE_CMD` default `npm run gate`, global `core.hooksPath` safety, and `security-guard` sentinel collision check), author all four templates (keeping `pre-push-gate.sh` byte-identical to `PRE_PUSH_GATE_SHIM`), and add `node --test` unit tests verifying all subcommands, loop guard, shim parity, and template validity.

5. **Slice 5 — Validator extension, CI workflow, and README documentation (`AC6` complete, `AC7`):**
   - **Target files:** `scripts/validate-repo.mjs`, `scripts/validate-repo.test.mjs`, `.github/workflows/validate.yml`, `README.md`
   - **Goal:** Extend `scripts/validate-repo.mjs` to validate `shared/templates/` pointers (`.md`, `.json`, `.sh`, `.yml`, `.yaml`) with traversal/extension/planner-term tests in `scripts/validate-repo.test.mjs`, update `.github/workflows/validate.yml` to execute all test files explicitly (Windows-safe), and update `README.md` with full Test Guards documentation, local/CI/`/land` usage, hook rollback/coexistence, and links to `shared/templates/CODING_STANDARDS.md` and `docs/designs/test-guards.md`.

# Test Guards: Deterministic Checks Replacing `tdd` (`Kinasr/skills` #54)

*   **Author:** kinasr
*   **Status:** Draft
*   **Date:** 2026-12-19

---

## Overview

Test Guards delivers four separate, zero-dependency Node.js 20+ CLI scripts under `shared/scripts/` (backed by one shared helper library `shared/scripts/test-guards-lib.mjs`), four copyable templates under `shared/templates/`, validator support for `shared/templates/`, and local/CI documentation in [`README.md`](../../README.md).

It replaces the removed prose `tdd` discipline (not present in the current tree; recorded as superseded in `README.md` by this change) with deterministic, fast checks requiring only built-in `node:*` modules (plus Git 2.31+ for git-backed checks and `rev-parse`/`config` options such as `--end-of-options` and `--show-scope`). All scripts run across Linux, macOS, and Windows, emit distinct exit codes and bounded `schema: 1` JSON output (`--json`), and remain planner-agnostic (containing zero planner-specific terms enforced by [`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs)) and tracker-optional so developers, GitHub Actions CI, and `/land` ([#55](https://github.com/Kinasr/skills/issues/55)) can invoke them directly.

---

## Objective

Replace prose TDD rules with separate, zero-dependency Node.js 20+ per-check scripts under `shared/scripts/` (`check-test-removal.mjs`, `check-source-without-tests.mjs`, `check-bug-repro.mjs`, `gate-hook.mjs`, and shared helper `test-guards-lib.mjs`), copyable hook, CI, and review-time `CODING_STANDARDS.md` templates under `shared/templates/`, validator support for `shared/templates/` in [`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs), and usage docs in [`README.md`](../../README.md).

---

## Acceptance Criteria

*   **AC1:** Separate per-check zero-dependency Node.js 20+ scripts live under `shared/scripts/` (gate hook runner/installer, bug repro-first check, test-removal justification check, and source-without-tests warning check, plus shared helper `test-guards-lib.mjs`), each with `node --test` unit tests and documented local and CI usage.
*   **AC2:** The test-removal justification check fails (`exit 1`) when a test file is deleted or a changed test file has a net-removed assertion (across built-in JS/TS, Python, Go, and Rust defaults or configured overrides) without a valid `Test-Removal: <reason>` line in the PR body or a commit trailer, and passes (`exit 0`) when a non-empty reason is supplied.
*   **AC3:** The repro-first check for `bug` PRs overlays the PR's added/changed test files onto `base_sha` in an isolated worktree and runs the configured/detected test command: it fails (`exit 1`) if those tests already pass on `base_sha`, fail on `HEAD`, or if no test files changed, and passes (`exit 0`) when they fail on `base_sha` and pass on `HEAD`.
*   **AC4:** The source-without-tests check warns (non-blocking `exit 0`, `status: "WARN"`) when source files are added or modified without any test file being added or modified across built-in JS/TS, Python, Go, and Rust defaults or configured overrides.
*   **AC5:** Copyable templates live under `shared/templates/` for: (a) a Claude Code `Stop` hook config (running the configurable gate command, default `npm run gate`, with `stop_hook_active` loop guard), (b) a cooperative Git `pre-push` hook shim, and (c) a reusable GitHub Actions workflow running the PR checks.
*   **AC6:** `shared/templates/CODING_STANDARDS.md` covers the 5 review-time rules (highest seam, one test per invariant, deleting/updating obsolete tests only with a `Test-Removal:` reason, no tautological assertions, and no mock drift) and is linked from [`README.md`](../../README.md).
*   **AC7:** [`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs) (and [`scripts/validate-repo.test.mjs`](../../scripts/validate-repo.test.mjs)) validates `shared/templates/` pointers alongside `shared/references/` and `shared/scripts/`, enforces zero symlinks and zero planner-only terms across `shared/**`, and [`.github/workflows/validate.yml`](../../.github/workflows/validate.yml) runs all new unit tests explicitly in CI across Linux, macOS, and Windows.

---

## The Problem

1.  **Prose TDD instructions do not prevent silent test regressions:** Coding agents governed only by prose instructions can delete or comment out assertions to turn failing tests green, edit source files with no test changes, claim completion without running the gate command, or submit bug fixes with regression tests that already pass on the unfixed base commit.
2.  **No shared deterministic test-guard scripts exist:** [`shared/scripts/security-guard.mjs`](../../shared/scripts/security-guard.mjs) ([#53](https://github.com/Kinasr/skills/issues/53)) covers secrets, key files, Sensitive Set paths (`.env*`, `AGENTS.md`, `CLAUDE.md`, `.agents/`, `.claude/`, `.githooks/`, `.github/workflows/`, `.github/actions/`, `.gitattributes`, `.gitmodules`), symlink/submodule modes (`120000`/`160000`), and Git config/hook integrity drift (changes to local/worktree Git config, `info/exclude`, `info/attributes`, or hooks). Test-suite integrity and gate enforcement remain uncovered for local hooks, CI, and `/land` ([#55](https://github.com/Kinasr/skills/issues/55)).
3.  **No validated shared template directory exists:** [`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs) recognizes only `shared/references/*.md` and `shared/scripts/*.mjs`. Downstream workflows and [`README.md`](../../README.md) need a validated flat `shared/templates/` directory for `CODING_STANDARDS.md`, hook configs, and reusable CI workflows.

---

## Goals & Non-Goals

### Goals

*   Deliver four separate per-check ES module scripts (`check-test-removal.mjs`, `check-source-without-tests.mjs`, `check-bug-repro.mjs`, `gate-hook.mjs`) backed by `test-guards-lib.mjs` under `shared/scripts/`.
*   Provide built-in multi-language defaults for **JS/TS**, **Python**, **Go**, and **Rust**, with explicit `--config <path>` JSON overrides.
*   Keep [`shared/scripts/security-guard.mjs`](../../shared/scripts/security-guard.mjs) completely untouched to preserve its single-file packaging contract; mirror only the minimal Git hardening subset inside `test-guards-lib.mjs`.
*   Ship four copyable templates under `shared/templates/`: `CODING_STANDARDS.md`, `claude-stop-hook.json`, `pre-push-gate.sh`, and `test-guards.yml` (`gate-hook.mjs` loads `shared/templates/pre-push-gate.sh` directly as the single source of truth).
*   Extend [`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs), [`.github/workflows/validate.yml`](../../.github/workflows/validate.yml), and [`README.md`](../../README.md).

### Non-Goals

*   Full AST parsing per language (zero external dependencies; a compact character-state comment/string scanner plus regex assertion matching handles common idioms fast).
*   Requiring any npm dependency, tracker CLI (`gh`/`glab`), or specific test runner.
*   Creating a standalone `test-guards` skill or modifying [`shared/scripts/security-guard.mjs`](../../shared/scripts/security-guard.mjs).
*   Hard-failing PRs on `check-source-without-tests.mjs` (that check always exits `0` on `WARN`).

---

## Critical User Journeys (CUJs)

### CUJ 1: Catching Unjustified Assertion Removal in CI or `/land`

*   **Given:** A PR deletes a test file, renames a test file to a non-test path, comments out assertions with `/* ... */`, or removes assertions without adding replacements.
*   **When:** CI (or `/land`) invokes `node shared/scripts/check-test-removal.mjs --base <base> --head <head> --pr-body-file <file> --json`.
*   **Then:** Without a valid `Test-Removal: <reason>` line outside fenced code blocks, HTML comments, and indented code blocks (in PR body or a commit in `<base>..<head>`), it exits `1` (`status: "FAIL"`) listing each violation. With a non-empty reason, it exits `0` (`status: "PASS"`, `justified: true`) while still reporting the findings and `justifications[]` for human reviewers.

### CUJ 2: Verifying Repro-First Discipline on a `bug` PR

*   **Given:** A PR for a `bug` ticket fixes a defect and adds or edits a test file covering the bug.
*   **When:** CI (or `/land`) invokes `node shared/scripts/check-bug-repro.mjs --base <base> --head <head> --ticket-type bug --json`.
*   **Then:** It runs the test command on `HEAD` (must pass) and on an isolated detached `os.tmpdir()` worktree at `merge-base` with only the PR's added/modified test files (plus any `--extra-path` regular files) overlaid (must fail with a non-runner/non-timeout error). It exits `0` only if both hold, `1` if tests already pass on `base`, fail on `HEAD`, or no test files changed, and `4` on invalid config, missing runner, `ENOENT`, `pytest` exit `5` (no tests collected), or timeout.

### CUJ 3: Non-Blocking Source-Without-Tests Signal

*   **Given:** A PR modifies source files (`A`/`M`/`T`) without adding or modifying any test file (and no inline Rust `#[cfg(test)]` edits).
*   **When:** CI or a developer invokes `node shared/scripts/check-source-without-tests.mjs --base <base> --head <head> --json`.
*   **Then:** It exits `0` with `status: "WARN"` listing the changed source files so CI can emit a `::warning::` annotation without blocking merges.

### CUJ 4: Local Gate Enforcement via Claude Code `Stop` & Git `pre-push` Hooks

*   **Given:** A developer installs `shared/templates/claude-stop-hook.json` in `.claude/settings.json` (or `~/.claude/settings.json`) and/or runs `node <plugin-root>/shared/scripts/gate-hook.mjs install-hook`.
*   **When:** Claude attempts to stop after editing code or the developer runs `git push` (non-delete ref updates).
*   **Then:** The gate command (default `npm run gate`) runs unless skipped by `stop_hook_active: true` (preventing infinite loops), an unchanged clean-tree pass stamp (`claude-stop` only unless `--no-cache`), or empty/delete-only `pre-push` stdin. Failures block stopping via Claude's JSON `{ "decision": "block", "reason": "..." }` response or abort `git push` with exit `1` (cooperatively bypassable via `git push --no-verify`).

---

## Technical Plan

### 1. Component Architecture

```text
  Local Dev / Claude Code        CI (GitHub Actions)       /land (#55)
     │                              │                         │
     │ Stop / pre-push hook         │ reusable workflow       │ --json CLI calls
     ▼                              ▼                         ▼
  ┌──────────────────────┐  ┌──────────────────────┐  ┌─────────────────────────┐
  │ gate-hook.mjs        │  │ check-test-removal   │  │ check-source-without-   │
  │ run / claude-stop /  │  │ .mjs                 │  │ tests.mjs               │
  │ pre-push /           │  │ (exit 0 / 1 / 4)     │  │ (exit 0 PASS|WARN / 4)  │
  │ install-hook         │  └──────────┬───────────┘  └────────────┬────────────┘
  └──────────┬───────────┘             │                           │
             │              ┌──────────┴───────────┐               │
             └─────────────►│ check-bug-repro.mjs  │               │
                            │ (exit 0 / 1 / 4)     │               │
                            └──────────┬───────────┘               │
                                       ▼                           ▼
                                 test-guards-lib.mjs
                                 (hardened git, merge-base, config loader,
                                  character-state comment/string scanner,
                                  multi-lang classifiers, JSON envelope)

  shared/templates/ (flat directory; no subdirectories)
   ├── CODING_STANDARDS.md      (5 review-time standards; linked from README.md)
   ├── claude-stop-hook.json    (Claude Code Stop hook config snippet)
   ├── pre-push-gate.sh         (single source of truth loaded by gate-hook.mjs)
   └── test-guards.yml          (reusable GitHub Actions workflow template)
```

### 2. Exit-Code Contract & Boundary with `security-guard.mjs`

| Exit Code | Constant | Meaning |
| --- | --- | --- |
| `0` | `EXIT_CODES.OK` | Check passed, warned non-blockingly (`WARN`), skipped cleanly (`SKIPPED`), or `claude-stop` issued a JSON `decision: "block"` response |
| `1` | `EXIT_CODES.FAIL` | Blocking check failure (`DELETED_TEST_FILE`, `NET_ASSERTIONS_REMOVED`, `NO_TEST_FILES_CHANGED`, `HEAD_TESTS_FAILED`, `BASE_TESTS_PASSED`, or non-zero gate failure in `run` / `pre-push`) |
| `4` | `EXIT_CODES.ERROR` | Operational/input error (bad flags, invalid `--config`, missing/non-commit ref, Git `< 2.31`, bare repo, `ENOENT`/timeout/missing runner, `pytest` exit `5`, symlink/gitlink overlay, existing `pre-push` hook without `--force`, invalid JSON stdin) |

*   **Exit `2` remains reserved** for Git integrity drift / `REVIEWER_WRITE` in [`shared/scripts/security-guard.mjs`](../../shared/scripts/security-guard.mjs).
*   **Single-file boundary:** `shared/scripts/security-guard.mjs` is intentionally left untouched (preserving its zero-relative-import single-file invariant). `test-guards-lib.mjs` mirrors only the minimal unexported helpers needed (`GIT_GLOBAL_PREFIX` including `-c core.bigFileThreshold=512m`, `GIT_DIFF_SUFFIX` including `--src-prefix=a/` and `--dst-prefix=b/`, `checkGitVersion` >= 2.31, bare-repo check, `normalizeRepoPath`, `getConfiguredHooksPath`, `isVersionedCachePath`, and `isMainModule` using `node:url`).
*   **Distinct `schema: 1` envelope rationale:** `security-guard.mjs` emits `{ schema, status, guardExitCode, mode, overridesApplied, totalFindings, truncated, findings }` for snapshot-backed security scans. Test Guards defines a check-oriented `schema: 1` envelope so `/land` (#55) can parse all four stateless test checks uniformly (exact schema in §4).

### 3. Shared Helper Library (`shared/scripts/test-guards-lib.mjs`)

Imports only built-in `node:*` modules: `node:child_process`, `node:crypto`, `node:fs`, `node:os`, `node:path`, `node:url`. Exports:

1.  **Constants:** `EXIT_CODES` (`{ OK: 0, FAIL: 1, ERROR: 4 }`), `SCHEMA_VERSION` (`1`), `MAX_FINDINGS` (`50`), `MAX_LOG_TAIL_LINES` (`40`), `MAX_LOG_TAIL_BYTES` (`12288`), `MAX_TEXT_BLOB_BYTES` (`2 * 1024 * 1024`), `ZERO_OID_REGEX` (`/^0{40}(?:0{24})?$/`), `HEX_OID_REGEX` (`/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i`).
2.  **Hardened Git Helpers:**
    *   `GIT_GLOBAL_PREFIX`: `['--no-optional-locks', '--no-replace-objects', '--literal-pathspecs', '-c', 'core.quotepath=false', '-c', 'color.ui=never', '-c', 'core.fsmonitor=false', '-c', 'core.bigFileThreshold=512m', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.relative=false', '-c', 'diff.ignoreSubmodules=none', '-c', 'log.showSignature=false']`.
    *   `GIT_DIFF_SUFFIX`: `['--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/']`.
    *   Every `spawnSync('git', ...)` call uses `windowsHide: true`, explicit arg arrays (no shell), `maxBuffer: 64 * 1024 * 1024` (catching `ENOBUFS` and throwing a descriptive exit-`4` error), and `--end-of-options` before user-supplied refs/ranges.
    *   `checkGitVersion(cwd)`: enforces Git `>= 2.31` (exit `4` otherwise).
    *   `resolveRepoContext(cwd)`: verifies Git `>= 2.31`, rejects bare repos (`git rev-parse --is-bare-repository === 'true'`), resolves `repoRoot` (`--show-toplevel`), `gitDir` (`--git-dir`), `gitCommonDir` (`--git-common-dir`), and `configuredHooksPath` via `git config --type=path --show-scope --get --null core.hooksPath` (mirroring `security-guard.mjs`: returns `{ path, scope }` or `null`).
    *   `resolveBaseHead(cwd, { base, head = 'HEAD', exactBase = false })`: verifies both refs with `git rev-parse --verify --end-of-options <ref>^{commit}` (rejecting missing or flag-like invalid refs with exit `4`). Unless `exactBase` is `true`, computes `effectiveBase` via `git merge-base --end-of-options <baseSha> <headSha>` (mapping exit `1` unrelated histories to exit `4` `NO_MERGE_BASE` suggesting `--exact-base`) so upstream advances on `main` never create reverse diffs or spurious `DELETED_TEST_FILE` hits. Returns `{ baseRef, headRef, baseSha, headSha, effectiveBase }`.
    *   `listChangedFiles(cwd, baseSha, headSha, { detectRenames = false } = {})`: runs `git diff --name-status [--no-renames | -M90%] -z <GIT_DIFF_SUFFIX> --end-of-options <baseSha> <headSha>`. Parses NUL-delimited tokens cleanly; for `R<score>` entries (when `detectRenames: true`), consumes two path tokens (`oldPath`, `newPath`) returning `{ status: 'R', similarity, oldPath, path: newPath }`; for `D`/`A`/`M`/`T`, returns `{ status, path, oldPath: null }`.
    *   `getFileModesAtRef(cwd, ref, paths)`: short-circuits to an empty `Map` when `paths.length === 0` (avoiding listing the full root tree); otherwise inspects blob modes via `git ls-tree -z --end-of-options <ref> -- <paths...>` so `120000` (symlink) and `160000` (gitlink/submodule) are detected accurately.
    *   `getFileBufferAtRef(cwd, ref, filePath)`: runs `git show --end-of-options <ref>:<filePath>` with `encoding: null` returning a raw `Buffer` (preserving binary fixtures untouched).
    *   `getCommitMessages(cwd, baseSha, headSha)`: runs `git log -z --format=%H%x1f%B --end-of-options <baseSha>..<headSha>`, returning `[{ sha, shortSha: sha.slice(0, 7), message }]`.
    *   `normalizeRepoPath(rawPath)`: normalizes `\` to `/`, strips leading `./`, rejects empty strings, NUL bytes, drive letters/absolute paths, and `..` segments.
    *   `isMainModule(metaUrl, argv1)`, `isVersionedCachePath(scriptPath)`, `truncateLogTail(rawText)` (strips ANSI escape codes, keeps last `40` lines AND last `12288` UTF-8 bytes, prepending `[...truncated]\n` if truncated).
3.  **Strict Config Loader (`loadConfig(configPath)`):**
    *   No default auto-discovered config filename; config is loaded only when `--config <path>` is passed (resolved relative to `process.cwd()`).
    *   Validation rules (any violation exits `4`):
        *   Root must be a plain JSON object; unknown keys rejected.
        *   `extendDefaults`: optional `boolean` (default `true`). Governs **all** pattern keys (`testPatterns`, `sourcePatterns`, `ignorePatterns`, and `assertionPatterns.{js,python,go,rust}`). When `false`, only explicitly supplied arrays are active (missing keys default to empty `[]`).
        *   `testPatterns`, `sourcePatterns`, `ignorePatterns`: optional arrays of non-empty valid regex strings compiled with no `g`/`y` flags.
        *   `assertionPatterns`: optional plain object allowing only keys `js`, `python`, `go`, `rust`, `custom` (each an array of non-empty valid regex strings; `custom` applies to every test file regardless of language).
        *   `gateCmd`, `testCmd`: optional non-empty strings.
        *   `reproTimeoutMs`: optional positive integer (`>= 1`).
    *   **Classification precedence (`classifyFile(repoPath, config)`):** `ignorePatterns` > `testPatterns` > `sourcePatterns` > `other` (exception: a custom `testPatterns` entry explicitly matches even if its extension would otherwise match a built-in non-code ignore rule only when `ignorePatterns` doesn't match it; document clearly that `ignorePatterns` always wins, so repos using YAML/JSON test files override `ignorePatterns` when `extendDefaults: false` or match non-ignored paths).
4.  **Built-in Multi-Language Defaults (Exact Regexes):**
    *   **Built-in `ignorePatterns` (case-insensitive on basenames where noted, anchored to repo-relative POSIX paths):**
        *   `/\.(?:md|txt|rst|json|ya?ml|toml|lock|snap|svg|png|jpe?g|gif|ico|pdf|woff2?|ttf)$/i`
        *   `/(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|go\.sum|poetry\.lock|\.gitignore|\.gitattributes|\.editorconfig)$/i`
        *   `/(?:^|\/)LICENSE(?:\.[A-Za-z0-9_-]+)?$/i`
        *   `/^(?:\.github|\.agents|\.claude|docs)\//`
        *   `/(?:^|\/)(?:conftest\.py|__init__\.py)$/` (Python fixture/package helpers excluded from both test and source classification)
    *   **Built-in `testPatterns`:**
        *   `js`: `/(?:^|\/)(?:__tests__|tests?)\/.*\.(?:mjs|cjs|js|jsx|mts|cts|ts|tsx)$/i`, `/\.(?:test|spec)\.(?:mjs|cjs|js|jsx|mts|cts|ts|tsx)$/i`
        *   `python`: `/(?:^|\/)test_[^/]*\.py$/`, `/_test\.py$/`, `/(?:^|\/)tests?\/.*\.py$/`
        *   `go`: `/_test\.go$/`
        *   `rust`: `/(?:^|\/)tests\/.*\.rs$/`, `/(?:^|\/)tests\.rs$/`, `/_test\.rs$/`
        *   *(Note: helper/fixture files under `tests/` in JS/TS/Go/Rust can be excluded via `ignorePatterns` in `--config` if desired.)*
    *   **Built-in `sourcePatterns`:**
        *   `js`: `/\.(?:mjs|cjs|js|jsx|mts|cts|ts|tsx)$/i`
        *   `python`: `/\.py$/`
        *   `go`: `/\.go$/`
        *   `rust`: `/\.rs$/`
    *   **Language Detection (`detectLanguage(repoPath)`):** returns `'js' | 'python' | 'go' | 'rust' | 'other'`. For `'other'` test files (matched via custom `testPatterns`), only `assertionPatterns.custom` runs.
    *   **Character-State Code Stripper (`stripCommentsAndStrings(source, language)`):**
        *   Zero-dependency single-pass scanner replacing comment interiors and string literal interiors with spaces while preserving newlines (so line numbers remain exact for `#[cfg(test)]` spans and Python `^\s*assert\b`!).
        *   Handles: JS/TS/Go/Rust `//` line comments and `/* ... */` block comments (nested `/* ... */` depth-tracked in `rust` mode), `"..."` strings with `\` escapes; `'...'` char/string literals in JS/TS/Go/Python; in `rust` mode, consumes `'` **only** when matching a valid char or byte literal (`'x'`, `'\n'`, `'\x41'`, `'\u{...}'`, `b'x'`) so lifetimes (`'a`, `'static`, `'_'`) never swallow the rest of the file; Rust raw strings (`r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#` ignoring `\` escaping); JS template literals `` `...` `` (keeping `${...}` code active with nested `{}` brace-depth tracking); Go raw strings `` `...` ``; Python `#` line comments, `"""..."""` / `'''...'''` triple-quoted strings, and `"..."` / `'...'` strings. (Residual JS regex-literal vs. division edge cases are noted in `## Risks & Limits`.)
        *   Also provides `isImportOnlyLine(line, language)` (JS: `/^\s*(?:import|export\s+\*?\s*from)\b/`, Python: `/^\s*(?:import|from)\s+/`, Go: `/^\s*import\b/`, Rust: `/^\s*use\s+/`).
        *   Also provides `findRustTestRanges(rawSource)` returning line ranges (`[startLine, endLine]`, 1-based inclusive) covered by `#![cfg(test)]` (whole file), `#[cfg(test)]`, and `#[cfg(all(test, ...))]` modules/items (brace-depth tracked on comment/string-stripped code, tracking paren/bracket depth so `;` inside `[u8; 4]` never aborts while out-of-line `#[cfg(test)] mod tests;` at depth 0 aborts cleanly).
    *   **Built-in `assertionPatterns` (applied per non-import line on stripped code, counting all non-overlapping matches via per-call `g` clone):**
        *   `js`: `/\bexpect\s*\(/`, `/\bassert(?:\.[A-Za-z0-9_]+)*\s*\(/`, `/\bshould(?:\.[A-Za-z0-9_]+)?\s*\(/`
        *   `python`: `/^\s*assert\b/`, `/\bself\.assert[A-Za-z0-9_]*\s*\(/`, `/\bpytest\.(?:raises|warns|approx)\s*\(/`
        *   `go`: `/\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/`, `/\b(?:assert|require)\.[A-Za-z0-9_]+\s*\(/`
        *   `rust`: `/\bassert!\s*\(/`, `/\bassert_eq!\s*\(/`, `/\bassert_ne!\s*\(/`, `/\bdebug_assert(?:_eq|_ne)?!\s*\(/`, `/#\[should_panic\b/`, `/#\[(?:[A-Za-z0-9_]+::)*test\b/`
        *   *(For non-test `.rs` files such as `src/*.rs`, assertion counting restricts strictly to lines inside `findRustTestRanges()`.)*

### 4. Exact `--json` Output Contract (`schema: 1`)

When `--json` is passed, **every** exit code — including exit `4` (`ERROR`) — writes exactly one valid JSON object to `stdout` (no duplicate prose error on `stderr`; warnings/notices may go to `stderr`):

```json
{
  "schema": 1,
  "check": "check-test-removal | check-source-without-tests | check-bug-repro | gate-hook",
  "status": "PASS | WARN | FAIL | SKIPPED | ERROR",
  "summary": "<one-line human summary>",
  "base": "<resolved effectiveBase sha | null>",
  "head": "<resolved headSha | null>",
  "findings": [],
  "totalFindings": 0,
  "truncated": false,
  "error": null
}
```

*   On exit `4` (`ERROR`): `status: "ERROR"`, `error: { code: "<ERROR_CODE>", message: "<concise message>" }`, `findings: []`, `totalFindings: 0`, `truncated: false`.
*   **Per-check `findings[]` item shape, sort order, and extra top-level fields:**

| Script (`check`) | `findings[]` Fields (Sorted Deterministically Before Cap 50) | Extra Top-Level Fields |
| --- | --- | --- |
| `check-test-removal` | `{ code: "DELETED_TEST_FILE" \| "NET_ASSERTIONS_REMOVED" \| "NET_SKIP_DIRECTIVES_ADDED", path, oldPath, language, ... }` sorted by `(code, path)` (`NET_SKIP_DIRECTIVES_ADDED`, added in `#88`, carries `baseSkips`, `headSkips`, `netSkipDelta`) | `justified: boolean`, `justifications: [{ source: "pr-body" \| "commit:<7-hex>", reason }]`, `unscopedWaiver: boolean` (true when a single unscoped justification covers `> 1` finding) |
| `check-source-without-tests` | `{ code: "SOURCE_WITHOUT_TESTS", path, status, language, message }` sorted by `path` | `changedSourceFiles: string[]`, `changedTestFiles: string[]` |
| `check-bug-repro` | `{ code: "NO_TEST_FILES_CHANGED" \| "HEAD_TESTS_FAILED" \| "BASE_TESTS_PASSED", path: string \| null, message }` sorted by `(code, path ?? "")` | `testFiles: string[]`, `extraPaths: string[]`, `command: string`, `headExitCode: number \| null`, `baseExitCode: number \| null`, `headLogTail: string`, `baseLogTail: string` |
| `gate-hook` (`run --json`) | `{ code: "GATE_FAILED", path: null, message }` | `command: string`, `exitCode: number \| null`, `durationMs: number`, `logTail: string` (`base: null`, `head: null`) |

### 5. Per-Check CLI Contracts

All scripts implement strict manual `argv` parsing (`--flag value` and `--flag=value`; unknown flags, missing values, and unexpected positional arguments exit `4`) and `--help` / `-h` (exits `0`).

#### 5.1 `shared/scripts/check-test-removal.mjs` (`AC1`, `AC2`)

*   **CLI Flags:** `--base <ref>` (required), `--head <ref>` (default `HEAD`), `--exact-base`, `--cwd <dir>` (default `process.cwd()`), `--config <path>`, `--pr-body-file <path>` (optional; falls back to `process.env.PR_BODY` only when omitted — no inline `--pr-body` flag), `--json`, `--help`/`-h`.
*   **Justification Extraction (`Test-Removal: <reason>`):**
    *   Scans PR body text (from `--pr-body-file` or `PR_BODY`) and every commit message in `getCommitMessages(effectiveBase, headSha)`.
    *   Before matching, strips CommonMark fenced code blocks (`` ``` `` or `~~~`, closed by matching fence char of `>=` opening length), HTML comments (`<!-- ... -->`), and lines indented by `>= 4` spaces or a tab (so template placeholders and quoted examples never match).
    *   Matches `^[ \t]{0,3}Test-Removal:[ \t]*(.+)$` (case-insensitive key, `\r\n` normalized).
    *   Rejects trimmed reasons whose lowercased exact value is empty or in `{"-", "n/a", "none", "tbd", "todo", "<reason>"}`.
    *   Caps stored `reason` with `reason.slice(0, 200)`.
*   **Detection Rules:**
    *   Calls `listChangedFiles(repoRoot, effectiveBase, headSha, { detectRenames: true })` (`-M90%`). Renames `< 90%` similarity emit `D` + `A` and trigger `DELETED_TEST_FILE`.
    *   Status `D`: if `classifyFile(path)` is `test` (or `.rs` blob at `effectiveBase` contains `findRustTestRanges().length > 0`), emit `DELETED_TEST_FILE` with `baseAssertions` counted from `effectiveBase` blob (`headAssertions: 0`, `netDelta: -baseAssertions`).
    *   Status `R`:
        *   If `oldPath` is `test` and `path` is NOT `test`: emit `DELETED_TEST_FILE` (`oldPath`, `path`, `baseAssertions` from `effectiveBase:oldPath`).
        *   If both are `test` (or `oldPath` is `.rs` with `#[cfg(test)]`): compare `baseAssertions` (`effectiveBase:oldPath`) vs. `headAssertions` (`headSha:path`) and emit `NET_ASSERTIONS_REMOVED` when `headAssertions < baseAssertions`.
    *   Status `M` (or `T` changing regular file): if `classifyFile(path)` is `test`, or `.rs` with `#[cfg(test)]` in `effectiveBase`, compare full stripped blobs (`effectiveBase:path` vs `headSha:path`) and emit `NET_ASSERTIONS_REMOVED` when `headAssertions < baseAssertions`.
    *   Across `D`, `R`, and `M`/`T`: inspect blob modes via `getFileModesAtRef` (skipping `120000` symlinks and `160000` gitlinks with a `stderr` notice rather than crashing on `git show`), and skip content scanning with a `stderr` notice for blobs exceeding `MAX_TEXT_BLOB_BYTES` (2 MiB) or containing NUL bytes (`DELETED_TEST_FILE` still flags deleted test files even when content scanning is skipped).
    *   Never compensates deleted assertions in one file with added assertions in an unrelated newly added (`A`) file.
    *   When `justified: true`, `findings[]` stays populated (and `unscopedWaiver: true` is set if `findings.length > 1`).
*   **Exit Codes:** `0` (`PASS`: zero violations, or violations present with `>= 1` valid `Test-Removal: <reason>`), `1` (`FAIL`: violations with zero valid justifications), `4` (`ERROR`).

#### 5.2 `shared/scripts/check-source-without-tests.mjs` (`AC1`, `AC4`)

*   **CLI Flags:** `--base <ref>` (required), `--head <ref>` (default `HEAD`), `--exact-base`, `--cwd <dir>` (default `process.cwd()`), `--config <path>`, `--json`, `--help`/`-h`.
*   **Logic:**
    *   Calls `listChangedFiles(repoRoot, effectiveBase, headSha, { detectRenames: false })` (`--no-renames`).
    *   Considers only `A`, `M`, `T` entries (ignores pure deletions `D`; `C` is not emitted under `--no-renames`).
    *   Classifies each path via `classifyFile(path, config)` (`ignorePatterns > testPatterns > sourcePatterns`).
    *   For `A`/`M`/`T` `.rs` files classified as `source`: checks whether the file contains `findRustTestRanges()` in `headSha` (for `A` or `T` turning into a regular file) or whether any changed hunk line in `effectiveBase..headSha` (`git diff --unified=0`) falls inside a `findRustTestRanges()` span in `effectiveBase` or `headSha` (for `M`). On `-U0` hunks: when `oldCount === 0` (pure insertion), check only `headSha` ranges; when `newCount === 0` (pure deletion), check only `effectiveBase` ranges. If matched, adds the file to `changedTestFiles` as well (covering edits to existing inline `#[cfg(test)]` blocks).
    *   If `changedSourceFiles.length > 0 && changedTestFiles.length === 0`: returns `status: "WARN"` and exits **`0`**. Otherwise returns `status: "PASS"` and exits **`0`**.
*   **Exit Codes:** `0` (`PASS` or `WARN`), `4` (`ERROR`).

#### 5.3 `shared/scripts/check-bug-repro.mjs` (`AC1`, `AC3`)

*   **CLI Flags:** `--base <ref>` (required unless `--ticket-type` is non-empty and lowercased `!== 'bug'`, in which case it exits `0` `SKIPPED` immediately without requiring git refs; if omitted or `""`, run check), `--head <ref>` (default `HEAD`), `--exact-base`, `--cwd <dir>` (default `process.cwd()`), `--ticket-type <type>`, `--test-cmd <cmd>` (reject empty `""` with exit `4`), `--extra-path <path>` (repeatable; single regular tracked file at `headSha` only, no globs/dirs/`..`), `--timeout-ms <ms>` (precedence: `--timeout-ms` > `config.reproTimeoutMs` > `300000`), `--config <path>`, `--json`, `--help`/`-h`.
*   **Test Command Resolution & Execution Safety:**
    *   Custom command (`--test-cmd` or `config.testCmd`): runs via platform shell (`shell: true`) with env vars `TEST_FILES` (newline-separated POSIX paths) and `TEST_FILES_JSON` (JSON array). No `{files}` string interpolation is performed (eliminating cross-OS shell escaping/injection hazards; callers read `TEST_FILES` or `TEST_FILES_JSON`).
    *   Auto-detected commands (when no custom command is given; markers checked in `repoRoot`):
        1.  If **all** changed test files are JS/TS (`*.mjs`, `*.cjs`, `*.js`) and **at least one** imports/requires `node:test` (works even when `package.json` is absent, as in `Kinasr/skills` itself!): run `process.execPath` with `['--test', ...jsTestFiles]` (`shell: false`).
        2.  Else if `package.json` exists with non-placeholder `scripts.test` (not `echo "Error: no test specified"`): on POSIX run `npm test` (`shell: false`); on Windows run `process.execPath` with `[process.env.npm_execpath, 'test']` (`shell: false`) when `npm_execpath` is set, else run `'npm.cmd test'` as a single command string with `shell: true` (avoiding Node 20 `DEP0190` args-with-shell warnings). *(Whole-suite caveat documented in `## Risks & Limits`.)*
        3.  Else if `pyproject.toml`, `pytest.ini`, or `setup.cfg` exists and Python test files changed: run `pytest` with `[...pyTestFiles]` (`shell: false`).
        4.  Else if `go.mod` exists and Go test files changed: compute unique package dirs (`.` for repo root, else `./<dir>`) and run `go` with `['test', ...pkgDirs]` (`shell: false`).
        5.  Else if `Cargo.toml` exists: run `cargo test` (`shell: false`). *(Whole-suite caveat documented in `## Risks & Limits`.)*
        6.  None matched: exit `4` (`ERROR`: ask for `--test-cmd`).
*   **Missing-Runner / Environment Error Classification (Applies Symmetrically to Step A & Step B):**
    *   Execute test commands via async `spawn` (not `spawnSync`) with `detached: true` on POSIX (`process.kill(-child.pid, 'SIGKILL')`) and `taskkill /T /F /PID <pid>` on Windows so timeouts and `SIGINT`/`SIGTERM` handlers cleanly terminate grandchild processes before worktree cleanup.
    *   Treated as `ERROR` (exit **`4`**, never `FAIL` or valid repro `PASS`): `result.error?.code === 'ENOENT'` or `'EINVAL'`, timeout (`result.error?.code === 'ETIMEDOUT'` or `result.signal`), POSIX exit `126`/`127`, Windows exit `9009` or output matching `is not recognized as an internal or external command`, or exit `5` (no tests collected) **only when the resolved runner is `pytest`**.
*   **Repro Execution Sequence:**
    1.  List changed files (`A`, `M`, `T`) via `listChangedFiles(repoRoot, effectiveBase, headSha, { detectRenames: false })` and filter `classifyFile(path) === 'test'`. If empty -> `FAIL` (`NO_TEST_FILES_CHANGED`, exit `1`).
    2.  Validate blob modes of all `testFiles` and `--extra-path` entries at `headSha` via `getFileModesAtRef`: reject missing entries, `120000` (symlink), `160000` (gitlink), or directories with exit `4`.
    3.  **Step A (`HEAD` must PASS):** When `currentHeadSha === headSha` and `git status --porcelain=v1 -z` is empty, execute directly inside `repoRoot` to reuse local deps. Otherwise create a detached `git worktree` under `fs.realpathSync(os.tmpdir())` (`kinasr-repro-head-`), attach temp dep links (below), run test command, and clean up unconditionally. Exit non-zero (excluding env errors above -> exit `4`) emits `FAIL` (`HEAD_TESTS_FAILED`, exit `1`, with `headLogTail`).
    4.  **Step B (`effectiveBase` with ONLY PR test files + `--extra-path` overlaid must FAIL):** Create a detached `git worktree` under `fs.realpathSync(os.tmpdir())` (`kinasr-repro-base-`). Inside `try { ... } finally { cleanupWorktree(...) }`:
        *   Before writing each overlay file, walk and `lstatSync` every parent directory **and** `lstatSync` the destination path itself inside `<baseWorktree>`; fail with exit `4` if any parent is a symlink or if the destination already exists as a symlink or non-regular file (preventing `status: T` symlink-follow overwrites). Write exact bytes from `getFileBufferAtRef(repoRoot, headSha, filePath)`.
        *   **Cross-OS Dependency Forwarding (handles ESM & CommonJS):**
            *   JS/TS: when `<repoRoot>/node_modules` exists and `<worktree>/node_modules` does not, create a temporary directory link (`fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir')`) strictly inside the `os.tmpdir()` worktree (outside the repo and git index; never mode `120000`), and **unlink it first** inside `finally` before `git worktree remove` (`unlinkSync`, falling back to non-recursive `rmdirSync` on Windows `EPERM`; if symlink creation hits `EPERM`, warn on `stderr` and fall back to prepending `<repoRoot>/node_modules/.bin` to `PATH` and setting `NODE_PATH` preserving existing value).
            *   Python: prepend `<repoRoot>/.venv/bin` (POSIX) or `<repoRoot>/.venv/Scripts` (Windows) to `PATH` when present.
            *   Rust: set `CARGO_TARGET_DIR` to `<repoRoot>/target` when unset and `<repoRoot>/target` exists.
        *   Run the exact same test command inside `<baseWorktree>`.
        *   If exit `0` -> `FAIL` (`BASE_TESTS_PASSED`, exit `1`, with both `headLogTail` and `baseLogTail`).
        *   If non-zero (and not an env/runner/timeout error) -> `PASS` (exit `0`).
    5.  **Cleanup (`finally` + `SIGINT`/`SIGTERM` handlers):** Terminate active child process tree first if running, unlink any temp `node_modules` link (`unlinkSync`, fallback non-recursive `rmdirSync` on `EPERM`), run `git worktree remove --force <dir>`, follow with `fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })`, and run `git worktree prune` if needed.
*   **Exit Codes:** `0` (`PASS` or `SKIPPED`), `1` (`FAIL`), `4` (`ERROR`).

#### 5.4 `shared/scripts/gate-hook.mjs` (`AC1`, `AC5`)

Single zero-dependency CLI covering gate execution, Claude Code `Stop`, Git `pre-push`, and hook installation. Rejects empty `--cmd ""` with exit `4` across all subcommands (including `install-hook`). Resolves `gateCmd` in precedence order: `--cmd` > non-empty `process.env.KINASR_GATE_CMD` > `git config --local kinasr.gateCmd` > `config.gateCmd` > default `'npm run gate'`. Runs `gateCmd` via platform shell (`shell: true`) inside `repoRoot` (or `cwd` if outside a git repo and `--cmd` was passed explicitly), capturing `stdout` + `stderr` for bounded `truncateLogTail`. Missing runner (`ENOENT`, `126`/`127`, Windows `9009` / `is not recognized`) returns exit `4` (`ERROR`), not exit `1` (`FAIL`).

| Subcommand | Allowed Flags & Positionals | Behavior | Exit Codes |
| --- | --- | --- | --- |
| `run` | `[--cmd <cmd>] [--config <path>] [--cwd <dir>] [--json] [--help\|-h]` | Runs resolved `gateCmd` directly | `0` (`PASS`), `1` (`FAIL`), `4` (`ERROR`) |
| `claude-stop` | `[--cmd <cmd>] [--config <path>] [--cwd <dir>] [--no-cache] [--help\|-h]` | Reads `stdin` (capped at `1 MiB`; overflow, non-object, or invalid JSON -> exit `4`; empty allowed). Ignores `payload.cwd` (uses `--cwd` or `process.cwd()`). If `stop_hook_active === true`, exits `0` immediately. Unless `--no-cache`, uses pass stamp `<git-dir>/kinasr-gate-stamp.json` **only** when inside a git repo and `HEAD !== null` (`lstatSync` refuses symlinked stamp with exit `4`; skips stamp read/write outside a git repo or on unborn `HEAD`): skips when working tree is clean (`git status --porcelain=v1 -z`), `HEAD` matches, and `gateCmd` + Node version match; writes stamp atomically on clean-tree pass; deletes any existing stamp on failure **or** dirty-tree pass. On gate failure, prints `{ "decision": "block", "reason": "<summary + bounded ANSI-stripped logTail>" }` to `stdout` and exits `0`. On setup/config/missing-runner `ERROR`, prints error to `stderr` (no JSON `block`) and exits `4`. | `0` (pass, `stop_hook_active`, cached pass, or JSON `block`), `4` (`ERROR`) |
| `pre-push` | `[<remote-name> [<remote-url>]] [--cmd <cmd>] [--config <path>] [--cwd <dir>] [--help\|-h]` | Accepts `0..2` optional positionals (`> 2` exits `4`, matching Git's `<remote-name> <remote-url>`). Reads `stdin` (capped at `1 MiB`; overflow -> exit `4`) and parses 4-field whitespace lines with `HEX_OID_REGEX` (40/64 hex; malformed line -> exit `4`). Empty `stdin` or lines where **every** `localOid` (not `remoteOid`, which is all zeros on new branch pushes) matches `ZERO_OID_REGEX` exit `0` without running gate. Warns on `stderr` if working tree is dirty (since gate runs on the working tree, unlike `security-guard.mjs` commit-only scans). On gate failure, prints bounded failure tail to `stderr` and exits `1`. | `0` (pass or empty/delete-only), `1` (`FAIL`), `4` (`ERROR`) |
| `install-hook` | `[--cmd <cmd>] [--print] [--force] [--cwd <dir>] [--help\|-h]` | Loads `shared/templates/pre-push-gate.sh` via `new URL('../templates/pre-push-gate.sh', import.meta.url)` and normalizes `\r\n` -> `\n` (single source of truth; no embedded duplicate string). `--print` outputs shim to `stdout` (works outside git repos). Otherwise checks `configuredHooksPath` (rejects `""` and non-`local`/`worktree` scopes unless `--force`), resolves `hooksDir = configured ? path.resolve(repoRoot, configured.path) : path.join(gitCommonDir, 'hooks')`, inspects existing `<hooksDir>/pre-push` with `lstatSync` (rejects non-regular files; rejects symlinked or unrecognized hooks — including `# kinasr-security-guard-shim` — with exit **`4`** unless `--force`; unlinks symlinks first under `--force`). Writes shim (`0o755`), sets `git config --local kinasr.gateHookPath <resolvedScriptPath>`, and sets `git config --local kinasr.gateCmd <cmd>` only when `--cmd` is supplied. Emits a `stderr` warning (still exiting `0`) when installed from a versioned plugin cache path (since upgrades delete/move cached directories). | `0` (installed or printed), `4` (`ERROR` / refused overwrite / bad `core.hooksPath`) |

*   `KINASR_GATE_HOOK`: optional environment variable checked first by `shared/templates/pre-push-gate.sh` before `git config --local kinasr.gateHookPath` (mirroring `KINASR_SECURITY_GUARD` in `security-guard.mjs`).
*   **Coexistence with `security-guard.mjs` `pre-push`:** Both hooks consume `stdin` to EOF. A wrapper hook running both **must buffer `stdin` once** (preserving empty input without injecting a blank newline) and pipe it into each script; README documents the exact POSIX wrapper.

---

## Copyable Templates (`shared/templates/`)

All four templates live directly inside flat `shared/templates/` (zero subdirectories, zero symlinks, zero planner-only terms):

1.  **`shared/templates/CODING_STANDARDS.md` (`AC6`):**
    *   Documents 5 review-time rules (enforced during code review rather than by automated scripts; Rule 3 pairs with `check-test-removal.mjs`):
        1.  **Test at the highest seam:** Verify behavior through the public boundary (CLI, HTTP route, exported API, user flow) rather than mocking private helpers.
        2.  **One test per invariant:** One clear, named test per behavioral contract; avoid redundant assertions across overlapping unit tests.
        3.  **Delete or update obsolete tests only with `Test-Removal:`:** Supply a `Test-Removal: <reason>` line in the PR body or commit trailer explaining why the contract changed or became redundant.
        4.  **No tautological assertions:** Expected values come from an independent source (spec, literal example, fixture, or invariant) — never by recomputing the production formula inside the test.
        5.  **No mock drift:** Mocks, stubs, and fakes mirror real responses, official docs, generated types, or contract tests.
    *   Contains zero `FORBIDDEN_PATH_REGEX` triggers (`validate-repo.mjs` validates `shared/**/*.md`).
2.  **`shared/templates/claude-stop-hook.json` (`AC5`):**
    *   Valid JSON snippet for `.claude/settings.json` (project) or `~/.claude/settings.json` (user), replacing `<plugin-root>` with the absolute installed plugin path (Claude Code runs the command with the session's working directory unless overridden):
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
3.  **`shared/templates/pre-push-gate.sh` (`AC5`):**
    *   Minimal POSIX `sh` shim (`# kinasr-gate-hook-shim` sentinel, `set -eu`), loaded directly by `gate-hook.mjs install-hook` and `--print`. Checks `node` on `PATH`, resolves `$KINASR_GATE_HOOK` then `git config --local kinasr.gateHookPath`, converts paths via `cygpath -w` on Windows Git Bash, fails closed with exit `1` and remediation instructions if `node` is missing or the script path is unset/unreadable, and runs `exec node "$GATE_HOOK_PATH" pre-push "$@"`.
4.  **`shared/templates/test-guards.yml` (`AC5`):**
    *   Reusable GitHub Actions workflow (`on: workflow_call`, `permissions: contents: read`) with full input schema:
        *   `base_sha` (`string`, required)
        *   `head_sha` (`string`, required)
        *   `ticket_type` (`string`, optional, default `""`)
        *   `test_cmd` (`string`, optional, default `""`)
        *   `pr_body` (`string`, optional, default `""`)
        *   `config_path` (`string`, optional, default `""`)
        *   `plugin_ref` (`string`, required — full 40-char SHA-1 or 64-char SHA-256 commit SHA; no mutable branch default)
    *   Checks out caller repo into `repo/` (`ref: ${{ inputs.head_sha }}`, `fetch-depth: 0`, `persist-credentials: false`), fetches `base_sha` explicitly if absent (`git fetch --no-tags origin "$BASE_SHA"`), and checks out `Kinasr/skills` at `inputs.plugin_ref` into sibling `kinasr-skills/` (`persist-credentials: false`) so the caller repo stays clean.
    *   Includes `actions/setup-node@v4` (`node-version: 20`) and a clearly commented project-toolchain/dependency installation hook point (because `on: workflow_call` runs in an isolated job where callers cannot prepend setup steps before calling the workflow).
    *   Passes **every** input via `env:` (never interpolating `${{ inputs.* }}` directly into `run:`). Writes `PR_BODY` to `$RUNNER_TEMP/pr-body.txt` and passes `--pr-body-file` (avoiding CLI argument-length and shell-quoting hazards). When `config_path` is provided, extracts the config from `base_sha` (`git show --end-of-options "$BASE_SHA:$CONFIG_PATH" > "$RUNNER_TEMP/test-guards-config.json"`) so untrusted PR-head config is never executed in CI. Conditionally appends `--test-cmd` and `--config` only when non-empty.
    *   Runs `check-test-removal.mjs` (failing job on exit `1`/`4`), `check-source-without-tests.mjs --json` (emitting a GitHub `::warning::` annotation when `status === "WARN"` while letting exit `4` fail CI), and `check-bug-repro.mjs` when `ticket_type` is `bug`.
    *   Documents the trust-boundary note: in CI, load `--config` and `--test-cmd` from the trusted workflow/base ref, never an untrusted PR-head config file.

---

## Validator, CI & Documentation Integration

1.  **[`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs):**
    *   Extend `SHARED_CANDIDATE_REGEX` (line 22) to `/shared[\/\\](references|scripts|templates)(?:[\/\\]|$)/gim`.
    *   Add `CONCRETE_TEMPLATE_TAIL = /^([A-Za-z0-9._-]+\.(?:md|json|sh|yml|yaml))(?![A-Za-z0-9_/\\-]|\.[A-Za-z0-9._/\\-])/;` (enforcing flat layout under `shared/templates/` — no subdirectories).
    *   Update `tailRegex` dispatch (line 350): `const tailRegex = subdir === 'scripts' ? CONCRETE_SCRIPT_TAIL : subdir === 'templates' ? CONCRETE_TEMPLATE_TAIL : CONCRETE_FILE_TAIL;`.
    *   Accurate existing validator coverage: `assertNoSymlinks` runs once at `absRoot`; `assertNonEmptyRegularFile` and `assertNoPlannerTerms` run on every file under `shared/**`; `validateMarkdownPaths(..., { isSharedFile: true })` runs on `shared/**/*.md` only (references inside non-Markdown template files such as `claude-stop-hook.json` and `test-guards.yml` are verified in unit tests). Bare `templates/` stays outside `FORBIDDEN_PATH_REGEX`.
2.  **[`scripts/validate-repo.test.mjs`](../../scripts/validate-repo.test.mjs):**
    *   Add tests for valid `shared/templates/` pointers (`.md`, `.json`, `.sh`, `.yml`, `.yaml`), missing template failure, traversal/subdirectory rejection, invalid extension rejection, and `PLANNER_TERMS` rejection inside `shared/templates/`.
3.  **[`.github/workflows/validate.yml`](../../.github/workflows/validate.yml):**
    *   List all 6 test files explicitly (no shell globs, safe on `windows-latest`):
        `node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs shared/scripts/check-test-removal.test.mjs shared/scripts/check-source-without-tests.test.mjs shared/scripts/check-bug-repro.test.mjs shared/scripts/gate-hook.test.mjs`
4.  **[`README.md`](../../README.md):**
    *   Update the three existing places enumerating `shared/` subdirectories (lines 9, 83, 100) to include `shared/templates/`.
    *   Add a `Test Guards` row in the `Skills` table (next to `Security Guard`) and record `tdd` in `Superseded Skills` as replaced by Test Guards.
    *   Add a `## Test Guards` section documenting all four scripts + `test-guards-lib.mjs`, exit codes, JSON envelope, local/CI/`/land` usage, links to `shared/templates/CODING_STANDARDS.md`, `shared/templates/claude-stop-hook.json`, `shared/templates/pre-push-gate.sh`, `shared/templates/test-guards.yml`, and `docs/designs/test-guards.md`.
    *   Include the buffered-`stdin` wrapper snippet for chaining `security-guard.mjs` + `gate-hook.mjs` on `pre-push`, note that `gate-hook.mjs pre-push` runs on the working tree (unlike `security-guard.mjs`), and include rollback (`rm <hooks-dir>/pre-push`, `git config --local --unset kinasr.gateHookPath`, and `git config --local --unset kinasr.gateCmd` if set; remove only the gate-hook call if chained).
    *   Update the `Local Validation` command to match `.github/workflows/validate.yml`.

---

## Risks & Limits

| Risk / Limit | Mitigation |
| --- | --- |
| Regex assertion counting vs. full AST (JS regex-literal vs. division ambiguity, custom DSL helpers) | Character-state scanner handles line comments, block comments, strings, template literals, and Python triple quotes; repos with custom helpers add `assertionPatterns.custom`; `Test-Removal:` provides the audited human escape hatch. |
| Auto-detected `npm test` / `cargo test` run the entire suite, so unrelated failures on `base_sha` could falsely satisfy `check-bug-repro.mjs` | Scoped runners (`node --test`, `pytest`, `go test`) target only changed test files/packages; callers on `npm test` / `cargo test` repos can pass a scoped `--test-cmd` reading `TEST_FILES`. |
| Temporary `node_modules` junction/symlink inside `os.tmpdir()` worktree may hit `EPERM` on restricted Windows accounts or lockfile skew between `base_sha` and `HEAD` | Strictly outside the repo/index and unlinked before `git worktree remove` in `finally`; falls back to `PATH`/`NODE_PATH` forwarding with a `stderr` notice on `EPERM`. |
| `claude-stop` runs at the end of every Claude turn, adding latency/cost if configured unconditionally | Pass stamp `<git-dir>/kinasr-gate-stamp.json` skips clean trees whose `HEAD` + `gateCmd` + Node version already passed (opt out via `--no-cache`). |
| Inline Rust `src/*.rs` bug repro overlays the whole file, potentially overlaying the fix | Documented limitation: `check-bug-repro.mjs` applies best to standalone integration tests under `tests/`. |
| Untrusted PR-head `--config` or `--test-cmd` in CI enables arbitrary command execution | `shared/templates/test-guards.yml` documents loading `--config` / `--test-cmd` from the trusted workflow/base ref only. |
| `PLANNER_TERMS` scan hits any substring under `shared/**` (including comments and tests) | Zero planner-only terms in all files under `shared/scripts/` and `shared/templates/`. |
| Windows CI (`core.autocrlf=true`, `.cmd` wrappers, worktree file locks, PowerShell globs) | Explicit test list in CI, `process.execPath` for `node --test`, `npm_execpath`/`npm.cmd` handling, `\r\n` -> `\n` normalization when loading `pre-push-gate.sh`, and `rmSync` retry loop after `git worktree remove --force`. |

---

## Alternatives Considered

*   **One unified `test-guards.mjs` CLI with subcommands:** Rejected in Phase A in favor of separate per-check scripts under `shared/scripts/` (AC1), sharing common Git/diff/config logic in `test-guards-lib.mjs`.
*   **Modifying `security-guard.mjs` to export shared helpers:** Rejected to preserve `security-guard.mjs`'s single-file, zero-relative-import packaging invariant.
*   **Embedding a duplicate `PRE_PUSH_GATE_SHIM` constant inside `gate-hook.mjs`:** Rejected — because `gate-hook.mjs` already imports sibling `test-guards-lib.mjs` in the whole-plugin layout, loading `shared/templates/pre-push-gate.sh` directly keeps one source of truth with zero parity drift.
*   **Supporting `{files}` shell interpolation in `check-bug-repro.mjs` or `--pr-body` inline in `check-test-removal.mjs`:** Rejected — `TEST_FILES`/`TEST_FILES_JSON` env vars and `--pr-body-file`/`PR_BODY` eliminate cross-OS shell escaping and injection bugs.
*   **`NODE_PATH` alone for JS/TS worktree deps:** Rejected — Node.js 20 ignores `NODE_PATH` for ES module `import` resolution.

---

## Non-Functional Requirements

*   **Dependencies & Runtime:** Zero external npm dependencies; Node.js 20+, Git 2.31+.
*   **Cross-OS Portability:** Tested in CI across `ubuntu-latest`, `macos-latest`, and `windows-latest`.
*   **Bounded Output:** Findings capped at `50` (`totalFindings`, `truncated`); `logTail` capped at `40` lines and `12 KiB` (ANSI-stripped); `reason` capped at `200` chars; `stdin` capped at `1 MiB`; text blob scan capped at `2 MiB`.
*   **Security:** `--end-of-options` before refs/ranges, `shell: false` for git and auto-detected runners, `120000`/`160000` blob mode refusal and parent `lstatSync` checks on worktree overlay, `env:`-only input passing in `test-guards.yml`.
*   **Rollout & Rollback:** Additive changes only; existing `security-guard.mjs` and `go-ahead` behavior unchanged. Rollback of local hook removes `pre-push` (or its chained call) and unsets `kinasr.gateHookPath` / `kinasr.gateCmd`.

---

## Open Questions

None.

---

## Additional Resources

*   [`shared/scripts/security-guard.mjs`](../../shared/scripts/security-guard.mjs) and [`docs/designs/security-guard.md`](security-guard.md) (#53)
*   [`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs)
*   [Issue #54](https://github.com/Kinasr/skills/issues/54) and [Issue #55 (`/land`)](https://github.com/Kinasr/skills/issues/55)

---

## Future Improvements

*   Opt-in `--chain` flag in `gate-hook.mjs install-hook` and `security-guard.mjs install-hook` to manage dual `pre-push` dispatching automatically.
*   *(Implemented in `#88`)* Skip/ignore-directive net-delta check (`.skip`, `xit`, `xtest`, `@pytest.mark.skip*`, `pytest.skip(`, `t.Skip*`, `#[ignore]`) in `check-test-removal.mjs` (`NET_SKIP_DIRECTIVES_ADDED`, honoring `Test-Removal:` justification).
*   Per-file scoped justification format (`Test-Removal: <path>: <reason>`) to narrow multi-file PR-body waivers.

---

## Planned Touched Files

*   `docs/designs/test-guards.md` (Create — committed pre-slice design spec)
*   `shared/scripts/test-guards-lib.mjs` (Create)
*   `shared/scripts/check-test-removal.mjs` (Create)
*   `shared/scripts/check-test-removal.test.mjs` (Create)
*   `shared/scripts/check-source-without-tests.mjs` (Create)
*   `shared/scripts/check-source-without-tests.test.mjs` (Create)
*   `shared/scripts/check-bug-repro.mjs` (Create)
*   `shared/scripts/check-bug-repro.test.mjs` (Create)
*   `shared/scripts/gate-hook.mjs` (Create)
*   `shared/scripts/gate-hook.test.mjs` (Create)
*   `shared/templates/CODING_STANDARDS.md` (Create)
*   `shared/templates/claude-stop-hook.json` (Create)
*   `shared/templates/pre-push-gate.sh` (Create)
*   `shared/templates/test-guards.yml` (Create)
*   `scripts/validate-repo.mjs` (Modify)
*   `scripts/validate-repo.test.mjs` (Modify)
*   `.github/workflows/validate.yml` (Modify)
*   `README.md` (Modify)

---

## Verification Command

```sh
node scripts/validate-repo.mjs && node --test scripts/validate-repo.test.mjs shared/scripts/*.test.mjs
```

> **Note:** Matches the Phase A–approved run verification command across Slices 1–4 before all new test files exist. In Slice 5, [`.github/workflows/validate.yml`](../../.github/workflows/validate.yml) and [`README.md`](../../README.md) list all 6 test files explicitly for Windows CI parity (`scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs shared/scripts/check-test-removal.test.mjs shared/scripts/check-source-without-tests.test.mjs shared/scripts/check-bug-repro.test.mjs shared/scripts/gate-hook.test.mjs`).

---

## Ordered Slices

1.  **Slice 1 — Shared helper library & test-removal justification check (`AC1` partial, `AC2`):**
    *   **Target files:** `shared/scripts/test-guards-lib.mjs`, `shared/scripts/check-test-removal.mjs`, `shared/scripts/check-test-removal.test.mjs`
    *   **Goal:** Implement hardened Git (`--end-of-options`, `merge-base`, Git `>= 2.31`, bare-repo check, `getFileBufferAtRef`, `getCommitMessages`), config loader, multi-language classifiers, character-state comment/string stripper (including Rust `#[cfg(test)]` ranges), bounded JSON envelope in `test-guards-lib.mjs`, plus `check-test-removal.mjs` (deleted test files, `-M90%` rename handling including cross-category renames, full-blob assertion deltas, `Test-Removal: <reason>` extraction excluding code fences/HTML comments/indented lines from `--pr-body-file`/`PR_BODY`/commit trailers, `unscopedWaiver`, exit `0`/`1`/`4`) and `node --test` unit tests.
2.  **Slice 2 — Source-without-tests warning check (`AC1` partial, `AC4`):**
    *   **Target files:** `shared/scripts/check-source-without-tests.mjs`, `shared/scripts/check-source-without-tests.test.mjs`
    *   **Goal:** Implement non-blocking `check-source-without-tests.mjs` (`--no-renames`, `A`/`M`/`T` only, inline Rust `#[cfg(test)]` edit detection, `WARN`/`PASS` exit `0`, `--config`, `--exact-base`, `--json`, exit `4` on errors) and `node --test` unit tests.
3.  **Slice 3 — Bug repro-first check (`AC1` partial, `AC3`):**
    *   **Target files:** `shared/scripts/check-bug-repro.mjs`, `shared/scripts/check-bug-repro.test.mjs`
    *   **Goal:** Implement `check-bug-repro.mjs` (`--ticket-type` gating, `node:test` auto-detect without `package.json`, `process.execPath`, Windows `npm.cmd`/`npm_execpath`, `TEST_FILES`/`TEST_FILES_JSON` env vars, missing-runner/timeout/`pytest`-exit-`5` -> exit `4`, blob-mode & parent `lstatSync` checks, temp `node_modules` junction/dir link + `.venv`/`CARGO_TARGET_DIR` forwarding, `SIGINT`/`SIGTERM` + Windows-safe `rmSync` worktree cleanup, `--extra-path`, `--json`) and `node --test` unit tests.
4.  **Slice 4 — Gate hook runner/installer & copyable templates (`AC1` complete, `AC5`, `AC6` partial):**
    *   **Target files:** `shared/scripts/gate-hook.mjs`, `shared/scripts/gate-hook.test.mjs`, `shared/templates/CODING_STANDARDS.md`, `shared/templates/claude-stop-hook.json`, `shared/templates/pre-push-gate.sh`, `shared/templates/test-guards.yml`
    *   **Goal:** Implement `gate-hook.mjs` (`run`, `claude-stop` with `stop_hook_active` guard and clean-tree pass stamp + `--no-cache`, `pre-push` accepting `0..2` positionals and 40/64-hex delete-only check, `install-hook` loading `shared/templates/pre-push-gate.sh` directly with exact `core.hooksPath` scope/symlink checks and exit `4` on existing hooks without `--force`), author all four templates, and add `node --test` unit tests.
5.  **Slice 5 — Validator extension, CI workflow, and README documentation (`AC6` complete, `AC7`):**
    *   **Target files:** `scripts/validate-repo.mjs`, `scripts/validate-repo.test.mjs`, `.github/workflows/validate.yml`, `README.md`
    *   **Goal:** Extend `scripts/validate-repo.mjs` (`SHARED_CANDIDATE_REGEX`, `CONCRETE_TEMPLATE_TAIL`, line 350 dispatch) with unit tests in `scripts/validate-repo.test.mjs`, update `.github/workflows/validate.yml` with explicit Windows-safe test paths, and update `README.md` (enumerating `shared/templates/`, `Skills` row, `tdd` superseded note, `## Test Guards` docs, `CODING_STANDARDS.md` link, `stdin`-buffered hook chaining snippet, rollback, and local validation command).

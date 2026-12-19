# Security Guard: Deterministic Snapshot, Verification, and Pre-Push Enforcement (`Kinasr/skills` #53)

*   **Author:** kinasr
*   **Status:** Draft
*   **Date:** 2026-12-19

---

## Overview

Security Guard (`shared/scripts/security-guard.mjs`) is a single-file, zero-dependency Node.js 20+ CLI (requiring Git 2.31+) that replaces the prose security-envelope rules from the removed `implement` and `autopilot` skills (commit [`b96e710`](https://github.com/Kinasr/skills/tree/b96e710)) with deterministic verification on Linux, macOS, and Windows.

It gives downstream skills in the `kinasr-skills` plugin — `/land` (PR landing and review-fix loop, [#55](https://github.com/Kinasr/skills/issues/55)) and the rewritten `go-ahead` (delivery orchestrator, [#56](https://github.com/Kinasr/skills/issues/56)) — and local developers one CLI with four subcommands (`snapshot`, `verify`, `pre-push`, and `install-hook`), distinct precedence-ordered exit codes (`0`/`1`/`2`/`4`), and a bounded `schema: 1` JSON output contract. It supports two verification modes: `--mode write` for delegated implementation and pre-PR checks, and `--mode read-only` to replace the manual five-part shell baseline in [`shared/references/relay-readonly.md`](../../shared/references/relay-readonly.md) with a single `REVIEWER_WRITE` check.

## The Problem

1.  **Prose security rules depend on model compliance:** The removed `implement` and `autopilot` skills (commit [`b96e710`](https://github.com/Kinasr/skills/tree/b96e710)) relied on Markdown prompt instructions asking coding agents and reviewers to avoid editing sensitive files, introducing symlinks or submodules, leaking credentials, or mutating `.git/config` and hooks. A model that skips a checklist step, misreads a diff, or follows prompt-injected repository content can violate these boundaries without failing a deterministic check.
2.  **Unbounded and fragmented baseline verification for read-only reviews:** [`shared/references/relay-readonly.md`](../../shared/references/relay-readonly.md) (added in [#52](https://github.com/Kinasr/skills/issues/52) / [PR #61](https://github.com/Kinasr/skills/pull/61)) defines a five-part pre/post baseline check (`HEAD`, `git status --porcelain -z -uall`, `git diff --binary HEAD`, `git diff --cached --binary`, and untracked file SHA-256 digests) to detect mutations during `--read-only` cross-model reviews, but leaves orchestrators to execute and compare those commands manually. Without a shared script, read-only enforcement drifts across skills, misses indirect Git mutations (`HEAD` symref detaching, `assume-unchanged`/`skip-worktree` index flags, `info/exclude`, `info/attributes`, refs, hooks, or `config.worktree`), and risks hitting buffered subprocess limits (such as Node's default 1 MiB `spawnSync` `maxBuffer`) when wrapped by orchestrators.
3.  **Accidental leaks and hook/config tampering are invisible to net text diffs:** Checking only `git diff <base>..HEAD` misses secrets introduced in an earlier commit and deleted in a later commit, empty or binary file payloads, untracked symlinks, `chmod +x` activation of dormant hooks, and history rewinds (`git reset --hard`) that make `<base>..HEAD` appear empty.
4.  **No shared script support in repo validation or documentation:** After [#52](https://github.com/Kinasr/skills/issues/52) ([PR #61](https://github.com/Kinasr/skills/pull/61), which shrank [`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs) from 1,794 to 522 lines, added a zero-exemption `PLANNER_TERMS` scan, and seeded `shared/references/`), [`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs) validates only `shared/references/*.md` among `shared/` paths, `.github/workflows/validate.yml` runs `node scripts/validate-repo.mjs` and `node --test scripts/validate-repo.test.mjs`, and `README.md` documents only `shared/references/`. Downstream skills cannot reference `shared/scripts/security-guard.mjs` until the validator, CI workflow, and documentation support `shared/scripts/`.

Security Guard addresses these gaps by moving repository hygiene and Git integrity checks into a single-file Node.js script with constant-memory content streaming, fail-closed defaults, distinct exit codes, redacted findings, per-finding fingerprint acknowledgments, and a cooperative `pre-push` hook for daily human pushes.

## Goals

*   **Ship one self-contained CLI:** Deliver `shared/scripts/security-guard.mjs` using only built-in `node:*` modules (zero npm dependencies, zero relative imports, Node 20+, Git 2.31+) with four subcommands: `snapshot`, `verify`, `pre-push`, and `install-hook`.
*   **Enforce deterministic write-mode verification (`verify --mode write`):** Scan all commits in `<base>..HEAD` (including first-parent merge diffs, commit messages, and historical file lists/modes) plus the current working tree (staged, unstaged, and non-gitignored untracked files) using constant-memory content streaming for prefixed and context-bound secrets, key-file names, undeclared Sensitive Set paths, disallowed symlinks (`120000`) and submodules (`160000`), history rewinds (`HEAD` no longer descending from `snapshot.head` or `<base>`), `info/exclude` and `info/attributes` edits, and drift in local/worktree Git config keys or hooks.
*   **Unify read-only review verification (`verify --mode read-only`):** Capture a streaming SHA-256 baseline (`HEAD`, `HEAD` symref, `git status -z -uall`, index `assume-unchanged`/`skip-worktree` flags, `git diff --binary`, `git diff --cached --binary`, pre-existing untracked files, `git for-each-ref`, `info/exclude`, `info/attributes`, all `local`/`worktree` Git config keys, and hooks inventory) that tolerates starting on a dirty working tree and exits `2` (`REVIEWER_WRITE`) on any additional mutation. Replace the manual five-part shell baseline in [`shared/references/relay-readonly.md`](../../shared/references/relay-readonly.md) (failing closed if `security-guard.mjs` is absent, while preserving `relay.mjs` JSON telemetry checks).
*   **Return distinct, precedence-ordered exit codes and bounded JSON output:** Return `0` (`CLEAN`), `1` (`BLOCKED`), `2` (`GIT_INTEGRITY_DRIFT` or `REVIEWER_WRITE`), or `4` (`ERROR` for CLI usage, environment, or corrupt/mismatched snapshot failures), emit `schema: 1` JSON capped at `50` findings that never emits raw secret values, require `--snapshot <path>` by default (fail-closed), and support per-finding secret overrides via `--ack-finding <16-hex>` recorded in `overridesApplied`.
*   **Provide a trusted-path cooperative `pre-push` workflow:** Embed a single canonical POSIX `sh` shim (`PRE_PUSH_SHIM`) inside `security-guard.mjs`, installed via `install-hook` (which records the trusted script path in `git config --local kinasr.securityGuardPath` and prints via `--print`). Confine snapshotless mode and `GUARD_ALLOW_SENSITIVE=1` strictly to `pre-push`, and scan pushed commits only (never uncommitted working-tree files).
*   **Integrate with repository tooling and cross-OS CI:** Rebase onto post-[PR #61](https://github.com/Kinasr/skills/pull/61) `main`, extend [`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs) to validate `shared/scripts/*.mjs` references from Markdown files, verify single-file isolation via an `os.tmpdir()` runtime copy test, run both test suites via explicit file paths in `.github/workflows/validate.yml` across `ubuntu-latest`, `macos-latest`, and `windows-latest`, and update `README.md` (including a before/after `snapshot` + `verify` delegate snippet satisfying [#53](https://github.com/Kinasr/skills/issues/53)'s documentation acceptance criterion).

## Non-Goals

*   **OS-level adversarial sandboxing:** Protecting against a same-UID attacker with unrestricted OS control outside the target repository (e.g., reading `os.tmpdir()`, modifying `~/.gitconfig`, or exfiltrating `~/.ssh` over the network) is the responsibility of OS/container sandboxes, not a post-hoc Node script.
*   **Subprocess wrapping (`wrap -- <cmd...>` and exit code `3`):** Excluded from v1; orchestrators (`/land`, `go-ahead`) invoke `snapshot` and `verify` directly.
*   **External secret-scanner delegation (`gitleaks` / `trufflehog`):** Excluded from v1 so verification behavior stays identical across all local machines and CI runners with zero external binaries.
*   **Generic custom-entropy secret heuristics or in-repo allowlist files:** Excluded to avoid lockfile/SRI false-positive loops and prevent prompt-injected agents from editing an allowlist file inside the repository.
*   **Inspecting `.gitignore`d files:** Local ignored files (such as an untracked, gitignored `.env`) remain outside `git status` coverage; this boundary is documented in `README.md` and `## Risks & Limits`.
*   **Falling back to repo-local guard copies in `pre-push`:** The `pre-push` shim never falls back to a repository-local `.githooks/security-guard.mjs` copy.
*   **Coupling to `relay.mjs` (`*-delegate` skills) internals:** `security-guard.mjs` stays independent of external delegate runner telemetry formats.
*   **Bare repositories, annotated-tag message body scanning, or `os.tmpdir()` garbage collection:** Excluded from v1 (bare repos exit `4`; `pre-push` peels tags to commits; `--delete-snapshot` and OS temp cleaners handle snapshot removal).
*   **Modifying deprecated `skills/go-ahead`:** Left unchanged in [#53](https://github.com/Kinasr/skills/issues/53) so rollout stays additive.

## Critical User Journeys (CUJs)

### CUJ 1: Delegated Write Run and `/land` Pre-PR Verification (`--mode write`)

*   **Given:** A non-bare Git repository (standard checkout or linked worktree) with Node 20+ and Git 2.31+, an orchestrator (such as `/land`) preparing to run a coding delegate or gate a branch before PR creation, and a list of approved Sensitive Set paths (if any).
*   **When:** The orchestrator runs `node <guard> snapshot --mode write` before the delegate executes (saving the returned temp snapshot path without passing it in the delegate's prompt), the delegate commits changes or leaves working-tree edits, and the orchestrator runs `node <guard> verify --mode write --snapshot <path> [--base <sha>] [--declared <path>...] --json` (reusing the same snapshot across review-fix cycles; if the host legitimately amends or rebases commits during a fix cycle, the orchestrator takes a fresh `snapshot` before the next delegate run).
*   **Then:**
    *   If all commits in `<base>..HEAD` and working-tree changes are clean and Git integrity/ancestry are intact, `verify` exits `0` with `status: "CLEAN"` and keeps the snapshot file on disk for reuse.
    *   If any commit, staged/unstaged diff, or non-gitignored untracked file contains a prefixed/context-bound secret (also checked in commit messages), a historical or current key-file name, an undeclared Sensitive Set path, or a disallowed touched symlink (`120000`) or submodule (`160000`), `verify` exits `1` with `status: "BLOCKED"` and bounded, redacted `findings[]`.
    *   If any monitored `local`/`worktree` Git config key, `<git-common-dir>/info/exclude`, `<git-common-dir>/info/attributes`, any non-`.sample` hook content/permission/symlink, or ancestry from `snapshot.head` (or `<base>`) changed since `snapshot`, `verify` exits `2` with `status: "GIT_INTEGRITY_DRIFT"` (never exempted by `--declared`; write-mode policy checks still run so `--json` reports all findings in one pass).
    *   If arguments are invalid, `--snapshot` is omitted/missing/corrupt/mismatched, or Git is missing/`< 2.31`, `verify` exits `4` with `status: "ERROR"`.

### CUJ 2: Cross-Model Read-Only Review Enforcement (`--mode read-only`)

*   **Given:** A non-bare repository (clean or with pre-existing uncommitted edits) and an orchestrator dispatching a `--read-only` review delegate.
*   **When:** The orchestrator runs `node <guard> snapshot --mode read-only`, dispatches the reviewer, and runs `node <guard> verify --mode read-only --snapshot <path> --json` after the reviewer exits (even on timeout or non-zero exit), passing `--delete-snapshot` once the review check completes.
*   **Then:**
    *   If `HEAD`, `HEAD` symref, `git status`, index `assume-unchanged`/`skip-worktree` flags, tracked/staged diffs, pre-existing untracked files, refs, `info/exclude`, `info/attributes`, all `local`/`worktree` Git config keys, and hooks match the recorded baseline digests and metadata, `verify` exits `0` with `status: "CLEAN"`.
    *   If the reviewer created, modified, deleted, or staged any file, moved or detached `HEAD`, flipped index flags, created/moved/deleted a ref (branch, tag, or stash), edited `info/exclude`/`info/attributes`, or altered any `local`/`worktree` Git config key or hook, `verify` exits `2` with `status: "REVIEWER_WRITE"` and lists each drifted component (plus exact added, modified, or removed untracked paths) in `findings[]`.

### CUJ 3: Per-Finding Human Override of a Secret False Positive

*   **Given:** A legitimate commit or test fixture triggers a `SECRET_MATCH` rule in `verify --mode write` and the developer confirms the match is a false positive.
*   **When:** The developer inspects the redacted finding output (which never prints raw secret values), copies its 16-character hexadecimal `fingerprint`, and re-runs `verify --mode write --snapshot <path> --ack-finding <fingerprint> --json`.
*   **Then:** Only the `SECRET_MATCH` finding with that exact `(ruleId, normalizedPath, rawMatch)` fingerprint is suppressed, `overridesApplied` records the acknowledgment alongside a `stderr` notice, and all other secret, key-file, Sensitive Set, mode, and integrity checks remain enforced.

### CUJ 4: Cooperative Local `pre-push` Hook Installation and Daily Push

*   **Given:** A developer working in a target repository on Linux, macOS, or Windows (Git Bash) who has installed `kinasr-skills`.
*   **When:** The developer runs `node <guard> install-hook` inside the target repository (installing `PRE_PUSH_SHIM` into the active hooks directory and recording the resolved script path in `git config --local kinasr.securityGuardPath`), then runs `git push` (first push of a new branch, normal push, multi-ref push, or branch deletion).
*   **Then:**
    *   The shim resolves `security-guard.mjs` from `$KINASR_SECURITY_GUARD`, else `git config --local kinasr.securityGuardPath`, failing closed with the `install-hook` / `KINASR_SECURITY_GUARD` remediation command if `node` is missing or the script path is unset/unreadable (never falling back to repo-local `.githooks/security-guard.mjs`).
    *   `security-guard.mjs pre-push` parses Git's `stdin` ref updates (exiting `0` on empty input, skipping all-zero deletions, computing first-push commits via `git rev-list`), scans **pushed commits only** (never uncommitted working-tree files) in snapshotless mode, unconditionally blocks secrets and key files (exit `1`; human escape hatch on a false positive is `git push --no-verify`), and blocks Sensitive Set paths and touched symlinks/submodules unless `GUARD_ALLOW_SENSITIVE=1` is set.

---

## Technical Plan (Architecture)

### 1. Component Architecture & Single-File Packaging Invariant

Security Guard ships as one self-contained ES module (`shared/scripts/security-guard.mjs`) importing only built-in `node:*` modules (`node:child_process`, `node:crypto`, `node:fs`, `node:os`, `node:path`, `node:url` — no `node:readline`). The POSIX `pre-push` shim is embedded directly as `PRE_PUSH_SHIM` inside `security-guard.mjs` (single source of truth; no duplicate `shared/hooks/pre-push` file or `.gitattributes`).

```text
  Orchestrators (/land #55, go-ahead #56)                Local Developer (git push)
     │                                                        │
     │ snapshot / verify --mode write|read-only               │ stdin: <lref> <loid> <rref> <roid>
     ▼                                                        ▼
  ┌─────────────────────────────────────────┐       ┌───────────────────────────────┐
  │   shared/scripts/security-guard.mjs     │◄──────│ <hooks-dir>/pre-push          │
  │   (Single-file Node 20+, node:* only)   │       │  1. $KINASR_SECURITY_GUARD    │
  │                                         │       │  2. git config local path     │
  │  Subcommands:                           │       │  Else fail closed             │
  │   - snapshot     -> mkdtemp JSON        │       └───────────────────────────────┘
  │   - verify       -> write | read-only   │
  │   - pre-push     -> pushed-commits scan │
  │   - install-hook -> shim + local config │
  └───────────────┬─────────────────────────┘
                  │ Async streaming spawn (constant-memory content scan)
                  │ Global Git flags + diff/log-only --no-ext-diff --no-textconv
                  ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │ Target Git Repository (Standard Checkout or Linked Worktree)        │
  │  - All local/worktree config (via --show-scope --includes --null)   │
  │  - <git-common-dir>/hooks & resolved core.hooksPath                 │
  │  - info/exclude & info/attributes (via git rev-parse --git-path)    │
  │  - History (--diff-merges=first-parent), index, tree, untracked     │
  └─────────────────────────────────────────────────────────────────────┘
```

*   **Module Exports:** Export only what the CLI and unit tests need: `EXIT_CODES`, `SCHEMA_VERSION`, `MAX_FINDINGS`, `PRE_PUSH_SHIM`, `SENSITIVE_PATH_RULES`, `KEY_FILE_RULES`, `SECRET_RULES`, `runSnapshot`, `runVerify`, `runPrePush`, `runInstallHook`, and `isMainModule` (cross-OS `fs.realpathSync` + `win32` case-folding guard matching `scripts/validate-repo.mjs`).
*   **Single-File Verification:** Proven at test time by copying `shared/scripts/security-guard.mjs` into an empty `os.tmpdir()` directory and executing it (no regex JS import parser in `scripts/validate-repo.mjs`).

### 2. CLI Surface, Parsing Rules & Precedence-Ordered Exit Codes

| Subcommand | Flags & Arguments | Behavior Summary |
| :--- | :--- | :--- |
| `snapshot` | `[--mode write\|read-only]` (default `write`), `[--cwd <dir>]`, `[--json]` | Creates `mkdtempSync` dir (`kinasr-security-guard-*`) in `realpathSync(os.tmpdir())`, writes `snapshot.json` (`chmodSync` `0o700` dir / `0o600` file on POSIX), prints only the absolute path to `stdout` (or `snapshot --json`). |
| `verify` | `--snapshot <path>` (**required**), `[--mode write\|read-only]` (defaults to snapshot's mode), `[--base <rev>]`, `[--declared <path>]...`, `[--allow-symlinks]`, `[--allow-submodules]`, `[--ack-finding <16-hex>]...`, `[--delete-snapshot]`, `[--cwd <dir>]`, `[--json]` | Fail-closed verification against `--snapshot`. Rejects write-only flags (`--base`, `--declared`, `--allow-symlinks`, `--allow-submodules`, `--ack-finding`) under `--mode read-only` (exit `4`). Ignores `GUARD_ALLOW_SENSITIVE`. Keeps snapshot unless `--delete-snapshot` is passed (deletes only after validation succeeds on exits `0`/`1`/`2`, never exit `4`; `unlinkSync`s the file and non-recursively `rmdirSync`s its parent only if it is an empty direct child of `realpathSync(os.tmpdir())` with prefix `kinasr-security-guard-`). |
| `pre-push` | `[<remote-name> [<remote-url>]]`, `[--cwd <dir>]`, `[--json]` | Reads Git `pre-push` ref lines from `stdin`. Runs snapshotless mode (internal to `pre-push`) over **pushed commits only** (never working tree). Honors `process.env.GUARD_ALLOW_SENSITIVE === '1'` only for Sensitive Set and `120000`/`160000` (secrets and key files remain unconditionally blocked). `--json` reuses the `verify` `schema: 1` envelope. |
| `install-hook` | `[--force]`, `[--print]`, `[--cwd <dir>]` | `--print` prints `PRE_PUSH_SHIM` to `stdout` (works outside a Git repo). Default installs `PRE_PUSH_SHIM` (LF, `0o755` on POSIX) into the active hooks directory (`core.hooksPath` resolved relative to `--show-toplevel`, else `<git-common-dir>/hooks`; creates missing dir with `mkdirSync(..., { recursive: true })`; exits `4` on `core.hooksPath=""`, bare repo, or `--json`), recognizes an existing shim by its `# kinasr-security-guard-shim` sentinel, refuses to overwrite unrecognized or symlinked `pre-push` without `--force` (unlinks symlink before writing with `--force`), sets `git config --local kinasr.securityGuardPath <realpath(self)>`, and warns on `stderr` if the resolved path sits inside a versioned plugin cache directory. |

*   **CLI Parsing Rules:** Pre-scan `argv` for `--json` before strict argument parsing so parse errors still emit `status: "ERROR"` JSON on `stdout` (without duplicating prose to `stderr` when `--json` is set). Support both `--flag value` and `--flag=value`, reject unknown flags, duplicate single-value flags, and missing values with exit `4`.

#### Exit-Code Contract (Distinct, Precedence-Ordered)

| Exit Code | `status` Enum | Trigger Conditions |
| :--- | :--- | :--- |
| `0` | `CLEAN` | All applicable checks passed. |
| `1` | `BLOCKED` | Undeclared Sensitive Set path, disallowed touched symlink (`120000`) or submodule (`160000`), secret match, or key-file name match. |
| `2` | `GIT_INTEGRITY_DRIFT` (`write`) / `REVIEWER_WRITE` (`read-only`) | In `write`: local/worktree config drift, `info/exclude` or `info/attributes` drift, hook inventory drift, or ancestry rewind from `snapshot.head` / `<base>`. In `read-only`: any mutation across the read-only baseline components. Never exempted by `--declared`. |
| `4` | `ERROR` | CLI/flag error, incompatible mode flags, non-git/bare directory, missing `git` or Git `< 2.31`, missing/symlink/non-regular/oversized (`> 1 MiB`)/corrupt/schema-mismatched/cross-repo/wrong-mode `--snapshot`, unresolvable `--base`, malformed `--ack-finding`/`--declared`/`stdin`, or handled runtime error. |

**Precedence:** Operational error (`4`) aborts immediately; otherwise `2 > 1 > 0` (when `2` fires in `verify --mode write`, policy checks still run so `--json` returns complete findings in one pass).

### 3. Git Subprocess Hardening, Snapshot Schema & Integrity Mechanics

*   **Minimum Requirements & Split Git Flags:** Validate Git `>= 2.31.0` (exit `4` if missing or older). Invoke every `git` call via `spawn` argument arrays with:
    *   **Global prefix (all commands):** `--no-optional-locks --no-replace-objects -c core.quotepath=false -c color.ui=never -c core.fsmonitor=false -c core.bigFileThreshold=512m -c diff.noprefix=false -c diff.mnemonicPrefix=false -c diff.relative=false -c diff.ignoreSubmodules=none -c log.showSignature=false`
    *   **Subcommand suffix (`diff` and `log` only, appended after subcommand):** `--no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/` (plus `-U0` for `-p` and content `diff` scans).
    *   **Per-command non-zero exit mapping:** `merge-base --is-ancestor` (`1` = rewind, `128` = `ERROR`), `config --get` (`1` = unset), `rev-parse --verify HEAD` (`128` = unborn `null`), `cat-file -e` (`1`/`128` = absent locally), `git` `ENOENT` = exit `4`.
*   **Repository Context & Unborn `HEAD`:** Resolve `gitDir` and `gitCommonDir` via `path.resolve(cwd, raw)` before `fs.realpathSync` (case-folded on `win32`); reject bare repos (`--show-toplevel` empty/failing) with exit `4`. Record `head: null` on unborn `HEAD`. Compute `emptyTreeOid` via `git hash-object -t tree --stdin` with empty stdin (`""`), supporting SHA-1 and SHA-256 repos on all OSes.
*   **Snapshot Schema (`schemaVersion: 1`):**

```json
{
  "schemaVersion": 1,
  "createdAt": "2026-12-19T00:00:00.000Z",
  "mode": "write",
  "repoRoot": "/realpath/to/worktree",
  "gitDir": "/realpath/to/git-dir",
  "gitCommonDir": "/realpath/to/git-common-dir",
  "objectFormat": "sha1",
  "head": "<commit-oid-or-null>",
  "emptyTreeOid": "<oid-from-hash-object-stdin>",
  "securityConfig": [
    ["local", "core.hookspath", ".githooks"],
    ["local", "kinasr.securityguardpath", "/realpath/to/security-guard.mjs"]
  ],
  "infoFiles": {
    "exclude": { "kind": "file", "sha256": "<sha256>" },
    "attributes": null
  },
  "hooks": {
    "defaultHooksDir": "/realpath/to/git-common-dir/hooks",
    "configuredHooksPath": ".githooks",
    "resolvedHooksPath": "/realpath/to/worktree/.githooks",
    "entries": [
      {
        "dir": "configured",
        "relPath": "pre-push",
        "sha256": "<sha256-or-null>",
        "executable": true,
        "isSymlink": false,
        "linkTarget": null
      }
    ]
  },
  "readOnlyBaseline": null
}
```

*   **Repository & Mode Binding:** `verify` checks `--snapshot <path>` with `fs.lstatSync` (rejecting symlinks, non-regular files, and files `> 1 MiB`), validates `schemaVersion === 1`, matches `gitCommonDir`/`gitDir` and `mode`, and exits `4` on any failure.
*   **Config Integrity (Exclusion-Based):** Capture all `local` and `worktree` entries from `git config --list --show-scope --includes --null` as sorted `[scope, key, value]` tuples (Git lowercases section/key names while preserving subsection case).
    *   In `--mode write`: exclude only benign `branch.<name>.*` tracking metadata **except** `branch.<name>.pushremote`. Every other local/worktree key (including `core.hooksPath`, `core.bigFileThreshold`, `core.excludesFile`, `core.attributesFile`, `core.fsmonitor`, `core.sshCommand`, `core.askPass`, `diff.*`, `merge.*`, `filter.*`, `credential.*`, `remote.*`, `url.*`, `alias.*`, `gpg.*`, `pager.*`, `extensions.*`, `submodule.*`, `trailer.*`, `include.*`, `includeIf.*`, `kinasr.securityGuardPath`, and `branch.*.pushremote`) is monitored without maintaining an incomplete allowlist.
    *   In `--mode read-only`: exclude **nothing** (all `local`/`worktree` config entries are monitored).
*   **`info/exclude`, `info/attributes`, and Hooks Inventory:** Resolve `info/exclude` and `info/attributes` via `git rev-parse --git-path` and inspect with `lstatSync` (hashing regular files, recording `linkTarget` for symlinks, `null` when absent) in **both** modes. Scan `<git-common-dir>/hooks` and resolved `core.hooksPath` (deduplicated if identical; missing dir recorded as empty; skip case-insensitive `*.sample`; non-following `lstatSync` recording `{ dir, relPath, sha256, executable, isSymlink, linkTarget }`, with `sha256: null` on symlinks, `"other"` marker for FIFOs/sockets, and `executable: null` on `win32`).

### 4. Write-Mode Verification Engine (`--mode write`)

1.  **Integrity & Ancestry Check (Exit `2`):**
    *   Re-capture `securityConfig`, `infoFiles`, and `hooks` and diff against `snapshot`.
    *   Always check `git merge-base --is-ancestor snapshot.head HEAD` when `snapshot.head !== null` (independent of `--base`); failure or unborn `HEAD` emits `GIT_HISTORY_REWIND` (exit `2`).
    *   If `--base <rev>` is passed, resolve via `git rev-parse --verify <rev>^{commit}` (exit `4` if unresolvable) and also verify `git merge-base --is-ancestor <base> HEAD` (exit `2` on failure).
    *   When `HEAD === null` (unborn repo), skip `git log` commands and scan staged, unstaged, and untracked files only.
2.  **Path, Mode (`120000`/`160000`), and Sensitive Set Scan (Exit `1`):**
    *   **Committed history (when `HEAD !== null`):** Stream `git log --raw --no-abbrev -z --no-renames --diff-merges=first-parent --format=%x1e%H%x1e <range>` (never combining `--name-status` with `--raw`, because `--name-status` suppresses raw mode columns).
    *   **Staged & unstaged:** Stream `git diff --cached --raw --no-abbrev -z --no-renames` and `git diff --raw --no-abbrev -z --no-renames`.
    *   **Non-gitignored untracked (`??`):** Parse `git status --porcelain=v1 -z -uall` (consuming two NUL records for `R`/`C`). Strip any trailing `/` before calling `fs.lstatSync` (avoiding POSIX symlink dereference on `?? subrepo/`): `isSymbolicLink()` -> `SYMLINK_DISALLOWED` unless `--allow-symlinks`; `isDirectory()` containing `.git` (file or dir via `lstatSync`) -> `SUBMODULE_DISALLOWED` unless `--allow-submodules`; non-regular FIFO/socket -> `stderr` notice and skip content read.
    *   **Mode Transitions:** Exempt `status === 'D'` (deleting an existing symlink/submodule is allowed); block `A`/`M`/`T` (and untracked) with mode `120000`/`160000`.
    *   **Sensitive Set Matching:** Preserve repo-relative case for `findings[].path`; normalize `\` -> `/`, strip leading `./`, and lowercase for comparison:
        *   *Any depth:* basename matches `/^\.env(?:\..+)?$/i` except `.env.example`, `.env.sample`, and `.env.template` (exempted from path blocking while still scanned for secrets); basename `agents.md`, `claude.md`, `.gitattributes`, or `.gitmodules`; any path segment `.agents`, `.claude`, `.githooks`, or `.git`.
        *   *Repo root only:* `.github/workflows/**` and `.github/actions/**`.
        *   Deduplicate Sensitive Set findings per `(normalizedPath, source)`.
    *   **`--declared <path>`:** Repeatable exact repo-relative path; normalize `\` -> `/`, strip leading `./`, reject empty strings, leading `/`, `:`, `\0`, `[*?[\]]`, and any `'..'` path segment (`split('/').includes('..')`, allowing `foo..bar.ts`) with exit `4`. Exempts Sensitive Set paths only (never secrets, key files, `120000`/`160000`, or exit `2`).
3.  **Chunked Streaming Secret & Key-File Scanner (Exit `1`):**
    *   **Key-file names (case-insensitive basename at any depth):** `*.pem`, `*.key`, `*.p12`, `id_rsa`, `id_rsa.*` (excluding `*.pub`), `id_ed25519`, `id_ed25519.*` (excluding `*.pub`). Exempt `status === 'D'` across commits, staged, and unstaged diffs; any commit `A`/`M`/`T` in `<range>` still blocks even if deleted in a later commit.
    *   **Constant-memory content streaming:** Use direct `data`-event `\n`/`\0` framing (no `node:readline`) with a `64 KiB` rolling buffer and `1 KiB` tail overlap (with match-offset dedup) across all content streams:
        *   Single `git log -p -U0 --no-renames --diff-merges=first-parent --format=%x1e%H%x1e <range>` pass with hunk-line counting (preventing literal `+++ ` lines from spoofing headers) plus commit messages (`git log --format=%x1e%H%x1f%B%x1e <range>`, using `normalizedPath = "<commit-message>"`).
        *   `git diff --cached -U0 --no-renames` and `git diff -U0 --no-renames`.
        *   Untracked regular files via `fs.createReadStream`: 8 KiB NUL-byte binary probe (skipping binary payload quietly while enforcing path/mode/key-file checks) and a `2 MiB` per-file text scan cap that emits a `stderr` warning when hit.
    *   **Canonical Secret Rule Catalog (`SECRET_RULES`):** All rules use linear-time non-backtracking patterns; prefix/block rules take precedence over generic assignment rules on the same line and matched value:

| `ruleId` | Pattern / Detection Scope | `redactedMatch` Format |
| :--- | :--- | :--- |
| `private-key-block` | PEM/PGP private key header (assembled dynamically in source to avoid self-scan match) | `-----BEGIN ... PRIVATE KEY-----(len=N)` |
| `github-pat-classic` / `github-oauth` / `github-user-token` / `github-server-token` / `github-refresh-token` / `github-fine-grained-pat` | Boundary-guarded `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` (36 alnum) and `github_pat_` (22+ `[A-Za-z0-9_]`) | `<prefix>****(len=N)` |
| `gitlab-pat` | Boundary-guarded `glpat-` (20+ `[A-Za-z0-9_-]`) | `glpat-****(len=N)` |
| `aws-access-key` | Boundary-guarded `AKIA` / `ASIA` + 16 `[0-9A-Z]` | `<prefix>****(len=20)` |
| `google-api-key` | Boundary-guarded `AIza` + 35 `[A-Za-z0-9_-]` | `AIza****(len=39)` |
| `slack-token` | Boundary-guarded `xox[baprs]-` + 10+ `[0-9A-Za-z-]` | `<prefix>****(len=N)` |
| `anthropic-api-key` / `openai-project-key` / `openai-api-key` | Boundary-guarded `(?<![A-Za-z0-9_-])` `sk-ant-`, `sk-proj-`, `sk-(?:svcacct\|admin)-`, or `sk-[A-Za-z0-9]{20,}` | `<prefix>****(len=N)` |
| `credentialed-url` | Linear-time scheme (`http(s)`, `postgres(ql)`, `mysql`, `mongodb(+srv)`, `redis`, `amqp`, `ftp`) with `user:pass@host` (excludes SSH `git@host:path` and placeholders) | `****(len=N)` |
| `auth-header` / `api-key-header` | Case-insensitive `Authorization: (Bearer\|Basic) <val>` and `X-API-Key: <val>` (`>= 16` non-whitespace chars after quote/punctuation strip) | `****(len=N)` |
| `cookie-secret` | `Cookie`/`Set-Cookie` pairs whose cookie name matches `(session\|token\|auth\|sid\|jwt\|csrf\|api[_-]?key)` and value is `>= 16` non-whitespace chars (excluding `Path`, `Domain`, `Expires`, `Max-Age`, `HttpOnly`, `Secure`, `SameSite`) | `****(len=N)` |
| `secret-assignment` | `*_TOKEN`, `*_KEY`, `*_SECRET`, `*_PASSWORD`, `PASSWORD`, `PASSPHRASE` (and `export ` / quoted `.env` forms) with value `>= 16` non-whitespace chars after quote stripping | `****(len=N)` |

    *   **Exclusions (applied to `credentialed-url`, headers, `cookie-secret`, `secret-assignment`):** Reject SRI hashes (`sha256-`/`sha384-`/`sha512-`), lockfile `integrity` fields, variable interpolations (`${...}`, `$VAR`, `process.env.*`, `{{...}}`, `<...>`), and case-insensitive allowlisted placeholder tokens (`example`, `placeholder`, `dummy`, `changeme`, `redacted`, `your_`, `test_`, `fake_`, or single-character repetition such as `xxxx...`/`0000...`).
    *   **Fingerprinting & `--ack-finding`:** `fingerprint = sha256(ruleId + ":" + normalizedPathLower + ":" + rawMatch).slice(0, 16)`. `--ack-finding <16-hex>` validates `/^[0-9a-f]{16}$/` (exit `4` if invalid), suppresses `SECRET_MATCH` findings only, emits a `stderr` notice, and records `{ "type": "ack-finding", "fingerprint": "...", "ruleId": "...", "path": "..." }` in `overridesApplied`.

### 5. Read-Only Verification Engine (`--mode read-only`) & `relay-readonly.md` Unification

Content hashing streams in constant memory (`O(1)` read buffers), while `readOnlyBaseline.untrackedFiles` scales `O(N)` with the number of pre-existing untracked files. No raw diff bytes are written to `snapshot.json`.

| Component | Capture Mechanism | Drift Detected |
| :--- | :--- | :--- |
| `head` | `git rev-parse --verify HEAD` (or `null`) | Commits, amends, resets, branch switches |
| `headSymref` | `git symbolic-ref -q HEAD` (or `null` when detached) | Detaching or retargeting `HEAD` at the same OID |
| `statusPorcelainSha256` | Stream `git status --porcelain=v1 -z -uall` -> SHA-256 | New/deleted/renamed/staged/unstaged paths |
| `indexFlagsSha256` | Stream `git ls-files -v -z` -> SHA-256 | `--assume-unchanged` / `--skip-worktree` flips |
| `diffHeadBinarySha256` | Stream `git diff --binary <HEAD\|emptyTreeOid>` -> SHA-256 | Further edits to already-dirty tracked/binary files |
| `diffCachedBinarySha256` | Stream `git diff --cached --binary` -> SHA-256 | Further edits to already-staged tracked/binary files |
| `untrackedFiles` | Sorted map `path -> { kind: "file", sha256, size } \| { kind: "symlink", linkTarget } \| { kind: "dir" } \| { kind: "other" }` via non-following `lstatSync` | Overwrites, additions, removals, or symlink target changes |
| `refsSha256` | Stream newline-delimited `git for-each-ref --format=%(refname)%00%(objectname)%00%(symref)` -> SHA-256 | Created, moved, or deleted branches, tags, or stashes |
| `infoFiles` | `lstatSync` digest/symlink-target of `info/exclude` & `info/attributes` | Hiding untracked files or injecting diff attributes |
| `securityConfig` + `hooks` | Full `local`/`worktree` config (zero exclusions) + hooks inventory | Any local/worktree config or hook mutation |

Any mismatch exits `2` (`status: "REVIEWER_WRITE"`) with one finding per drifted component (listing exact added, modified, or removed untracked filenames). [`shared/references/relay-readonly.md`](../../shared/references/relay-readonly.md) is updated to replace the manual five-part shell baseline with `security-guard.mjs snapshot --mode read-only` and `verify --mode read-only --snapshot <path> --delete-snapshot --json` (failing closed if the script is absent or exits `4`, while retaining `relay.mjs` JSON telemetry checks `readOnlyViolation`, `touchedFiles`, and `deniedTool`).

### 6. Cooperative `pre-push` Shim & `install-hook`

*   **Single Embedded Shim (`PRE_PUSH_SHIM`, LF endings):**
    *   Header marker: `# kinasr-security-guard-shim` (used by `install-hook` for idempotent upgrades without `--force`).
    *   Checks `command -v node >/dev/null 2>&1`; fails closed stating `node` was not found on `PATH`.
    *   Resolves `GUARD_PATH` strictly from `$KINASR_SECURITY_GUARD`, else `git config --local --get kinasr.securityGuardPath`. If unset or pointing to a missing/unreadable file, fails closed with the checked sources and the `node <guard> install-hook` / `KINASR_SECURITY_GUARD` fix command (no hardcoded CLI plugin paths, no `sh` semver sorting, no fallthrough past an explicit override, and no fallback to repo-local `.githooks/security-guard.mjs`).
    *   If `command -v cygpath >/dev/null 2>&1`, converts `GUARD_PATH` with `cygpath -w "$GUARD_PATH"` for Windows Git Bash/MSYS, then runs `exec node "$GUARD_PATH" pre-push "$@"`.
*   **Node `pre-push` Ref-Range Resolution:**
    *   Reads `<local_ref> <local_oid> <remote_ref> <remote_oid>` lines from `stdin` (empty `stdin` exits `0`; malformed lines exit `4`).
    *   Skips deletions (`local_oid` matching `/^0+$/`). Peels tags via `git rev-parse --verify <local_oid>^{commit}` (skipping non-commit tags).
    *   For each pushed ref: if `remote_oid` is non-zero and `git cat-file -e <remote_oid>^{commit}` succeeds, collects commits in `<remote_oid>..<local_oid>`; otherwise computes new commits via `git rev-list <local_oid> --not --remotes=<remote-name>` (when `<remote-name>` matches a configured remote) or `--not --remotes`, falling back to `git rev-list <local_oid>` only when `refs/remotes` is empty.
    *   Feeds deduplicated commit OIDs via `git log --no-walk=unsorted --stdin` (avoiding `cmd.exe`'s 8,191-character limit), scanning **pushed commits only** (never working-tree files) with `--diff-merges=first-parent`. Honors `process.env.GUARD_ALLOW_SENSITIVE === '1'` only for Sensitive Set and `120000`/`160000` (recording in `overridesApplied` and printing a warning line on `stderr`). Secret/key-file `remediation` in `pre-push` directs developers to fix/rewrite history or pass `git push --no-verify` (never `--ack-finding`).

### 7. Bounded Machine-Readable JSON Contract (`schema: 1`) & Text Output

*   **`snapshot --json`:** `{ "schema": 1, "status": "CLEAN", "guardExitCode": 0, "mode": "write", "snapshotPath": "<abs-path>", "head": "<oid|null>" }`.
*   **`verify --json` (and `pre-push --json`):**
    *   Top-level fields: `schema` (`1`), `status` (`CLEAN` | `BLOCKED` | `GIT_INTEGRITY_DRIFT` | `REVIEWER_WRITE` | `ERROR`), `guardExitCode` (`0` | `1` | `2` | `4`), `mode` (`write` | `read-only` | `pre-push` | `null` on early CLI errors), `overridesApplied[]`, `totalFindings`, `truncated` (`totalFindings > 50`), `findings[]` (capped at `MAX_FINDINGS = 50`, sorted deterministically by `guardExitCode` desc, `category`, `path`, `commit`, `line`, `code`, `ruleId`, `fingerprint`), and optional `error: { code, message }` on exit `4`.
    *   Canonical `category` values: `secret`, `key-file`, `sensitive-path`, `file-mode`, `git-integrity`, `read-only`.
    *   Canonical `findings[].code` values: `SECRET_MATCH`, `KEY_FILE_MATCH`, `SENSITIVE_PATH_UNDECLARED`, `SYMLINK_DISALLOWED`, `SUBMODULE_DISALLOWED`, `GIT_CONFIG_DRIFT`, `GIT_INFO_FILE_DRIFT`, `GIT_HOOK_DRIFT`, `GIT_HISTORY_REWIND`, `READONLY_HEAD_DRIFT`, `READONLY_SYMREF_DRIFT`, `READONLY_STATUS_DRIFT`, `READONLY_INDEX_FLAGS_DRIFT`, `READONLY_DIFF_DRIFT`, `READONLY_CACHED_DIFF_DRIFT`, `READONLY_UNTRACKED_DRIFT`, `READONLY_REFS_DRIFT`.
    *   Canonical `error.code` values: `CLI_USAGE`, `GIT_MISSING`, `GIT_VERSION_UNSUPPORTED`, `NOT_A_GIT_REPO`, `BARE_REPO_UNSUPPORTED`, `SNAPSHOT_INVALID`, `SNAPSHOT_MISMATCH`, `INVALID_BASE`, `INVALID_DECLARED`, `INVALID_ACK_FINDING`, `INVALID_STDIN`, `HOOK_EXISTS`, `RUNTIME_ERROR`.
    *   Canonical `overridesApplied[]` shapes: `{ type: "declared", value }`, `{ type: "ack-finding", fingerprint, ruleId, path }`, `{ type: "allow-symlinks" }`, `{ type: "allow-submodules" }`, `{ type: "guard-allow-sensitive" }` (recorded when applied).
    *   Nullable finding fields (`commit`, `path`, `line`, `ruleId`, `redactedMatch`, `fingerprint`) use `null` when not applicable (e.g., config/hook/read-only drifts; commit messages use `path: "<commit-message>"`).
*   **Plain text output (non-`--json`):** One line per finding (`[CODE] <path>:<line> — <message> (<fingerprint>)`, omitting `:line`/`(fingerprint)` when `null`), followed by a one-line status summary.

### 8. Validator, Packaging & CI Integration

*   **Base Branch:** Rebase onto post-[PR #61](https://github.com/Kinasr/skills/pull/61) `main`.
*   **[`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs) Extensions:**
    *   Extend `validateMarkdownPaths` alongside `shared/references/` to allow flat `shared/scripts/<file>.mjs` pointers (`../../shared/scripts/<file>.mjs` in `SKILL.md` only; `shared/scripts/<file>.mjs` in `skills/*/references/*.md` and `shared/references/*.md`), rejecting `*.test.mjs` pointers from skills and checking containment via `assertContainedRegularFile` (which checks regular non-empty non-symlink containment via `realpathSync`).
    *   Keep the existing `PLANNER_TERMS` scan (the fixed planner-term denylist from [#52](https://github.com/Kinasr/skills/issues/52): `to-spec`, `to-tickets`, `wayfinder`, `grill-with-docs`, `egm-`, `ready-for-agent`, `ready-for-human`, `docs/agents/`) covering all files in `skills/**` and `shared/**`, and skip `shared/` checks without error when `shared/` is absent in synthetic test fixtures.
    *   Do **not** add a regex JS import parser or `shared/hooks/` CRLF check to `validate-repo.mjs`; single-file isolation is verified by the `os.tmpdir()` runtime test in `security-guard.test.mjs`.
*   **Cross-OS CI (`.github/workflows/validate.yml`):** Pass explicit test file paths (`node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs`) so PowerShell on `windows-latest` runs both files without relying on shell glob expansion, and rename the step to `Run unit tests`.

---

## Risks & Limits

| Risk / Coverage Limit | Security or Operational Impact | Mitigation |
| :--- | :--- | :--- |
| **`.gitignore`d files (e.g., local `.env`)** | Ignored files are invisible to `git status -uall` in both write and read-only modes. | Intentional boundary documented in `README.md`; any staged, committed, or non-ignored `.env` still blocks. |
| **Human `git push --no-verify` bypass** | Local developer or shell-capable agent can skip `pre-push`. | `pre-push` is a cooperative human guardrail only; delegate enforcement belongs to `verify` in `/land` and CI. |
| **Prefixed/context-bound false negatives & multiline/UTF-16LE/binary payloads** | Unprefixed proprietary secrets, multiline tokens, UTF-16LE files (Windows PowerShell 5.1 default), or secrets embedded in binary files (`\x00`) are not matched. | Accepted trade-off over custom-entropy false-positive loops; key-file names and Sensitive Set paths still block regardless of encoding. |
| **`2 MiB` untracked text scan cap** | An untracked text file larger than `2 MiB` is not scanned past `2 MiB`. | Emit a `stderr` warning whenever a file is truncated; committed/staged/unstaged diffs stream unboundedly. |
| **Windows POSIX-mode gaps (`0o700`/`0o600`, `executable: null`)** | NTFS ignores POSIX mode bits; `chmod +x` hook activation is undetectable on `win32`. | Rely on user-scoped `%TEMP%` ACLs on Windows; gate POSIX permission tests to non-`win32` runners. |
| **Versioned plugin-cache path pinning** | Running `install-hook` from a versioned plugin cache directory pins that version in `kinasr.securityGuardPath`; pruning the cache breaks `git push` until re-installed. | Fail closed with the exact `install-hook` / `KINASR_SECURITY_GUARD` fix command and warn once at install time when inside a versioned cache path. |
| **Inactive `includeIf.*.path` targets** | `git config --includes` expands only active includes; edits to an inactive branch-conditional include file are not detected until active. | Documented limit; avoids raw included-file hashing false positives on benign external configs. |
| **Shallow clones, bare repos, & untracked nested repos** | Shallow clones may lack `<base>` history; bare repos lack a working tree; pre-existing untracked nested repos (`?? nested/`) are tracked only as a `"dir"` marker in read-only mode. | Bare repos fail closed with exit `4`; shallow/nested limits documented explicitly. |
| **Orphaned `os.tmpdir()` snapshots & rollback hooks** | Crashed runs leave temp dirs until OS temp cleanup; reverting [#53](https://github.com/Kinasr/skills/issues/53) leaves installed `pre-push` shims failing closed in target repos. | Callers pass `--delete-snapshot` on final checks; rollback instructions document removing installed `pre-push` hooks and `kinasr.securityGuardPath`. |

---

## Alternatives Considered

### Alternative 1: Ship a `wrap -- <cmd...>` Subprocess Wrapper (with Exit Code `3`) in v1

*   **Pros:** Single command for ad-hoc manual runs (`snapshot` before, `<cmd>`, `verify` after) and in-memory snapshot retention.
*   **Cons:** Corrupted `stdout` under `wrap --json`; Node 20.12.2+ `EINVAL` on Windows `.cmd`/`.bat` shims without `shell: true` versus injection/quoting bugs with `shell: true`; `SIGINT`/`SIGTERM` forwarding complexity; redundant for `/land` ([#55](https://github.com/Kinasr/skills/issues/55)) and `go-ahead` ([#56](https://github.com/Kinasr/skills/issues/56)).
*   **Reason for Rejection:** Orchestrators call `snapshot` and `verify` directly, removing Windows spawn, stdio-stream, and signal-lifecycle failure modes from v1 ([#53](https://github.com/Kinasr/skills/issues/53)).

### Alternative 2: Delegate Secret Scanning to `gitleaks` or `trufflehog` When Present on `PATH`

*   **Pros:** Reuses community rule sets and binary handling.
*   **Cons:** Verification outcomes differ across developer machines and CI runners depending on installed third-party binaries and versions.
*   **Reason for Rejection:** v1 requires identical, zero-dependency verification behavior across every local environment and CI runner.

### Alternative 3: Generic Custom-Entropy Heuristics and/or an In-Repo Allowlist File

*   **Pros:** Entropy rules catch unprefixed proprietary tokens; in-repo allowlists suppress recurring false positives once.
*   **Cons:** Entropy rules frequently produce false positives on lockfile `integrity` fields, SRI hashes, UUIDs, and test fixtures; an in-repo allowlist lets a prompt-injected agent disable secret scanning before committing.
*   **Reason for Rejection:** v1 uses prefixed and context-bound rules only and forbids in-repo allowlist files.

### Alternative 4: Blanket Secret-Override Flag (`--allow-secrets`) or `pre-push` `GUARD_ACK_FINDINGS` Env Var

*   **Pros:** Fewer steps when bypassing a false positive.
*   **Cons:** `--allow-secrets` disables all secret detection across the entire run, masking real leaks alongside a false positive; a separate `GUARD_ACK_FINDINGS` env var in `pre-push` adds a second env override surface when humans already have `git push --no-verify`.
*   **Reason for Rejection:** `verify` uses per-finding `--ack-finding <16-hex>` (never blanketing other secrets); `pre-push` uses `git push --no-verify` in v1.

### Alternative 5: Repo-Local `.githooks/security-guard.mjs` Fallback or Hardcoded CLI Cache Discovery in `pre-push`

*   **Pros:** Repo-local copies survive plugin moves; hardcoded CLI paths reduce `install-hook` runs.
*   **Cons:** Executing `.githooks/security-guard.mjs` runs untrusted repository JavaScript when hooks are enabled on a cloned repo; hardcoded `~/.gemini/...` and `~/.claude/...` cache paths with POSIX `sh` version sorting couple the shim to private host internals and introduce silent fallthrough past explicit overrides.
*   **Reason for Rejection:** `pre-push` resolves only `$KINASR_SECURITY_GUARD` then `git config --local kinasr.securityGuardPath`, failing closed otherwise.

### Alternative 6: Fixed 14-Key Config Allowlist or Full `.git/config` Byte Comparison

*   **Pros:** A short allowlist is easy to read; full byte comparison needs no filter.
*   **Cons:** A fixed allowlist misses dangerous keys (`core.bigFileThreshold`, `diff.ignoreSubmodules`, `branch.*.pushremote`, etc.); unfiltered comparison triggers false exit `2` on benign `[branch.*]` tracking updates from `git checkout -b` and `git push -u`.
*   **Reason for Rejection:** Monitoring all `local`/`worktree` config keys while excluding only benign `branch.<name>.*` tracking metadata (except `pushremote`) in `--mode write` — and excluding nothing in `--mode read-only` — prevents both bypasses and branch-tracking false positives.

### Alternative 7: Store Snapshot Inside the Repository or `.git/` Directory

*   **Pros:** No `--snapshot <path>` flag needed between commands.
*   **Cons:** A delegated agent with repository or `.git/` write access can overwrite or delete the snapshot after tampering with hooks or config.
*   **Reason for Rejection:** Snapshots live outside the repository under `os.tmpdir()` (`mkdtemp`, `0o700`/`0o600` on POSIX) and are omitted from delegate prompts.

### Alternative 8: Net-Diff-Only Scanning, `.gitignore`d File Scanning, or Regex Import Parsing in `validate-repo.mjs`

*   **Pros:** Net-diff scanning is shorter; scanning ignored `.env` files detects local edits; static regex import checks run inside `validate-repo.mjs`.
*   **Cons:** Net-diff scanning misses secrets committed then deleted in history; scanning `.gitignore`d `.env` files produces false positives on normal developer setups; regex JS/CJS import parsing reverses [#52](https://github.com/Kinasr/skills/issues/52)'s removal of brittle regex parsers.
*   **Reason for Rejection:** `--mode write` scans full `<base>..HEAD` history + non-ignored working tree; `.gitignore`d files stay excluded; single-file isolation is proven by executing a copy of `security-guard.mjs` in an empty `os.tmpdir()` directory.

---

## Non-Functional Requirements

*   **Security & Privacy:**
    *   Raw matched secrets are never written to `stdout`, `stderr`, `--json`, or snapshot files; findings emit only `redactedMatch` previews and SHA-256 fingerprints.
    *   Read-only snapshots replace raw diff bytes and regular-file contents with SHA-256 digests (alongside path/size/symlink/config metadata) in POSIX `0o700`/`0o600` temp paths under `os.tmpdir()`.
    *   All Git commands execute via `spawn` argument arrays (no shell string interpolation) with the hardened global and `diff`/`log` flags in §3.
    *   Post-hoc detection boundary: detects accidental leaks, undeclared Sensitive Set edits, and listed config/hook changes after a run (does not prevent in-run mutations or protect against a same-UID OS-compromised attacker).
*   **Performance, Memory & Output Bounds:**
    *   All unbounded Git content output (`git log -p`, `git log --raw`, `git diff --binary`, `git for-each-ref`, `git status`) streams in constant memory without hitting Node's `maxBuffer` limits; in-memory metadata scales with touched paths, commits, hooks, and pre-existing untracked files.
    *   Regex rules are linear-time with `64 KiB` rolling line chunking (`1 KiB` overlap), `8 KiB` NUL-byte binary probing, and a `2 MiB` per-file untracked text cap to bound regex backtracking and per-file scan time.
    *   `--json` caps `findings` at `50` (with `totalFindings` and `truncated: true`) to keep orchestrator context bounded.
*   **Cross-OS Portability, Rollout & Rollback:**
    *   Zero external npm dependencies, zero symlinks, single-file `node:*`-only module, to be verified in CI on `ubuntu-latest`, `macos-latest`, and `windows-latest` under Node 20 (Node 20+ locally) and Git 2.31+.
    *   Additive rollout: deprecated `skills/go-ahead` is untouched, synthetic validator fixtures without `shared/` keep passing. Rollback reverts the [#53](https://github.com/Kinasr/skills/issues/53) PR and removes any installed `pre-push` hook and `kinasr.securityGuardPath` in target repositories.

## Open Questions

None. All scope, exit-code, scanning, packaging, and cross-OS decisions are resolved in this document.

---

## Additional Resources

*   GitHub Issues [#52](https://github.com/Kinasr/skills/issues/52) ([PR #61](https://github.com/Kinasr/skills/pull/61)), [#53](https://github.com/Kinasr/skills/issues/53), [#55](https://github.com/Kinasr/skills/issues/55), and [#56](https://github.com/Kinasr/skills/issues/56).
*   Historical prose security envelope at commit [`b96e710`](https://github.com/Kinasr/skills/tree/b96e710) (`skills/implement/SKILL.md` §2, `skills/implement/references/push-and-merge.md`, `skills/autopilot/SKILL.md` §2, `skills/autopilot/references/escalation-and-pr.md`).
*   [`shared/references/relay-readonly.md`](../../shared/references/relay-readonly.md) and [`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs) on `main` post-[PR #61](https://github.com/Kinasr/skills/pull/61).

## Future Improvements

*   **Optional `snapshot --stdout` / `verify --snapshot -` piping:** Allow orchestrators managing their own in-memory buffers to avoid temp-file allocation in `os.tmpdir()`.
*   **Optional `--declared-file <path>`:** Support large lists of declared paths without hitting `cmd.exe`'s 8,191-character command-line limit if multi-ticket waves require it.
*   **Optional `wrap` subcommand:** Re-evaluate only if standalone CLI users need a single-command wrapper outside skill orchestrators, using `--report-file <path>` for stream isolation.

---

## Detailed Implementation Plan

**Prerequisite (Branch Base):** Rebase the implementation branch onto `origin/main` (post-[PR #61](https://github.com/Kinasr/skills/pull/61) / [#52](https://github.com/Kinasr/skills/issues/52)), which contains the updated [`scripts/validate-repo.mjs`](../../scripts/validate-repo.mjs), [`shared/references/relay-readonly.md`](../../shared/references/relay-readonly.md), and `README.md`.

### Phase 1: Core Security Guard & Unit Tests

#### 1. `shared/scripts/security-guard.mjs` (Create)

*   **Type / Scope:** Single-file Node.js 20+ CLI and ES module (`node:*` imports only; no `node:readline`; no relative imports).
*   **Proposed Changes:**
    *   Implement the exported constants and entrypoints defined in Technical Plan §1–§2 (`EXIT_CODES`, `SCHEMA_VERSION`, `MAX_FINDINGS`, `PRE_PUSH_SHIM`, `SENSITIVE_PATH_RULES`, `KEY_FILE_RULES`, `SECRET_RULES`, `runSnapshot`, `runVerify`, `runPrePush`, `runInstallHook`, `isMainModule`).
    *   Implement async `spawn` Git helpers splitting global flags from `diff`/`log`-only flags and mapping per-command non-zero exit codes per §3; use `git hash-object -t tree --stdin` for `emptyTreeOid`, `path.resolve(cwd, raw)` before `realpathSync`, and Git `>= 2.31` / bare-repo validation.
    *   Implement `snapshot` and `verify` (`--mode write` and `--mode read-only`) per §3–§5:
        *   Exclusion-based `local`/`worktree` config monitoring, `info/exclude` & `info/attributes` via `--git-path`, and canonical hooks inventory.
        *   Write mode: `snapshot.head` and `--base` ancestry checks, unborn `HEAD` skip for `git log`, `--diff-merges=first-parent` for `--raw` and `-p` with `--format=%x1e%H%x1e` framing and hunk counting, trailing-`/` stripping before `lstatSync` on `??`, Sensitive Set + `--declared` segment validation, `64 KiB` chunked framing (`1 KiB` overlap) across all content streams, `2 MiB` untracked `stderr` warning, §4 rule catalog (dynamic PEM header construction), redaction, and `--ack-finding`.
        *   Read-only mode: all 10 components in §5 (`head`, `headSymref`, `statusPorcelainSha256`, `indexFlagsSha256`, `diffHeadBinarySha256`, `diffCachedBinarySha256`, sorted `untrackedFiles` map with `"other"` for FIFOs/sockets, `refsSha256`, `infoFiles`, full `local`/`worktree` config + hooks).
        *   Safe `--delete-snapshot` (runs only after validation passes on exits `0`/`1`/`2`; `unlinkSync` file and non-recursive `rmdirSync` only for empty `kinasr-security-guard-*` direct child of `realpathSync(os.tmpdir())`).
    *   Implement `pre-push` (pushed commits only via `git log --no-walk=unsorted --stdin`, empty stdin `0`, malformed `4`, strict `GUARD_ALLOW_SENSITIVE === '1'`, `git push --no-verify` remediation text) and `install-hook` (embedded `PRE_PUSH_SHIM`, `# kinasr-security-guard-shim` recognition, `lstatSync` symlink refusal, `mkdirSync`, cache-path warning, `--print`) per §6.
    *   Implement `--json` pre-scan, `schema: 1` serializer (`MAX_FINDINGS = 50`, sorted by `guardExitCode` desc, `category`, `path`, `commit`, `line`, `code`, `ruleId`, `fingerprint`), plain text formatter, and top-level exit-`4` error boundary per §7.

#### 2. `shared/scripts/security-guard.test.mjs` (Create)

*   **Type / Scope:** `node:test` + `node:assert/strict` unit and integration suite using temporary Git repos exclusively in `os.tmpdir()` (cleaned up in `after`/`finally`) and dynamically constructed fake secret tokens.
*   **Proposed Changes:** Cover the following cases:
    *   **Single-file isolation:** Copy `shared/scripts/security-guard.mjs` into an empty `os.tmpdir()` directory and execute `--help` / `snapshot` to prove zero relative/external imports.
    *   **Write mode — Sensitive Set & `--declared`:** Clean run (`0`), nested/root Sensitive Set hits (including `.gitattributes`, `.gitmodules`, `.github/actions/**`, case-insensitivity, deleting `AGENTS.md`), `.env.example`/`.sample`/`.template` path exemption + secret block, exact `--declared` pass, `foo..bar.ts` allowed vs `..` segment/glob/leading-`/`/`:` rejected (`4`).
    *   **File modes (`120000`/`160000`):** Staged/committed entries created via `git update-index --add --cacheinfo` (runs unprivileged on Windows), untracked nested repos created via `git init`, untracked symlinks guarded with `win32` `EPERM` skip (matching `scripts/validate-repo.test.mjs:353-355`), `status === 'D'` exemption, `--declared` never exempts modes while `--allow-symlinks`/`--allow-submodules` do.
    *   **Secrets & key files:** Every rule category in §4, commit-1-added-commit-2-deleted history, commit-message secret (`<commit-message>`), merge commit containing `--base` files (no false positive under `--diff-merges=first-parent`), historical key files (`*.pem`, `id_rsa` vs `id_rsa.pub`), redaction check (raw secret absent from stdout/stderr/JSON), per-finding `--ack-finding` (valid, malformed -> `4`, does not suppress other secrets/key files/Sensitive Set), false-positive fixtures (lockfile `integrity`, SRI, SSH URLs, `${VAR}`, `process.env.*`, placeholders, `task-...` non-match for `sk-`), `> 2 MiB` diff streaming without `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`, `> 2 MiB` untracked file `stderr` warning, `64 KiB` chunk-boundary spanning secret, and binary NUL-byte skip.
    *   **Git integrity (`2`):** `core.bigFileThreshold`, `core.sshCommand`, `core.hooksPath`, `kinasr.securityGuardPath`, `branch.*.pushremote`, `info/exclude` & `info/attributes` edits, planted hook, hook symlink target change, case-insensitive `.SAMPLE` ignore, `chmod +x` activation (POSIX-gated), relative `core.hooksPath`, linked worktree `config.worktree`, `snapshot.head` rewind even when `--base` is older, and non-security `[branch.*]` tracking edits exiting `0`.
    *   **Read-only mode (`--mode read-only`):** Unchanged pre-existing dirty tree (`0`), unborn `HEAD`, added/modified/removed untracked file, untracked symlink target change (POSIX-gated), tracked/staged edit, `HEAD` move, `HEAD` detach (`headSymref`), `git update-index --assume-unchanged`, new/moved/deleted ref (`refs`), `info/exclude` & `info/attributes` edit, any local config edit, hook edit -> exit `2` (`REVIEWER_WRITE`); all 5 write-only flags rejected (`4`).
    *   **Operational errors (`4`) & lifecycle:** Missing/symlink/directory/oversized/corrupt/cross-repo/wrong-mode `--snapshot`, invalid flags with `--json` pre-scan, non-git & bare repo, unresolvable `--base`, unborn `HEAD` (`0` when clean, `2` if `--base` non-null), `--delete-snapshot` safety (skips exit `4`, refuses non-temp parent dirs), POSIX-only `0o600` check, POSIX-only FIFO/socket skip, and `50`-finding truncation (`truncated: true`).
    *   **`pre-push` & `install-hook`:** `install-hook --print` outside repo, idempotent reinstall via sentinel, symlink & unrecognized hook refusal without `--force`, versioned-cache warning, `pre-push` stdin handling (empty `0`, malformed `4`, first push all-zero `remote_oid`, normal update, deletion all-zero `local_oid`, multi-ref, annotated tag, missing `remote_oid` fallback, empty `refs/remotes` fallback, ignores dirty working tree), `GUARD_ALLOW_SENSITIVE=1` active only in `pre-push` for Sensitive Set/modes (secrets still blocked) and ignored in `verify`, shim missing-`node` / missing-script fail-closed check (via POSIX `sh` where available).
    *   **Self-scan check:** Stream `shared/scripts/security-guard.mjs` and `shared/scripts/security-guard.test.mjs` through the `64 KiB` chunked scanner + `SECRET_RULES` and assert `0` findings.

*   **Checkpoint 1:** `node --test shared/scripts/security-guard.test.mjs` passes (`0` failures).

### Phase 2: Repository Validator & Cross-OS CI

#### 3. `scripts/validate-repo.mjs` (Modify)

*   **Type / Scope:** Repository structural validator.
*   **Proposed Changes:** Extend `validateMarkdownPaths` alongside `shared/references/` to allow flat `shared/scripts/<file>.mjs` pointers (`../../shared/scripts/<file>.mjs` in `SKILL.md` only; `shared/scripts/<file>.mjs` in `skills/*/references/*.md` and `shared/references/*.md`), rejecting `*.test.mjs` pointers from skills and checking containment via `assertContainedRegularFile`. Skip `shared/` checks without error when `shared/` is absent (as in synthetic fixtures). Do not add a JS import regex parser.

#### 4. `scripts/validate-repo.test.mjs` (Modify)

*   **Type / Scope:** Validator unit tests.
*   **Proposed Changes:** Add tests covering valid `shared/scripts/<file>.mjs` pointers from `SKILL.md`, `skills/*/references/*.md`, and `shared/references/*.md`, and failure on missing files, `*.test.mjs` pointers, `../../shared/scripts/` outside `SKILL.md`, and path traversal.

#### 5. `.github/workflows/validate.yml` (Modify)

*   **Type / Scope:** Cross-OS CI workflow (`ubuntu-latest`, `macos-latest`, `windows-latest`, Node 20).
*   **Proposed Changes:** Rename step `Run validator unit tests` to `Run unit tests` and pass explicit test file paths (`node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs`) so PowerShell on `windows-latest` runs both files without relying on shell glob expansion.

*   **Checkpoint 2:** `node scripts/validate-repo.mjs && node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs` passes (`0` failures).

### Phase 3: Shared Reference & Documentation

#### 6. `shared/references/relay-readonly.md` (Modify)

*   **Type / Scope:** Shared read-only relay verification reference.
*   **Proposed Changes:** Replace the manual five-part shell baseline in §2–§3 with `shared/scripts/security-guard.mjs` (`snapshot --mode read-only` + `verify --mode read-only --snapshot <path> --delete-snapshot --json`, failing closed if the script is missing or exits `4`), while preserving `relay.mjs` JSON telemetry checks (`readOnlyViolation`, `touchedFiles`, `deniedTool`). Introduce no `PLANNER_TERMS`.

#### 7. `README.md` (Modify)

*   **Type / Scope:** User and contributor documentation.
*   **Proposed Changes:**
    *   Update `Scope` and `Installation` wording to list `shared/references/` and `shared/scripts/` under `shared/`.
    *   Mark `Security Guard` as `Shipped` in the `Skills` table with a link to `docs/designs/security-guard.md`.
    *   Add a `Security Guard` section documenting: before/after `snapshot` + `verify` delegate usage (noting direct `snapshot`/`verify` replaces a standalone `wrap` command), `--mode write|read-only`, `--declared`, `--ack-finding`, exit codes (`0`/`1`/`2`/`4`), `install-hook` and `pre-push` (`KINASR_SECURITY_GUARD`, `GUARD_ALLOW_SENSITIVE=1`, versioned-cache warning, rollback hook removal), secret placeholder tokens (`${VAR}`, `process.env.*`, `example`, etc.), and the `.gitignore` boundary.
    *   Update `Local Validation` command to `node scripts/validate-repo.mjs && node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs`.

*   **Checkpoint 3:** `node scripts/validate-repo.mjs && node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs` passes (`0` failures).

### Verification Plan

*   **Repository Structure & Manifest Validation:** `node scripts/validate-repo.mjs` exits `0` confirming zero symlinks, manifest parity (`plugin.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`), zero `PLANNER_TERMS` across `skills/**` and `shared/**`, and valid `shared/scripts/*.mjs` references.
*   **Unit & Integration Tests (Local & Cross-OS CI):** `node --test scripts/validate-repo.test.mjs shared/scripts/security-guard.test.mjs` passes with `0` failures (`0` skipped on `ubuntu-latest` and `macos-latest`, and only the named POSIX/Windows capability skips — `fs.symlinkSync` `EPERM`, `chmod +x`, `0o600`, FIFO/socket — on `windows-latest`) on Node 20 in CI (Node 20+ locally) and Git 2.31+.
*   **End-to-End Smoke Verification:** Against a disposable `os.tmpdir()` Git repo: run `snapshot --mode write` + `verify --mode write --snapshot <path> --json` (testing planted hooks -> exit `2`, modified security Git config -> exit `2`, dynamically built fake `ghp_` token -> exit `1` with redacted JSON and `--ack-finding` override yielding exit `0` with `overridesApplied`), run `snapshot --mode read-only` + `verify --mode read-only --snapshot <path> --delete-snapshot --json`, and run `install-hook` + piping synthetic ref lines to `pre-push` stdin without pushing to a remote.

---

<!-- Provenance: Indicates initial structural drafting via EGM. -->

*Drafted with EGM*

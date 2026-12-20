---
name: hill-climb
description: "Run a guardrailed quantitative optimization loop against a numeric metric in an isolated git worktree."
license: MIT
disable-model-invocation: true
---

# `/hill-climb` — Guardrailed Quantitative Optimization

Optimize one objective numeric metric ("known goal, unknown path") in a temporary linked worktree on `hill-climb/<slug>`. Tracker-optional, planner-agnostic, and never auto-merges or invokes `/land` automatically. Ships Quantitative Mode only; UI Mode (screenshot capture, 3-direction pick, and blind A/B vision review) is deferred to v1.1 until cross-CLI image-attachment transport is verified.

## CLI Flags

| Flag | Required / Default | Behavior |
| --- | --- | --- |
| `--direction min\|max` | required | Optimization direction (`min`: lower wins; `max`: higher wins). |
| `--bench-cmd <cmd>` | required | Shell command emitting `METRIC=<number>` on `stdout`. |
| `--guardrail-cmd <cmd>` | required | Correctness check run before `--bench-cmd`. |
| `--slug <name>` | derived | Branch suffix (`[a-z0-9-]`, max 48 chars, no reserved Windows names); fallback `run-<YYYYMMDD-HHMMSS>`. |
| `--setup-cmd <cmd>` | `null` | Optional setup run once before Loop 0. |
| `--parity-cmd <cmd>` | `null` | Optional behavioral equivalence check after `--guardrail-cmd`. |
| `--freeze <path>` | `[]` (repeatable) | Exact repo-relative existing, non-symlink, non-ignored file or dir frozen by hash/mode. |
| `--declared <path>` | `[]` (repeatable) | Exact path forwarded to `security-guard.mjs verify --mode write` (disqualifies `--auto-merge` in `/land`). |
| `--target <number>` | `null` | Finite stop threshold (`<=` for `min`, `>=` for `max`). |
| `--min-delta <number>` | `0` | Finite minimum improvement floor (`>= 0`). |
| `--k <number>` | `2` | Finite dispersion multiplier (`>= 0`) for `effectiveThreshold = max(k * sigma, minDelta)`. |
| `--warmup <int>` | `1` | Discarded warmup runs per batch (`>= 0`). |
| `--runs <int>` | `5` | Measured runs per batch (`>= 1`). |
| `--max-loops <int>` | `10` | Maximum candidate loops (`>= 1`). |
| `--patience <int>` | `3` | Consecutive non-winning loops before `PATIENCE_EXHAUSTED` (`>= 1`). |
| `--cmd-timeout-ms <int>` | `120000` | Per-command timeout in ms (`>= 1000`). |
| `--log-dir <path>` | user cache dir | Outside repo, `.git/`, and worktree; required on non-`init` subcommands. |
| `--worktree-dir <path>` | temp dir | Optional parent dir (Windows `MAX_PATH` relief) outside repo, `.git/`, and `--log-dir`. |

Global flags: `--help`/`-h` and `--json` (JSON output is the default). Configuration flags apply to `init` only and lock in `state.json`. If required flags are missing, print usage and ask for them:

```text
/hill-climb --direction min --bench-cmd "node bench.mjs" --guardrail-cmd "npm test" --freeze bench.mjs --freeze test
```

## Preflight & Plugin-Root Check

1. Resolve `<pluginRoot>` two directories above `SKILL.md` and confirm all **4 sibling scripts** exist as regular, readable files (`!isSymbolicLink() && isFile()`; halt immediately and ask the user to reinstall the whole plugin if any is missing or unreadable — standalone single-skill installs are unsupported):
   - `../../shared/scripts/hill-climb-gate.mjs`
   - `../../shared/scripts/security-guard.mjs`
   - `../../shared/scripts/check-test-removal.mjs`
   - `../../shared/scripts/test-guards-lib.mjs`
2. Run every subcommand with `cwd` set to the target repository root, passing the resolved `<pluginRoot>` path to `shared/scripts/hill-climb-gate.mjs` (the script has no `--cwd` flag and resolves the repo and relative `--log-dir` from `process.cwd()`). `init` enforces clean `-uall` status, committed non-detached `HEAD`, non-bare repo, Git `>= 2.31`, non-colliding `hill-climb/<slug>`, bidirectional path containment, and an exclusive `O_EXCL` `.lock` mutex (requires Node 20+).

## Pre-Loop Approval Gate (Mandatory)

Before calling `init`, present the following and wait for explicit user confirmation:
- Branch `hill-climb/<slug>`, `baseSha`, isolated `<worktreePath>`, and out-of-repo `<logDir>` (`0700` dir / `0600` files; in single-agent runs pass `--log-dir` and avoid reading `state.json`; omit `<logDir>` and `snapshotPath` from any delegated edit prompt).
- Verbatim `--setup-cmd`, `--guardrail-cmd`, `--parity-cmd`, and `--bench-cmd`, disclosing `shell: true`, inherited host env, and target-repo git hooks (`post-checkout`, `pre-commit`, `commit-msg`).
- Worst-case totals: `(1 + maxLoops)` guardrail + `(1 + maxLoops)` optional parity + `(1 + maxLoops) * (warmup + runs)` benchmark invocations (warn on paid API/LLM evals and shell-tool timeout risk at defaults).
- Expanded `--freeze` file count/list (gitignored files inside frozen dirs are excluded; empty dirs and symlinks fail `init`), user-confirmed `--declared` paths (never self-authored; disqualifies `--auto-merge` in `/land`), and all statistical/limit flags (`--direction`, `--k`, `--min-delta`, `--target`, `--warmup`, `--runs`, `--max-loops`, `--patience`, `--cmd-timeout-ms`). Recommend `--min-delta >= 1` tick on coarse/integer metrics where `MAD === 0` gives `sigma = 0`.
- Warning that setup-created ignored outputs (`setupIgnoredPaths[]`, e.g., `node_modules`) are excluded from revert, plus the `check-test-removal.mjs` scope summary (deleted/renamed test files and net assertion drops across JS/TS, Python, Go, and Rust only; no skip-marker detection, ignores JSON/YAML/TOML/CI files; see `docs/designs/test-guards.md`).

## Execution Loop (5 Subcommands)

Execute sequentially (never parallel loops; never pass `--no-verify` or edit outside `<worktreePath>`). Exit codes: `0` clean/accepted, `1` candidate rejected and cleanly reverted, `4` error/`HALTED`/`CLEANUP_INCOMPLETE`.

1. **`init`:** Run `node <script> init <approved flags>` from the target repo root (`<script>` = resolved path to `shared/scripts/hill-climb-gate.mjs` inside `<pluginRoot>`). Creates the `hc-wt-` linked worktree, snapshots before `--setup-cmd` and verifies after, records `setupIgnoredPaths[]` (warning on common build-output names), builds `freezeManifest`, and runs Loop 0. If `status === "STOPPED"` (Loop 0 `TARGET_MET`, exit `0`), go straight to step 3 (`finish`). On exit `4` (`HALTED`, e.g., `LOOP0_FAILED` or `SETUP_DIRTY_TREE`), surface any `--setup-cmd` hint and call `finish`.
2. **Loop (`begin-loop` -> edit -> `eval-loop`):**
   - Run `node <script> begin-loop --log-dir <logDir>` (checks `READY`, `HEAD === bestSha`, branch symref, clean tree; captures a fresh `security-guard.mjs` snapshot; returns `loop`, `bestMedian`, `bestSigma`, `noImproveCount`, `remainingLoops`, and bounded redacted `recentAttempts[]`).
   - Review `recentAttempts[]` to avoid repeating failed hypotheses. Propose one hypothesis and apply focused edits strictly inside `<worktreePath>` (forbid `git commit`, `git push`, `git checkout`, or `gitCommonDir` edits).
   - Run `node <script> eval-loop --log-dir <logDir> --hypothesis "<text>"` (7 fail-fast stages: `security-guard.mjs verify --mode write [--declared ...]` -> `--freeze` check -> ephemeral `commit-tree` + `check-test-removal.mjs` -> `--guardrail-cmd` -> optional `--parity-cmd` -> streaming stdout-only `METRIC=<number>` + `median` / `1.4826 * MAD` -> pre-commit tree equality + direct commit without `--no-verify`).
   - Exit `0` (`ACCEPTED`/`TARGET_MET`): continue if `READY`, else call `finish`. Exit `1` (`NOISE` incl. `NO_OP`, `REGRESSION`, `GUARDRAIL_FAILED` incl. `POST_BENCH_TREE_MUTATED`/`COMMIT_HOOK_FAILED`/`COMMIT_HOOK_MUTATED`, `PARITY_FAILED`, `REJECTED_TAMPER`, `METRIC_PARSE_ERROR`): selective revert (`git clean -ffdx -e`) already ran and verified; continue if `READY`, else call `finish`. Exit `4` (`HALTED`, e.g., `SECURITY_GUARD`, `REVERT_FAILED`, or drift): halt immediately with 0 retries and call `finish`.
3. **`status` & `finish`:** Use `node <script> status --log-dir <logDir>` for read-only progress checks. Always end every run by calling idempotent `node <script> finish --log-dir <logDir>` (add `--abort` to stop early); `finish` removes the worktree and wrapper dir and deletes `hill-climb/<slug>` only when teardown is clean and `acceptedLoops === 0`.

## Threat Boundary & Limits

- **Accidental-drift boundary:** Out-of-repo `state.json`, `--freeze` hashes, and ephemeral `commit-tree` checks guard against unintentional drift, not OS-level containment against a same-UID process with shell access to `<logDir>`, git hooks, or `gitCommonDir`.
- **Redaction & guard limits:** `experiment-log.md` redacts `tier === 'prefix'` `SECRET_RULES` plus multi-line PEM blocks only (generic heuristic rules are omitted). `security-guard.mjs` skips gitignored/binary files, truncates untracked text scans after 2 MiB, and omits `refsSha256` in write mode.
- **Statistical & runtime limits:** Single-batch `median` + `1.4826 * MAD` is vulnerable to winner's curse and thermal drift; implausible jumps (`> 10x` or `< 10%` Loop 0 wall-clock) and `metricMatchCount > 1` are flagged in `flags[]` and `experiment-log.md` for human review. On `SIGKILL`, a stale `.lock` path is printed for manual removal.

## Conditional Receipt

Report the outcome from `finish`:
- **`acceptedLoops >= 1` (exit `0`, branch kept):** Summary (`direction`, baseline -> best `median`/`sigma`, accepted/total loops, `stopReason`), `logPath` (`experiment-log.md`), any `declaredPaths[]` (noting `--declared` disqualifies `--auto-merge` in `/land`), and `git checkout hill-climb/<slug>` -> human review -> `/land`.
- **`acceptedLoops === 0` (exit `0`, branch deleted):** Summary, `logPath`, and no branch-checkout prompt.
- **`CLEANUP_INCOMPLETE` / `HALTED` (exit `4`):** `status`, `stopReason`, `haltCode`, `logPath`, retained `cleanupPath`, and exact OS-appropriate `manualCommands[]` (note manual stale `.lock` removal if locked).

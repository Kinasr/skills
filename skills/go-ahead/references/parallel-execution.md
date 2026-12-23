# Parallel Spec Execution & Integration (`go-ahead`)

Loaded by `skills/go-ahead/SKILL.md` Phase 3 for multi-unit specs. All `shared/` paths below are resolved from `<pluginRoot>`.

## Worktree Setup & Routing

- Check out `spec/<id>` at `<specCheckout>` (`<repoRoot>`).
- Route parallel workers (max 3 per batch) on branches `go-ahead/u-<id>` (validated via `git check-ref-format --branch`) inside linked worktrees created in a `0700` `mkdtempSync` directory under `fs.realpathSync(os.tmpdir())`, each started with `--base <unitBaseSha>`.
- Dispatch each worker as a fresh-context host subagent, or via `shared/references/relay-write.md` on delegated runs.
- Use `--serial` (or, on host-native runs, when the host lacks fresh-context subagents) to run units serially directly on `spec/<id>` with `--base <unitBaseSha>`: commit each unit with `Work-Unit: <id>` (plus `Author-Model:` on delegated runs, or `<hostModel>` on host-native runs when known), skip `<unitBranch>` and `git merge --squash`, and still run per-unit `shared/scripts/security-guard.mjs` checks and the per-wave `shared/scripts/gate-hook.mjs` check.
- Workers must never mutate shared `gitCommonDir` files.

## Wave Barrier & Integration Lock

Process each wave under a single-writer integration lock in unit-ID order so `spec/<id>` never moves mid-retry:

1. **Wave barrier (delegated runs):** Drain and evaluate Rows 1–5 of `shared/references/relay-write.md` on every batch sibling *before* the first commit or `git merge --squash` onto `spec/<id>`. If any sibling hits Rows 1–4, actively stop/drain remaining siblings, verify/delete their snapshots, leave retained worktrees intact, and halt `HALTED_GUARD` (0 retries).
2. **Orchestrator commit & post-commit check:** Commit each unit's diff on `<unitBranch>` inside `<worktreePath>` (or directly on the feature branch / `spec/<id>` for single-unit or `--serial` runs) using orchestrator-owned text only (never raw `finalMessage` or `SQUASH_MSG`):
   - Strip CR/LF/NUL/ANSI/control chars and neutralize case-insensitive `Author-Model:`, `Work-Unit:`, `Test-Removal:`, and closing-keyword lines (`close[sd]?|fix(e[sd])?|resolve[sd]?` + `#N`) in untrusted unit titles and bodies only.
   - Emit `Work-Unit: <id>` (`N` for single `#N`, unit `id`/slug for plans) and deduplicated `Author-Model: <token>` lines: on delegated runs, exact string dedup; union `requestedModel` and `result.json` `model` when both are non-null and differ; never union with `null`; append `<hostModel>` on any direct host edit after delegate exit (halting `HALTED_GUARD` if `<hostModel>` is unknown). On host-native runs, emit `Author-Model: <hostModel>` when the host model ID is known; omit the trailer when unknown (existing fallback).
   - Verify post-commit trailers with `git log -1`. If target-repo hooks exist (non-`.sample` under `<git-common-dir>/hooks` or `core.hooksPath`), re-run `shared/scripts/security-guard.mjs` `verify --mode write` against the retained snapshot before deleting it in `finally` at unit end. Halt `HALTED_GUARD` if a `commit-msg` hook alters `Author-Model:`.
3. **Parallel verification & two-sided overlap:**
   - On host-native runs, run `shared/scripts/security-guard.mjs` `verify --mode write` against that unit's snapshot (delete the snapshot on every exit; halt/drain/preserve on non-zero exit).
   - For **both** host-native and delegated parallel units, assert a clean committed tree (`git status --porcelain=v1 -z`), non-detached `HEAD`, and `> 0` commits ahead of `unitBaseSha` (0 retries on no-op).
   - Check two-sided logical overlap by intersecting the NUL-delimited file lists from:
     - `git -c core.quotepath=false diff --name-only --no-renames -z spec/<id>...<unitBranch>` (files modified on `<unitBranch>` since merge-base)
     - `git -c core.quotepath=false diff --name-only --no-renames -z <unitBranch>...spec/<id>` (files modified on `spec/<id>` by earlier sibling merges since merge-base)
     Surface any intersecting paths before proceeding to squash/conflict handling.
4. **Squash & bounded conflict retry:**
   - Assert `<specCheckout>` is clean on `spec/<id>` at `specHeadSha`. Neutralize closing keywords and `Test-Removal:` lines, run `git merge --squash <unitBranch>`, and commit with `Work-Unit: <id>` (preserving unioned deduplicated `Author-Model:` trailers, including `<hostModel>` on host-native runs when known).
   - On squash conflict: run `git reset --merge` and remove `<gitDir>/SQUASH_MSG` on `spec/<id>`, run `git merge spec/<id>` inside `<worktreePath>`, and allow 1 bounded retry (routed to the implementer delegate on delegated runs, forbidding `git merge --abort`, `git reset`, and `git commit`).
   - Post-delegate, assert `MERGE_HEAD === specHeadSha`, `git ls-files -u` is empty, and no conflict markers remain in previously conflicted text files. Collect existing unit trailers via `--first-parent` over `unitBaseSha..unitBranch` (unioning conflict-resolver token and `<hostModel>` if host-edited), commit the merge, re-verify `shared/scripts/security-guard.mjs`, and re-attempt `git merge --squash <unitBranch>`.
   - On second failure: run `git merge --abort` inside `<worktreePath>` only if `MERGE_HEAD` exists, delete its snapshot, keep its worktree intact, and halt `HALTED_GUARD`.
5. **Cleanup:** Confirm `spec/<id>` advanced with `Work-Unit: <id>` and a clean tree, then run `git worktree remove <worktreePath>`, `git branch -D <unitBranch>`, and `git worktree prune`.

## Wave Gate

From `<pluginRoot>`, run `node shared/scripts/gate-hook.mjs run [--cmd <gate>] --cwd <specCheckout> --json` once per integrated wave (never inside `os.tmpdir()` worktrees; never pass target-repo `--config`). Exit `4` (missing runner, timeout, invalid cmd, non-repo) or exit `1` (gate failure, including missing imported libraries) halts cleanly (`HALTED_GATE`, 0 retries) leaving `spec/<id>` intact.

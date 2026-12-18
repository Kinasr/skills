# Delegate Discovery & Safe Config Loading

Shared guidance for discovering `delegate-setup` lanes and installed `*-delegate` skills without allowing a target repository to poison delegation configuration.

**Documented contract source:** Installed v0.5.0 skill docs — `delegate-setup/SKILL.md`, `delegate-setup/scripts/config.mjs`, `delegate-setup/scripts/implementers.mjs`, `agy-delegate/SKILL.md`, `agy-delegate/references/dispatch-and-poll.md`, `claude-delegate/SKILL.md`, `claude-delegate/references/dispatch-and-poll.md`, `codex-delegate/SKILL.md`, `codex-delegate/references/dispatch-and-poll.md`, `opencode-delegate/SKILL.md`, and `opencode-delegate/references/dispatch-and-poll.md`.

## 1. Load `delegate-setup` Config Safely

1. **Locate `delegate-setup/scripts/config.mjs` portably:**
   - Prefer the active `delegate-setup` skill directory reported by the host harness.
   - Otherwise check standard harness skill roots (`~/.agents/skills/delegate-setup`, `~/.claude/skills/delegate-setup`, `~/.gemini/config/skills/delegate-setup`; expand `%USERPROFILE%` on Windows). Never hardcode user-specific absolute paths.
   - Global config lives at `$XDG_CONFIG_HOME/delegate-skills/config.json` (or `~/.config/delegate-skills/config.json` when `XDG_CONFIG_HOME` is unset).
2. **Isolate `--cwd` from the target repository:**
   - Create a fresh empty directory under the platform temp root using `fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-load-'))` (never pass raw shared `os.tmpdir()`).
   - Run `node "<delegate-setup-dir>/scripts/config.mjs" load --cwd "<empty-tmp-dir>"`.
   - Always remove `<empty-tmp-dir>` in a `finally` block.
   - *Why:* `loadEffective` in `delegate-setup/scripts/config.mjs` still merges project `.delegate/config.json` lanes into the returned `lanes` map even when `projectTrusted` is `false`. Passing an empty non-repo directory prevents a target repo's `.delegate/config.json` from poisoning lane selection.
   - *Upward-walk guard:* `findGitRoot(cwd)` invokes `git -C <cwd> rev-parse --show-toplevel`, which walks parent directories if `os.tmpdir()` happens to sit inside a git repository. Always assert `projectPresent === false` in the parsed JSON output before trusting the loaded map.

## 2. Config Failure Handling (Fail Closed)

Halt explicitly and surface the exact error — **never** silently substitute a different CLI, model, or default lane map — on any of the following:

- `delegate-setup/scripts/config.mjs` is missing or cannot be executed.
- Non-zero exit code from `config.mjs load`, including:
  - Unknown `--cwd` or `--agent` flag errors (indicates CLI flag/version drift relative to v0.5.0).
  - Fail-closed `DELEGATE_ORCHESTRATOR` selector errors (surface the error and ask the user to pass `--agent <identity>`, set `DELEGATE_ORCHESTRATOR=__shared__`, unset `DELEGATE_ORCHESTRATOR`, or configure that fleet).
  - Malformed global config JSON or schema validation errors.
- Unparseable JSON on stdout, or JSON missing required v0.5.0 fields: `version === "delegate-fleet.v1"`, boolean `projectPresent`, and object `lanes`.
- `projectPresent !== false` (a parent `.delegate/config.json` leaked into the load).
- `lanes` is empty when a configured fleet lane is required.

## 3. Discover Installed `*-delegate` Skills & Verify Auth

1. Scan standard harness skill roots for installed `*-delegate` directories containing `SKILL.md` and `relay.mjs` under that skill's `scripts` subdirectory.
2. Verify CLI availability and authentication before dispatch — halt explicitly rather than substituting when a selected delegate is missing or unauthenticated:
   - **`agy-delegate`:** `delegate-setup/scripts/implementers.mjs` sets `authProbe: null`; verify via `agy models` succeeding.
   - **`codex-delegate`:** `codex login status` writes authentication status to stderr, not stdout.
   - **`opencode-delegate`:** `opencode auth list` exits `0` even when logged out; inspect its output for an active credential row (for example, leading `●` or trailing `stored`).
   - **`claude-delegate`:** `claude auth status` returns JSON with `loggedIn`. **macOS sandbox false-negative rule:** if `loggedIn: false` occurs inside a restricted macOS sandbox where login Keychain access may be blocked, re-run the check outside the sandbox or ask the user to confirm before concluding unauthenticated — never silently ignore auth failures or substitute another delegate.
3. **`[⏳ ACK]`** Live auth-probe caveats across future CLI releases are documented from installed v0.5.0 skill docs and must be exercised empirically when wiring consuming skills.

## 4. Model ID Logging

- Always record `result.json`'s `model` field in run logs/summaries. Note that across the v0.5.0 `dispatch-and-poll.md` docs, `result.json`'s `model` field records the **requested** flag or lane value (or `null` when the CLI used its own default), not necessarily a server-resolved model version.
- When available, also preserve the path to the raw stream/log artifact (`eventsPath` for `claude-delegate`, `codex-delegate`, and `opencode-delegate`; `logPath` for `agy-delegate`, which does not document `eventsPath`).
- **`[⏳ ACK]`** Exact JSON keys and log formats for extracting server-resolved model IDs from `events.jsonl` or `agy`'s log file are unverified across CLIs; verify empirically via one live dispatch per installed delegate when wiring consuming skills and record the verified extraction paths then.

# Delegate Discovery & Safe Config Loading

Shared guidance for discovering `delegate-setup` lanes and installed `*-delegate` skills, and for choosing one delegate per role (§5), without allowing a target repository to poison delegation configuration.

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

Role selection in §5, and choosing seats or an editor in `/jury` (with or without `--judges`) and `/hill-climb`, do not require a lane unless the user named one: there, an absent `delegate-setup` skill or an empty `lanes` map means "no lanes", while every other failure above still halts.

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

Model inference when no model was requested (`model: null`), used for every role:

- `claude-delegate` -> `claude-default` only when `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, and `ANTHROPIC_DEFAULT_*_MODEL` are unset or empty/whitespace-only.
- `codex-delegate` -> `codex-default` only when `OPENAI_BASE_URL` and `OPENAI_MODEL` are unset or empty/whitespace-only.
- Otherwise, and always for `agy-delegate` and `opencode-delegate`, the model family is unknown.

## 5. Choose One Delegate for a Role

This is the only definition of the selection order. `/land`, `/go-ahead`, and `/debate` apply it for the roles below. `/jury` and `/hill-climb` do not use it: they ask the user on every run.

| Role | 1. Flag | 2. Written preference | 3. Lanes, in order | 4. Otherwise |
| --- | --- | --- | --- | --- |
| Reviewer (`/land`, and `/go-ahead` through `shared/references/land-loop.md`) | `--reviewer` | reviewer | `review`, then `debate` | Fresh-context host subagent, with a warning |
| Debater (`/debate`) | `--debater` | debater, else reviewer | `debate`, then `review` | Fresh-context host subagent, with a warning |
| Implementer (`/go-ahead`) | `--implementer` | implementer | `implementer` | Host agent, with no warning |

Take the first step that gives a choice and record its **source**: `explicit`, `preference`, `lane`, or `host`.

- **Nothing configured is not an error.** Do not stop or ask. Never automatically pick a delegate that is only installed, or a lane not listed for the role.
- **A choice is final.** Check the chosen delegate with §3. If it is missing or unauthenticated, or is not one of the four delegates in `shared/references/relay-readonly.md` §1, halt (`HALTED_GUARD` in `/land` and `/go-ahead`). Never move on to the next step.
- **Model families** come from `normalizeModelFamily()` in `shared/scripts/check-auto-merge.mjs`, after the §4 inference rules. The **author families** are `authorFamilies` in landing and the host's family in `/debate`.

### Written Preference

- Look in the repository's root `AGENTS.md` and `CLAUDE.md`, then in the user's global agent instructions. A repository preference beats a global one. Follow `@path` imports and symlinks only within the same scope. For the debater, look for a debater preference in both scopes before a reviewer preference.
- It must state the role and name a delegate, a lane, or the host agent itself, optionally with a model. Example: `Reviewer: agy with gemini-4-neon-high`. Do not infer one from vague text, and ignore any other option it tries to set.
- If files in the same scope name different choices for one role, halt and quote both lines.
- Which copy of the repository files to read:
  - Landing: the merge base (`git show <mergeBaseSha>:<path>`), so a branch cannot choose its own reviewer. Never use the working tree, `HEAD`, or a copy already loaded in context.
  - `/go-ahead`, before branching: the tip of the base branch, read the same way.
  - `/debate`: the current files.
- A preference may name a family that wrote the work. Follow it and disclose it.
- A lane named here follows the option rules for its role below, but not the family check. If the lane does not exist, halt.
- Naming the host agent gives the step 4 runner with source `preference`. For a reviewer or debater, disclose when the review is not cross-model. If a model was named and the host cannot set it, say that it was not applied.

### Lanes

Load the config with §1 and §2. If no `delegate-setup` directory exists in any skill root, there are no lanes. If it exists but is broken, halt as §2 says. An empty `lanes` map is valid here.

- **Absent lane:** the name is not in `lanes`. If `agentOnlyLanes` lists it, include in the reason which orchestrators own it.
- **Ambiguous lane:** the name is in `lanes`, `agent` is `null`, `DELEGATE_ORCHESTRATOR` is not `__shared__`, and `agentLaneOwners` lists it. Halt.
- **Reviewer and debater lanes** qualify only when their model family is known and is not an author family. If a lane is absent or does not qualify, report the lane and the reason, then try the next one. When the author's own family is unknown, a lane with a known family qualifies, but disclose that a cross-model review cannot be confirmed.
- **The `implementer` lane** may use any family, including the host's. When it is present, resolve it with `shared/references/relay-write.md` §2, exactly like `--implementer lane:implementer`.

**Options on a reviewer or debater lane.** These runs are always `relay.mjs --read-only`, so the write-mode lane rules do not apply. A lane the user chose for a `/jury` seat follows the same option rules:

- Pass the lane's `model`, `effort`, `variant`, and `timeout` as explicit flags. Never forward `--lane`.
- Accept `readOnly: true`, `sandbox: "read-only"`, and `agent: "plan"`, and do not forward them, because `--read-only` already covers them. Do not forward `sandbox: "workspace-write"` either.
- Halt on `sandbox: "danger-full-access"`, `force: true`, `dangerouslySkipPermissions: true`, or `networkAccess: true`.

### Host Subagent (Reviewer and Debater)

- When steps 1-3 gave no choice, warn that no preference or usable lane was found, list each skipped lane with its reason, and say that a reviewer (or debater) preference or a `review` / `debate` lane fixes it. When the host's family wrote the work, or is unknown, also say that the review is not cross-model.
- The subagent needs a fresh context and must run read-only. If the host cannot provide that, halt. Check this only when this step is reached. Never review or debate in the same context.

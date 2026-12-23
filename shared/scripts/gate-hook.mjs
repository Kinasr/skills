import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT_CODES,
  GuardError,
  HEX_OID_REGEX,
  ZERO_OID_REGEX,
  buildJsonEnvelope,
  emitErrorResult,
  emitResult,
  isMainModule,
  isVersionedCachePath,
  loadConfig,
  parseArgs,
  resolveRepoContext,
  runGit,
  sanitizeLogLines,
  sanitizeSingleLine,
  stripTrailingLineEnd,
  truncateLogTail,
} from './test-guards-lib.mjs';

const CHECK_NAME = 'gate-hook';
const DEFAULT_GATE_CMD = 'npm run gate';
const PLACEHOLDER_NPM_TEST_REGEX = /error:\s*no test specified/i;
const PYTHON_MARKER_FILES = Object.freeze([
  'pyproject.toml',
  'pytest.ini',
  'setup.cfg',
  'setup.py',
]);
const SHIM_SENTINEL = '# kinasr-gate-hook-shim';
const STAMP_FILENAME = 'kinasr-gate-stamp.json';
const MAX_STDIN_BYTES = 1024 * 1024;
const MAX_OUTPUT_TAIL_BYTES = 256 * 1024;
const CLOSE_GRACE_AFTER_TIMEOUT_MS = 1000;
const WIN_CMD_NOT_FOUND_REGEX = /is not recognized as an internal or external command/i;
const PRE_PUSH_SHIM_URL = new URL('../templates/pre-push-gate.sh', import.meta.url);

const USAGE = `Usage:
  node shared/scripts/gate-hook.mjs run [--cmd <cmd>] [--config <path>] [--cwd <dir>] [--timeout-ms <ms>] [--json] [--help|-h]
  node shared/scripts/gate-hook.mjs claude-stop [--cmd <cmd>] [--config <path>] [--cwd <dir>] [--timeout-ms <ms>] [--no-cache] [--help|-h]
  node shared/scripts/gate-hook.mjs pre-push [<remote-name> [<remote-url>]] [--cmd <cmd>] [--config <path>] [--cwd <dir>] [--timeout-ms <ms>] [--help|-h]
  node shared/scripts/gate-hook.mjs install-hook [--cmd <cmd>] [--print] [--force] [--cwd <dir>] [--help|-h]

Subcommands:
  run           Run the configured gate command directly (exit 0/1/4)
  claude-stop   Claude Code Stop hook handler with stop_hook_active guard and clean-tree pass stamp
  pre-push      Git pre-push hook handler (skips empty/delete-only pushes)
  install-hook  Install the cooperative pre-push shim from shared/templates/pre-push-gate.sh

Options:
  --cmd <cmd>        Gate command override (must be non-empty)
  --config <path>    Optional JSON config file path (reads gateCmd)
  --cwd <dir>        Working directory (default: process.cwd())
  --timeout-ms <ms>  Optional gate timeout in milliseconds (positive integer)
  --json             Emit schema: 1 JSON output to stdout (run only)
  --no-cache         Disable pass-stamp caching (claude-stop only)
  --print            Print the pre-push shim to stdout (install-hook only)
  --force            Replace existing/symlinked/non-local hooksPath hook (install-hook only)
  --help, -h         Show this help text
`;

export function loadPrePushShim() {
  let raw;
  try {
    raw = fs.readFileSync(PRE_PUSH_SHIM_URL, 'utf8');
  } catch (err) {
    throw new GuardError(
      'TEMPLATE_MISSING',
      `Failed to read pre-push shim template at ${fileURLToPath(PRE_PUSH_SHIM_URL)}: ${err.message}`,
    );
  }
  return raw.replace(/\r\n/g, '\n');
}

function validateCmdFlag(cmd) {
  if (cmd !== undefined && cmd.trim().length === 0) {
    throw new GuardError('INVALID_GATE_CMD', 'Flag --cmd must be a non-empty string.');
  }
}

function assertExistingDirectory(rawCwd) {
  const absCwd = path.resolve(rawCwd);
  let stat;
  try {
    stat = fs.statSync(absCwd);
  } catch {
    throw new GuardError('INVALID_CWD', `Directory does not exist: ${absCwd}`);
  }
  if (!stat.isDirectory()) {
    throw new GuardError('INVALID_CWD', `Path is not a directory: ${absCwd}`);
  }
  return absCwd;
}

function tryResolveRepoContext(absCwd) {
  try {
    return resolveRepoContext(absCwd);
  } catch (err) {
    if (err instanceof GuardError && err.code === 'NOT_A_GIT_REPO') {
      return null;
    }
    throw err;
  }
}

function readLocalGateCmd(repoRoot) {
  const res = runGit(['config', '--local', '--get', 'kinasr.gateCmd'], {
    cwd: repoRoot,
    allowedExitCodes: [0, 1],
  });
  if (res.status !== 0) return null;
  const val = stripTrailingLineEnd(res.stdout);
  return val.trim().length > 0 ? val : null;
}

function isRegularFileSafe(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function detectDefaultGateCommand(dir) {
  if (!dir) return DEFAULT_GATE_CMD;

  const pkgPath = path.join(dir, 'package.json');
  if (isRegularFileSafe(pkgPath)) {
    let pkg = null;
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch {
      pkg = null;
    }
    if (isPlainObject(pkg) && isPlainObject(pkg.scripts)) {
      if (typeof pkg.scripts.gate === 'string' && pkg.scripts.gate.trim().length > 0) {
        return 'npm run gate';
      }
      if (
        typeof pkg.scripts.test === 'string' &&
        pkg.scripts.test.trim().length > 0 &&
        !PLACEHOLDER_NPM_TEST_REGEX.test(pkg.scripts.test)
      ) {
        return 'npm test';
      }
    }
  }

  if (isRegularFileSafe(path.join(dir, 'Cargo.toml'))) {
    return 'cargo test';
  }
  if (isRegularFileSafe(path.join(dir, 'go.mod'))) {
    return 'go test ./...';
  }
  if (PYTHON_MARKER_FILES.some((name) => isRegularFileSafe(path.join(dir, name)))) {
    return 'pytest';
  }
  return DEFAULT_GATE_CMD;
}

export function resolveGateCommand({
  cliCmd = undefined,
  env = process.env,
  repoRoot = null,
  cwd = null,
  config = null,
} = {}) {
  if (cliCmd !== undefined) {
    validateCmdFlag(cliCmd);
    return cliCmd;
  }
  if (typeof env.KINASR_GATE_CMD === 'string' && env.KINASR_GATE_CMD.trim().length > 0) {
    return env.KINASR_GATE_CMD;
  }
  if (repoRoot !== null) {
    const configured = readLocalGateCmd(repoRoot);
    if (configured !== null) return configured;
  }
  if (config && typeof config.gateCmd === 'string' && config.gateCmd.trim().length > 0) {
    return config.gateCmd;
  }
  return detectDefaultGateCommand(cwd ?? repoRoot);
}

function getHeadShaOrNull(repoRoot) {
  const res = runGit(['rev-parse', '--verify', 'HEAD'], {
    cwd: repoRoot,
    allowedExitCodes: [0, 128],
  });
  if (res.status !== 0) return null;
  const sha = stripTrailingLineEnd(res.stdout).trim();
  return HEX_OID_REGEX.test(sha) ? sha : null;
}

function isWorkingTreeClean(repoRoot) {
  const res = runGit(['status', '--porcelain=v1', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return res.stdout.length === 0;
}

function appendTailChunks(state, chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (buf.length === 0) return;

  const text = buf.toString('utf8');
  const combined = state.carry + text;
  if (!state.sawWinCmdNotFound && WIN_CMD_NOT_FOUND_REGEX.test(combined)) {
    state.sawWinCmdNotFound = true;
  }
  state.carry = combined.slice(-128);

  state.chunks.push(buf);
  state.totalBytes += buf.length;
  while (state.totalBytes > MAX_OUTPUT_TAIL_BYTES && state.chunks.length > 0) {
    const excess = state.totalBytes - MAX_OUTPUT_TAIL_BYTES;
    const first = state.chunks[0];
    if (first.length <= excess) {
      state.chunks.shift();
      state.totalBytes -= first.length;
    } else {
      state.chunks[0] = first.subarray(excess);
      state.totalBytes -= excess;
    }
  }
}

function buildOutputFromTail(state) {
  if (state.chunks.length === 0) return '';
  const merged = Buffer.concat(state.chunks, state.totalBytes);
  let start = 0;
  if (merged.length >= MAX_OUTPUT_TAIL_BYTES) {
    while (start < merged.length && (merged[start] & 0xc0) === 0x80) {
      start += 1;
    }
  }
  return merged.subarray(start).toString('utf8');
}

function parseTimeoutMs(raw) {
  if (raw === undefined) return null;
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw.trim())) {
    throw new GuardError('INVALID_TIMEOUT', `Flag --timeout-ms must be a positive integer: ${raw}`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new GuardError('INVALID_TIMEOUT', `Flag --timeout-ms is out of range: ${raw}`);
  }
  return value;
}

function killProcessTreeSync(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited child.
      }
    }
    return;
  }

  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore already-exited child.
    }
  }
}

function runGateCommand(gateCmd, { cwd, env = process.env, timeoutMs = null }) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const outputState = {
      chunks: [],
      totalBytes: 0,
      carry: '',
      sawWinCmdNotFound: false,
    };

    let settled = false;
    let timedOut = false;
    let abortedSignal = null;
    let exitCode = null;
    let exitSignal = null;
    let timeoutTimer = null;
    let graceTimer = null;
    let child;

    try {
      child = spawn(gateCmd, [], {
        cwd,
        env,
        shell: true,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const code = err?.code === 'ENOENT' || err?.code === 'EINVAL'
        ? 'RUNNER_NOT_FOUND'
        : 'RUNNER_EXEC_ERROR';
      reject(new GuardError(code, `Failed to start gate command "${gateCmd}": ${err.message}`));
      return;
    }

    const cleanupTimersAndSignals = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    };

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      cleanupTimersAndSignals();
      reject(err);
    };

    const finishOutcome = (finalCode, finalSignal) => {
      if (settled) return;
      settled = true;
      cleanupTimersAndSignals();
      const durationMs = Math.max(0, Date.now() - startedAt);
      const output = buildOutputFromTail(outputState);

      if (timedOut) {
        reject(
          new GuardError(
            'GATE_TIMEOUT',
            `Gate command "${gateCmd}" timed out after ${timeoutMs}ms.`,
          ),
        );
        return;
      }
      if (abortedSignal) {
        reject(
          new GuardError(
            'RUNNER_EXEC_ERROR',
            `Gate command "${gateCmd}" aborted by ${abortedSignal}.`,
          ),
        );
        return;
      }
      if (finalSignal) {
        reject(
          new GuardError(
            'RUNNER_EXEC_ERROR',
            `Gate command "${gateCmd}" terminated by signal ${finalSignal}.`,
          ),
        );
        return;
      }
      if (finalCode === 126 || finalCode === 127 || finalCode === 9009) {
        reject(
          new GuardError(
            'RUNNER_NOT_FOUND',
            `Gate runner unavailable (exit ${finalCode}): ${gateCmd}`,
          ),
        );
        return;
      }
      if (outputState.sawWinCmdNotFound || WIN_CMD_NOT_FOUND_REGEX.test(output)) {
        reject(
          new GuardError(
            'RUNNER_NOT_FOUND',
            `Gate runner not recognized: ${gateCmd}`,
          ),
        );
        return;
      }
      if (finalCode === null || finalCode === undefined) {
        reject(
          new GuardError(
            'RUNNER_EXEC_ERROR',
            `Gate command "${gateCmd}" exited without a status code.`,
          ),
        );
        return;
      }

      resolve({
        exitCode: finalCode,
        durationMs,
        logTail: truncateLogTail(output),
      });
    };

    const onSignal = (sig) => {
      abortedSignal = sig;
      killProcessTreeSync(child);
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // Ignore stream destroy errors.
      }
      finishOutcome(exitCode, exitSignal);
    };

    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    if (timeoutMs !== null) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killProcessTreeSync(child);
        if (!graceTimer) {
          graceTimer = setTimeout(() => {
            try {
              child.stdout?.destroy();
              child.stderr?.destroy();
            } catch {
              // Ignore stream destroy errors.
            }
            finishOutcome(exitCode, exitSignal);
          }, CLOSE_GRACE_AFTER_TIMEOUT_MS);
        }
      }, timeoutMs);
    }

    child.stdout?.on('data', (chunk) => appendTailChunks(outputState, chunk));
    child.stderr?.on('data', (chunk) => appendTailChunks(outputState, chunk));

    child.on('error', (err) => {
      const code = err?.code === 'ENOENT' || err?.code === 'EINVAL'
        ? 'RUNNER_NOT_FOUND'
        : 'RUNNER_EXEC_ERROR';
      finishError(
        new GuardError(code, `Failed to execute gate command "${gateCmd}": ${err.message}`),
      );
    });

    child.on('exit', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      if (!timedOut && timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (!graceTimer) {
        graceTimer = setTimeout(() => {
          killProcessTreeSync(child);
          try {
            child.stdout?.destroy();
            child.stderr?.destroy();
          } catch {
            // Ignore stream destroy errors.
          }
          finishOutcome(exitCode, exitSignal);
        }, CLOSE_GRACE_AFTER_TIMEOUT_MS);
      }
    });

    child.on('close', (code, signal) => {
      if (!settled) {
        killProcessTreeSync(child);
      }
      finishOutcome(code ?? exitCode, signal ?? exitSignal);
    });
  });
}

function readStdinCapped(stream = process.stdin, maxBytes = MAX_STDIN_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (typeof stream.pause === 'function') stream.pause();
      if (typeof stream.destroy === 'function') stream.destroy();
      reject(err);
    };

    stream.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        fail(
          new GuardError(
            'STDIN_TOO_LARGE',
            `Standard input exceeded ${maxBytes} bytes.`,
          ),
        );
        return;
      }
      chunks.push(buf);
    });

    stream.on('error', (err) => {
      fail(new GuardError('STDIN_ERROR', `Failed to read standard input: ${err.message}`));
    });

    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes).toString('utf8'));
    });
  });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function inspectStampPath(stampPath) {
  let stat;
  try {
    stat = fs.lstatSync(stampPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false };
    throw new GuardError('INVALID_STAMP', `Failed to inspect gate stamp "${stampPath}": ${err.message}`);
  }
  if (stat.isSymbolicLink()) {
    throw new GuardError('INVALID_STAMP', `Refusing symlinked gate stamp at ${stampPath}.`);
  }
  if (!stat.isFile()) {
    throw new GuardError('INVALID_STAMP', `Gate stamp path is not a regular file: ${stampPath}`);
  }
  return { exists: true };
}

function readStampIfMatching(stampPath, { headSha, gateCmd, nodeVersion }) {
  try {
    const raw = fs.readFileSync(stampPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return false;
    return (
      parsed.schema === 1 &&
      parsed.head === headSha &&
      parsed.gateCmd === gateCmd &&
      parsed.nodeVersion === nodeVersion
    );
  } catch {
    return false;
  }
}

function writeStampAtomic(stampPath, data) {
  const dir = path.dirname(stampPath);
  const tmpPath = path.join(
    dir,
    `.${STAMP_FILENAME}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, stampPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors for temp file.
    }
    throw new GuardError('STAMP_WRITE_ERROR', `Failed to write gate stamp "${stampPath}": ${err.message}`);
  }
}

function deleteStampIfExists(stampPath) {
  const state = inspectStampPath(stampPath);
  if (!state.exists) return;
  try {
    fs.unlinkSync(stampPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw new GuardError('STAMP_DELETE_ERROR', `Failed to remove gate stamp "${stampPath}": ${err.message}`);
    }
  }
}

export function parsePrePushStdin(rawStdin) {
  const normalized = String(rawStdin).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.length === 0) return [];

  const lines = normalized.split('\n');
  const updates = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length === 0) continue;
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 4) {
      throw new GuardError(
        'INVALID_STDIN',
        `Malformed pre-push line ${i + 1}: expected 4 whitespace-separated fields.`,
      );
    }
    const [localRef, localOid, remoteRef, remoteOid] = fields;
    if (!localRef || !remoteRef || !HEX_OID_REGEX.test(localOid) || !HEX_OID_REGEX.test(remoteOid)) {
      throw new GuardError(
        'INVALID_STDIN',
        `Malformed pre-push line ${i + 1}: expected 40- or 64-hex commit OIDs.`,
      );
    }
    updates.push({ localRef, localOid, remoteRef, remoteOid });
  }
  return updates;
}

async function handleRun(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const { flags } = parseArgs(argv, {
    booleanFlags: ['json', 'help'],
    valueFlags: ['cmd', 'config', 'cwd', 'timeout-ms'],
    aliases: { '-h': '--help' },
    allowPositionals: false,
  });

  if (flags.help) {
    stdout.write(USAGE);
    return EXIT_CODES.OK;
  }

  validateCmdFlag(flags.cmd);
  const timeoutMs = parseTimeoutMs(flags['timeout-ms']);
  const absCwd = assertExistingDirectory(flags.cwd ?? process.cwd());
  const config = flags.config !== undefined ? loadConfig(flags.config, process.cwd()) : null;

  let repoCtx = null;
  if (flags.cmd !== undefined) {
    repoCtx = tryResolveRepoContext(absCwd);
  } else {
    repoCtx = resolveRepoContext(absCwd);
  }

  const execCwd = repoCtx ? repoCtx.repoRoot : absCwd;
  const gateCmd = resolveGateCommand({
    cliCmd: flags.cmd,
    env,
    repoRoot: repoCtx ? repoCtx.repoRoot : null,
    cwd: execCwd,
    config,
  });

  const result = await runGateCommand(gateCmd, { cwd: execCwd, env, timeoutMs });
  const passed = result.exitCode === 0;
  const summary = passed
    ? `Gate passed: ${gateCmd} (${result.durationMs}ms)`
    : `Gate failed (exit ${result.exitCode}): ${gateCmd} (${result.durationMs}ms)`;
  const findings = passed
    ? []
    : [
        {
          code: 'GATE_FAILED',
          path: null,
          message: `Gate command "${gateCmd}" exited with code ${result.exitCode}.`,
        },
      ];

  const payload = buildJsonEnvelope({
    check: CHECK_NAME,
    status: passed ? 'PASS' : 'FAIL',
    summary,
    base: null,
    head: null,
    findings,
    extra: {
      command: gateCmd,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      logTail: result.logTail,
    },
  });

  const safeSummary = sanitizeSingleLine(summary);
  const humanText = !passed && result.logTail
    ? `${safeSummary}\n${sanitizeLogLines(result.logTail)}\n`
    : `${safeSummary}\n`;
  emitResult(payload, { json: flags.json, humanText, stdout, stderr });
  return passed ? EXIT_CODES.OK : EXIT_CODES.FAIL;
}

async function handleClaudeStop(
  argv,
  { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env } = {},
) {
  const { flags } = parseArgs(argv, {
    booleanFlags: ['no-cache', 'help'],
    valueFlags: ['cmd', 'config', 'cwd', 'timeout-ms'],
    aliases: { '-h': '--help' },
    allowPositionals: false,
  });

  if (flags.help) {
    stdout.write(USAGE);
    return EXIT_CODES.OK;
  }

  validateCmdFlag(flags.cmd);
  const timeoutMs = parseTimeoutMs(flags['timeout-ms']);
  const absCwd = assertExistingDirectory(flags.cwd ?? process.cwd());
  const config = flags.config !== undefined ? loadConfig(flags.config, process.cwd()) : null;

  const rawStdin = await readStdinCapped(stdin);
  let payload = {};
  if (rawStdin.trim().length > 0) {
    let parsed;
    try {
      parsed = JSON.parse(rawStdin);
    } catch (err) {
      throw new GuardError('INVALID_STDIN', `Invalid JSON on stdin: ${err.message}`);
    }
    if (!isPlainObject(parsed)) {
      throw new GuardError('INVALID_STDIN', 'Expected a JSON object on stdin.');
    }
    payload = parsed;
  }

  if (payload.stop_hook_active === true) {
    return EXIT_CODES.OK;
  }

  const repoCtx = tryResolveRepoContext(absCwd);
  const execCwd = repoCtx ? repoCtx.repoRoot : absCwd;
  const gateCmd = resolveGateCommand({
    cliCmd: flags.cmd,
    env,
    repoRoot: repoCtx ? repoCtx.repoRoot : null,
    cwd: execCwd,
    config,
  });

  const headSha = repoCtx ? getHeadShaOrNull(repoCtx.repoRoot) : null;
  const stampEligible = !flags['no-cache'] && repoCtx !== null && headSha !== null;
  const stampPath = stampEligible ? path.join(repoCtx.gitDir, STAMP_FILENAME) : null;
  let cleanBefore = false;

  if (stampEligible) {
    const stampState = inspectStampPath(stampPath);
    cleanBefore = isWorkingTreeClean(repoCtx.repoRoot);
    if (
      stampState.exists &&
      cleanBefore &&
      readStampIfMatching(stampPath, { headSha, gateCmd, nodeVersion: process.version })
    ) {
      return EXIT_CODES.OK;
    }
  }

  const result = await runGateCommand(gateCmd, { cwd: execCwd, env, timeoutMs });

  if (result.exitCode === 0) {
    if (stampEligible) {
      const cleanAfter = isWorkingTreeClean(repoCtx.repoRoot);
      const headAfter = getHeadShaOrNull(repoCtx.repoRoot);
      inspectStampPath(stampPath);
      if (cleanBefore && cleanAfter && headAfter === headSha) {
        writeStampAtomic(stampPath, {
          schema: 1,
          head: headSha,
          gateCmd,
          nodeVersion: process.version,
          passedAt: new Date().toISOString(),
        });
      } else {
        deleteStampIfExists(stampPath);
      }
    }
    return EXIT_CODES.OK;
  }

  if (stampEligible) {
    deleteStampIfExists(stampPath);
  }

  const header = `Gate command "${gateCmd}" failed with exit code ${result.exitCode} (${result.durationMs}ms).`;
  const reason = result.logTail ? `${header}\n${result.logTail}` : header;
  stdout.write(`${JSON.stringify({ decision: 'block', reason })}\n`);
  return EXIT_CODES.OK;
}

async function handlePrePush(
  argv,
  { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env } = {},
) {
  const { flags } = parseArgs(argv, {
    booleanFlags: ['help'],
    valueFlags: ['cmd', 'config', 'cwd', 'timeout-ms'],
    aliases: { '-h': '--help' },
    allowPositionals: { min: 0, max: 2 },
  });

  if (flags.help) {
    stdout.write(USAGE);
    return EXIT_CODES.OK;
  }

  validateCmdFlag(flags.cmd);
  const timeoutMs = parseTimeoutMs(flags['timeout-ms']);
  const absCwd = assertExistingDirectory(flags.cwd ?? process.cwd());
  const repoCtx = resolveRepoContext(absCwd);
  const config = flags.config !== undefined ? loadConfig(flags.config, process.cwd()) : null;

  const rawStdin = await readStdinCapped(stdin);
  const updates = parsePrePushStdin(rawStdin);
  if (updates.length === 0 || updates.every((u) => ZERO_OID_REGEX.test(u.localOid))) {
    return EXIT_CODES.OK;
  }

  const gateCmd = resolveGateCommand({
    cliCmd: flags.cmd,
    env,
    repoRoot: repoCtx.repoRoot,
    cwd: repoCtx.repoRoot,
    config,
  });

  if (!isWorkingTreeClean(repoCtx.repoRoot)) {
    stderr.write(
      'gate-hook: warning: working tree has uncommitted changes; gate command runs against the working tree, not committed refs.\n',
    );
  }

  const result = await runGateCommand(gateCmd, { cwd: repoCtx.repoRoot, env, timeoutMs });
  if (result.exitCode === 0) {
    return EXIT_CODES.OK;
  }

  const header = sanitizeSingleLine(
    `gate-hook: gate failed (exit ${result.exitCode}): ${gateCmd} (${result.durationMs}ms)`,
  );
  stderr.write(result.logTail ? `${header}\n${sanitizeLogLines(result.logTail)}\n` : `${header}\n`);
  return EXIT_CODES.FAIL;
}

export function runInstallHook({
  cwd = process.cwd(),
  cmd = undefined,
  force = false,
  print = false,
  scriptPath = fileURLToPath(import.meta.url),
  stderrWrite = (msg) => process.stderr.write(msg),
} = {}) {
  validateCmdFlag(cmd);
  const shim = loadPrePushShim();

  if (print) {
    return { printed: true, shim };
  }

  const absCwd = assertExistingDirectory(cwd);
  const repoCtx = resolveRepoContext(absCwd);
  const cfg = repoCtx.configuredHooksPath;

  if (cfg !== null && cfg.path === '') {
    throw new GuardError(
      'CLI_USAGE',
      'core.hooksPath is explicitly set to empty string ""; unset it or set a valid directory before installing pre-push.',
    );
  }
  if (cfg !== null && cfg.scope !== 'local' && cfg.scope !== 'worktree') {
    if (!force) {
      throw new GuardError(
        'CLI_USAGE',
        `core.hooksPath is configured in "${cfg.scope}" scope (${cfg.path}); installing there would break git push in other repositories without kinasr.gateHookPath. Set core.hooksPath locally or pass --force.`,
      );
    }
    stderrWrite(
      `Warning: installing pre-push hook into "${sanitizeSingleLine(cfg.scope)}" scope core.hooksPath (${sanitizeSingleLine(cfg.path)}) because --force was specified.\n`,
    );
  }

  const hooksDir = cfg
    ? path.resolve(repoCtx.repoRoot, cfg.path)
    : path.join(repoCtx.gitCommonDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });

  const hookFile = path.join(hooksDir, 'pre-push');
  let existingStat = null;
  try {
    existingStat = fs.lstatSync(hookFile);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      if (!force) {
        throw new GuardError(
          'HOOK_EXISTS',
          `Refusing to overwrite symlinked pre-push hook at ${hookFile}; pass --force to replace it.`,
        );
      }
      fs.unlinkSync(hookFile);
    } else if (existingStat.isFile()) {
      const existingContent = fs.readFileSync(hookFile, 'utf8');
      if (!existingContent.includes(SHIM_SENTINEL) && !force) {
        throw new GuardError(
          'HOOK_EXISTS',
          `Refusing to overwrite unrecognized pre-push hook at ${hookFile}; pass --force to replace it.`,
        );
      }
    } else {
      throw new GuardError(
        'HOOK_EXISTS',
        `Existing pre-push path is not a regular file: ${hookFile}`,
      );
    }
  }

  fs.writeFileSync(hookFile, shim, { encoding: 'utf8' });
  if (process.platform !== 'win32') {
    fs.chmodSync(hookFile, 0o755);
  }

  const resolvedSelf = fs.realpathSync(path.resolve(scriptPath));
  runGit(['config', '--local', '--', 'kinasr.gateHookPath', resolvedSelf], { cwd: repoCtx.repoRoot });
  if (cmd !== undefined) {
    runGit(['config', '--local', '--', 'kinasr.gateCmd', cmd], { cwd: repoCtx.repoRoot });
  }

  if (isVersionedCachePath(resolvedSelf)) {
    stderrWrite(
      `Warning: kinasr.gateHookPath points inside a versioned plugin cache (${sanitizeSingleLine(resolvedSelf)}). Pruning that cache breaks git push until install-hook is re-run.\n`,
    );
  }

  return { printed: false, hookPath: hookFile, gateHookPath: resolvedSelf };
}

function handleInstallHook(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const { flags } = parseArgs(argv, {
    booleanFlags: ['print', 'force', 'help'],
    valueFlags: ['cmd', 'cwd'],
    aliases: { '-h': '--help' },
    allowPositionals: false,
  });

  if (flags.help) {
    stdout.write(USAGE);
    return EXIT_CODES.OK;
  }

  const res = runInstallHook({
    cwd: flags.cwd ?? process.cwd(),
    cmd: flags.cmd,
    force: flags.force,
    print: flags.print,
    stderrWrite: (msg) => stderr.write(msg),
  });

  if (res.printed) {
    stdout.write(res.shim);
  } else {
    stdout.write(`Installed pre-push gate hook at ${sanitizeSingleLine(res.hookPath)}\n`);
  }
  return EXIT_CODES.OK;
}

export async function main(
  argv = process.argv.slice(2),
  io = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env },
) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    stdout.write(USAGE);
    return EXIT_CODES.OK;
  }

  const subcommand = argv[0];
  const rest = argv.slice(1);
  const jsonHint = subcommand === 'run' && rest.includes('--json');

  try {
    if (subcommand.startsWith('-')) {
      throw new GuardError('INVALID_ARGS', `Missing subcommand (got "${subcommand}").`);
    }
    switch (subcommand) {
      case 'run':
        return await handleRun(rest, io);
      case 'claude-stop':
        return await handleClaudeStop(rest, io);
      case 'pre-push':
        return await handlePrePush(rest, io);
      case 'install-hook':
        return handleInstallHook(rest, io);
      default:
        throw new GuardError('INVALID_ARGS', `Unknown subcommand "${subcommand}".`);
    }
  } catch (err) {
    return emitErrorResult(CHECK_NAME, err, { json: jsonHint, stdout, stderr });
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
}

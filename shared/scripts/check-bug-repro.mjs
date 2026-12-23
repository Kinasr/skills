import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EXIT_CODES,
  GuardError,
  MAX_TEXT_BLOB_BYTES,
  buildJsonEnvelope,
  classifyFile,
  cmpStr,
  detectLanguage,
  emitErrorResult,
  emitResult,
  getFileBufferAtRef,
  getFileModesAtRef,
  isMainModule,
  listChangedFiles,
  loadConfig,
  normalizeRepoPath,
  parseArgs,
  resolveBaseHead,
  resolveRepoContext,
  runGit,
  sanitizeLogLines,
  sanitizeSingleLine,
  stripCommentsAndStrings,
  stripTrailingLineEnd,
  truncateLogTail,
} from './test-guards-lib.mjs';

const CHECK_NAME = 'check-bug-repro';
const DEFAULT_REPRO_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_TAIL_BYTES = 256 * 1024;
const CLOSE_GRACE_AFTER_TIMEOUT_MS = 1000;

const JS_DIRECT_TEST_EXT_REGEX = /\.(?:mjs|cjs|js)$/i;
const NODE_TEST_CALL_PREFIX_REGEX = /\b(?:import|require)\s*\(/g;
const PLACEHOLDER_NPM_TEST_REGEX =
  /^\s*echo\s+["']?Error:\s*no test specified["']?(?:\s*&&\s*exit\s+1)?\s*$/i;
const WIN_CMD_NOT_FOUND_REGEX = /is not recognized as an internal or external command/i;
const GLOB_CHAR_REGEX = /[*?[\]]/;

const NON_CODE_ALLOWLIST_PATTERNS = Object.freeze([
  /\.(?:md|markdown|mdx|txt|rst|adoc)$/i,
  /\.(?:css|scss|sass|less|styl)$/i,
  /\.(?:svg|png|jpe?g|gif|webp|avif|ico|bmp|pdf|woff2?|ttf|otf|eot)$/i,
  /\.(?:ya?ml|toml|json|lock|snap)$/i,
  /(?:^|\/)(?:go\.sum|\.gitignore|\.gitattributes|\.editorconfig|LICENSE(?:\.[A-Za-z0-9_-]+)?)$/i,
]);

function isNonCodePath(repoPath) {
  const normalized = String(repoPath).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (normalized.length === 0) return false;
  return NON_CODE_ALLOWLIST_PATTERNS.some((re) => re.test(normalized));
}

const USAGE = `Usage: node shared/scripts/check-bug-repro.mjs --base <ref> [options]

Verifies repro-first discipline for bug fixes by running tests on HEAD (must pass)
and on base with only the PR's test files (plus --extra-path files) overlaid in an
isolated temporary worktree (must fail).

Options:
  --base <ref>          Base git ref to compare against (required unless skipped)
  --head <ref>          Head git ref to compare (default: HEAD)
  --exact-base          Compare directly against --base instead of merge-base
  --cwd <dir>           Working directory inside repository (default: cwd)
  --ticket-type <type>  Ticket type; non-empty value != "bug" skips with exit 0
  --force               Require test changes even when only non-code files changed
  --test-cmd <cmd>      Custom test command (reads TEST_FILES / TEST_FILES_JSON env)
  --extra-path <path>   Extra tracked regular file to overlay on base (repeatable)
  --timeout-ms <ms>     Per-step timeout in ms (default: config or 300000)
  --config <path>       Path to JSON config file (optional)
  --json                Emit schema: 1 JSON output to stdout
  --help, -h            Show this help text
`;

function isRegularBlobMode(mode) {
  return mode === '100644' || mode === '100755';
}

function isRegularFileSafe(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectorySafe(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function findPathEnvKey(env) {
  if (process.platform !== 'win32') return 'PATH';
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') return key;
  }
  return 'PATH';
}

function prependEnvPath(env, dir, key) {
  const existing = env[key];
  env[key] = existing ? `${dir}${path.delimiter}${existing}` : dir;
}

function formatDisplayArg(arg) {
  return /\s/.test(arg) ? JSON.stringify(arg) : arg;
}

function formatDisplayCommand(cmd, args) {
  if (args.length === 0) return cmd;
  return `${cmd} ${args.map(formatDisplayArg).join(' ')}`;
}

function emptyExtra() {
  return {
    testFiles: [],
    extraPaths: [],
    command: '',
    headExitCode: null,
    baseExitCode: null,
    headLogTail: '',
    baseLogTail: '',
  };
}

function parseTimeoutMs(raw) {
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) {
    throw new GuardError(
      'INVALID_TIMEOUT',
      `Invalid --timeout-ms value "${raw}": must be a positive integer (>= 1).`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new GuardError(
      'INVALID_TIMEOUT',
      `Invalid --timeout-ms value "${raw}": must be a safe positive integer.`,
    );
  }
  return value;
}

function validateExtraPaths(rawPaths) {
  const validated = [];
  for (const raw of rawPaths) {
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new GuardError('INVALID_EXTRA_PATH', 'Flag --extra-path must be a non-empty file path.');
    }
    if (raw.endsWith('/') || raw.endsWith('\\')) {
      throw new GuardError(
        'INVALID_EXTRA_PATH',
        `Flag --extra-path must refer to a single file, not a directory: "${raw}".`,
      );
    }
    const normalized = normalizeRepoPath(raw);
    if (normalized.endsWith('/')) {
      throw new GuardError(
        'INVALID_EXTRA_PATH',
        `Flag --extra-path must refer to a single file, not a directory: "${raw}".`,
      );
    }
    if (GLOB_CHAR_REGEX.test(normalized)) {
      throw new GuardError(
        'INVALID_EXTRA_PATH',
        `Flag --extra-path must not contain glob characters: "${raw}".`,
      );
    }
    validated.push(normalized);
  }
  return [...new Set(validated)].sort(cmpStr);
}

function isJsIdentChar(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isJsWhitespaceCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

function skipJsWhitespaceAndComments(raw, stripped, start) {
  let i = start;
  const len = raw.length;
  while (i < len) {
    if (isJsWhitespaceCode(raw.charCodeAt(i))) {
      i += 1;
      continue;
    }
    if (stripped[i] === ' ' && raw[i] === '/' && raw[i + 1] === '/') {
      i += 2;
      while (i < len && raw[i] !== '\n' && raw[i] !== '\r') {
        i += 1;
      }
      continue;
    }
    if (stripped[i] === ' ' && raw[i] === '/' && raw[i + 1] === '*') {
      const end = raw.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    break;
  }
  return i;
}

function isLineOrStmtStart(text, idx) {
  let j = idx - 1;
  while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) {
    j -= 1;
  }
  return j < 0 || text[j] === '\n' || text[j] === '\r' || text[j] === ';';
}

function matchesNodeTestSpecifier(raw, idx) {
  const quote = raw[idx];
  if (quote !== "'" && quote !== '"') return false;
  return raw.startsWith('node:test', idx + 1) && raw[idx + 10] === quote;
}

function hasStaticNodeTestImport(raw, stripped) {
  const len = stripped.length;
  let pos = 0;
  while (pos < len) {
    const idx = stripped.indexOf('import', pos);
    if (idx === -1) return false;
    pos = idx + 6;
    if (pos < len && isJsIdentChar(stripped[pos])) continue;
    if (!isLineOrStmtStart(stripped, idx)) continue;
    if (pos >= len || (!isJsWhitespaceCode(raw.charCodeAt(pos)) && !(stripped[pos] === ' ' && raw[pos] === '/'))) {
      continue;
    }

    let i = skipJsWhitespaceAndComments(raw, stripped, pos);
    if (i >= len) return false;

    if (matchesNodeTestSpecifier(raw, i)) return true;
    if (raw[i] === "'" || raw[i] === '"') {
      pos = Math.max(pos, i + 1);
      continue;
    }

    let braceDepth = 0;
    let sawClauseToken = false;
    while (i < len) {
      const next = skipJsWhitespaceAndComments(raw, stripped, i);
      if (next !== i) {
        i = next;
        continue;
      }
      const ch = stripped[i];
      if (ch === ';') break;
      if (ch === '{') {
        braceDepth += 1;
        sawClauseToken = true;
        i += 1;
        continue;
      }
      if (ch === '}') {
        if (braceDepth === 0) break;
        braceDepth -= 1;
        sawClauseToken = true;
        i += 1;
        continue;
      }
      if (ch === ',' || ch === '*') {
        sawClauseToken = true;
        i += 1;
        continue;
      }
      if (
        braceDepth === 0 &&
        sawClauseToken &&
        stripped.startsWith('from', i) &&
        !isJsIdentChar(stripped[i + 4])
      ) {
        const afterFrom = skipJsWhitespaceAndComments(raw, stripped, i + 4);
        if (matchesNodeTestSpecifier(raw, afterFrom)) return true;
        break;
      }
      if (isJsIdentChar(ch)) {
        sawClauseToken = true;
        i += 1;
        while (i < len && isJsIdentChar(stripped[i])) i += 1;
        continue;
      }
      break;
    }
    pos = Math.max(pos, i);
  }
  return false;
}

function hasDynamicNodeTestCall(raw, stripped) {
  NODE_TEST_CALL_PREFIX_REGEX.lastIndex = 0;
  let match;
  while ((match = NODE_TEST_CALL_PREFIX_REGEX.exec(stripped)) !== null) {
    const afterParen = skipJsWhitespaceAndComments(raw, stripped, match.index + match[0].length);
    if (!matchesNodeTestSpecifier(raw, afterParen)) continue;
    const afterSpecifier = skipJsWhitespaceAndComments(raw, stripped, afterParen + 11);
    if (stripped[afterSpecifier] === ')') return true;
  }
  return false;
}

export function importsNodeTest(rawText) {
  if (!rawText) return false;
  const stripped = stripCommentsAndStrings(rawText, 'js');
  return hasStaticNodeTestImport(rawText, stripped) || hasDynamicNodeTestCall(rawText, stripped);
}

function blobImportsNodeTest(repoRoot, headSha, filePath) {
  const buf = getFileBufferAtRef(repoRoot, headSha, filePath);
  if (buf.length > MAX_TEXT_BLOB_BYTES || buf.includes(0)) return false;
  return importsNodeTest(buf.toString('utf8'));
}

function guardLeadingDashPath(filePath) {
  return filePath.startsWith('-') ? `./${filePath}` : filePath;
}

export function resolveTestCommand({
  repoRoot,
  headSha,
  testFiles,
  testCmd = null,
  config = null,
  platform = process.platform,
  execPath = process.execPath,
  env = process.env,
}) {
  const explicitCmd = testCmd !== null && testCmd !== undefined ? testCmd : config?.testCmd ?? null;
  if (explicitCmd !== null) {
    if (typeof explicitCmd !== 'string' || explicitCmd.trim().length === 0) {
      throw new GuardError('INVALID_TEST_CMD', 'Test command must be a non-empty string.');
    }
    return {
      runner: 'custom',
      command: explicitCmd,
      args: [],
      shell: true,
      displayCommand: explicitCmd,
    };
  }

  // 1. Direct node:test detection (works even without package.json).
  if (
    testFiles.length > 0 &&
    testFiles.every((f) => JS_DIRECT_TEST_EXT_REGEX.test(f)) &&
    testFiles.some((f) => blobImportsNodeTest(repoRoot, headSha, f))
  ) {
    const args = ['--test', ...testFiles.map(guardLeadingDashPath)];
    return {
      runner: 'node-test',
      command: execPath,
      args,
      shell: false,
      displayCommand: formatDisplayCommand('node', args),
    };
  }

  // 2. package.json with non-placeholder scripts.test.
  const packageJsonPath = path.join(repoRoot, 'package.json');
  if (isRegularFileSafe(packageJsonPath)) {
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    } catch (err) {
      throw new GuardError(
        'INVALID_PACKAGE_JSON',
        `Failed to parse package.json at "${packageJsonPath}": ${err.message}`,
      );
    }
    const testScript = pkg?.scripts?.test;
    if (
      typeof testScript === 'string' &&
      testScript.trim().length > 0 &&
      !PLACEHOLDER_NPM_TEST_REGEX.test(testScript)
    ) {
      if (platform === 'win32') {
        const npmExecPath = env?.npm_execpath;
        if (npmExecPath) {
          return {
            runner: 'npm',
            command: execPath,
            args: [npmExecPath, 'test'],
            shell: false,
            displayCommand: 'npm test',
          };
        }
        return {
          runner: 'npm',
          command: 'npm.cmd test',
          args: [],
          shell: true,
          displayCommand: 'npm.cmd test',
        };
      }
      return {
        runner: 'npm',
        command: 'npm',
        args: ['test'],
        shell: false,
        displayCommand: 'npm test',
      };
    }
  }

  // 3. Python (pytest).
  const hasPyMarker = ['pyproject.toml', 'pytest.ini', 'setup.cfg'].some((marker) =>
    isRegularFileSafe(path.join(repoRoot, marker)),
  );
  const pyTestFiles = testFiles.filter((f) => detectLanguage(f) === 'python');
  if (hasPyMarker && pyTestFiles.length > 0) {
    const args = pyTestFiles.map(guardLeadingDashPath);
    return {
      runner: 'pytest',
      command: 'pytest',
      args,
      shell: false,
      displayCommand: formatDisplayCommand('pytest', args),
    };
  }

  // 4. Go.
  const goTestFiles = testFiles.filter((f) => detectLanguage(f) === 'go');
  if (isRegularFileSafe(path.join(repoRoot, 'go.mod')) && goTestFiles.length > 0) {
    const pkgDirs = [
      ...new Set(
        goTestFiles.map((f) => {
          const dir = path.posix.dirname(f);
          return dir === '.' ? '.' : `./${dir}`;
        }),
      ),
    ].sort(cmpStr);
    const args = ['test', ...pkgDirs];
    return {
      runner: 'go',
      command: 'go',
      args,
      shell: false,
      displayCommand: formatDisplayCommand('go', args),
    };
  }

  // 5. Rust (Cargo.toml).
  if (isRegularFileSafe(path.join(repoRoot, 'Cargo.toml'))) {
    return {
      runner: 'cargo',
      command: 'cargo',
      args: ['test'],
      shell: false,
      displayCommand: 'cargo test',
    };
  }

  throw new GuardError(
    'NO_TEST_RUNNER',
    'Could not auto-detect a test command for this repository. Pass --test-cmd <cmd> or set "testCmd" in --config.',
  );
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

export function classifyRunnerError(result, cmdSpec, timeoutMs, stepLabel) {
  if (result.timedOut || result.error?.code === 'ETIMEDOUT') {
    throw new GuardError(
      'TEST_TIMEOUT',
      `Test command timed out after ${timeoutMs}ms during ${stepLabel}: ${cmdSpec.displayCommand}`,
    );
  }
  if (result.error?.code === 'ENOENT') {
    throw new GuardError(
      'RUNNER_NOT_FOUND',
      `Test runner not found during ${stepLabel}: ${cmdSpec.displayCommand} (${result.error.message})`,
    );
  }
  if (result.error?.code === 'EINVAL') {
    throw new GuardError(
      'RUNNER_INVALID',
      `Invalid test command invocation during ${stepLabel}: ${cmdSpec.displayCommand} (${result.error.message})`,
    );
  }
  if (result.error) {
    throw new GuardError(
      'RUNNER_EXEC_ERROR',
      `Failed to execute test command during ${stepLabel}: ${result.error.message}`,
    );
  }
  if (result.signal !== null && result.signal !== undefined) {
    throw new GuardError(
      'RUNNER_SIGNAL',
      `Test command terminated by signal ${result.signal} during ${stepLabel}: ${cmdSpec.displayCommand}`,
    );
  }
  if (result.exitCode === 126 || result.exitCode === 127 || result.exitCode === 9009) {
    throw new GuardError(
      'RUNNER_NOT_FOUND',
      `Test runner unavailable (exit ${result.exitCode}) during ${stepLabel}: ${cmdSpec.displayCommand}`,
    );
  }
  if (result.sawWinCmdNotFound || WIN_CMD_NOT_FOUND_REGEX.test(result.output || '')) {
    throw new GuardError(
      'RUNNER_NOT_FOUND',
      `Test runner not recognized during ${stepLabel}: ${cmdSpec.displayCommand}`,
    );
  }
  if (cmdSpec.runner === 'pytest' && result.exitCode === 5) {
    throw new GuardError(
      'NO_TESTS_COLLECTED',
      `pytest exited with code 5 (no tests collected) during ${stepLabel}: ${cmdSpec.displayCommand}`,
    );
  }
  if (result.exitCode === null || result.exitCode === undefined) {
    throw new GuardError(
      'RUNNER_EXEC_ERROR',
      `Test command exited without a status code during ${stepLabel}: ${cmdSpec.displayCommand}`,
    );
  }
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

function runTestCommandAsync(cmdSpec, { cwd, env, timeoutMs, cleanupState }) {
  return new Promise((resolve) => {
    const outputState = {
      chunks: [],
      totalBytes: 0,
      carry: '',
      sawWinCmdNotFound: false,
    };

    let timedOut = false;
    let settled = false;
    let exitCode = null;
    let exitSignal = null;
    let graceTimer = null;

    const child = spawn(cmdSpec.command, cmdSpec.args, {
      cwd,
      env,
      shell: cmdSpec.shell,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    cleanupState.activeChild = child;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (cleanupState.activeChild === child) {
        cleanupState.activeChild = null;
      }
      resolve(payload);
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessTreeSync(child);
      graceTimer = setTimeout(() => {
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          // Ignore stream destroy errors.
        }
        finish({
          exitCode,
          signal: exitSignal,
          error: null,
          timedOut: true,
          output: buildOutputFromTail(outputState),
          sawWinCmdNotFound: outputState.sawWinCmdNotFound,
        });
      }, CLOSE_GRACE_AFTER_TIMEOUT_MS);
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => appendTailChunks(outputState, chunk));
    child.stderr?.on('data', (chunk) => appendTailChunks(outputState, chunk));

    child.on('error', (err) => {
      finish({
        exitCode: null,
        signal: null,
        error: err,
        timedOut,
        output: buildOutputFromTail(outputState),
        sawWinCmdNotFound: outputState.sawWinCmdNotFound,
      });
    });

    child.on('exit', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      if (!timedOut) {
        clearTimeout(timeoutTimer);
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
          finish({
            exitCode,
            signal: exitSignal,
            error: null,
            timedOut,
            output: buildOutputFromTail(outputState),
            sawWinCmdNotFound: outputState.sawWinCmdNotFound,
          });
        }, CLOSE_GRACE_AFTER_TIMEOUT_MS);
      }
    });

    child.on('close', (code, signal) => {
      if (!settled) {
        killProcessTreeSync(child);
      }
      finish({
        exitCode: code ?? exitCode,
        signal: signal ?? exitSignal,
        error: null,
        timedOut,
        output: buildOutputFromTail(outputState),
        sawWinCmdNotFound: outputState.sawWinCmdNotFound,
      });
    });
  });
}

function buildBaseEnv(cmdSpec, testFiles, repoRoot) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  if (cmdSpec.runner === 'custom') {
    env.TEST_FILES = testFiles.join('\n');
    env.TEST_FILES_JSON = JSON.stringify(testFiles);
  }
  const venvBin = path.join(repoRoot, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  if (isDirectorySafe(venvBin)) {
    const pathKey = findPathEnvKey(env);
    prependEnvPath(env, venvBin, pathKey);
  }
  const cargoTarget = path.join(repoRoot, 'target');
  if (!env.CARGO_TARGET_DIR && isDirectorySafe(cargoTarget)) {
    env.CARGO_TARGET_DIR = cargoTarget;
  }
  return env;
}

function attachWorktreeDeps(repoRoot, worktreeDir, record, env, stderrWrite) {
  const srcNodeModules = path.join(repoRoot, 'node_modules');
  const dstNodeModules = path.join(worktreeDir, 'node_modules');
  if (!isDirectorySafe(srcNodeModules)) return;

  let dstExists = false;
  try {
    fs.lstatSync(dstNodeModules);
    dstExists = true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new GuardError(
        'WORKTREE_DEP_ERROR',
        `Failed to inspect worktree node_modules: ${err.message}`,
      );
    }
  }
  if (dstExists) return;

  try {
    fs.symlinkSync(srcNodeModules, dstNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
    record.tempLinks.push(dstNodeModules);
  } catch (err) {
    if (err.code === 'EPERM') {
      stderrWrite(
        `${CHECK_NAME}: warning: failed to link node_modules (${err.code}); falling back to PATH and NODE_PATH.\n`,
      );
      const binDir = path.join(srcNodeModules, '.bin');
      const pathKey = findPathEnvKey(env);
      prependEnvPath(env, binDir, pathKey);
      const existingNodePath = env.NODE_PATH;
      env.NODE_PATH = existingNodePath
        ? `${srcNodeModules}${path.delimiter}${existingNodePath}`
        : srcNodeModules;
      return;
    }
    throw new GuardError(
      'WORKTREE_DEP_ERROR',
      `Failed to link node_modules into worktree: ${err.message}`,
    );
  }
}

function createDetachedWorktree(repoRoot, commitSha, prefix, cleanupState) {
  const tmpBase = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(tmpBase, prefix));
  const record = { dir, tempLinks: [], added: false, cleaned: false };
  cleanupState.worktrees.push(record);
  runGit(['worktree', 'add', '--detach', dir, commitSha], { cwd: repoRoot });
  record.added = true;
  return record;
}

function cleanupWorktree(repoRoot, record, stderrWrite) {
  if (!record || record.cleaned) return;
  record.cleaned = true;

  for (const linkPath of record.tempLinks) {
    try {
      const st = fs.lstatSync(linkPath);
      if (st.isSymbolicLink()) {
        try {
          fs.unlinkSync(linkPath);
        } catch (err) {
          if (err.code === 'EPERM' || err.code === 'EISDIR') {
            fs.rmdirSync(linkPath);
          } else {
            throw err;
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        stderrWrite(
          `${CHECK_NAME}: warning: failed to unlink temporary link "${sanitizeSingleLine(linkPath)}": ${sanitizeSingleLine(err.message)}\n`,
        );
      }
    }
  }

  let needsPrune = false;
  if (record.added) {
    try {
      const res = runGit(['worktree', 'remove', '--force', record.dir], {
        cwd: repoRoot,
        allowedExitCodes: [0, 128],
      });
      if (res.status !== 0) needsPrune = true;
    } catch {
      needsPrune = true;
    }
  }

  try {
    fs.rmSync(record.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    needsPrune = true;
    stderrWrite(
      `${CHECK_NAME}: warning: failed to remove temporary worktree "${sanitizeSingleLine(record.dir)}": ${sanitizeSingleLine(err.message)}\n`,
    );
  }

  if (needsPrune) {
    try {
      runGit(['worktree', 'prune'], { cwd: repoRoot, allowedExitCodes: [0, 128] });
    } catch {
      // Best-effort prune during cleanup.
    }
  }
}

function safeOverlayFile(repoRoot, worktreeDir, headSha, filePath, headMode) {
  const normalized = normalizeRepoPath(filePath);
  const content = getFileBufferAtRef(repoRoot, headSha, normalized);
  const segments = normalized.split('/');
  let cur = worktreeDir;

  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    cur = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err.code === 'ENOENT') {
        fs.mkdirSync(cur);
        continue;
      }
      throw new GuardError(
        'OVERLAY_ERROR',
        `Failed to inspect parent directory "${seg}" for "${normalized}": ${err.message}`,
      );
    }
    if (st.isSymbolicLink()) {
      throw new GuardError(
        'OVERLAY_SYMLINK_REFUSED',
        `Refusing to overlay "${normalized}": parent directory "${seg}" is a symlink in base worktree.`,
      );
    }
    if (!st.isDirectory()) {
      throw new GuardError(
        'OVERLAY_ERROR',
        `Refusing to overlay "${normalized}": parent path "${seg}" is not a directory in base worktree.`,
      );
    }
  }

  const destPath = path.join(cur, segments[segments.length - 1]);
  const relCheck = path.relative(worktreeDir, destPath);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new GuardError(
      'OVERLAY_ERROR',
      `Refusing to overlay "${normalized}": resolved path escapes base worktree.`,
    );
  }

  try {
    const destStat = fs.lstatSync(destPath);
    if (destStat.isSymbolicLink()) {
      throw new GuardError(
        'OVERLAY_SYMLINK_REFUSED',
        `Refusing to overlay "${normalized}": destination is a symlink in base worktree.`,
      );
    }
    if (!destStat.isFile()) {
      throw new GuardError(
        'OVERLAY_ERROR',
        `Refusing to overlay "${normalized}": destination is not a regular file in base worktree.`,
      );
    }
  } catch (err) {
    if (err instanceof GuardError) throw err;
    if (err.code !== 'ENOENT') {
      throw new GuardError(
        'OVERLAY_ERROR',
        `Failed to inspect destination "${normalized}": ${err.message}`,
      );
    }
  }

  fs.writeFileSync(destPath, content);
  if (process.platform !== 'win32' && headMode === '100755') {
    fs.chmodSync(destPath, 0o755);
  }
}

function canRunHeadInPlace(repoRoot, headSha) {
  const headRes = runGit(['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'], {
    cwd: repoRoot,
    allowedExitCodes: [0, 1, 128],
  });
  if (headRes.status !== 0) return false;
  const currentHeadSha = stripTrailingLineEnd(headRes.stdout).trim();
  if (currentHeadSha !== headSha) return false;
  const statusRes = runGit(['status', '--porcelain=v1', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return statusRes.stdout.length === 0;
}

function sortFindings(findings) {
  return [...findings].sort((a, b) => {
    const codeCmp = cmpStr(a.code, b.code);
    if (codeCmp !== 0) return codeCmp;
    return cmpStr(a.path ?? '', b.path ?? '');
  });
}

export function formatHumanOutput(payload) {
  const lines = [`${payload.status}: ${sanitizeSingleLine(payload.summary)}`];
  for (const finding of payload.findings) {
    const target = finding.path ? ` ${sanitizeSingleLine(finding.path)}` : '';
    lines.push(`  [${finding.code}]${target}: ${sanitizeSingleLine(finding.message)}`);
  }
  if (payload.truncated) {
    lines.push(`  ... (${payload.totalFindings - payload.findings.length} more findings omitted)`);
  }
  if (payload.status === 'FAIL') {
    if (payload.findings.some((f) => f.code === 'HEAD_TESTS_FAILED') && payload.headLogTail) {
      lines.push('--- HEAD log tail ---');
      lines.push(sanitizeLogLines(payload.headLogTail));
    }
    if (payload.findings.some((f) => f.code === 'BASE_TESTS_PASSED') && payload.baseLogTail) {
      lines.push('--- BASE log tail ---');
      lines.push(sanitizeLogLines(payload.baseLogTail));
    }
  }
  return lines.join('\n');
}

export async function runCheckBugRepro({
  base,
  head = 'HEAD',
  exactBase = false,
  cwd = process.cwd(),
  ticketType = undefined,
  force = false,
  testCmd = undefined,
  extraPaths = [],
  timeoutMs = undefined,
  configPath = null,
  stderrWrite = (msg) => process.stderr.write(msg),
} = {}) {
  if (testCmd !== undefined && (typeof testCmd !== 'string' || testCmd.trim().length === 0)) {
    throw new GuardError('INVALID_TEST_CMD', 'Flag --test-cmd must be a non-empty string.');
  }

  let explicitTimeoutMs = null;
  if (timeoutMs !== undefined) {
    explicitTimeoutMs = typeof timeoutMs === 'number'
      ? (Number.isSafeInteger(timeoutMs) && timeoutMs >= 1
          ? timeoutMs
          : (() => {
              throw new GuardError('INVALID_TIMEOUT', `Invalid timeoutMs: ${timeoutMs}`);
            })())
      : parseTimeoutMs(timeoutMs);
  }

  if (ticketType !== undefined) {
    const normalizedType = String(ticketType).trim().toLowerCase();
    if (normalizedType.length > 0 && normalizedType !== 'bug') {
      const payload = buildJsonEnvelope({
        check: CHECK_NAME,
        status: 'SKIPPED',
        summary: `Skipped bug repro check for ticket type "${String(ticketType).trim()}".`,
        base: null,
        head: null,
        findings: [],
        error: null,
        extra: emptyExtra(),
      });
      return { exitCode: EXIT_CODES.OK, payload };
    }
  }

  if (base === undefined) {
    throw new GuardError('MISSING_BASE', 'Required flag --base <ref> is missing.');
  }

  const validatedExtraPaths = validateExtraPaths(extraPaths);
  const invocationCwd = process.cwd();
  const config = loadConfig(configPath, invocationCwd);
  const effectiveTimeoutMs = explicitTimeoutMs ?? config.reproTimeoutMs ?? DEFAULT_REPRO_TIMEOUT_MS;

  const ctx = resolveRepoContext(cwd);
  const refs = resolveBaseHead(ctx.repoRoot, { base, head, exactBase });
  const changes = listChangedFiles(ctx.repoRoot, refs.effectiveBase, refs.headSha, {
    detectRenames: false,
  });

  const testFileSet = new Set();
  let sourceFileCount = 0;
  let changedTestFileCount = 0;
  for (const entry of changes) {
    const cls = classifyFile(entry.path, config);
    if (cls === 'source') {
      sourceFileCount += 1;
    } else if (cls === 'test') {
      changedTestFileCount += 1;
      if (entry.status === 'A' || entry.status === 'M' || entry.status === 'T') {
        testFileSet.add(entry.path);
      }
    }
  }
  const testFiles = [...testFileSet].sort(cmpStr);

  const allNonCode = changes.length > 0 && changes.every((entry) => isNonCodePath(entry.path));

  if (testFiles.length === 0) {
    if (!force && sourceFileCount === 0 && changedTestFileCount === 0 && allNonCode) {
      const payload = buildJsonEnvelope({
        check: CHECK_NAME,
        status: 'SKIPPED',
        summary: 'Skipped bug repro check: only non-code files changed between base and head.',
        base: refs.effectiveBase,
        head: refs.headSha,
        findings: [],
        error: null,
        extra: {
          ...emptyExtra(),
          extraPaths: validatedExtraPaths,
        },
      });
      return { exitCode: EXIT_CODES.OK, payload };
    }
    const findings = sortFindings([
      {
        code: 'NO_TEST_FILES_CHANGED',
        path: null,
        message: 'No added, modified, or type-changed test files were found between base and head.',
      },
    ]);
    const payload = buildJsonEnvelope({
      check: CHECK_NAME,
      status: 'FAIL',
      summary: 'No test files changed for bug repro verification.',
      base: refs.effectiveBase,
      head: refs.headSha,
      findings,
      error: null,
      extra: {
        ...emptyExtra(),
        extraPaths: validatedExtraPaths,
      },
    });
    return { exitCode: EXIT_CODES.FAIL, payload };
  }

  const allOverlayPaths = [...new Set([...testFiles, ...validatedExtraPaths])].sort(cmpStr);
  const headModes = getFileModesAtRef(ctx.repoRoot, refs.headSha, allOverlayPaths);

  for (const filePath of testFiles) {
    const mode = headModes.get(filePath);
    if (!isRegularBlobMode(mode)) {
      throw new GuardError(
        'INVALID_TEST_FILE',
        `Test file "${filePath}" at HEAD is not a regular tracked file (git mode: ${mode ?? 'missing'}).`,
      );
    }
  }
  for (const filePath of validatedExtraPaths) {
    const mode = headModes.get(filePath);
    if (!isRegularBlobMode(mode)) {
      throw new GuardError(
        'INVALID_EXTRA_PATH',
        `Extra path "${filePath}" at HEAD is not a regular tracked file (git mode: ${mode ?? 'missing'}).`,
      );
    }
  }

  const cmdSpec = resolveTestCommand({
    repoRoot: ctx.repoRoot,
    headSha: refs.headSha,
    testFiles,
    testCmd: testCmd ?? null,
    config,
  });

  const cleanupState = {
    activeChild: null,
    worktrees: [],
  };

  const handleTermination = (signal, code) => {
    if (cleanupState.activeChild) {
      killProcessTreeSync(cleanupState.activeChild);
      cleanupState.activeChild = null;
    }
    for (let i = cleanupState.worktrees.length - 1; i >= 0; i -= 1) {
      cleanupWorktree(ctx.repoRoot, cleanupState.worktrees[i], stderrWrite);
    }
    stderrWrite(`${CHECK_NAME}: aborted by ${signal}.\n`);
    process.exit(code);
  };

  const onSigInt = () => handleTermination('SIGINT', 130);
  const onSigTerm = () => handleTermination('SIGTERM', 143);
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    // Step A: tests must PASS on HEAD.
    let headResult;
    if (canRunHeadInPlace(ctx.repoRoot, refs.headSha)) {
      const headEnv = buildBaseEnv(cmdSpec, testFiles, ctx.repoRoot);
      headResult = await runTestCommandAsync(cmdSpec, {
        cwd: ctx.repoRoot,
        env: headEnv,
        timeoutMs: effectiveTimeoutMs,
        cleanupState,
      });
    } else {
      const headRecord = createDetachedWorktree(
        ctx.repoRoot,
        refs.headSha,
        'kinasr-repro-head-',
        cleanupState,
      );
      try {
        const headEnv = buildBaseEnv(cmdSpec, testFiles, ctx.repoRoot);
        attachWorktreeDeps(ctx.repoRoot, headRecord.dir, headRecord, headEnv, stderrWrite);
        headResult = await runTestCommandAsync(cmdSpec, {
          cwd: headRecord.dir,
          env: headEnv,
          timeoutMs: effectiveTimeoutMs,
          cleanupState,
        });
      } finally {
        cleanupWorktree(ctx.repoRoot, headRecord, stderrWrite);
      }
    }

    classifyRunnerError(headResult, cmdSpec, effectiveTimeoutMs, 'HEAD check');
    const headLogTail = truncateLogTail(headResult.output);

    if (headResult.exitCode !== 0) {
      const findings = sortFindings([
        {
          code: 'HEAD_TESTS_FAILED',
          path: null,
          message: `Test command failed on HEAD with exit code ${headResult.exitCode}.`,
        },
      ]);
      const payload = buildJsonEnvelope({
        check: CHECK_NAME,
        status: 'FAIL',
        summary: `Repro tests failed on HEAD (exit ${headResult.exitCode}).`,
        base: refs.effectiveBase,
        head: refs.headSha,
        findings,
        error: null,
        extra: {
          testFiles,
          extraPaths: validatedExtraPaths,
          command: cmdSpec.displayCommand,
          headExitCode: headResult.exitCode,
          baseExitCode: null,
          headLogTail,
          baseLogTail: '',
        },
      });
      return { exitCode: EXIT_CODES.FAIL, payload };
    }

    // Step B: tests overlaid onto effectiveBase must FAIL.
    const baseRecord = createDetachedWorktree(
      ctx.repoRoot,
      refs.effectiveBase,
      'kinasr-repro-base-',
      cleanupState,
    );
    let baseResult;
    try {
      for (const filePath of allOverlayPaths) {
        safeOverlayFile(ctx.repoRoot, baseRecord.dir, refs.headSha, filePath, headModes.get(filePath));
      }
      const baseEnv = buildBaseEnv(cmdSpec, testFiles, ctx.repoRoot);
      attachWorktreeDeps(ctx.repoRoot, baseRecord.dir, baseRecord, baseEnv, stderrWrite);
      baseResult = await runTestCommandAsync(cmdSpec, {
        cwd: baseRecord.dir,
        env: baseEnv,
        timeoutMs: effectiveTimeoutMs,
        cleanupState,
      });
    } finally {
      cleanupWorktree(ctx.repoRoot, baseRecord, stderrWrite);
    }

    classifyRunnerError(baseResult, cmdSpec, effectiveTimeoutMs, 'base repro check');
    const baseLogTail = truncateLogTail(baseResult.output);

    if (baseResult.exitCode === 0) {
      const findings = sortFindings([
        {
          code: 'BASE_TESTS_PASSED',
          path: null,
          message: 'Test command already passed on base with PR test files overlaid.',
        },
      ]);
      const payload = buildJsonEnvelope({
        check: CHECK_NAME,
        status: 'FAIL',
        summary: 'Repro tests already passed on base commit.',
        base: refs.effectiveBase,
        head: refs.headSha,
        findings,
        error: null,
        extra: {
          testFiles,
          extraPaths: validatedExtraPaths,
          command: cmdSpec.displayCommand,
          headExitCode: headResult.exitCode,
          baseExitCode: baseResult.exitCode,
          headLogTail,
          baseLogTail,
        },
      });
      return { exitCode: EXIT_CODES.FAIL, payload };
    }

    const payload = buildJsonEnvelope({
      check: CHECK_NAME,
      status: 'PASS',
      summary: `Verified repro: ${testFiles.length} test file(s) failed on base (exit ${baseResult.exitCode}) and passed on HEAD.`,
      base: refs.effectiveBase,
      head: refs.headSha,
      findings: [],
      error: null,
      extra: {
        testFiles,
        extraPaths: validatedExtraPaths,
        command: cmdSpec.displayCommand,
        headExitCode: headResult.exitCode,
        baseExitCode: baseResult.exitCode,
        headLogTail,
        baseLogTail,
      },
    });
    return { exitCode: EXIT_CODES.OK, payload };
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    if (cleanupState.activeChild) {
      killProcessTreeSync(cleanupState.activeChild);
      cleanupState.activeChild = null;
    }
    for (let i = cleanupState.worktrees.length - 1; i >= 0; i -= 1) {
      cleanupWorktree(ctx.repoRoot, cleanupState.worktrees[i], stderrWrite);
    }
  }
}

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr } = {},
) {
  const wantsJson = argv.includes('--json');
  try {
    const { flags } = parseArgs(argv, {
      booleanFlags: ['exact-base', 'force', 'json', 'help'],
      valueFlags: ['base', 'head', 'cwd', 'ticket-type', 'test-cmd', 'timeout-ms', 'config'],
      repeatableFlags: ['extra-path'],
      aliases: { '-h': '--help' },
      allowPositionals: false,
    });

    if (flags.help) {
      stdout.write(USAGE);
      return EXIT_CODES.OK;
    }

    const { exitCode, payload } = await runCheckBugRepro({
      base: flags.base,
      head: flags.head ?? 'HEAD',
      exactBase: flags['exact-base'],
      cwd: flags.cwd ?? process.cwd(),
      ticketType: flags['ticket-type'],
      force: flags.force,
      testCmd: flags['test-cmd'],
      extraPaths: flags['extra-path'],
      timeoutMs: flags['timeout-ms'],
      configPath: flags.config ?? null,
      stderrWrite: (msg) => stderr.write(msg),
    });

    emitResult(payload, {
      json: flags.json,
      humanText: formatHumanOutput(payload),
      stdout,
      stderr,
    });
    return exitCode;
  } catch (err) {
    return emitErrorResult(CHECK_NAME, err, {
      json: wantsJson,
      stdout,
      stderr,
    });
  }
}

if (isMainModule(import.meta.url)) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

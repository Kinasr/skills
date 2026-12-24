import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeModelFamily } from './check-auto-merge.mjs';
import {
  EXIT_CODES as SECURITY_EXIT_CODES,
  KEY_FILE_RULES,
  runSnapshot,
  runVerify,
} from './security-guard.mjs';
import {
  EXIT_CODES,
  GIT_DIFF_SUFFIX,
  GuardError,
  MAX_TEXT_BLOB_BYTES,
  SCHEMA_VERSION,
  buildJsonEnvelope,
  emitErrorResult,
  emitResult,
  getFileModesAtRef,
  isMainModule,
  listChangedFiles,
  normalizeRepoPath,
  parseArgs,
  resolveBaseHead,
  resolveRepoContext,
  runGit,
  sanitizeLogLines,
  sanitizeSingleLine,
  truncateLogTail,
} from './test-guards-lib.mjs';

export const CHECK_NAME = 'jury-workspace';
export const RUN_DIR_PREFIX = 'kinasr-jury-';
export const SNAPSHOT_DIR_PREFIX = 'kinasr-security-guard-';
export const SNAPSHOT_FILE_NAME = 'snapshot.json';
export const META_FILE_NAME = 'meta.json';
export const DIFF_FILE_NAME = 'diff-numbered.patch';
export const STAGED_DIFF_FILE_NAME = '.jury-diff.patch';
export const DIFF_INLINE_CAP_BYTES = 128 * 1024;
export const MAX_FORENSIC_BYTES = 4096;
export const MIN_SEATS = 2;
export const MAX_SEATS = 5;
export const NONGIT_MAX_FILE_BYTES = MAX_TEXT_BLOB_BYTES;
export const NONGIT_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
export const NONGIT_MAX_FILES = 500;
export const NONGIT_BINARY_SNIFF_BYTES = 8192;
export const NONGIT_DEFAULT_IGNORED_DIRS = Object.freeze([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  '__pycache__',
  '.venv',
]);
export const NONGIT_MAX_SKIPPED_SAMPLES = 50;

const MANIFEST_R1_FILE_NAME = 'manifest-r1.json';
const MANIFEST_R2_FILE_NAME = 'manifest-r2.json';
const NONGIT_IGNORED_DIRS_SET = new Set(NONGIT_DEFAULT_IGNORED_DIRS);
const ENV_SECRET_FILE_REGEX = /^\.env(?:\..+)?$/i;
const CREDENTIAL_DOTFILE_BASENAMES = new Set([
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.pgpass',
]);
const VALID_MODES = new Set(['git', 'nongit', 'proposal']);

const RM_OPTIONS = Object.freeze({
  recursive: true,
  force: true,
  maxRetries: 3,
  retryDelay: 100,
});

const SUBCOMMANDS = new Set([
  'prepare',
  'prepare-round2',
  'verify',
  'cleanup',
  'validate-out-dir',
  'classify-panel',
]);

const HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const TRUNCATE_PREFIX_RESERVE_BYTES = 16;

const USAGE = `Usage: node shared/scripts/jury-workspace.mjs <subcommand> [options]

Subcommands:
  prepare --mode git|nongit|proposal --seats <2..5> [--host-seat <seatId>...] [--cwd <repo>] [--diff <resolvedBase>] [--stage-diff] [--target <path>...] [--json]
  prepare-round2 --run-root <dir> --seat <seatId> [--seat <seatId>...] [--json]
  verify --run-root <dir> --seat <seatId> [--round 1|2] [--json]
  cleanup --run-root <dir> [--json]
  validate-out-dir --path <dir> [--repo-cwd <repo>] [--json]
  classify-panel --model <id> [--model <id>...] [--json]

Options:
  --json      Emit schema: 1 JSON output to stdout
  --help, -h  Show this help text
`;

function foldCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function realpathNative(p) {
  return typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
}

function isInsideOrEqual(targetPath, rootPath) {
  const foldedTarget = foldCase(targetPath);
  const foldedRoot = foldCase(rootPath);
  if (foldedTarget === foldedRoot) return true;
  const prefix = foldedRoot.endsWith(path.sep) ? foldedRoot : `${foldedRoot}${path.sep}`;
  return foldedTarget.startsWith(prefix);
}

function chmodDir0700(dirPath) {
  if (process.platform !== 'win32') {
    fs.chmodSync(dirPath, 0o700);
  }
}

function chmodFile0600(filePath) {
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o600);
  }
}

function quoteShellArg(value) {
  const s = String(value);
  if (/^[A-Za-z0-9_./:@=-]+$/.test(s)) return s;
  if (process.platform === 'win32') {
    return `"${s.replace(/"/g, '\\"')}"`;
  }
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function buildCleanupCommand(runRoot) {
  const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'jury-workspace.mjs');
  return `node ${quoteShellArg(scriptPath)} cleanup --run-root ${quoteShellArg(runRoot)}`;
}

function buildManualDeleteCommand(targetPaths) {
  if (process.platform === 'win32') {
    return targetPaths
      .map((p) => `Remove-Item -Recurse -Force "${String(p).replace(/"/g, '`"')}"`)
      .join('; ');
  }
  return `rm -rf ${targetPaths.map(quoteShellArg).join(' ')}`;
}

function generateRunId() {
  const now = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const suffix = crypto.randomBytes(4).toString('hex');
  return `${now}-${suffix}`;
}

function parseStrictInt(raw, { code, label, min, max }) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new GuardError(code, `Invalid ${label} "${sanitizeSingleLine(String(raw))}"; expected integer ${min}..${max}.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new GuardError(code, `Invalid ${label} "${raw}"; expected integer ${min}..${max}.`);
  }
  return value;
}

export function cleanupSnapshotDir(snapshotPath) {
  if (!snapshotPath || typeof snapshotPath !== 'string') {
    return { cleaned: false, skipped: true, path: null, reason: 'INVALID_PATH' };
  }
  try {
    const resolved = path.resolve(snapshotPath);
    if (path.basename(resolved) !== SNAPSHOT_FILE_NAME) {
      return { cleaned: false, skipped: true, path: resolved, reason: 'INVALID_BASENAME' };
    }
    const dir = path.dirname(resolved);
    if (!path.basename(dir).startsWith(SNAPSHOT_DIR_PREFIX)) {
      return { cleaned: false, skipped: true, path: dir, reason: 'INVALID_PREFIX' };
    }
    let dirStat;
    try {
      dirStat = fs.lstatSync(dir);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { cleaned: true, skipped: false, path: dir, reason: 'MISSING' };
      }
      return { cleaned: false, skipped: false, path: dir, reason: err?.code ?? 'LSTAT_FAILED' };
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { cleaned: false, skipped: true, path: dir, reason: 'SYMLINK_OR_NOT_DIR' };
    }
    const parentOfParentReal = fs.realpathSync(path.dirname(dir));
    const tmpReal = fs.realpathSync(os.tmpdir());
    if (foldCase(parentOfParentReal) !== foldCase(tmpReal)) {
      return { cleaned: false, skipped: true, path: dir, reason: 'OUTSIDE_TMPDIR' };
    }
    fs.rmSync(dir, RM_OPTIONS);
    try {
      fs.lstatSync(dir);
      return { cleaned: false, skipped: false, path: dir, reason: 'STILL_EXISTS' };
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { cleaned: true, skipped: false, path: dir, reason: null };
      }
      return { cleaned: false, skipped: false, path: dir, reason: err?.code ?? 'VERIFY_FAILED' };
    }
  } catch (err) {
    return { cleaned: false, skipped: false, path: snapshotPath, reason: err?.message ?? 'CLEANUP_ERROR' };
  }
}

function validateRunRoot(runRoot) {
  if (typeof runRoot !== 'string' || runRoot.length === 0 || runRoot.includes('\0')) {
    throw new GuardError('INVALID_RUN_ROOT', 'Missing or invalid --run-root path.', EXIT_CODES.FAIL);
  }
  const absRoot = path.resolve(runRoot);
  let stat;
  try {
    stat = fs.lstatSync(absRoot);
  } catch (err) {
    throw new GuardError(
      'INVALID_RUN_ROOT',
      `Run root is inaccessible or missing: ${absRoot} (${err?.code ?? 'ERROR'})`,
      EXIT_CODES.FAIL,
    );
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new GuardError('INVALID_RUN_ROOT', `Run root must be a real non-symlink directory: ${absRoot}`, EXIT_CODES.FAIL);
  }
  if (!path.basename(absRoot).startsWith(RUN_DIR_PREFIX)) {
    throw new GuardError('INVALID_RUN_ROOT', `Run root basename must start with "${RUN_DIR_PREFIX}": ${absRoot}`, EXIT_CODES.FAIL);
  }
  const parentReal = fs.realpathSync(path.dirname(absRoot));
  const tmpReal = fs.realpathSync(os.tmpdir());
  if (foldCase(parentReal) !== foldCase(tmpReal)) {
    throw new GuardError('INVALID_RUN_ROOT', `Run root must reside directly inside os.tmpdir() (${tmpReal}): ${absRoot}`, EXIT_CODES.FAIL);
  }
  const realRoot = fs.realpathSync(absRoot);
  return { absRoot, realRoot };
}

function loadMeta(realRoot) {
  const metaPath = path.join(realRoot, META_FILE_NAME);
  let stat;
  try {
    stat = fs.lstatSync(metaPath);
  } catch (err) {
    throw new GuardError(
      'INVALID_META',
      `meta.json is missing or inaccessible in ${realRoot} (${err?.code ?? 'ERROR'}).`,
      EXIT_CODES.FAIL,
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new GuardError('INVALID_META', `meta.json must be a regular non-symlink file: ${metaPath}`, EXIT_CODES.FAIL);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch (err) {
    throw new GuardError('INVALID_META', `meta.json is not valid JSON: ${err.message}`, EXIT_CODES.FAIL);
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    parsed.schema !== SCHEMA_VERSION ||
    !VALID_MODES.has(parsed.mode) ||
    !Array.isArray(parsed.seats)
  ) {
    throw new GuardError('INVALID_META', `meta.json does not match schema ${SCHEMA_VERSION}.`, EXIT_CODES.FAIL);
  }
  return parsed;
}

function tryLoadMeta(realRoot) {
  try {
    return loadMeta(realRoot);
  } catch {
    return null;
  }
}

function saveMeta(realRoot, meta) {
  const metaPath = path.join(realRoot, META_FILE_NAME);
  const tmpPath = path.join(realRoot, `.${META_FILE_NAME}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    chmodFile0600(tmpPath);
    fs.renameSync(tmpPath, metaPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }
}

async function withScopedSignalHandlers(onSignal, fn) {
  let active = true;
  let signalReceived = null;
  const handler = (sig) => {
    if (!active) return;
    signalReceived = sig;
    try {
      onSignal(sig);
    } catch {
      // Best-effort rollback inside signal handler.
    }
    process.exitCode = EXIT_CODES.ERROR;
  };
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  try {
    const result = await fn(() => signalReceived);
    if (signalReceived) {
      throw new GuardError('INTERRUPTED', `Operation interrupted by ${signalReceived}; rollback attempted.`);
    }
    return result;
  } finally {
    active = false;
    process.off('SIGINT', handler);
    process.off('SIGTERM', handler);
  }
}

function parseDiffHeaderPath(line, knownPaths) {
  const rest = line.slice('diff --git '.length);
  for (const p of knownPaths) {
    if (rest === `a/${p} b/${p}`) return p;
  }
  const mid = Math.floor((rest.length - 1) / 2);
  if (rest.length >= 5 && rest.length % 2 === 1 && rest[mid] === ' ') {
    const left = rest.slice(0, mid);
    const right = rest.slice(mid + 1);
    if (left.startsWith('a/') && right.startsWith('b/') && left.slice(2) === right.slice(2)) {
      return left.slice(2);
    }
  }
  return null;
}

export function buildNumberedDiff(repoRoot, effectiveBase, headSha) {
  const changed = listChangedFiles(repoRoot, effectiveBase, headSha, { detectRenames: false });
  if (changed.length === 0) {
    return { isEmpty: true, changedFiles: [], patch: '' };
  }

  const allPaths = changed.map((c) => c.path);
  const baseModes = getFileModesAtRef(repoRoot, effectiveBase, allPaths);
  const headModes = getFileModesAtRef(repoRoot, headSha, allPaths);
  const gitlinkPaths = new Set();
  for (const entry of changed) {
    if (baseModes.get(entry.path) === '160000' || headModes.get(entry.path) === '160000') {
      gitlinkPaths.add(entry.path);
    }
  }

  const diffRes = runGit(
    [
      'diff',
      '--no-renames',
      '--submodule=short',
      ...GIT_DIFF_SUFFIX,
      '--end-of-options',
      effectiveBase,
      headSha,
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );

  const rawDiff = diffRes.stdout.endsWith('\n') ? diffRes.stdout.slice(0, -1) : diffRes.stdout;
  const lines = rawDiff.length > 0 ? rawDiff.split('\n') : [];
  const output = [];

  let currentPath = null;
  let isGitlink = false;
  let inHunk = false;
  let remOld = 0;
  let remNew = 0;
  let newLine = 0;

  for (const line of lines) {
    if (inHunk) {
      if (line.startsWith('\\')) {
        output.push(line);
        continue;
      }
      if (remOld === 0 && remNew === 0) {
        inHunk = false;
      } else if (isGitlink) {
        output.push(`[GITLINK 160000] ${line}`);
        if (line.startsWith('+')) {
          remNew -= 1;
        } else if (line.startsWith('-')) {
          remOld -= 1;
        } else {
          remOld -= 1;
          remNew -= 1;
        }
        continue;
      } else if (line.startsWith('+')) {
        output.push(`L${newLine} | ${line}`);
        newLine += 1;
        remNew -= 1;
        continue;
      } else if (line.startsWith('-')) {
        output.push(`[DEL] | ${line}`);
        remOld -= 1;
        continue;
      } else {
        output.push(`L${newLine} | ${line}`);
        newLine += 1;
        remOld -= 1;
        remNew -= 1;
        continue;
      }
    }

    if (line.startsWith('diff --git ')) {
      currentPath = parseDiffHeaderPath(line, allPaths);
      isGitlink = currentPath !== null && gitlinkPaths.has(currentPath);
      inHunk = false;
      remOld = 0;
      remNew = 0;
      output.push(isGitlink ? `${line} [GITLINK 160000]` : line);
      continue;
    }

    const hunkMatch = HUNK_HEADER_REGEX.exec(line);
    if (hunkMatch) {
      remOld = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
      newLine = Number(hunkMatch[3]);
      remNew = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
      inHunk = remOld > 0 || remNew > 0;
      output.push(line);
      continue;
    }

    output.push(line);
  }

  return {
    isEmpty: false,
    changedFiles: changed.map((entry) => ({
      ...entry,
      baseMode: baseModes.get(entry.path) ?? null,
      headMode: headModes.get(entry.path) ?? null,
      isGitlink: gitlinkPaths.has(entry.path),
    })),
    patch: output.length > 0 ? `${output.join('\n')}\n` : '',
  };
}

function validateGitTargets(repoRoot, headSha, rawTargets) {
  const normalizedTargets = [];
  for (const rawTarget of rawTargets) {
    let norm;
    try {
      norm = normalizeRepoPath(rawTarget);
    } catch (err) {
      throw new GuardError('INVALID_TARGET', `Invalid target path "${sanitizeSingleLine(String(rawTarget))}": ${err.message}`, EXIT_CODES.FAIL);
    }
    const clean = norm.replace(/\/+$/, '');
    if (!clean || clean === '.') {
      throw new GuardError('INVALID_TARGET', `Target path must refer to a file or directory inside the repository: "${sanitizeSingleLine(String(rawTarget))}".`, EXIT_CODES.FAIL);
    }
    const absTarget = path.resolve(repoRoot, ...clean.split('/'));
    let stat;
    try {
      stat = fs.lstatSync(absTarget);
    } catch {
      throw new GuardError('TARGET_NOT_FOUND', `Target path does not exist in repository: "${sanitizeSingleLine(clean)}".`, EXIT_CODES.FAIL);
    }
    if (stat.isSymbolicLink()) {
      throw new GuardError('TARGET_SYMLINK_REJECTED', `Target path must not be a symlink: "${sanitizeSingleLine(clean)}".`, EXIT_CODES.FAIL);
    }
    const realTarget = fs.realpathSync(absTarget);
    if (!isInsideOrEqual(realTarget, repoRoot)) {
      throw new GuardError('INVALID_TARGET', `Target path escapes repository root: "${sanitizeSingleLine(clean)}".`, EXIT_CODES.FAIL);
    }
    const catRes = runGit(['cat-file', '-e', '--end-of-options', `${headSha}:${clean}`], {
      cwd: repoRoot,
      allowedExitCodes: [0, 1, 128],
    });
    if (catRes.status !== 0) {
      throw new GuardError('TARGET_NOT_FOUND', `Target path does not exist at committed HEAD: "${sanitizeSingleLine(clean)}".`, EXIT_CODES.FAIL);
    }
    normalizedTargets.push(clean);
  }
  return normalizedTargets;
}

function getDisabledFilterArgs(cwd) {
  try {
    const res = runGit(
      ['config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'],
      { cwd, allowedExitCodes: [0, 1, 128] },
    );
    if (res.status !== 0 || !res.stdout) return [];
    const names = new Set();
    for (const line of res.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      const match = /^filter\.(.+)\.(clean|smudge|process)$/.exec(trimmed);
      if (match && match[1]) names.add(match[1]);
    }
    const args = [];
    for (const name of [...names].sort()) {
      args.push(
        '-c', `filter.${name}.clean=`,
        '-c', `filter.${name}.smudge=`,
        '-c', `filter.${name}.process=`,
        '-c', `filter.${name}.required=false`,
      );
    }
    return args;
  } catch {
    return [];
  }
}

function boundForensicExcerpt(text, maxBytes = MAX_FORENSIC_BYTES) {
  const preTrunc = truncateLogTail(text, { maxBytes: Math.max(64, maxBytes - 512) });
  const sanitized = sanitizeLogLines(preTrunc);
  if (Buffer.byteLength(sanitized, 'utf8') <= maxBytes) {
    return sanitized;
  }
  return truncateLogTail(sanitized, { maxBytes: Math.max(64, maxBytes - TRUNCATE_PREFIX_RESERVE_BYTES) });
}

function captureForensics(seatWorkspace, findingCodes, errorDetail = null) {
  const filterArgs = getDisabledFilterArgs(seatWorkspace);
  let statusText = '';
  let diffStatText = '';
  try {
    const statusRes = runGit([...filterArgs, 'status', '--porcelain=v1'], {
      cwd: seatWorkspace,
      allowedExitCodes: [0, 128],
    });
    statusText = statusRes.status === 0
      ? statusRes.stdout
      : `[git status exited ${statusRes.status}]`;
  } catch (err) {
    statusText = `[git status unavailable: ${sanitizeSingleLine(err.message)}]`;
  }
  try {
    const diffRes = runGit([...filterArgs, 'diff', '--stat', ...GIT_DIFF_SUFFIX], {
      cwd: seatWorkspace,
      allowedExitCodes: [0, 128, 129],
    });
    diffStatText = diffRes.status === 0
      ? diffRes.stdout
      : `[git diff --stat exited ${diffRes.status}]`;
  } catch (err) {
    diffStatText = `[git diff --stat unavailable: ${sanitizeSingleLine(err.message)}]`;
  }

  const sections = [];
  if (errorDetail) sections.push(`error: ${sanitizeSingleLine(errorDetail)}`);
  if (findingCodes.length > 0) sections.push(`codes: ${findingCodes.join(', ')}`);
  const trimmedStatus = statusText.trimEnd();
  const trimmedDiffStat = diffStatText.trimEnd();
  if (trimmedStatus.trim()) {
    sections.push(`status:\n${truncateLogTail(trimmedStatus, { maxBytes: 1200 })}`);
  }
  if (trimmedDiffStat.trim()) {
    sections.push(`diffStat:\n${truncateLogTail(trimmedDiffStat, { maxBytes: 1200 })}`);
  }

  const combined = sections.join('\n');
  return {
    findingCodes,
    status: trimmedStatus.trim() ? boundForensicExcerpt(trimmedStatus, 1536) : '',
    diffStat: trimmedDiffStat.trim() ? boundForensicExcerpt(trimmedDiffStat, 1536) : '',
    excerpt: boundForensicExcerpt(combined, MAX_FORENSIC_BYTES),
  };
}

function createRunRootDir() {
  const tmpReal = fs.realpathSync(os.tmpdir());
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const runId = generateRunId();
    const runRoot = path.join(tmpReal, `${RUN_DIR_PREFIX}${runId}`);
    try {
      fs.mkdirSync(runRoot, { mode: 0o700 });
      chmodDir0700(runRoot);
      return { runId, runRoot };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
  }
  throw new GuardError('RUN_ROOT_CREATE_FAILED', 'Unable to create a unique temporary run root directory.');
}

function removeRunRootSafe(runRoot) {
  if (!runRoot) return;
  try {
    const absRoot = path.resolve(runRoot);
    const stat = fs.lstatSync(absRoot);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    if (!path.basename(absRoot).startsWith(RUN_DIR_PREFIX)) return;
    const parentReal = fs.realpathSync(path.dirname(absRoot));
    const tmpReal = fs.realpathSync(os.tmpdir());
    if (foldCase(parentReal) !== foldCase(tmpReal)) return;
    fs.rmSync(absRoot, RM_OPTIONS);
  } catch {
    // Best-effort rollback removal.
  }
}

function cmpCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isIgnoredSecretFile(basename) {
  const lower = String(basename).toLowerCase();
  if (ENV_SECRET_FILE_REGEX.test(lower)) return true;
  if (CREDENTIAL_DOTFILE_BASENAMES.has(lower)) return true;
  for (const rule of KEY_FILE_RULES) {
    if (rule.regex.test(lower)) return true;
  }
  return false;
}

function sanitizeTargetLabel(rawPath, index) {
  const raw = String(rawPath ?? '');
  const driveMatch = /^([A-Za-z]):[\\/]*$/.exec(raw.trim());
  if (driveMatch) {
    return `drive-${driveMatch[1].toLowerCase()}`;
  }
  const trimmed = raw.replace(/[\\/]+$/, '');
  if (trimmed.length === 0 && raw.length > 0) {
    return 'root';
  }
  const segments = trimmed.split(/[\\/]/).filter(Boolean);
  const last = segments.length > 0 ? segments[segments.length - 1] : '';
  const safe = last.replace(/[^A-Za-z0-9._-]+/g, '_');
  if (!safe || safe === '.' || safe === '..') {
    return `target-${index + 1}`;
  }
  return safe;
}

export function buildNongitTargetPrefixes(targetEntries) {
  if (!Array.isArray(targetEntries) || targetEntries.length === 0) {
    return [];
  }
  if (targetEntries.length === 1) {
    return [''];
  }
  const labels = targetEntries.map((entry, idx) =>
    sanitizeTargetLabel(entry?.rawPath ?? entry?.absPath ?? '', idx),
  );
  const labelCounts = new Map();
  for (const label of labels) {
    const key = label.toLowerCase();
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }
  const usedLower = new Set();
  const prefixes = new Array(targetEntries.length);
  for (let idx = 0; idx < targetEntries.length; idx += 1) {
    const label = labels[idx];
    if (labelCounts.get(label.toLowerCase()) === 1 && !usedLower.has(label.toLowerCase())) {
      prefixes[idx] = label;
      usedLower.add(label.toLowerCase());
    }
  }
  for (let idx = 0; idx < targetEntries.length; idx += 1) {
    if (prefixes[idx] !== undefined) continue;
    const base = `${idx + 1}-${labels[idx]}`;
    let candidate = base;
    let suffix = 2;
    while (usedLower.has(candidate.toLowerCase())) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    prefixes[idx] = candidate;
    usedLower.add(candidate.toLowerCase());
  }
  return prefixes;
}

function ensureDir0700(rootDir, relPosixDir) {
  let current = rootDir;
  if (!relPosixDir) return;
  for (const seg of relPosixDir.split('/').filter(Boolean)) {
    current = path.join(current, seg);
    if (!fs.existsSync(current)) {
      fs.mkdirSync(current, { mode: 0o700 });
    }
    chmodDir0700(current);
  }
}

function readNongitTextFile(absPath) {
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = fs.openSync(absPath, openFlags);
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return { ok: false, reason: 'SYMLINK_SKIPPED' };
    }
    throw new GuardError(
      'TARGET_UNREADABLE',
      `Failed to open target file "${sanitizeSingleLine(absPath)}": ${err?.code ?? err?.message}`,
      EXIT_CODES.FAIL,
    );
  }

  let rawBuf;
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      return { ok: false, reason: 'NON_REGULAR_SKIPPED' };
    }
    if (fdStat.size > NONGIT_MAX_FILE_BYTES) {
      return { ok: false, reason: 'FILE_TOO_LARGE' };
    }
    const chunks = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(Math.max(fdStat.size, 1), 65536));
    while (true) {
      const bytesRead = fs.readSync(fd, scratch, 0, scratch.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > NONGIT_MAX_FILE_BYTES) {
        return { ok: false, reason: 'FILE_TOO_LARGE' };
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    rawBuf = Buffer.concat(chunks, total);
  } catch (err) {
    throw new GuardError(
      'TARGET_UNREADABLE',
      `Failed to read target file "${sanitizeSingleLine(absPath)}": ${err?.code ?? err?.message}`,
      EXIT_CODES.FAIL,
    );
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  }

  const sniffLen = Math.min(rawBuf.length, NONGIT_BINARY_SNIFF_BYTES);
  if (rawBuf.subarray(0, sniffLen).includes(0)) {
    return { ok: false, reason: 'BINARY_SKIPPED' };
  }
  return { ok: true, buffer: rawBuf };
}

function collectNongitStagePlan(cwd, targets) {
  if (targets.length === 0) {
    throw new GuardError(
      'MISSING_TARGETS',
      'At least one --target <path> is required in nongit mode.',
      EXIT_CODES.FAIL,
    );
  }

  const entries = [];
  for (const rawTarget of targets) {
    if (typeof rawTarget !== 'string' || rawTarget.length === 0 || rawTarget.includes('\0')) {
      throw new GuardError('INVALID_TARGET', 'Target path must be a non-empty string.', EXIT_CODES.FAIL);
    }
    const absTarget = path.resolve(cwd, rawTarget);
    let stat;
    try {
      stat = fs.lstatSync(absTarget);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        throw new GuardError(
          'TARGET_NOT_FOUND',
          `Target path not found: "${sanitizeSingleLine(rawTarget)}".`,
          EXIT_CODES.FAIL,
        );
      }
      throw new GuardError(
        'TARGET_UNREADABLE',
        `Cannot inspect target path "${sanitizeSingleLine(rawTarget)}": ${err?.code ?? err?.message}`,
        EXIT_CODES.FAIL,
      );
    }
    if (stat.isSymbolicLink()) {
      throw new GuardError(
        'SYMLINK_REJECTED',
        `Top-level symlink targets are rejected in nongit mode: "${sanitizeSingleLine(rawTarget)}".`,
        EXIT_CODES.FAIL,
      );
    }
    if (!stat.isFile() && !stat.isDirectory()) {
      throw new GuardError(
        'UNSUPPORTED_FILE_TYPE',
        `Target path must be a regular file or directory: "${sanitizeSingleLine(rawTarget)}".`,
        EXIT_CODES.FAIL,
      );
    }
    let realTarget;
    try {
      realTarget = realpathNative(absTarget);
    } catch (err) {
      throw new GuardError(
        'TARGET_UNREADABLE',
        `Cannot resolve target path "${sanitizeSingleLine(rawTarget)}": ${err?.code ?? err?.message}`,
        EXIT_CODES.FAIL,
      );
    }
    entries.push({
      rawPath: rawTarget,
      absPath: absTarget,
      realPath: realTarget,
      isDir: stat.isDirectory(),
      stat,
    });
  }

  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      if (
        isInsideOrEqual(entries[i].realPath, entries[j].realPath) ||
        isInsideOrEqual(entries[j].realPath, entries[i].realPath)
      ) {
        throw new GuardError(
          'OVERLAPPING_TARGETS',
          `Target paths overlap or duplicate: "${sanitizeSingleLine(entries[i].rawPath)}" and "${sanitizeSingleLine(entries[j].rawPath)}".`,
          EXIT_CODES.FAIL,
        );
      }
    }
  }

  const prefixes = buildNongitTargetPrefixes(entries);
  const stagedFiles = [];
  const stagedLowerSet = new Set();
  const sourceMap = {};
  const stagedTargets = [];
  let stagedTotalBytes = 0;
  let skippedCount = 0;
  const skippedByReason = {};
  const skipped = [];

  const recordSkip = (filePath, reason) => {
    skippedCount += 1;
    skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
    if (skipped.length < NONGIT_MAX_SKIPPED_SAMPLES) {
      skipped.push({ path: filePath, reason });
    }
  };

  const stageRegularFile = (absFile, stagedRelPath, stat) => {
    const basename = path.basename(absFile);
    if (basename.toLowerCase() === '.git') {
      recordSkip(absFile, 'IGNORED_GITFILE');
      return;
    }
    if (isIgnoredSecretFile(basename)) {
      recordSkip(absFile, 'IGNORED_SECRET');
      return;
    }
    if (stat.size > NONGIT_MAX_FILE_BYTES) {
      recordSkip(absFile, 'FILE_TOO_LARGE');
      return;
    }
    const readRes = readNongitTextFile(absFile);
    if (!readRes.ok) {
      recordSkip(absFile, readRes.reason);
      return;
    }
    const relKey = stagedRelPath.toLowerCase();
    if (stagedLowerSet.has(relKey)) {
      throw new GuardError(
        'STAGING_PATH_COLLISION',
        `Staged path collision detected for "${sanitizeSingleLine(stagedRelPath)}".`,
        EXIT_CODES.FAIL,
      );
    }
    if (stagedFiles.length + 1 > NONGIT_MAX_FILES) {
      throw new GuardError(
        'STAGING_FILE_CAP_EXCEEDED',
        `Staged file count exceeds cap of ${NONGIT_MAX_FILES} files; narrow target paths.`,
        EXIT_CODES.FAIL,
      );
    }
    if (stagedTotalBytes + readRes.buffer.length > NONGIT_MAX_TOTAL_BYTES) {
      throw new GuardError(
        'STAGING_BYTE_CAP_EXCEEDED',
        `Total staged bytes exceed cap of ${NONGIT_MAX_TOTAL_BYTES} bytes; narrow target paths.`,
        EXIT_CODES.FAIL,
      );
    }
    stagedLowerSet.add(relKey);
    stagedTotalBytes += readRes.buffer.length;
    stagedFiles.push({
      stagedRelPath,
      sourcePath: absFile,
      buffer: readRes.buffer,
      size: readRes.buffer.length,
    });
    sourceMap[stagedRelPath] = absFile;
  };

  const walkDir = (absDir, relPrefix) => {
    let names;
    try {
      names = fs.readdirSync(absDir).sort(cmpCodeUnit);
    } catch (err) {
      throw new GuardError(
        'TARGET_UNREADABLE',
        `Failed to read directory "${sanitizeSingleLine(absDir)}": ${err?.code ?? err?.message}`,
        EXIT_CODES.FAIL,
      );
    }
    for (const name of names) {
      const fullPath = path.join(absDir, name);
      let entryStat;
      try {
        entryStat = fs.lstatSync(fullPath);
      } catch (err) {
        throw new GuardError(
          'TARGET_UNREADABLE',
          `Cannot inspect "${sanitizeSingleLine(fullPath)}": ${err?.code ?? err?.message}`,
          EXIT_CODES.FAIL,
        );
      }
      if (entryStat.isSymbolicLink()) {
        recordSkip(fullPath, 'SYMLINK_SKIPPED');
        continue;
      }
      if (entryStat.isDirectory()) {
        if (NONGIT_IGNORED_DIRS_SET.has(name)) {
          recordSkip(fullPath, 'IGNORED_DIR');
          continue;
        }
        const childPrefix = relPrefix ? `${relPrefix}/${name}` : name;
        walkDir(fullPath, childPrefix);
        continue;
      }
      if (!entryStat.isFile()) {
        recordSkip(fullPath, 'NON_REGULAR_SKIPPED');
        continue;
      }
      const stagedRelPath = relPrefix ? `${relPrefix}/${name}` : name;
      stageRegularFile(fullPath, stagedRelPath, entryStat);
    }
  };

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const prefix = prefixes[i];
    stagedTargets.push({
      sourcePath: entry.absPath,
      type: entry.isDir ? 'dir' : 'file',
      prefix: prefix || (entry.isDir ? '' : path.basename(entry.absPath)),
    });
    if (entry.isDir) {
      walkDir(entry.absPath, prefix);
    } else {
      const stagedRelPath = prefix || path.basename(entry.absPath);
      stageRegularFile(entry.absPath, stagedRelPath, entry.stat);
    }
  }

  if (stagedFiles.length === 0) {
    const reasonSummary = Object.entries(skippedByReason)
      .sort(([a], [b]) => cmpCodeUnit(a, b))
      .map(([code, count]) => `${code}=${count}`)
      .join(', ');
    throw new GuardError(
      'EMPTY_STAGING',
      `No eligible text files remained to stage (skipped: ${skippedCount}${reasonSummary ? ` [${reasonSummary}]` : ''}).`,
      EXIT_CODES.FAIL,
    );
  }

  return {
    stagedFiles,
    stagedTotalBytes,
    skippedCount,
    skippedByReason,
    skipped,
    sourceMap,
    stagedTargets,
  };
}

function captureWorkspaceManifest(workspaceDir) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(workspaceDir);
  } catch (err) {
    throw new GuardError(
      'WORKSPACE_TAMPERED',
      `Seat workspace is missing or inaccessible: ${err?.code ?? err?.message}`,
      EXIT_CODES.FAIL,
    );
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new GuardError(
      'WORKSPACE_TAMPERED',
      'Seat workspace is no longer a real non-symlink directory.',
      EXIT_CODES.FAIL,
    );
  }

  const dirs = [];
  const files = [];
  const unexpected = [];

  const walk = (absDir, relPrefix) => {
    let names;
    try {
      names = fs.readdirSync(absDir).sort(cmpCodeUnit);
    } catch (err) {
      if (relPrefix === '') {
        throw new GuardError(
          'WORKSPACE_TAMPERED',
          `Seat workspace is unreadable: ${err?.code ?? err?.message}`,
          EXIT_CODES.FAIL,
        );
      }
      unexpected.push({ path: relPrefix, kind: err?.code ?? 'unreadable' });
      return;
    }
    for (const name of names) {
      const fullPath = path.join(absDir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      let stat;
      try {
        stat = fs.lstatSync(fullPath);
      } catch (err) {
        unexpected.push({ path: relPath, kind: err?.code ?? 'unreadable' });
        continue;
      }
      if (stat.isSymbolicLink()) {
        unexpected.push({ path: relPath, kind: 'symlink' });
        continue;
      }
      if (stat.isDirectory()) {
        dirs.push(relPath);
        walk(fullPath, relPath);
        continue;
      }
      if (!stat.isFile()) {
        unexpected.push({ path: relPath, kind: 'other' });
        continue;
      }
      const openFlags =
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
      let fd;
      try {
        fd = fs.openSync(fullPath, openFlags);
      } catch (err) {
        if (err?.code === 'ELOOP') {
          unexpected.push({ path: relPath, kind: 'symlink' });
        } else {
          unexpected.push({ path: relPath, kind: err?.code ?? 'unreadable' });
        }
        continue;
      }
      try {
        const fdStat = fs.fstatSync(fd);
        if (!fdStat.isFile()) {
          unexpected.push({ path: relPath, kind: 'other' });
          continue;
        }
        const hash = crypto.createHash('sha256');
        const scratch = Buffer.allocUnsafe(65536);
        let size = 0;
        while (true) {
          const bytesRead = fs.readSync(fd, scratch, 0, scratch.length, null);
          if (bytesRead === 0) break;
          size += bytesRead;
          hash.update(scratch.subarray(0, bytesRead));
        }
        files.push({ path: relPath, size, sha256: hash.digest('hex') });
      } catch (err) {
        unexpected.push({ path: relPath, kind: err?.code ?? 'unreadable' });
      } finally {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    }
  };

  walk(workspaceDir, '');
  dirs.sort(cmpCodeUnit);
  files.sort((a, b) => cmpCodeUnit(a.path, b.path));
  unexpected.sort((a, b) => cmpCodeUnit(a.path, b.path));
  return { schema: SCHEMA_VERSION, dirs, files, unexpected };
}

function writeManifestFile(realRoot, relPath, manifest) {
  const absPath = path.join(realRoot, relPath);
  const tmpPath = `${absPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    chmodFile0600(tmpPath);
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }
  return absPath;
}

function diffWorkspaceManifests(baseline, current) {
  const codes = new Set();
  const detailLines = [];

  if (current.unexpected.length > 0) {
    codes.add('NONGIT_SYMLINK_OR_SPECIAL');
    for (const item of current.unexpected) {
      detailLines.push(`unexpected (${item.kind}): ${item.path}`);
    }
  }

  const baseDirs = new Set(baseline.dirs ?? []);
  const currDirs = new Set(current.dirs ?? []);
  for (const d of currDirs) {
    if (!baseDirs.has(d)) {
      codes.add('NONGIT_DIR_CHANGED');
      detailLines.push(`added dir: ${d}`);
    }
  }
  for (const d of baseDirs) {
    if (!currDirs.has(d)) {
      codes.add('NONGIT_DIR_CHANGED');
      detailLines.push(`deleted dir: ${d}`);
    }
  }

  const baseFiles = new Map((baseline.files ?? []).map((f) => [f.path, f]));
  const currFiles = new Map((current.files ?? []).map((f) => [f.path, f]));
  for (const [p, curr] of currFiles) {
    const base = baseFiles.get(p);
    if (!base) {
      codes.add('NONGIT_ADDED_FILE');
      detailLines.push(`added file: ${p}`);
    } else if (base.size !== curr.size || base.sha256 !== curr.sha256) {
      codes.add('NONGIT_MODIFIED_FILE');
      detailLines.push(`modified file: ${p}`);
    }
  }
  for (const p of baseFiles.keys()) {
    if (!currFiles.has(p)) {
      codes.add('NONGIT_DELETED_FILE');
      detailLines.push(`deleted file: ${p}`);
    }
  }

  const findingCodes = [...codes].sort(cmpCodeUnit);
  detailLines.sort(cmpCodeUnit);
  return {
    clean: findingCodes.length === 0,
    findingCodes,
    detailLines,
  };
}

const HOST_SEAT_ID_REGEX = /^seat-([1-9]\d*)$/;

function validateHostSeats({ mode, seats, hostSeats }) {
  if (!Array.isArray(hostSeats)) {
    throw new GuardError('INVALID_ARGS', 'hostSeats must be an array of seat IDs.');
  }
  const hostSeatSet = new Set();
  if (hostSeats.length === 0) {
    return hostSeatSet;
  }
  if (mode !== 'git') {
    throw new GuardError(
      'INVALID_HOST_SEAT',
      `Flag --host-seat is only supported in git mode (got mode "${sanitizeSingleLine(String(mode))}").`,
    );
  }
  for (const rawSeatId of hostSeats) {
    if (typeof rawSeatId !== 'string') {
      throw new GuardError(
        'INVALID_HOST_SEAT',
        `Invalid --host-seat value "${sanitizeSingleLine(String(rawSeatId))}"; expected seat-1..seat-${seats}.`,
      );
    }
    const match = HOST_SEAT_ID_REGEX.exec(rawSeatId);
    if (!match) {
      throw new GuardError(
        'INVALID_HOST_SEAT',
        `Invalid --host-seat "${sanitizeSingleLine(rawSeatId)}"; expected seat-1..seat-${seats}.`,
      );
    }
    const seatIndex = Number(match[1]);
    if (!Number.isSafeInteger(seatIndex) || seatIndex < 1 || seatIndex > seats) {
      throw new GuardError(
        'INVALID_HOST_SEAT',
        `Out-of-range --host-seat "${sanitizeSingleLine(rawSeatId)}"; expected seat-1..seat-${seats}.`,
      );
    }
    if (hostSeatSet.has(rawSeatId)) {
      throw new GuardError(
        'INVALID_HOST_SEAT',
        `Duplicate --host-seat "${sanitizeSingleLine(rawSeatId)}".`,
      );
    }
    hostSeatSet.add(rawSeatId);
  }
  return hostSeatSet;
}

export async function prepareRun({
  mode,
  seats,
  cwd = process.cwd(),
  diffBase = null,
  stageDiff = false,
  targets = [],
  hostSeats = [],
  _securityGuard = { runSnapshot },
} = {}) {
  if (!VALID_MODES.has(mode)) {
    throw new GuardError('INVALID_MODE', `Invalid --mode "${sanitizeSingleLine(String(mode))}"; expected "git", "nongit", or "proposal".`);
  }
  if (!Number.isInteger(seats) || seats < MIN_SEATS || seats > MAX_SEATS) {
    throw new GuardError('INVALID_SEATS', `Invalid --seats "${String(seats)}"; expected integer ${MIN_SEATS}..${MAX_SEATS}.`);
  }
  if (!Array.isArray(targets)) {
    throw new GuardError('INVALID_ARGS', 'targets must be an array of paths.');
  }
  const hostSeatSet = validateHostSeats({ mode, seats, hostSeats });

  let repoRoot = null;
  let baseSha = null;
  let headSha = null;
  let effectiveBase = null;
  let isShallow = false;
  let normalizedTargets = [];
  let diffResult = null;
  let nongitPlan = null;

  if (mode === 'proposal') {
    if (diffBase !== null) {
      throw new GuardError('INVALID_ARGS', 'Flag --diff is not allowed in proposal mode.');
    }
    if (targets.length > 0) {
      throw new GuardError('INVALID_ARGS', 'Flag --target is not allowed in proposal mode.');
    }
  } else if (mode === 'nongit') {
    if (diffBase !== null) {
      throw new GuardError('INVALID_ARGS', 'Flag --diff is not allowed in nongit mode.');
    }
    if (stageDiff) {
      throw new GuardError('INVALID_ARGS', 'Flag --stage-diff is not allowed in nongit mode.');
    }
    nongitPlan = collectNongitStagePlan(cwd, targets);
    normalizedTargets = nongitPlan.stagedTargets.map((t) => t.sourcePath);
  } else {
    const ctx = resolveRepoContext(cwd);
    repoRoot = ctx.repoRoot;

    const headRes = runGit(['rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd: repoRoot,
      allowedExitCodes: [0, 1, 128],
    });
    const parsedHead = headRes.stdout.trim();
    if (headRes.status !== 0 || !parsedHead) {
      throw new GuardError(
        'UNBORN_HEAD',
        'Repository HEAD does not point to a commit (unborn branch). Create an initial commit before reviewing.',
        EXIT_CODES.FAIL,
      );
    }
    headSha = parsedHead;

    const statusRes = runGit(['status', '--porcelain=v1', '-z', '-uall'], { cwd: repoRoot });
    if (statusRes.stdout && statusRes.stdout.length > 0) {
      throw new GuardError(
        'DIRTY_WORKTREE',
        'Artifact Mode reviews committed HEAD only and refuses dirty or untracked non-ignored files. Commit (`git commit`) or stash (`git stash push -u`) your changes first.',
        EXIT_CODES.FAIL,
      );
    }

    normalizedTargets = validateGitTargets(repoRoot, headSha, targets);

    const shallowRes = runGit(['rev-parse', '--is-shallow-repository'], { cwd: repoRoot });
    isShallow = shallowRes.stdout.trim() === 'true';

    if (diffBase !== null) {
      let refs;
      try {
        refs = resolveBaseHead(repoRoot, { base: diffBase, head: 'HEAD', exactBase: false });
      } catch (err) {
        if (isShallow && err instanceof GuardError && (err.code === 'INVALID_REF' || err.code === 'NO_MERGE_BASE')) {
          throw new GuardError(
            err.code,
            `${err.message} (repository is shallow; fetch the base commit history or pass a reachable ref)`,
            EXIT_CODES.FAIL,
          );
        }
        throw err;
      }
      baseSha = refs.baseSha;
      headSha = refs.headSha;
      effectiveBase = refs.effectiveBase;
      diffResult = buildNumberedDiff(repoRoot, effectiveBase, headSha);
      if (diffResult.isEmpty) {
        throw new GuardError(
          'EMPTY_DIFF',
          `Diff between ${effectiveBase.slice(0, 12)} and ${headSha.slice(0, 12)} is empty; no clones were created.`,
          EXIT_CODES.FAIL,
        );
      }
    }
  }

  let runRoot = null;
  let runId = null;
  const createdSnapshots = [];
  let rootRemoved = false;
  const rollback = () => {
    while (createdSnapshots.length > 0) {
      cleanupSnapshotDir(createdSnapshots.pop());
    }
    if (!rootRemoved) {
      rootRemoved = true;
      removeRunRootSafe(runRoot);
    }
  };

  return withScopedSignalHandlers(
    () => {
      rollback();
    },
    async (getSignal) => {
      const checkInterrupted = () => {
        const sig = getSignal();
        if (sig) {
          throw new GuardError('INTERRUPTED', `Operation interrupted by ${sig}; rollback attempted.`);
        }
      };

      try {
        ({ runId, runRoot } = createRunRootDir());
        const seatsDir = path.join(runRoot, 'seats');
        fs.mkdirSync(seatsDir, { recursive: true });
        chmodDir0700(seatsDir);

        let diffPath = null;
        let diffBytes = 0;
        let shouldStageDiff = false;
        if (diffResult && !diffResult.isEmpty) {
          diffPath = DIFF_FILE_NAME;
          diffBytes = Buffer.byteLength(diffResult.patch, 'utf8');
          shouldStageDiff = Boolean(stageDiff) || diffBytes > DIFF_INLINE_CAP_BYTES;
          const absDiffPath = path.join(runRoot, diffPath);
          fs.writeFileSync(absDiffPath, diffResult.patch, 'utf8');
          chmodFile0600(absDiffPath);
        }

        const seatRecords = [];
        for (let i = 1; i <= seats; i += 1) {
          checkInterrupted();
          const seatId = `seat-${i}`;
          const isHostSeat = mode === 'git' && hostSeatSet.has(seatId);
          const relWorkspace = isHostSeat ? null : path.posix.join('seats', seatId, 'workspace');
          const relOutDir = path.posix.join('seats', seatId, 'out');
          const seatDir = path.join(seatsDir, seatId);
          const seatWorkspace = isHostSeat ? null : path.join(seatDir, 'workspace');
          const seatOutDir = path.join(seatDir, 'out');

          fs.mkdirSync(seatDir, { recursive: true });
          chmodDir0700(seatDir);
          fs.mkdirSync(seatOutDir, { recursive: true });
          chmodDir0700(seatOutDir);

          let r1SnapshotPath = null;
          let r1ManifestPath = null;
          let r1Status = 'PENDING';
          if (isHostSeat) {
            r1Status = 'HOST_MANAGED';
          } else if (mode === 'proposal') {
            fs.mkdirSync(seatWorkspace, { recursive: true });
            chmodDir0700(seatWorkspace);
          } else if (mode === 'nongit') {
            fs.mkdirSync(seatWorkspace, { recursive: true });
            chmodDir0700(seatWorkspace);
            for (const fileEntry of nongitPlan.stagedFiles) {
              checkInterrupted();
              const relDir = path.posix.dirname(fileEntry.stagedRelPath);
              if (relDir !== '.') {
                ensureDir0700(seatWorkspace, relDir);
              }
              const destPath = path.join(seatWorkspace, ...fileEntry.stagedRelPath.split('/'));
              fs.writeFileSync(destPath, fileEntry.buffer);
              chmodFile0600(destPath);
            }
            checkInterrupted();
            const manifest = captureWorkspaceManifest(seatWorkspace);
            r1ManifestPath = path.posix.join('seats', seatId, MANIFEST_R1_FILE_NAME);
            writeManifestFile(runRoot, r1ManifestPath, manifest);
            checkInterrupted();
          } else {
            const cloneFlag = isShallow ? '--no-local' : '--local';
            runGit(
              [
                'clone',
                cloneFlag,
                '--no-hardlinks',
                '--no-checkout',
                '--no-recurse-submodules',
                '--',
                repoRoot,
                seatWorkspace,
              ],
              { cwd: runRoot },
            );
            checkInterrupted();
            runGit(['-C', seatWorkspace, 'remote', 'remove', 'origin'], { cwd: runRoot });
            const checkoutFilterArgs = [
              '-c', 'filter.lfs.smudge=',
              '-c', 'filter.lfs.process=',
              '-c', 'filter.lfs.required=false',
              ...getDisabledFilterArgs(seatWorkspace),
            ];
            runGit(
              ['-C', seatWorkspace, ...checkoutFilterArgs, 'checkout', '--detach', headSha],
              { cwd: runRoot },
            );
            if (shouldStageDiff) {
              const stagedDiffPath = path.join(seatWorkspace, STAGED_DIFF_FILE_NAME);
              fs.writeFileSync(stagedDiffPath, diffResult.patch, 'utf8');
              chmodFile0600(stagedDiffPath);
            }
            checkInterrupted();
            const snap = await _securityGuard.runSnapshot({ cwd: seatWorkspace, mode: 'read-only' });
            if (snap?.snapshotPath) {
              createdSnapshots.push(snap.snapshotPath);
              r1SnapshotPath = snap.snapshotPath;
            }
            checkInterrupted();
          }

          seatRecords.push({
            seatId,
            isHostSeat,
            workspace: relWorkspace,
            outDir: relOutDir,
            outDirR2: null,
            r1SnapshotPath,
            r2SnapshotPath: null,
            r1ManifestPath,
            r2ManifestPath: null,
            r1Status,
            r2Status: null,
          });
        }

        const meta = {
          schema: SCHEMA_VERSION,
          runId,
          mode,
          repoRoot,
          baseSha,
          headSha,
          effectiveBase,
          diffPath,
          diffBytes,
          diffStaged: shouldStageDiff,
          targets: normalizedTargets,
          ...(mode === 'nongit'
            ? {
                sourceMap: nongitPlan.sourceMap,
                stagedTargets: nongitPlan.stagedTargets,
                stagedFileCount: nongitPlan.stagedFiles.length,
                stagedTotalBytes: nongitPlan.stagedTotalBytes,
                skippedCount: nongitPlan.skippedCount,
                skippedByReason: nongitPlan.skippedByReason,
              }
            : {}),
          seats: seatRecords,
        };
        saveMeta(runRoot, meta);

        const cleanupCommand = buildCleanupCommand(runRoot);
        const summary = `Prepared ${mode} run ${runId} with ${seats} seat(s) at ${runRoot}.`;
        const payload = buildJsonEnvelope({
          check: CHECK_NAME,
          status: 'PREPARED',
          summary,
          base: effectiveBase,
          head: headSha,
          findings: [],
          error: null,
          extra: {
            subcommand: 'prepare',
            runId,
            runRoot,
            mode,
            isShallow,
            diffPath,
            diffBytes,
            diffStaged: shouldStageDiff,
            targets: normalizedTargets,
            ...(mode === 'nongit'
              ? {
                  stagedFileCount: nongitPlan.stagedFiles.length,
                  stagedTotalBytes: nongitPlan.stagedTotalBytes,
                  skippedCount: nongitPlan.skippedCount,
                  skippedByReason: nongitPlan.skippedByReason,
                  skipped: nongitPlan.skipped,
                  sourceMap: nongitPlan.sourceMap,
                  stagedTargets: nongitPlan.stagedTargets,
                }
              : {}),
            seats: seatRecords.map((s) => ({
              seatId: s.seatId,
              isHostSeat: s.isHostSeat,
              workspace: s.workspace,
              outDir: s.outDir,
              r1Status: s.r1Status,
            })),
            cleanupCommand,
          },
        });
        return { exitCode: EXIT_CODES.OK, payload };
      } catch (err) {
        rollback();
        throw err;
      }
    },
  );
}

export async function prepareRound2Run({
  runRoot,
  seatIds,
  _securityGuard = { runSnapshot },
} = {}) {
  const { realRoot } = validateRunRoot(runRoot);
  const meta = loadMeta(realRoot);

  if (!VALID_MODES.has(meta.mode)) {
    throw new GuardError('INVALID_MODE', `prepare-round2 does not support mode "${sanitizeSingleLine(String(meta.mode))}".`, EXIT_CODES.FAIL);
  }
  if (!Array.isArray(seatIds) || seatIds.length === 0) {
    throw new GuardError('INVALID_ARGS', 'At least one --seat <seatId> is required for prepare-round2.');
  }

  const seen = new Set();
  const targetSeats = [];
  for (const seatId of seatIds) {
    if (seen.has(seatId)) {
      throw new GuardError('INVALID_ARGS', `Duplicate --seat "${sanitizeSingleLine(String(seatId))}".`);
    }
    seen.add(seatId);
    const seat = meta.seats.find((s) => s.seatId === seatId);
    if (!seat) {
      throw new GuardError('UNKNOWN_SEAT', `Unknown seat "${sanitizeSingleLine(String(seatId))}" in ${realRoot}.`, EXIT_CODES.FAIL);
    }
    const isHostSeat = meta.mode === 'git' && seat.isHostSeat === true;
    if (isHostSeat) {
      if (seat.r1Status !== 'HOST_MANAGED') {
        throw new GuardError(
          'SEAT_NOT_CLEAN',
          `Host-managed seat "${seat.seatId}" has unexpected r1Status "${seat.r1Status}" (expected "HOST_MANAGED").`,
          EXIT_CODES.FAIL,
        );
      }
    } else if (seat.r1Status !== 'CLEAN') {
      throw new GuardError(
        'SEAT_NOT_CLEAN',
        `Seat "${seat.seatId}" cannot enter Round 2 because r1Status is "${seat.r1Status}" (must be "CLEAN").`,
        EXIT_CODES.FAIL,
      );
    }
    if (
      seat.r2Status !== null ||
      seat.outDirR2 !== null ||
      seat.r2SnapshotPath !== null ||
      (seat.r2ManifestPath !== null && seat.r2ManifestPath !== undefined)
    ) {
      throw new GuardError(
        'ALREADY_PREPARED_R2',
        `Seat "${seat.seatId}" is already prepared for Round 2 (r2Status: "${seat.r2Status}").`,
        EXIT_CODES.FAIL,
      );
    }
    if (isHostSeat) {
      targetSeats.push({ seat, seatWorkspace: null, isHostSeat: true });
      continue;
    }
    const seatWorkspace = path.resolve(realRoot, seat.workspace);
    if (!isInsideOrEqual(seatWorkspace, realRoot) || seatWorkspace === realRoot) {
      throw new GuardError('INVALID_META', `Seat "${seat.seatId}" workspace escapes run root.`, EXIT_CODES.FAIL);
    }
    let wsStat;
    try {
      wsStat = fs.lstatSync(seatWorkspace);
    } catch {
      throw new GuardError('SEAT_WORKSPACE_MISSING', `Seat "${seat.seatId}" workspace is missing: ${seatWorkspace}`, EXIT_CODES.FAIL);
    }
    if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
      throw new GuardError('INVALID_META', `Seat "${seat.seatId}" workspace must be a real non-symlink directory.`, EXIT_CODES.FAIL);
    }
    if (meta.mode === 'proposal') {
      let entries;
      try {
        entries = fs.readdirSync(seatWorkspace);
      } catch (err) {
        throw new GuardError(
          'SEAT_NOT_CLEAN',
          `Proposal seat "${seat.seatId}" workspace could not be inspected: ${err.message}`,
          EXIT_CODES.FAIL,
        );
      }
      if (entries.length > 0) {
        throw new GuardError(
          'SEAT_NOT_CLEAN',
          `Proposal seat "${seat.seatId}" workspace is not empty and cannot enter Round 2.`,
          EXIT_CODES.FAIL,
        );
      }
    }
    targetSeats.push({ seat, seatWorkspace, isHostSeat: false });
  }

  const createdSnapshots = [];
  const createdDirs = [];
  const createdFiles = [];
  try {
    const updatedSummaries = [];
    for (const { seat, seatWorkspace, isHostSeat } of targetSeats) {
      const relOutDirR2 = path.posix.join('seats', seat.seatId, 'out-r2');
      const absOutDirR2 = path.join(realRoot, 'seats', seat.seatId, 'out-r2');
      fs.mkdirSync(absOutDirR2, { recursive: true });
      chmodDir0700(absOutDirR2);
      createdDirs.push(absOutDirR2);

      if (isHostSeat) {
        seat.outDirR2 = relOutDirR2;
        seat.r2SnapshotPath = null;
        seat.r2ManifestPath = null;
        seat.r2Status = 'HOST_MANAGED';
      } else if (meta.mode === 'proposal') {
        seat.outDirR2 = relOutDirR2;
        seat.r2SnapshotPath = null;
        seat.r2ManifestPath = null;
        seat.r2Status = 'PENDING';
      } else if (meta.mode === 'nongit') {
        const manifest = captureWorkspaceManifest(seatWorkspace);
        const relManifestR2 = path.posix.join('seats', seat.seatId, MANIFEST_R2_FILE_NAME);
        const absManifestR2 = writeManifestFile(realRoot, relManifestR2, manifest);
        createdFiles.push(absManifestR2);

        seat.outDirR2 = relOutDirR2;
        seat.r2SnapshotPath = null;
        seat.r2ManifestPath = relManifestR2;
        seat.r2Status = 'PENDING';
      } else {
        const snap = await _securityGuard.runSnapshot({ cwd: seatWorkspace, mode: 'read-only' });
        if (snap?.snapshotPath) {
          createdSnapshots.push(snap.snapshotPath);
        }

        seat.outDirR2 = relOutDirR2;
        seat.r2SnapshotPath = snap?.snapshotPath ?? null;
        seat.r2Status = 'PENDING';
      }
      updatedSummaries.push({
        seatId: seat.seatId,
        isHostSeat,
        workspace: seat.workspace,
        outDirR2: seat.outDirR2,
        r2Status: seat.r2Status,
      });
    }

    saveMeta(realRoot, meta);

    const cleanupCommand = buildCleanupCommand(realRoot);
    const hostCount = targetSeats.filter((t) => t.isHostSeat).length;
    const nonHostCount = targetSeats.length - hostCount;
    const kindLabel = meta.mode === 'proposal'
      ? 'empty workspaces'
      : meta.mode === 'nongit'
        ? 'staged workspaces'
        : 'clones';
    const summary = hostCount === 0
      ? `Prepared Round 2 for ${updatedSummaries.length} seat(s) reusing verified CLEAN ${kindLabel}.`
      : nonHostCount === 0
        ? `Prepared Round 2 for ${hostCount} host-managed seat(s) (no clones or snapshots).`
        : `Prepared Round 2 for ${updatedSummaries.length} seat(s) (${nonHostCount} reusing verified CLEAN ${kindLabel}, ${hostCount} host-managed).`;
    const payload = buildJsonEnvelope({
      check: CHECK_NAME,
      status: 'PREPARED_ROUND2',
      summary,
      base: meta.effectiveBase,
      head: meta.headSha,
      findings: [],
      error: null,
      extra: {
        subcommand: 'prepare-round2',
        runId: meta.runId,
        runRoot: realRoot,
        seats: updatedSummaries,
        cleanupCommand,
      },
    });
    return { exitCode: EXIT_CODES.OK, payload };
  } catch (err) {
    while (createdSnapshots.length > 0) {
      cleanupSnapshotDir(createdSnapshots.pop());
    }
    while (createdFiles.length > 0) {
      try {
        fs.rmSync(createdFiles.pop(), { force: true });
      } catch {
        // Best-effort rollback of manifest-r2 file.
      }
    }
    while (createdDirs.length > 0) {
      try {
        fs.rmSync(createdDirs.pop(), RM_OPTIONS);
      } catch {
        // Best-effort rollback of out-r2 directory.
      }
    }
    throw err;
  }
}

export async function verifySeat({
  runRoot,
  seatId,
  round = 1,
  _securityGuard = { runVerify },
} = {}) {
  if (round !== 1 && round !== 2) {
    throw new GuardError('INVALID_ROUND', `Invalid --round "${String(round)}"; expected 1 or 2.`);
  }
  const { realRoot } = validateRunRoot(runRoot);
  const meta = loadMeta(realRoot);

  const seat = meta.seats.find((s) => s.seatId === seatId);
  if (!seat) {
    throw new GuardError('UNKNOWN_SEAT', `Unknown seat "${sanitizeSingleLine(String(seatId))}" in ${realRoot}.`);
  }
  if (meta.mode === 'git' && (seat.isHostSeat === true || seat.r1Status === 'HOST_MANAGED')) {
    throw new GuardError(
      'HOST_MANAGED_SEAT',
      `Seat "${seat.seatId}" is host-managed in git mode and has no clone workspace or snapshot to verify. Wrap host-subagent seats directly with security-guard.mjs on <repoRoot>.`,
      EXIT_CODES.FAIL,
    );
  }

  const statusKey = round === 1 ? 'r1Status' : 'r2Status';
  const snapKey = round === 1 ? 'r1SnapshotPath' : 'r2SnapshotPath';

  if (round === 2 && seat.r2Status === null) {
    throw new GuardError('ROUND2_NOT_PREPARED', `Seat "${seat.seatId}" has not been prepared for Round 2.`, EXIT_CODES.FAIL);
  }
  if (seat[statusKey] !== 'PENDING') {
    throw new GuardError(
      'ALREADY_VERIFIED',
      `Seat "${seat.seatId}" round ${round} was already verified (status: ${seat[statusKey]}).`,
      EXIT_CODES.FAIL,
    );
  }

  const seatWorkspace = path.resolve(realRoot, seat.workspace);
  if (!isInsideOrEqual(seatWorkspace, realRoot) || seatWorkspace === realRoot) {
    throw new GuardError('INVALID_META', `Seat "${seat.seatId}" workspace escapes run root.`, EXIT_CODES.FAIL);
  }

  let status;
  let exitCode;
  let guardExitCode = null;
  let guardFindings = [];
  let forensic = null;

  if (meta.mode === 'proposal') {
    let entries;
    let wsError = null;
    try {
      const wsStat = fs.lstatSync(seatWorkspace);
      if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
        wsError = 'Seat workspace is no longer a real directory.';
        entries = null;
      } else {
        entries = fs.readdirSync(seatWorkspace);
      }
    } catch (err) {
      wsError = `Failed to inspect proposal workspace: ${err.message}`;
      entries = null;
    }

    if (wsError || entries.length > 0) {
      status = 'DISQUALIFIED_WRITE';
      exitCode = EXIT_CODES.FAIL;
      guardFindings = [wsError ? 'WORKSPACE_TAMPERED' : 'PROPOSAL_DIR_NOT_EMPTY'];
      const detail = wsError ?? `entries:\n${entries.join('\n')}`;
      forensic = {
        findingCodes: guardFindings,
        status: boundForensicExcerpt(detail, 1536),
        diffStat: '',
        excerpt: boundForensicExcerpt(`codes: ${guardFindings.join(', ')}\n${detail}`, MAX_FORENSIC_BYTES),
      };
    } else {
      status = 'CLEAN';
      exitCode = EXIT_CODES.OK;
    }
  } else if (meta.mode === 'nongit') {
    const manifestKey = round === 1 ? 'r1ManifestPath' : 'r2ManifestPath';
    const manifestRel = seat[manifestKey];
    if (!manifestRel || typeof manifestRel !== 'string') {
      throw new GuardError('MANIFEST_MISSING', `Seat "${seat.seatId}" round ${round} is missing ${manifestKey} in meta.json.`);
    }
    const absManifest = path.resolve(realRoot, manifestRel);
    if (!isInsideOrEqual(absManifest, realRoot) || absManifest === realRoot) {
      throw new GuardError('INVALID_META', `Seat "${seat.seatId}" manifest path escapes run root.`, EXIT_CODES.FAIL);
    }
    let manifestStat;
    try {
      manifestStat = fs.lstatSync(absManifest);
    } catch {
      throw new GuardError('MANIFEST_MISSING', `Seat "${seat.seatId}" round ${round} manifest file is missing: ${absManifest}`);
    }
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      throw new GuardError('INVALID_META', `Seat "${seat.seatId}" manifest must be a regular non-symlink file.`, EXIT_CODES.FAIL);
    }
    let realManifest;
    let realRootNative;
    try {
      realManifest = realpathNative(absManifest);
      realRootNative = realpathNative(realRoot);
    } catch (err) {
      throw new GuardError('INVALID_META', `Seat "${seat.seatId}" manifest cannot be resolved: ${err?.code ?? err?.message}`, EXIT_CODES.FAIL);
    }
    if (!isInsideOrEqual(realManifest, realRootNative) || foldCase(realManifest) === foldCase(realRootNative)) {
      throw new GuardError('INVALID_META', `Seat "${seat.seatId}" manifest path escapes run root.`, EXIT_CODES.FAIL);
    }

    let unexpectedError = false;
    try {
      let baseline;
      try {
        baseline = JSON.parse(fs.readFileSync(realManifest, 'utf8'));
      } catch (err) {
        unexpectedError = true;
        throw new GuardError('INVALID_META', `Manifest JSON is invalid for seat "${seat.seatId}": ${err.message}`);
      }
      if (
        !baseline ||
        typeof baseline !== 'object' ||
        Array.isArray(baseline) ||
        baseline.schema !== SCHEMA_VERSION ||
        !Array.isArray(baseline.files) ||
        !Array.isArray(baseline.dirs)
      ) {
        unexpectedError = true;
        throw new GuardError('INVALID_META', `Manifest does not match schema ${SCHEMA_VERSION} for seat "${seat.seatId}".`);
      }

      let current;
      try {
        current = captureWorkspaceManifest(seatWorkspace);
      } catch (err) {
        if (err?.code === 'WORKSPACE_TAMPERED') {
          status = 'DISQUALIFIED_WRITE';
          exitCode = EXIT_CODES.FAIL;
          guardExitCode = SECURITY_EXIT_CODES.REVIEWER_WRITE;
          guardFindings = ['WORKSPACE_TAMPERED'];
          const detailText = sanitizeSingleLine(err.message);
          forensic = {
            findingCodes: guardFindings,
            status: boundForensicExcerpt(detailText, 1536),
            diffStat: '',
            excerpt: boundForensicExcerpt(`codes: ${guardFindings.join(', ')}\n${detailText}`, MAX_FORENSIC_BYTES),
          };
        } else {
          unexpectedError = true;
          throw err;
        }
      }

      if (current !== undefined) {
        const diff = diffWorkspaceManifests(baseline, current);
        if (diff.clean) {
          status = 'CLEAN';
          exitCode = EXIT_CODES.OK;
          guardExitCode = SECURITY_EXIT_CODES.CLEAN;
        } else {
          status = 'DISQUALIFIED_WRITE';
          exitCode = EXIT_CODES.FAIL;
          guardExitCode = SECURITY_EXIT_CODES.REVIEWER_WRITE;
          guardFindings = diff.findingCodes;
          const detailText = diff.detailLines.join('\n');
          forensic = {
            findingCodes: guardFindings,
            status: boundForensicExcerpt(detailText, 1536),
            diffStat: '',
            excerpt: boundForensicExcerpt(`codes: ${guardFindings.join(', ')}\n${detailText}`, MAX_FORENSIC_BYTES),
          };
        }
      }
    } finally {
      try {
        fs.rmSync(realManifest, { force: true });
      } catch {
        // Best-effort manifest removal after verification.
      }
      if (unexpectedError) {
        seat[statusKey] = 'ERROR';
        try {
          saveMeta(realRoot, meta);
        } catch {
          // Preserve original error.
        }
      }
    }
  } else {
    const snapshotPath = seat[snapKey];
    if (!snapshotPath) {
      throw new GuardError('SNAPSHOT_MISSING', `Seat "${seat.seatId}" round ${round} is missing snapshotPath in meta.json.`);
    }

    let unexpectedError = false;
    try {
      let guardResult = null;
      try {
        guardResult = await _securityGuard.runVerify({
          cwd: seatWorkspace,
          mode: 'read-only',
          snapshotPath,
          deleteSnapshot: true,
        });
      } catch (err) {
        if (err?.code === 'NOT_A_GIT_REPO' || err?.code === 'BARE_REPO_UNSUPPORTED') {
          status = 'DISQUALIFIED_WRITE';
          exitCode = EXIT_CODES.FAIL;
          guardFindings = [err.code];
          forensic = captureForensics(seatWorkspace, guardFindings, err.message);
        } else {
          unexpectedError = true;
          throw err;
        }
      }

      if (guardResult !== null) {
        guardExitCode = guardResult.guardExitCode;
        if (guardResult.guardExitCode === SECURITY_EXIT_CODES.CLEAN) {
          status = 'CLEAN';
          exitCode = EXIT_CODES.OK;
        } else if (guardResult.guardExitCode === SECURITY_EXIT_CODES.REVIEWER_WRITE) {
          status = 'DISQUALIFIED_WRITE';
          exitCode = EXIT_CODES.FAIL;
          guardFindings = (guardResult.findings ?? []).map((f) => f.code).filter(Boolean);
          forensic = captureForensics(seatWorkspace, guardFindings);
        } else {
          unexpectedError = true;
          throw new GuardError(
            'UNEXPECTED_GUARD_EXIT',
            `Unexpected security-guard exit code: ${String(guardResult.guardExitCode)}`,
          );
        }
      }
    } finally {
      cleanupSnapshotDir(snapshotPath);
      if (unexpectedError) {
        seat[statusKey] = 'ERROR';
        try {
          saveMeta(realRoot, meta);
        } catch {
          // Preserve original error.
        }
      }
    }
  }

  seat[statusKey] = status;
  saveMeta(realRoot, meta);

  const summary = status === 'CLEAN'
    ? `Seat ${seat.seatId} round ${round} verified CLEAN.`
    : `Seat ${seat.seatId} round ${round} DISQUALIFIED_WRITE (${guardFindings.join(', ') || 'write detected'}).`;

  const payload = buildJsonEnvelope({
    check: CHECK_NAME,
    status,
    summary,
    base: meta.effectiveBase,
    head: meta.headSha,
    findings: [],
    error: null,
    extra: {
      subcommand: 'verify',
      runId: meta.runId,
      runRoot: realRoot,
      seatId: seat.seatId,
      round,
      mode: meta.mode,
      guardExitCode,
      guardFindings,
      forensic,
    },
  });
  return { exitCode, payload };
}

export async function cleanupRun({ runRoot } = {}) {
  const { realRoot } = validateRunRoot(runRoot);

  return withScopedSignalHandlers(
    () => {
      // Allow current cleanup steps to unwind; signal triggers error after finally.
    },
    async () => {
      const meta = tryLoadMeta(realRoot);
      const metaUnreadable = meta === null;
      const snapshotPaths = new Set();
      if (meta) {
        for (const seat of meta.seats) {
          if (seat?.r1SnapshotPath) snapshotPaths.add(seat.r1SnapshotPath);
          if (seat?.r2SnapshotPath) snapshotPaths.add(seat.r2SnapshotPath);
        }
      }

      const cleanedSnapshots = [];
      const survivingPaths = [];

      for (const snapPath of snapshotPaths) {
        const res = cleanupSnapshotDir(snapPath);
        if (res.cleaned) {
          if (res.path) cleanedSnapshots.push(res.path);
        } else if (res.path) {
          survivingPaths.push(res.path);
        }
      }

      let rootRemoved = false;
      try {
        fs.rmSync(realRoot, RM_OPTIONS);
        try {
          fs.lstatSync(realRoot);
          rootRemoved = false;
        } catch (err) {
          rootRemoved = err?.code === 'ENOENT';
        }
      } catch {
        rootRemoved = false;
      }

      if (!rootRemoved) {
        survivingPaths.push(realRoot);
      }

      const complete = survivingPaths.length === 0 && !metaUnreadable;
      const status = complete ? 'CLEANED' : 'CLEANUP_INCOMPLETE';
      const warningCode = metaUnreadable ? 'META_UNREADABLE' : null;
      const manualDeleteCommand = survivingPaths.length === 0 ? null : buildManualDeleteCommand(survivingPaths);
      const summary = complete
        ? `Cleaned run root ${realRoot} and ${cleanedSnapshots.length} snapshot reference(s).`
        : metaUnreadable
          ? `Cleanup incomplete: meta.json was missing or unreadable, so external security-guard snapshot directories could not be enumerated${survivingPaths.length > 0 ? ` (${survivingPaths.length} surviving path(s))` : ''}.`
          : `Cleanup incomplete; ${survivingPaths.length} path(s) survived.`;

      const payload = buildJsonEnvelope({
        check: CHECK_NAME,
        status,
        summary,
        base: meta?.effectiveBase ?? null,
        head: meta?.headSha ?? null,
        findings: [],
        error: null,
        extra: {
          subcommand: 'cleanup',
          runId: meta?.runId ?? null,
          runRoot: realRoot,
          cleanedSnapshots,
          survivingPaths,
          metaUnreadable,
          ...(warningCode ? { warningCode } : {}),
          manualDeleteCommand,
        },
      });
      return { exitCode: complete ? EXIT_CODES.OK : EXIT_CODES.FAIL, payload };
    },
  );
}

function checkGitTopLevelContains(dirToCheck, resolvedOutPath, { directAncestor = false } = {}) {
  let res;
  try {
    res = runGit(['-C', dirToCheck, 'rev-parse', '--show-toplevel'], {
      cwd: dirToCheck,
      allowedExitCodes: [0, 128],
    });
  } catch (err) {
    if (err?.code === 'GIT_NOT_FOUND' || err?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  if (res.status === 0) {
    const topRaw = res.stdout.trim();
    if (topRaw) {
      let topReal = path.resolve(dirToCheck, topRaw);
      try {
        topReal = realpathNative(topReal);
      } catch {
        // Keep resolved git toplevel path if realpath fails.
      }
      if (directAncestor || isInsideOrEqual(resolvedOutPath, topReal)) {
        return topReal;
      }
    }
  }
  let gitDirRes;
  try {
    gitDirRes = runGit(['-C', dirToCheck, 'rev-parse', '--is-inside-git-dir'], {
      cwd: dirToCheck,
      allowedExitCodes: [0, 128],
    });
  } catch (err) {
    if (err?.code === 'GIT_NOT_FOUND' || err?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  if (gitDirRes.status === 0 && gitDirRes.stdout.trim() === 'true') {
    return dirToCheck;
  }
  return null;
}

export function validateOutDir({ path: targetPath, repoCwd = null } = {}) {
  if (typeof targetPath !== 'string' || targetPath.length === 0 || targetPath.includes('\0')) {
    throw new GuardError('INVALID_OUT_DIR', 'Missing or invalid --path value.', EXIT_CODES.FAIL);
  }
  const absTarget = path.resolve(targetPath);

  let targetStat = null;
  try {
    targetStat = fs.lstatSync(absTarget);
  } catch (err) {
    if (err?.code === 'ENOTDIR') {
      throw new GuardError('INVALID_OUT_DIR', `Output path traverses a non-directory entry: ${absTarget}`, EXIT_CODES.FAIL);
    }
    if (err?.code !== 'ENOENT') {
      throw new GuardError('INVALID_OUT_DIR', `Cannot inspect output path "${absTarget}": ${err.message}`, EXIT_CODES.FAIL);
    }
  }

  if (targetStat) {
    if (targetStat.isSymbolicLink()) {
      throw new GuardError('SYMLINK_REJECTED', `Output path must not be a symlink: ${absTarget}`, EXIT_CODES.FAIL);
    }
    if (!targetStat.isDirectory()) {
      throw new GuardError('INVALID_OUT_DIR', `Output path must be missing or an empty directory (not a file): ${absTarget}`, EXIT_CODES.FAIL);
    }
    const entries = fs.readdirSync(absTarget);
    if (entries.length > 0) {
      throw new GuardError('OUT_DIR_NOT_EMPTY', `Output directory is not empty: ${absTarget}`, EXIT_CODES.FAIL);
    }
  }

  let ancestor = absTarget;
  let ancestorStat = null;
  const belowParts = [];
  while (true) {
    try {
      ancestorStat = fs.lstatSync(ancestor);
      break;
    } catch (err) {
      if (err?.code === 'ENOTDIR') {
        throw new GuardError('INVALID_OUT_DIR', `Output path traverses a non-directory entry: ${absTarget}`, EXIT_CODES.FAIL);
      }
      if (err?.code !== 'ENOENT') {
        throw new GuardError('INVALID_OUT_DIR', `Cannot inspect ancestor "${ancestor}": ${err.message}`, EXIT_CODES.FAIL);
      }
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) {
      throw new GuardError('INVALID_OUT_DIR', `Unable to locate existing ancestor for: ${absTarget}`, EXIT_CODES.FAIL);
    }
    belowParts.unshift(path.basename(ancestor));
    ancestor = parent;
  }

  let ancestorReal;
  try {
    ancestorReal = realpathNative(ancestor);
  } catch (err) {
    if (ancestorStat?.isSymbolicLink()) {
      throw new GuardError('SYMLINK_REJECTED', `Ancestor symlink cannot be resolved: ${ancestor}`, EXIT_CODES.FAIL);
    }
    throw new GuardError('INVALID_OUT_DIR', `Cannot resolve ancestor "${ancestor}": ${err.message}`, EXIT_CODES.FAIL);
  }
  let walk = ancestorReal;
  for (const seg of belowParts) {
    walk = path.join(walk, seg);
    let segStat;
    try {
      segStat = fs.lstatSync(walk);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      if (err?.code === 'ENOTDIR') {
        throw new GuardError('INVALID_OUT_DIR', `Output path traverses a non-directory entry: ${walk}`, EXIT_CODES.FAIL);
      }
      throw new GuardError('INVALID_OUT_DIR', `Cannot inspect path segment "${walk}": ${err.message}`, EXIT_CODES.FAIL);
    }
    if (segStat.isSymbolicLink()) {
      throw new GuardError('SYMLINK_REJECTED', `Symlink rejected below ancestor "${ancestorReal}": ${walk}`, EXIT_CODES.FAIL);
    }
  }

  const resolvedPath = path.join(ancestorReal, ...belowParts);

  const ancestorRepo = checkGitTopLevelContains(ancestorReal, resolvedPath, { directAncestor: true });
  if (ancestorRepo) {
    throw new GuardError(
      'OUT_DIR_IN_REPO',
      `Output path "${resolvedPath}" lies inside git repository "${ancestorRepo}". Choose a directory outside all git repositories.`,
      EXIT_CODES.FAIL,
    );
  }

  if (repoCwd !== null) {
    let repoCwdReal;
    try {
      repoCwdReal = realpathNative(path.resolve(repoCwd));
    } catch (err) {
      throw new GuardError('INVALID_REPO_CWD', `Invalid --repo-cwd "${repoCwd}": ${err.message}`);
    }
    const suppliedRepo = checkGitTopLevelContains(repoCwdReal, resolvedPath);
    if (suppliedRepo) {
      throw new GuardError(
        'OUT_DIR_IN_REPO',
        `Output path "${resolvedPath}" lies inside repository "${suppliedRepo}". Choose a directory outside all git repositories.`,
        EXIT_CODES.FAIL,
      );
    }
  }

  const payload = buildJsonEnvelope({
    check: CHECK_NAME,
    status: 'VALID',
    summary: `Output path ${resolvedPath} is outside git repositories and available.`,
    base: null,
    head: null,
    findings: [],
    error: null,
    extra: {
      subcommand: 'validate-out-dir',
      path: resolvedPath,
      exists: targetStat !== null,
      ancestor: ancestorReal,
    },
  });
  return { exitCode: EXIT_CODES.OK, payload };
}

export function classifyPanel({ models } = {}) {
  if (!Array.isArray(models) || models.length === 0) {
    throw new GuardError('MISSING_MODELS', 'At least one --model <id> is required for classify-panel.');
  }

  const normalizedInputs = models.map((m) => (typeof m === 'string' && m.length > 0 ? m : null));
  const families = normalizedInputs.map((m) => (m === null ? null : normalizeModelFamily(m)));
  const confirmedFamilies = [...new Set(families.filter((f) => f !== null))].sort();
  const indeterminateCount = families.filter((f) => f === null).length;

  let badge;
  if (confirmedFamilies.length >= 2) {
    badge = indeterminateCount > 0
      ? `Cross-family: ${confirmedFamilies.length} confirmed families + ${indeterminateCount} indeterminate`
      : `Cross-family: ${confirmedFamilies.length} confirmed families`;
  } else if (confirmedFamilies.length === 1) {
    badge = indeterminateCount > 0
      ? `Same-family: correlated (${confirmedFamilies[0]}) + ${indeterminateCount} indeterminate`
      : `Same-family: correlated (${confirmedFamilies[0]})`;
  } else {
    badge = 'Indeterminate: potentially correlated';
  }

  const payload = buildJsonEnvelope({
    check: CHECK_NAME,
    status: 'CLASSIFIED',
    summary: badge,
    base: null,
    head: null,
    findings: [],
    error: null,
    extra: {
      subcommand: 'classify-panel',
      models: normalizedInputs,
      families,
      confirmedFamilies,
      indeterminateCount,
      badge,
    },
  });
  return { exitCode: EXIT_CODES.OK, payload };
}

function formatHumanOutput(payload) {
  const lines = [`${payload.status}: ${payload.check} — ${sanitizeSingleLine(payload.summary)}`];
  if (payload.subcommand === 'prepare' || payload.subcommand === 'prepare-round2') {
    lines.push(`runRoot: ${sanitizeSingleLine(payload.runRoot)}`);
    if (payload.diffPath) {
      lines.push(`diffPath: ${sanitizeSingleLine(payload.diffPath)}`);
    }
    if (payload.subcommand === 'prepare' && payload.mode === 'nongit') {
      lines.push(`stagedFiles: ${payload.stagedFileCount} (${payload.stagedTotalBytes} bytes), skipped: ${payload.skippedCount}`);
    }
    lines.push(`cleanup: ${payload.cleanupCommand}`);
  } else if (payload.subcommand === 'verify') {
    if (payload.guardFindings?.length > 0) {
      lines.push(`guardFindings: ${payload.guardFindings.map(sanitizeSingleLine).join(', ')}`);
    }
    if (payload.forensic?.excerpt) {
      lines.push(payload.forensic.excerpt);
    }
  } else if (payload.subcommand === 'cleanup') {
    if (payload.survivingPaths?.length > 0) {
      for (const p of payload.survivingPaths) {
        lines.push(`surviving: ${sanitizeSingleLine(p)}`);
      }
      if (payload.manualDeleteCommand) {
        lines.push(`manualDelete: ${payload.manualDeleteCommand}`);
      }
    }
  } else if (payload.subcommand === 'validate-out-dir') {
    lines.push(`path: ${sanitizeSingleLine(payload.path)}`);
  } else if (payload.subcommand === 'classify-panel') {
    lines.push(`badge: ${sanitizeSingleLine(payload.badge)}`);
    lines.push(`confirmedFamilies: ${payload.confirmedFamilies.join(', ') || 'none'}`);
    lines.push(`indeterminateCount: ${payload.indeterminateCount}`);
  }
  return lines.join('\n');
}

function hasHelpFlagBeforeSeparator(argv) {
  for (const token of argv) {
    if (token === '--') return false;
    if (token === '--help' || token === '-h') return true;
  }
  return false;
}

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr } = {},
) {
  const wantsJson = argv.includes('--json');
  try {
    if (hasHelpFlagBeforeSeparator(argv)) {
      stdout.write(USAGE);
      return EXIT_CODES.OK;
    }

    if (argv.length === 0) {
      throw new GuardError('MISSING_SUBCOMMAND', 'Missing subcommand. Run with --help for usage.');
    }

    const subcommand = argv[0];
    if (!SUBCOMMANDS.has(subcommand)) {
      throw new GuardError('UNKNOWN_SUBCOMMAND', `Unknown subcommand "${sanitizeSingleLine(subcommand)}". Run with --help for usage.`);
    }

    const rest = argv.slice(1);
    let result;

    if (subcommand === 'prepare') {
      const { flags } = parseArgs(rest, {
        booleanFlags: ['json', 'help', 'stage-diff'],
        valueFlags: ['mode', 'seats', 'cwd', 'diff'],
        repeatableFlags: ['target', 'host-seat'],
        aliases: { '-h': '--help' },
        allowPositionals: false,
      });
      if (flags.mode === undefined) {
        throw new GuardError('MISSING_MODE', 'Required flag --mode git|nongit|proposal is missing.');
      }
      if (flags.seats === undefined) {
        throw new GuardError('MISSING_SEATS', 'Required flag --seats <2..5> is missing.');
      }
      const seats = parseStrictInt(flags.seats, {
        code: 'INVALID_SEATS',
        label: '--seats',
        min: MIN_SEATS,
        max: MAX_SEATS,
      });
      result = await prepareRun({
        mode: flags.mode,
        seats,
        cwd: flags.cwd ?? process.cwd(),
        diffBase: flags.diff ?? null,
        stageDiff: Boolean(flags['stage-diff']),
        targets: flags.target,
        hostSeats: flags['host-seat'],
      });
      emitResult(result.payload, {
        json: flags.json,
        humanText: formatHumanOutput(result.payload),
        stdout,
        stderr,
      });
      return result.exitCode;
    }

    if (subcommand === 'prepare-round2') {
      const { flags } = parseArgs(rest, {
        booleanFlags: ['json', 'help'],
        valueFlags: ['run-root'],
        repeatableFlags: ['seat'],
        aliases: { '-h': '--help' },
        allowPositionals: false,
      });
      if (flags['run-root'] === undefined) {
        throw new GuardError('MISSING_RUN_ROOT', 'Required flag --run-root <dir> is missing.');
      }
      result = await prepareRound2Run({
        runRoot: flags['run-root'],
        seatIds: flags.seat,
      });
      emitResult(result.payload, {
        json: flags.json,
        humanText: formatHumanOutput(result.payload),
        stdout,
        stderr,
      });
      return result.exitCode;
    }

    if (subcommand === 'verify') {
      const { flags } = parseArgs(rest, {
        booleanFlags: ['json', 'help'],
        valueFlags: ['run-root', 'seat', 'round'],
        aliases: { '-h': '--help' },
        allowPositionals: false,
      });
      if (flags['run-root'] === undefined) {
        throw new GuardError('MISSING_RUN_ROOT', 'Required flag --run-root <dir> is missing.');
      }
      if (flags.seat === undefined) {
        throw new GuardError('MISSING_SEAT', 'Required flag --seat <seatId> is missing.');
      }
      const round = flags.round === undefined
        ? 1
        : parseStrictInt(flags.round, { code: 'INVALID_ROUND', label: '--round', min: 1, max: 2 });
      result = await verifySeat({
        runRoot: flags['run-root'],
        seatId: flags.seat,
        round,
      });
      emitResult(result.payload, {
        json: flags.json,
        humanText: formatHumanOutput(result.payload),
        stdout,
        stderr,
      });
      return result.exitCode;
    }

    if (subcommand === 'cleanup') {
      const { flags } = parseArgs(rest, {
        booleanFlags: ['json', 'help'],
        valueFlags: ['run-root'],
        aliases: { '-h': '--help' },
        allowPositionals: false,
      });
      if (flags['run-root'] === undefined) {
        throw new GuardError('MISSING_RUN_ROOT', 'Required flag --run-root <dir> is missing.');
      }
      result = await cleanupRun({ runRoot: flags['run-root'] });
      emitResult(result.payload, {
        json: flags.json,
        humanText: formatHumanOutput(result.payload),
        stdout,
        stderr,
      });
      return result.exitCode;
    }

    if (subcommand === 'validate-out-dir') {
      const { flags } = parseArgs(rest, {
        booleanFlags: ['json', 'help'],
        valueFlags: ['path', 'repo-cwd'],
        aliases: { '-h': '--help' },
        allowPositionals: false,
      });
      if (flags.path === undefined) {
        throw new GuardError('MISSING_PATH', 'Required flag --path <dir> is missing.');
      }
      result = validateOutDir({
        path: flags.path,
        repoCwd: flags['repo-cwd'] ?? null,
      });
      emitResult(result.payload, {
        json: flags.json,
        humanText: formatHumanOutput(result.payload),
        stdout,
        stderr,
      });
      return result.exitCode;
    }

    const { flags } = parseArgs(rest, {
      booleanFlags: ['json', 'help'],
      repeatableFlags: ['model'],
      aliases: { '-h': '--help' },
      allowPositionals: false,
    });
    result = classifyPanel({ models: flags.model });
    emitResult(result.payload, {
      json: flags.json,
      humanText: formatHumanOutput(result.payload),
      stdout,
      stderr,
    });
    return result.exitCode;
  } catch (err) {
    const normalizedErr =
      !(err instanceof GuardError) &&
      err &&
      typeof err === 'object' &&
      typeof err.code === 'string' &&
      err.code.length > 0
        ? new GuardError(
            err.code,
            typeof err.message === 'string' ? err.message : String(err),
            typeof err.exitCode === 'number' && err.exitCode !== 2
              ? err.exitCode
              : EXIT_CODES.ERROR,
          )
        : err;
    const code = emitErrorResult(CHECK_NAME, normalizedErr, {
      json: wantsJson,
      stdout,
      stderr,
    });
    return code === 2 ? EXIT_CODES.ERROR : code;
  }
}

if (isMainModule(import.meta.url)) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

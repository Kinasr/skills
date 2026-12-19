import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT_CODES = Object.freeze({
  OK: 0,
  FAIL: 1,
  ERROR: 4,
});

export const SCHEMA_VERSION = 1;
export const MAX_FINDINGS = 50;
export const MAX_LOG_TAIL_LINES = 40;
export const MAX_LOG_TAIL_BYTES = 12288;
export const MAX_TEXT_BLOB_BYTES = 2 * 1024 * 1024;
export const MAX_GIT_BUFFER_BYTES = 64 * 1024 * 1024;
export const ZERO_OID_REGEX = /^0{40}(?:0{24})?$/;
export const HEX_OID_REGEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export const GIT_GLOBAL_PREFIX = Object.freeze([
  '--no-optional-locks',
  '--no-replace-objects',
  '--literal-pathspecs',
  '-c', 'core.quotepath=false',
  '-c', 'color.ui=never',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.bigFileThreshold=512m',
  '-c', 'diff.noprefix=false',
  '-c', 'diff.mnemonicPrefix=false',
  '-c', 'diff.relative=false',
  '-c', 'diff.ignoreSubmodules=none',
  '-c', 'log.showSignature=false',
]);

export const GIT_DIFF_SUFFIX = Object.freeze([
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/',
]);

const ANSI_ESCAPE_REGEX =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

const LS_TREE_BATCH_SIZE = 200;

export const DEFAULT_IGNORE_PATTERNS = Object.freeze([
  /\.(?:md|txt|rst|json|ya?ml|toml|lock|snap|svg|png|jpe?g|gif|ico|pdf|woff2?|ttf)$/i,
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|go\.sum|poetry\.lock|\.gitignore|\.gitattributes|\.editorconfig)$/i,
  /(?:^|\/)LICENSE(?:\.[A-Za-z0-9_-]+)?$/i,
  /^(?:\.github|\.agents|\.claude|docs)\//,
  /(?:^|\/)(?:conftest\.py|__init__\.py)$/,
]);

export const DEFAULT_TEST_PATTERNS = Object.freeze([
  // js
  /(?:^|\/)(?:__tests__|tests?)\/.*\.(?:mjs|cjs|js|jsx|mts|cts|ts|tsx)$/i,
  /\.(?:test|spec)\.(?:mjs|cjs|js|jsx|mts|cts|ts|tsx)$/i,
  // python
  /(?:^|\/)test_[^/]*\.py$/,
  /_test\.py$/,
  /(?:^|\/)tests?\/.*\.py$/,
  // go
  /_test\.go$/,
  // rust
  /(?:^|\/)tests\/.*\.rs$/,
  /(?:^|\/)tests\.rs$/,
  /_test\.rs$/,
]);

export const DEFAULT_SOURCE_PATTERNS = Object.freeze([
  // js
  /\.(?:mjs|cjs|js|jsx|mts|cts|ts|tsx)$/i,
  // python
  /\.py$/,
  // go
  /\.go$/,
  // rust
  /\.rs$/,
]);

export const DEFAULT_ASSERTION_PATTERNS = Object.freeze({
  js: Object.freeze([
    /\bexpect\s*\(/,
    /\bassert(?:\.[A-Za-z0-9_]+)*\s*\(/,
    /\bshould(?:\.[A-Za-z0-9_]+)?\s*\(/,
  ]),
  python: Object.freeze([
    /^\s*assert\b/,
    /\bself\.assert[A-Za-z0-9_]*\s*\(/,
    /\bpytest\.(?:raises|warns|approx)\s*\(/,
  ]),
  go: Object.freeze([
    /\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/,
    /\b(?:assert|require)\.[A-Za-z0-9_]+\s*\(/,
  ]),
  rust: Object.freeze([
    /\bassert!\s*\(/,
    /\bassert_eq!\s*\(/,
    /\bassert_ne!\s*\(/,
    /\bdebug_assert(?:_eq|_ne)?!\s*\(/,
    /#\[should_panic\b/,
    /#\[(?:[A-Za-z0-9_]+::)*test\b/,
  ]),
});

const ALLOWED_CONFIG_KEYS = new Set([
  'extendDefaults',
  'testPatterns',
  'sourcePatterns',
  'ignorePatterns',
  'assertionPatterns',
  'gateCmd',
  'testCmd',
  'reproTimeoutMs',
]);

const ALLOWED_ASSERTION_LANG_KEYS = new Set(['js', 'python', 'go', 'rust', 'custom']);

const DEFAULT_CONFIG = Object.freeze({
  extendDefaults: true,
  testPatterns: DEFAULT_TEST_PATTERNS,
  sourcePatterns: DEFAULT_SOURCE_PATTERNS,
  ignorePatterns: DEFAULT_IGNORE_PATTERNS,
  assertionPatterns: Object.freeze({
    js: DEFAULT_ASSERTION_PATTERNS.js,
    python: DEFAULT_ASSERTION_PATTERNS.python,
    go: DEFAULT_ASSERTION_PATTERNS.go,
    rust: DEFAULT_ASSERTION_PATTERNS.rust,
    custom: Object.freeze([]),
  }),
  gateCmd: null,
  testCmd: null,
  reproTimeoutMs: null,
});

export class GuardError extends Error {
  constructor(code, message, exitCode = EXIT_CODES.ERROR) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function cmpStr(a, b) {
  const sa = a ?? '';
  const sb = b ?? '';
  if (sa < sb) return -1;
  if (sa > sb) return 1;
  return 0;
}

export function stripTrailingLineEnd(str) {
  if (str.endsWith('\r\n')) return str.slice(0, -2);
  if (str.endsWith('\n') || str.endsWith('\r')) return str.slice(0, -1);
  return str;
}

export function normalizeSlash(p) {
  return String(p).replace(/\\/g, '/');
}

export function normalizeRepoPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new GuardError('INVALID_PATH', 'Path must be a non-empty string.');
  }
  if (rawPath.includes('\0')) {
    throw new GuardError('INVALID_PATH', 'Path must not contain NUL bytes.');
  }
  let out = normalizeSlash(rawPath);
  if (/^[A-Za-z]:/.test(out) || out.startsWith('/')) {
    throw new GuardError('INVALID_PATH', `Absolute or drive-prefixed path is not allowed: "${rawPath}".`);
  }
  while (out.startsWith('./')) {
    out = out.slice(2);
  }
  if (out.length === 0 || out === '.') {
    throw new GuardError('INVALID_PATH', `Path must refer to a relative file path: "${rawPath}".`);
  }
  const segments = out.split('/');
  if (segments.includes('..')) {
    throw new GuardError('INVALID_PATH', `Path traversal ("..") is not allowed: "${rawPath}".`);
  }
  return out;
}

export function isMainModule(metaUrl = import.meta.url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    const a = fs.realpathSync(fileURLToPath(metaUrl));
    const b = fs.realpathSync(path.resolve(argv1));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

export function isVersionedCachePath(scriptPath) {
  const norm = normalizeSlash(scriptPath).toLowerCase();
  return (
    norm.includes('/plugins/cache/') ||
    norm.includes('/.claude/plugins/') ||
    norm.includes('/.gemini/config/plugins/') ||
    /\/\d+\.\d+\.\d+(?:[-+][^/]*)?\//.test(norm)
  );
}

export function truncateLogTail(
  rawText,
  { maxLines = MAX_LOG_TAIL_LINES, maxBytes = MAX_LOG_TAIL_BYTES } = {},
) {
  if (rawText === null || rawText === undefined) return '';
  const stripped = String(rawText)
    .replace(ANSI_ESCAPE_REGEX, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  if (stripped.length === 0) return '';

  const withoutFinalNewline = stripped.endsWith('\n') ? stripped.slice(0, -1) : stripped;
  const lines = withoutFinalNewline.split('\n');
  let truncated = false;
  let kept = withoutFinalNewline;
  if (lines.length > maxLines) {
    truncated = true;
    kept = lines.slice(lines.length - maxLines).join('\n');
  }

  const buf = Buffer.from(kept, 'utf8');
  if (buf.length > maxBytes) {
    truncated = true;
    let start = buf.length - maxBytes;
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
      start += 1;
    }
    kept = buf.subarray(start).toString('utf8');
  }

  return truncated ? `[...truncated]\n${kept}` : kept;
}

export function sanitizeSingleLine(value) {
  return String(value).replace(/[\x00-\x1f\x7f]/g, (ch) => {
    if (ch === '\n') return '\\n';
    if (ch === '\r') return '\\r';
    if (ch === '\t') return '\\t';
    return `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });
}

export function sanitizeLogLines(value) {
  return String(value)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => {
      const cleaned = line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, (ch) => {
        if (ch === '\t') return '\\t';
        return `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
      });
      return `| ${cleaned}`;
    })
    .join('\n');
}

export function parseArgs(
  argv,
  {
    booleanFlags = [],
    valueFlags = [],
    repeatableFlags = [],
    aliases = {},
    allowPositionals = false,
  } = {},
) {
  const boolSet = new Set(booleanFlags);
  const valSet = new Set(valueFlags);
  const repSet = new Set(repeatableFlags);
  const flags = {};
  for (const name of booleanFlags) flags[name] = false;
  for (const name of repeatableFlags) flags[name] = [];
  const positionals = [];
  const minPos = typeof allowPositionals === 'object' ? (allowPositionals.min ?? 0) : 0;
  const maxPos =
    typeof allowPositionals === 'object'
      ? (allowPositionals.max ?? Infinity)
      : allowPositionals
        ? Infinity
        : 0;

  let stopFlags = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (stopFlags || token === '-' || !token.startsWith('-')) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      if (!allowPositionals) {
        throw new GuardError('INVALID_ARGS', 'Unexpected positional separator "--".');
      }
      stopFlags = true;
      continue;
    }

    let rawName;
    let inlineValue;
    let hasInlineValue = false;
    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1 && token.startsWith('--')) {
      rawName = token.slice(0, eqIdx);
      inlineValue = token.slice(eqIdx + 1);
      hasInlineValue = true;
    } else {
      rawName = token;
    }

    const canonical = aliases[rawName] ?? rawName;
    if (!canonical.startsWith('--')) {
      throw new GuardError('INVALID_ARGS', `Unknown flag: ${rawName}`);
    }
    const key = canonical.slice(2);

    if (boolSet.has(key)) {
      if (hasInlineValue) {
        throw new GuardError('INVALID_ARGS', `Flag --${key} does not accept a value.`);
      }
      flags[key] = true;
    } else if (valSet.has(key) || repSet.has(key)) {
      let value;
      if (hasInlineValue) {
        value = inlineValue;
      } else {
        if (i + 1 >= argv.length) {
          throw new GuardError('INVALID_ARGS', `Missing value for flag --${key}.`);
        }
        value = argv[i + 1];
        i += 1;
      }
      if (repSet.has(key)) {
        flags[key].push(value);
      } else {
        flags[key] = value;
      }
    } else {
      throw new GuardError('INVALID_ARGS', `Unknown flag: ${rawName}`);
    }
  }

  if (positionals.length < minPos || positionals.length > maxPos) {
    throw new GuardError(
      'INVALID_ARGS',
      maxPos === 0
        ? `Unexpected positional argument: ${positionals[0]}`
        : `Expected ${minPos}..${maxPos} positional arguments, got ${positionals.length}.`,
    );
  }

  return { flags, positionals };
}

export function buildJsonEnvelope({
  check,
  status,
  summary,
  base = null,
  head = null,
  findings = [],
  error = null,
  extra = {},
}) {
  const totalFindings = findings.length;
  const truncated = totalFindings > MAX_FINDINGS;
  const cappedFindings = truncated ? findings.slice(0, MAX_FINDINGS) : findings;
  return {
    schema: SCHEMA_VERSION,
    check,
    status,
    summary,
    base,
    head,
    findings: cappedFindings,
    totalFindings,
    truncated,
    error,
    ...extra,
  };
}

export function emitResult(
  payload,
  {
    json = false,
    humanText = '',
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  if (json) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  if (payload.status === 'ERROR' && payload.error) {
    stderr.write(`${sanitizeSingleLine(payload.error.code)}: ${sanitizeSingleLine(payload.error.message)}\n`);
    return;
  }
  if (humanText) {
    stdout.write(humanText.endsWith('\n') ? humanText : `${humanText}\n`);
  } else {
    stdout.write(`${sanitizeSingleLine(payload.summary)}\n`);
  }
}

export function emitErrorResult(
  check,
  err,
  { json = false, stdout = process.stdout, stderr = process.stderr, extra = {} } = {},
) {
  const code = err instanceof GuardError ? err.code : 'INTERNAL_ERROR';
  const message = err instanceof Error ? err.message : String(err);
  const exitCode = err instanceof GuardError ? err.exitCode : EXIT_CODES.ERROR;
  const payload = buildJsonEnvelope({
    check,
    status: 'ERROR',
    summary: `${code}: ${message}`,
    base: null,
    head: null,
    findings: [],
    error: { code, message },
    extra,
  });
  emitResult(payload, { json, stdout, stderr });
  return exitCode;
}

export function runGit(
  args,
  { cwd = process.cwd(), encoding = 'utf8', allowedExitCodes = [0], env } = {},
) {
  const result = spawnSync('git', [...GIT_GLOBAL_PREFIX, ...args], {
    cwd,
    encoding,
    windowsHide: true,
    maxBuffer: MAX_GIT_BUFFER_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(env ? { env } : {}),
  });

  if (result.error) {
    if (result.error.code === 'ENOBUFS') {
      throw new GuardError(
        'GIT_OUTPUT_TOO_LARGE',
        `Git output exceeded ${MAX_GIT_BUFFER_BYTES} bytes.`,
      );
    }
    if (result.error.code === 'ENOENT') {
      throw new GuardError('GIT_NOT_FOUND', 'Git executable was not found on PATH.');
    }
    throw new GuardError('GIT_EXEC_ERROR', `Failed to run git: ${result.error.message}`);
  }

  if (result.signal) {
    throw new GuardError('GIT_EXEC_ERROR', `Git terminated by signal ${result.signal}.`);
  }

  if (!allowedExitCodes.includes(result.status)) {
    const errText = Buffer.isBuffer(result.stderr)
      ? result.stderr.toString('utf8')
      : (result.stderr || '');
    const trimmed = errText.trim();
    throw new GuardError(
      'GIT_FAILED',
      `git ${args[0] ?? ''} failed with exit code ${result.status}${trimmed ? `: ${trimmed}` : ''}`,
    );
  }

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export function checkGitVersion(cwd = process.cwd()) {
  const result = spawnSync('git', ['--version'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: MAX_GIT_BUFFER_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) {
    if (result.error.code === 'ENOBUFS') {
      throw new GuardError('GIT_OUTPUT_TOO_LARGE', 'Git --version output exceeded buffer limit.');
    }
    if (result.error.code === 'ENOENT') {
      throw new GuardError('GIT_NOT_FOUND', 'Git executable was not found on PATH.');
    }
    throw new GuardError('GIT_EXEC_ERROR', `Failed to run git --version: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new GuardError('GIT_VERSION_UNSUPPORTED', `git --version exited with code ${result.status}.`);
  }
  const stdout = result.stdout || '';
  const match = /git version (\d+)\.(\d+)/.exec(stdout);
  if (!match) {
    throw new GuardError(
      'GIT_VERSION_UNSUPPORTED',
      `Unable to parse git version from "${stdout.trim()}".`,
    );
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major < 2 || (major === 2 && minor < 31)) {
    throw new GuardError(
      'GIT_VERSION_UNSUPPORTED',
      `Git ${major}.${minor} is unsupported; require Git >= 2.31.`,
    );
  }
  return { major, minor, raw: stdout.trim() };
}

export function getConfiguredHooksPath(cwd) {
  const res = runGit(
    ['config', '--type=path', '--show-scope', '--get', '--null', 'core.hooksPath'],
    { cwd, allowedExitCodes: [0, 1] },
  );
  if (res.status === 1) return null;
  const tokens = res.stdout.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') {
    tokens.pop();
  }
  if (tokens.length === 0) return null;
  return { scope: tokens[0], path: tokens[1] ?? '' };
}

export function resolveRepoContext(cwd = process.cwd()) {
  const absCwd = path.resolve(cwd);
  let stat;
  try {
    stat = fs.statSync(absCwd);
  } catch {
    throw new GuardError('NOT_A_GIT_REPO', `Directory does not exist: ${absCwd}`);
  }
  if (!stat.isDirectory()) {
    throw new GuardError('NOT_A_GIT_REPO', `Path is not a directory: ${absCwd}`);
  }

  checkGitVersion(absCwd);

  const bareRes = runGit(['rev-parse', '--is-bare-repository'], {
    cwd: absCwd,
    allowedExitCodes: [0, 128],
  });
  if (bareRes.status !== 0) {
    throw new GuardError('NOT_A_GIT_REPO', `Not a Git repository: ${absCwd}`);
  }
  if (stripTrailingLineEnd(bareRes.stdout).trim() === 'true') {
    throw new GuardError('BARE_REPO_UNSUPPORTED', `Bare repositories are not supported: ${absCwd}`);
  }

  const topRes = runGit(['rev-parse', '--show-toplevel'], {
    cwd: absCwd,
    allowedExitCodes: [0, 128],
  });
  const topRaw = stripTrailingLineEnd(topRes.stdout);
  if (topRes.status !== 0 || !topRaw) {
    throw new GuardError('NOT_A_GIT_REPO', `Not inside a Git work tree: ${absCwd}`);
  }

  const gitDirRes = runGit(['rev-parse', '--git-dir'], { cwd: absCwd });
  const gitCommonRes = runGit(['rev-parse', '--git-common-dir'], { cwd: absCwd });

  const repoRoot = fs.realpathSync(path.resolve(absCwd, topRaw));
  const gitDir = fs.realpathSync(path.resolve(absCwd, stripTrailingLineEnd(gitDirRes.stdout)));
  const gitCommonDir = fs.realpathSync(path.resolve(absCwd, stripTrailingLineEnd(gitCommonRes.stdout)));
  const configuredHooksPath = getConfiguredHooksPath(repoRoot);

  return { repoRoot, gitDir, gitCommonDir, configuredHooksPath };
}

function verifyCommitRef(cwd, ref, label) {
  if (typeof ref !== 'string' || ref.length === 0) {
    throw new GuardError('INVALID_REF', `Missing ${label} ref.`);
  }
  if (ref.includes('\0')) {
    throw new GuardError('INVALID_REF', `Invalid ${label} ref containing NUL byte.`);
  }
  const res = runGit(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], {
    cwd,
    allowedExitCodes: [0, 1, 128],
  });
  const sha = stripTrailingLineEnd(res.stdout).trim();
  if (res.status !== 0 || !HEX_OID_REGEX.test(sha)) {
    throw new GuardError('INVALID_REF', `Cannot resolve ${label} ref "${ref}" to a commit.`);
  }
  return sha;
}

export function resolveBaseHead(cwd, { base, head = 'HEAD', exactBase = false } = {}) {
  const baseSha = verifyCommitRef(cwd, base, 'base');
  const headSha = verifyCommitRef(cwd, head, 'head');

  let effectiveBase = baseSha;
  if (!exactBase) {
    const mbRes = runGit(['merge-base', '--end-of-options', baseSha, headSha], {
      cwd,
      allowedExitCodes: [0, 1],
    });
    if (mbRes.status === 1) {
      throw new GuardError(
        'NO_MERGE_BASE',
        `No merge base found between "${base}" (${baseSha.slice(0, 7)}) and "${head}" (${headSha.slice(0, 7)}). Re-run with --exact-base to compare unrelated histories.`,
      );
    }
    const mbSha = stripTrailingLineEnd(mbRes.stdout).trim();
    if (!HEX_OID_REGEX.test(mbSha)) {
      throw new GuardError('NO_MERGE_BASE', `Unable to parse merge base between "${base}" and "${head}".`);
    }
    effectiveBase = mbSha;
  }

  return { baseRef: base, headRef: head, baseSha, headSha, effectiveBase };
}

export function listChangedFiles(cwd, baseSha, headSha, { detectRenames = false } = {}) {
  const renameFlag = detectRenames ? '-M90%' : '--no-renames';
  const res = runGit(
    ['diff', '--name-status', renameFlag, '-z', ...GIT_DIFF_SUFFIX, '--end-of-options', baseSha, headSha],
    { cwd, encoding: 'utf8' },
  );
  if (!res.stdout) return [];

  const tokens = res.stdout.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') {
    tokens.pop();
  }

  const entries = [];
  let i = 0;
  while (i < tokens.length) {
    const statusToken = tokens[i++];
    if (!statusToken) continue;
    if (statusToken.startsWith('R')) {
      const similarity = Number(statusToken.slice(1));
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (oldPath === undefined || newPath === undefined) {
        throw new GuardError('GIT_DIFF_PARSE_ERROR', 'Malformed rename entry in git diff output.');
      }
      entries.push({
        status: 'R',
        similarity: Number.isFinite(similarity) ? similarity : null,
        oldPath,
        path: newPath,
      });
    } else if (statusToken.startsWith('C')) {
      const similarity = Number(statusToken.slice(1));
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (oldPath === undefined || newPath === undefined) {
        throw new GuardError('GIT_DIFF_PARSE_ERROR', 'Malformed copy entry in git diff output.');
      }
      entries.push({
        status: 'C',
        similarity: Number.isFinite(similarity) ? similarity : null,
        oldPath,
        path: newPath,
      });
    } else {
      const filePath = tokens[i++];
      if (filePath === undefined) {
        throw new GuardError('GIT_DIFF_PARSE_ERROR', `Malformed "${statusToken}" entry in git diff output.`);
      }
      entries.push({
        status: statusToken,
        similarity: null,
        oldPath: null,
        path: filePath,
      });
    }
  }

  return entries;
}

export function getFileModesAtRef(cwd, ref, paths) {
  const modes = new Map();
  if (!paths || paths.length === 0) return modes;

  const uniquePaths = [...new Set(paths)];
  for (let i = 0; i < uniquePaths.length; i += LS_TREE_BATCH_SIZE) {
    const batch = uniquePaths.slice(i, i + LS_TREE_BATCH_SIZE);
    const res = runGit(
      ['ls-tree', '-z', '--end-of-options', ref, '--', ...batch],
      { cwd, encoding: 'utf8' },
    );
    if (!res.stdout) continue;
    const records = res.stdout.split('\0');
    for (const record of records) {
      if (!record) continue;
      const tabIdx = record.indexOf('\t');
      if (tabIdx === -1) continue;
      const meta = record.slice(0, tabIdx);
      const filePath = record.slice(tabIdx + 1);
      const mode = meta.split(' ')[0];
      if (mode) modes.set(filePath, mode);
    }
  }
  return modes;
}

export function getFileBufferAtRef(cwd, ref, filePath) {
  const res = runGit(['show', '--end-of-options', `${ref}:${filePath}`], {
    cwd,
    encoding: null,
  });
  return res.stdout;
}

export function getCommitMessages(cwd, baseSha, headSha) {
  const res = runGit(
    ['log', '-z', '--format=%H%x1f%B', '--end-of-options', `${baseSha}..${headSha}`],
    { cwd, encoding: 'utf8' },
  );
  if (!res.stdout) return [];

  const records = res.stdout.split('\0');
  const commits = [];
  for (const record of records) {
    if (!record) continue;
    const sepIdx = record.indexOf('\x1f');
    if (sepIdx === -1) continue;
    const sha = record.slice(0, sepIdx).trim();
    const message = record.slice(sepIdx + 1);
    if (!sha) continue;
    commits.push({
      sha,
      shortSha: sha.slice(0, 7),
      message,
    });
  }
  return commits;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compilePatternArray(value, fieldName) {
  if (!Array.isArray(value)) {
    throw new GuardError('INVALID_CONFIG', `Config field "${fieldName}" must be an array of regex strings.`);
  }
  const compiled = [];
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new GuardError(
        'INVALID_CONFIG',
        `Config field "${fieldName}[${i}]" must be a non-empty regex string.`,
      );
    }
    try {
      compiled.push(new RegExp(raw));
    } catch (err) {
      throw new GuardError(
        'INVALID_CONFIG',
        `Config field "${fieldName}[${i}]" is not a valid regex ("${raw}"): ${err.message}`,
      );
    }
  }
  return compiled;
}

export function createDefaultConfig() {
  return DEFAULT_CONFIG;
}

export function loadConfig(configPath, cwd = process.cwd()) {
  if (configPath === undefined || configPath === null) {
    return DEFAULT_CONFIG;
  }
  if (typeof configPath !== 'string' || configPath.trim().length === 0) {
    throw new GuardError('INVALID_CONFIG', 'Config path must be a non-empty string.');
  }

  const absPath = path.resolve(cwd, configPath);
  let rawText;
  try {
    rawText = fs.readFileSync(absPath, 'utf8');
  } catch (err) {
    throw new GuardError('INVALID_CONFIG', `Failed to read config file "${absPath}": ${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new GuardError('INVALID_CONFIG', `Config file "${absPath}" is not valid JSON: ${err.message}`);
  }

  if (!isPlainObject(parsed)) {
    throw new GuardError('INVALID_CONFIG', 'Config root must be a plain JSON object.');
  }

  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new GuardError('INVALID_CONFIG', `Unknown config key: "${key}".`);
    }
  }

  let extendDefaults = true;
  if (Object.hasOwn(parsed, 'extendDefaults')) {
    if (typeof parsed.extendDefaults !== 'boolean') {
      throw new GuardError('INVALID_CONFIG', 'Config field "extendDefaults" must be a boolean.');
    }
    extendDefaults = parsed.extendDefaults;
  }

  const userTestPatterns = Object.hasOwn(parsed, 'testPatterns')
    ? compilePatternArray(parsed.testPatterns, 'testPatterns')
    : [];
  const userSourcePatterns = Object.hasOwn(parsed, 'sourcePatterns')
    ? compilePatternArray(parsed.sourcePatterns, 'sourcePatterns')
    : [];
  const userIgnorePatterns = Object.hasOwn(parsed, 'ignorePatterns')
    ? compilePatternArray(parsed.ignorePatterns, 'ignorePatterns')
    : [];

  const userAssertions = {
    js: [],
    python: [],
    go: [],
    rust: [],
    custom: [],
  };
  if (Object.hasOwn(parsed, 'assertionPatterns')) {
    if (!isPlainObject(parsed.assertionPatterns)) {
      throw new GuardError('INVALID_CONFIG', 'Config field "assertionPatterns" must be a plain object.');
    }
    for (const key of Object.keys(parsed.assertionPatterns)) {
      if (!ALLOWED_ASSERTION_LANG_KEYS.has(key)) {
        throw new GuardError('INVALID_CONFIG', `Unknown assertionPatterns key: "${key}".`);
      }
      userAssertions[key] = compilePatternArray(parsed.assertionPatterns[key], `assertionPatterns.${key}`);
    }
  }

  let gateCmd = null;
  if (Object.hasOwn(parsed, 'gateCmd')) {
    if (typeof parsed.gateCmd !== 'string' || parsed.gateCmd.trim().length === 0) {
      throw new GuardError('INVALID_CONFIG', 'Config field "gateCmd" must be a non-empty string.');
    }
    gateCmd = parsed.gateCmd;
  }

  let testCmd = null;
  if (Object.hasOwn(parsed, 'testCmd')) {
    if (typeof parsed.testCmd !== 'string' || parsed.testCmd.trim().length === 0) {
      throw new GuardError('INVALID_CONFIG', 'Config field "testCmd" must be a non-empty string.');
    }
    testCmd = parsed.testCmd;
  }

  let reproTimeoutMs = null;
  if (Object.hasOwn(parsed, 'reproTimeoutMs')) {
    if (!Number.isInteger(parsed.reproTimeoutMs) || parsed.reproTimeoutMs < 1) {
      throw new GuardError(
        'INVALID_CONFIG',
        'Config field "reproTimeoutMs" must be a positive integer (>= 1).',
      );
    }
    reproTimeoutMs = parsed.reproTimeoutMs;
  }

  return Object.freeze({
    extendDefaults,
    testPatterns: Object.freeze(
      extendDefaults ? [...DEFAULT_TEST_PATTERNS, ...userTestPatterns] : [...userTestPatterns],
    ),
    sourcePatterns: Object.freeze(
      extendDefaults ? [...DEFAULT_SOURCE_PATTERNS, ...userSourcePatterns] : [...userSourcePatterns],
    ),
    ignorePatterns: Object.freeze(
      extendDefaults ? [...DEFAULT_IGNORE_PATTERNS, ...userIgnorePatterns] : [...userIgnorePatterns],
    ),
    assertionPatterns: Object.freeze({
      js: Object.freeze(
        extendDefaults
          ? [...DEFAULT_ASSERTION_PATTERNS.js, ...userAssertions.js]
          : [...userAssertions.js],
      ),
      python: Object.freeze(
        extendDefaults
          ? [...DEFAULT_ASSERTION_PATTERNS.python, ...userAssertions.python]
          : [...userAssertions.python],
      ),
      go: Object.freeze(
        extendDefaults
          ? [...DEFAULT_ASSERTION_PATTERNS.go, ...userAssertions.go]
          : [...userAssertions.go],
      ),
      rust: Object.freeze(
        extendDefaults
          ? [...DEFAULT_ASSERTION_PATTERNS.rust, ...userAssertions.rust]
          : [...userAssertions.rust],
      ),
      custom: Object.freeze([...userAssertions.custom]),
    }),
    gateCmd,
    testCmd,
    reproTimeoutMs,
  });
}

export function classifyFile(repoPath, config = DEFAULT_CONFIG) {
  const cfg = config ?? DEFAULT_CONFIG;
  const normalized = normalizeSlash(repoPath).replace(/^(?:\.\/)+/, '');
  if (cfg.ignorePatterns.some((re) => re.test(normalized))) return 'ignore';
  if (cfg.testPatterns.some((re) => re.test(normalized))) return 'test';
  if (cfg.sourcePatterns.some((re) => re.test(normalized))) return 'source';
  return 'other';
}

export function detectLanguage(repoPath) {
  const normalized = normalizeSlash(repoPath);
  if (/\.(?:mjs|cjs|js|jsx|mts|cts|ts|tsx)$/i.test(normalized)) return 'js';
  if (/\.py$/.test(normalized)) return 'python';
  if (/\.go$/.test(normalized)) return 'go';
  if (/\.rs$/.test(normalized)) return 'rust';
  return 'other';
}

function blankChar(ch) {
  return ch === '\n' || ch === '\r' ? ch : ' ';
}

function isIdentChar(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isHexDigit(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function matchRustRawString(source, i) {
  const len = source.length;
  const prev = i > 0 ? source[i - 1] : '';
  if (isIdentChar(prev)) return null;

  let p = i;
  if ((source[p] === 'b' || source[p] === 'c') && source[p + 1] === 'r') {
    p += 2;
  } else if (source[p] === 'r') {
    p += 1;
  } else {
    return null;
  }

  let hashes = 0;
  while (p < len && source[p] === '#') {
    hashes += 1;
    p += 1;
  }
  if (p >= len || source[p] !== '"') return null;

  return { contentStart: p + 1, hashes };
}

function matchRustCharLiteral(source, startIdx) {
  const len = source.length;
  let p = startIdx + 1;
  if (p >= len) return 0;

  if (source[p] === '\\') {
    p += 1;
    if (p >= len) return 0;
    const esc = source[p];
    if (esc === 'x') {
      if (isHexDigit(source[p + 1]) && isHexDigit(source[p + 2]) && source[p + 3] === "'") {
        return p + 4 - startIdx;
      }
      return 0;
    }
    if (esc === 'u' && source[p + 1] === '{') {
      let q = p + 2;
      let hexCount = 0;
      while (q < len && source[q] !== '}') {
        if (isHexDigit(source[q])) {
          hexCount += 1;
        } else if (source[q] !== '_') {
          return 0;
        }
        q += 1;
      }
      if (hexCount >= 1 && hexCount <= 6 && source[q] === '}' && source[q + 1] === "'") {
        return q + 2 - startIdx;
      }
      return 0;
    }
    if (
      (esc === 'n' || esc === 'r' || esc === 't' || esc === '\\' || esc === '0' || esc === "'" || esc === '"') &&
      source[p + 1] === "'"
    ) {
      return p + 2 - startIdx;
    }
    return 0;
  }

  const cp = source.codePointAt(p);
  const charLen = cp > 0xffff ? 2 : 1;
  const ch = source[p];
  if (ch === "'" || ch === '\n' || ch === '\r') return 0;
  if (source[p + charLen] === "'") {
    return p + charLen + 1 - startIdx;
  }
  return 0;
}

function stripPythonCommentsAndStrings(source) {
  const len = source.length;
  const out = [];
  let i = 0;

  while (i < len) {
    const ch = source[i];
    if (ch === '#') {
      while (i < len && source[i] !== '\n' && source[i] !== '\r') {
        out.push(' ');
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (source[i + 1] === ch && source[i + 2] === ch) {
        const quote = ch;
        out.push(' ', ' ', ' ');
        i += 3;
        while (i < len) {
          const cur = source[i];
          if (cur === '\\' && i + 1 < len) {
            out.push(' ', blankChar(source[i + 1]));
            i += 2;
            continue;
          }
          if (cur === quote && source[i + 1] === quote && source[i + 2] === quote) {
            out.push(' ', ' ', ' ');
            i += 3;
            break;
          }
          out.push(blankChar(cur));
          i += 1;
        }
        continue;
      }

      const quote = ch;
      out.push(' ');
      i += 1;
      while (i < len) {
        const cur = source[i];
        if (cur === '\\' && i + 1 < len) {
          out.push(' ', blankChar(source[i + 1]));
          i += 2;
          continue;
        }
        if (cur === quote) {
          out.push(' ');
          i += 1;
          break;
        }
        if (cur === '\n' || cur === '\r') {
          out.push(cur);
          i += 1;
          break;
        }
        out.push(blankChar(cur));
        i += 1;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }

  return out.join('');
}

export function stripCommentsAndStrings(source, language) {
  if (!source) return '';
  if (language === 'python') return stripPythonCommentsAndStrings(source);
  if (language !== 'js' && language !== 'go' && language !== 'rust') return source;

  const isJs = language === 'js';
  const isGo = language === 'go';
  const isRust = language === 'rust';
  const len = source.length;
  const out = [];
  const templateBraceStack = [];
  let state = 'code';
  let quote = '';
  let blockDepth = 0;
  let rawHashes = 0;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (state === 'code') {
      if (ch === '/' && next === '/') {
        out.push(' ', ' ');
        i += 2;
        state = 'lineComment';
        continue;
      }
      if (ch === '/' && next === '*') {
        out.push(' ', ' ');
        i += 2;
        blockDepth = 1;
        state = 'blockComment';
        continue;
      }
      if (isRust) {
        const rawMatch = matchRustRawString(source, i);
        if (rawMatch) {
          while (i < rawMatch.contentStart) {
            out.push(' ');
            i += 1;
          }
          rawHashes = rawMatch.hashes;
          state = 'rustRawString';
          continue;
        }
        if (ch === "'") {
          const charLitLen = matchRustCharLiteral(source, i);
          if (charLitLen > 0) {
            for (let k = 0; k < charLitLen; k += 1) {
              out.push(blankChar(source[i + k]));
            }
            i += charLitLen;
            continue;
          }
          out.push(ch);
          i += 1;
          continue;
        }
      }
      if (ch === '"') {
        quote = '"';
        out.push(' ');
        i += 1;
        state = 'string';
        continue;
      }
      if (!isRust && ch === "'") {
        quote = "'";
        out.push(' ');
        i += 1;
        state = 'string';
        continue;
      }
      if (isGo && ch === '`') {
        out.push(' ');
        i += 1;
        state = 'goRawString';
        continue;
      }
      if (isJs && ch === '`') {
        out.push(' ');
        i += 1;
        state = 'jsTemplate';
        continue;
      }
      if (isJs && templateBraceStack.length > 0) {
        if (ch === '{') {
          templateBraceStack[templateBraceStack.length - 1] += 1;
          out.push(ch);
          i += 1;
          continue;
        }
        if (ch === '}') {
          if (templateBraceStack[templateBraceStack.length - 1] === 0) {
            templateBraceStack.pop();
            out.push(' ');
            i += 1;
            state = 'jsTemplate';
            continue;
          }
          templateBraceStack[templateBraceStack.length - 1] -= 1;
          out.push(ch);
          i += 1;
          continue;
        }
      }
      out.push(ch);
      i += 1;
      continue;
    }

    if (state === 'lineComment') {
      if (ch === '\n' || ch === '\r') {
        out.push(ch);
        i += 1;
        state = 'code';
      } else {
        out.push(' ');
        i += 1;
      }
      continue;
    }

    if (state === 'blockComment') {
      if (isRust && ch === '/' && next === '*') {
        blockDepth += 1;
        out.push(' ', ' ');
        i += 2;
        continue;
      }
      if (ch === '*' && next === '/') {
        blockDepth -= 1;
        out.push(' ', ' ');
        i += 2;
        if (blockDepth === 0) state = 'code';
        continue;
      }
      out.push(blankChar(ch));
      i += 1;
      continue;
    }

    if (state === 'string') {
      if (ch === '\\' && i + 1 < len) {
        out.push(' ', blankChar(next));
        i += 2;
        continue;
      }
      if (ch === quote) {
        out.push(' ');
        i += 1;
        state = 'code';
        continue;
      }
      if (!isRust && (ch === '\n' || ch === '\r')) {
        out.push(ch);
        i += 1;
        state = 'code';
        continue;
      }
      out.push(blankChar(ch));
      i += 1;
      continue;
    }

    if (state === 'goRawString') {
      if (ch === '`') {
        out.push(' ');
        i += 1;
        state = 'code';
      } else {
        out.push(blankChar(ch));
        i += 1;
      }
      continue;
    }

    if (state === 'rustRawString') {
      if (ch === '"') {
        let matched = true;
        for (let k = 1; k <= rawHashes; k += 1) {
          if (source[i + k] !== '#') {
            matched = false;
            break;
          }
        }
        if (matched) {
          for (let k = 0; k <= rawHashes; k += 1) {
            out.push(' ');
          }
          i += rawHashes + 1;
          state = 'code';
          continue;
        }
      }
      out.push(blankChar(ch));
      i += 1;
      continue;
    }

    if (state === 'jsTemplate') {
      if (ch === '\\' && i + 1 < len) {
        out.push(' ', blankChar(next));
        i += 2;
        continue;
      }
      if (ch === '`') {
        out.push(' ');
        i += 1;
        state = 'code';
        continue;
      }
      if (ch === '$' && next === '{') {
        templateBraceStack.push(0);
        out.push(' ', ' ');
        i += 2;
        state = 'code';
        continue;
      }
      out.push(blankChar(ch));
      i += 1;
    }
  }

  return out.join('');
}

export function isImportOnlyLine(line, language) {
  switch (language) {
    case 'js':
      return /^\s*(?:import|export\s+\*?\s*from)\b/.test(line);
    case 'python':
      return /^\s*(?:import|from)\s+/.test(line);
    case 'go':
      return /^\s*import\b/.test(line);
    case 'rust':
      return /^\s*use\s+/.test(line);
    default:
      return false;
  }
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

export function findRustTestRanges(rawSource) {
  if (!rawSource) return [];
  const stripped = stripCommentsAndStrings(rawSource, 'rust');
  if (/#!\[\s*cfg\s*\(\s*(?:test|all\s*\(\s*test\b[^)]*\))\s*\)\s*\]/.test(stripped)) {
    const lineCount = stripped.split('\n').length;
    return [[1, lineCount]];
  }
  const attrRegex = /#\[\s*cfg\s*\(\s*(?:test|all\s*\(\s*test\b[^)]*\))\s*\)\s*\]/g;
  const ranges = [];
  let searchFrom = 0;

  while (searchFrom < stripped.length) {
    attrRegex.lastIndex = searchFrom;
    const match = attrRegex.exec(stripped);
    if (!match) break;

    const startLine = lineNumberAt(stripped, match.index);
    let i = match.index + match[0].length;
    let foundOpen = false;
    let aborted = false;
    let parenDepth = 0;
    let bracketDepth = 0;

    while (i < stripped.length) {
      const ch = stripped[i];
      if (ch === '(') {
        parenDepth += 1;
      } else if (ch === ')' && parenDepth > 0) {
        parenDepth -= 1;
      } else if (ch === '[') {
        bracketDepth += 1;
      } else if (ch === ']' && bracketDepth > 0) {
        bracketDepth -= 1;
      } else if (ch === ';' && parenDepth === 0 && bracketDepth === 0) {
        aborted = true;
        searchFrom = i + 1;
        break;
      } else if (ch === '{' && parenDepth === 0 && bracketDepth === 0) {
        foundOpen = true;
        break;
      }
      i += 1;
    }

    if (aborted) continue;
    if (!foundOpen) break;

    let depth = 1;
    i += 1;
    while (i < stripped.length && depth > 0) {
      if (stripped[i] === '{') depth += 1;
      else if (stripped[i] === '}') depth -= 1;
      i += 1;
    }

    const endIndex = depth === 0 ? i - 1 : stripped.length - 1;
    const endLine = lineNumberAt(stripped, Math.max(match.index, endIndex));
    ranges.push([startLine, endLine]);
    searchFrom = i;
  }

  return ranges;
}

export function isLineInRanges(lineNo, ranges) {
  for (const [start, end] of ranges) {
    if (lineNo >= start && lineNo <= end) return true;
  }
  return false;
}

export function countAssertions(
  rawSource,
  language,
  config = DEFAULT_CONFIG,
  { restrictToRustTestRanges = false, rustTestRanges = null } = {},
) {
  if (!rawSource) return 0;
  const cfg = config ?? DEFAULT_CONFIG;
  let ranges = null;
  if (restrictToRustTestRanges && language === 'rust') {
    ranges = rustTestRanges ?? findRustTestRanges(rawSource);
    if (ranges.length === 0) return 0;
  }

  const langPatterns = language === 'other' ? [] : (cfg.assertionPatterns[language] ?? []);
  const customPatterns = cfg.assertionPatterns.custom ?? [];
  const allPatterns = [...langPatterns, ...customPatterns];
  if (allPatterns.length === 0) return 0;

  const globalPatterns = allPatterns.map(
    (re) => new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`),
  );

  const stripped = stripCommentsAndStrings(rawSource, language);
  const lines = stripped.split('\n');
  let count = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    if (ranges && !isLineInRanges(lineNo, ranges)) continue;
    const rawLine = lines[idx];
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (isImportOnlyLine(line, language)) continue;

    for (const re of globalPatterns) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(line)) !== null) {
        count += 1;
        if (match[0].length === 0) {
          re.lastIndex += 1;
          if (re.lastIndex > line.length) break;
        }
      }
    }
  }

  return count;
}

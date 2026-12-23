import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { SECRET_RULES } from './security-guard.mjs';
import {
  EXIT_CODES,
  GIT_GLOBAL_PREFIX,
  GuardError,
  HEX_OID_REGEX,
  buildJsonEnvelope,
  cmpStr,
  emitErrorResult,
  emitResult,
  isMainModule,
  normalizeRepoPath,
  parseArgs,
  runGit,
  sanitizeLogLines,
  sanitizeSingleLine,
  stripTrailingLineEnd,
  truncateLogTail,
} from './test-guards-lib.mjs';

const CHECK_NAME = 'hill-climb-gate';
const SCHEMA_VERSION = 1;
const MAX_SLUG_LENGTH = 48;
const BRANCH_PREFIX = 'hill-climb/';
const WORKTREE_DIR_PREFIX = 'hc-wt-';
const SNAPSHOT_DIR_PREFIX = 'kinasr-security-guard-';
const STATE_FILENAME = 'state.json';
const LOG_FILENAME = 'experiment-log.md';
const LOCK_FILENAME = '.lock';

const DEFAULT_MIN_DELTA = 0;
const DEFAULT_K = 2;
const DEFAULT_WARMUP = 1;
const DEFAULT_RUNS = 5;
const DEFAULT_MAX_LOOPS = 10;
const DEFAULT_PATIENCE = 3;
const DEFAULT_CMD_TIMEOUT_MS = 120000;

const MAX_RECENT_ATTEMPTS = 10;
const MAX_RECENT_ATTEMPTS_BYTES = 4096;
const MAX_RECENT_HYPOTHESIS_CHARS = 200;
const MAX_OUTPUT_TAIL_BYTES = 256 * 1024;
const MAX_METRIC_LINE_BYTES = 64 * 1024;
const MAX_JSON_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_LOG_TAIL_LINES_HC = 199;
const MAX_LOG_TAIL_BYTES_HC = 16369;
const CLOSE_GRACE_AFTER_TIMEOUT_MS = 1000;
const HASH_CHUNK_BYTES = 64 * 1024;
const GIT_CLEAN_CHUNK_SIZE = 100;

const BUILD_OUTPUT_BASENAMES = new Set(['dist', 'build', 'target', '.next', 'out']);
const WINDOWS_RESERVED_NAME_REGEX = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const ANSI_ESCAPE_REGEX =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const STRICT_NUMBER_REGEX = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const NON_NEG_INT_REGEX = /^\d+$/;
const POS_INT_REGEX = /^[1-9]\d*$/;
const TEST_REMOVAL_LINE_REGEX = /^[ \t]{0,3}Test-Removal:[ \t]*(.+)$/i;
// Single-line model IDs only, so a value can never add another line or trailer to a commit message.
const AUTHOR_MODEL_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:/@#+[\]-]{0,199}$/;
const CLOSING_KEYWORD_REGEX =
  /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(\s*:?\s+)(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#(\d+)\b/gi;

const PEM_BEGIN_TOKEN = ['-----', 'BEGIN '].join('');
const PEM_END_TOKEN = ['-----', 'END '].join('');
const PEM_KEY_LABEL = '(?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?';
const PEM_BLOCK_REGEX = new RegExp(
  `${PEM_BEGIN_TOKEN}${PEM_KEY_LABEL}-----[\\s\\S]*?(?:${PEM_END_TOKEN}${PEM_KEY_LABEL}-----|$)`,
  'g',
);
const PEM_DANGLING_END_REGEX = new RegExp(
  `^[\\s\\S]*?${PEM_END_TOKEN}${PEM_KEY_LABEL}-----`,
);

const PREFIX_SECRET_RULES = Object.freeze(
  SECRET_RULES.filter((rule) => rule.tier === 'prefix' && rule.id !== 'private-key-block').map(
    (rule) => Object.freeze({
      id: rule.id,
      source: rule.regex.source,
      flags: rule.regex.flags,
      redact: rule.redact,
    }),
  ),
);

const SCRIPT_RUNNER_TOKENS = new Set([
  'env',
  'node',
  'python',
  'python3',
  'bash',
  'sh',
  'zsh',
  'cmd',
  'pwsh',
  'powershell',
  'bun',
  'deno',
  'npx',
  'npm',
  'pnpm',
  'yarn',
  'uv',
  'ruby',
  'go',
  'cargo',
  'run',
  'exec',
]);

const LOG_HEADER = [
  '| Loop | Hypothesis | Diff Summary | Verdict | Reason | Best -> Cand | Sigma | Flags | Duration | Commit |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
].join('\n');

const SECURITY_GUARD_SCRIPT = fileURLToPath(new URL('./security-guard.mjs', import.meta.url));
const CHECK_TEST_REMOVAL_SCRIPT = fileURLToPath(
  new URL('./check-test-removal.mjs', import.meta.url),
);

const VALID_SUBCOMMANDS = new Set(['init', 'begin-loop', 'eval-loop', 'finish', 'status']);

const INIT_ONLY_VALUE_FLAGS = [
  'direction',
  'bench-cmd',
  'guardrail-cmd',
  'slug',
  'setup-cmd',
  'parity-cmd',
  'target',
  'min-delta',
  'k',
  'warmup',
  'runs',
  'max-loops',
  'patience',
  'cmd-timeout-ms',
  'worktree-dir',
];
const INIT_ONLY_REPEAT_FLAGS = ['freeze', 'declared'];

const SUBCOMMAND_SCHEMAS = Object.freeze({
  init: Object.freeze({
    booleanFlags: ['help', 'json'],
    valueFlags: [...INIT_ONLY_VALUE_FLAGS, 'log-dir'],
    repeatableFlags: INIT_ONLY_REPEAT_FLAGS,
  }),
  'begin-loop': Object.freeze({
    booleanFlags: ['help', 'json'],
    valueFlags: ['log-dir'],
    repeatableFlags: [],
  }),
  'eval-loop': Object.freeze({
    booleanFlags: ['help', 'json'],
    valueFlags: ['log-dir', 'hypothesis'],
    repeatableFlags: ['author-model'],
  }),
  finish: Object.freeze({
    booleanFlags: ['help', 'json', 'abort'],
    valueFlags: ['log-dir'],
    repeatableFlags: [],
  }),
  status: Object.freeze({
    booleanFlags: ['help', 'json'],
    valueFlags: ['log-dir'],
    repeatableFlags: [],
  }),
});

const ALL_KNOWN_INIT_ONLY = new Set([...INIT_ONLY_VALUE_FLAGS, ...INIT_ONLY_REPEAT_FLAGS]);

const USAGE = `Usage:
  node shared/scripts/hill-climb-gate.mjs init --direction min|max --bench-cmd <cmd> --guardrail-cmd <cmd> [options]
  node shared/scripts/hill-climb-gate.mjs begin-loop --log-dir <path> [--json]
  node shared/scripts/hill-climb-gate.mjs eval-loop --log-dir <path> --hypothesis <text> [--author-model <id>...] [--json]
  node shared/scripts/hill-climb-gate.mjs finish --log-dir <path> [--abort] [--json]
  node shared/scripts/hill-climb-gate.mjs status --log-dir <path> [--json]

Init options:
  --direction min|max        Optimization direction (required)
  --bench-cmd <cmd>          Benchmark command emitting METRIC=<number> on stdout (required)
  --guardrail-cmd <cmd>      Correctness check command (required)
  --slug <name>              Branch/cache slug (max 48 chars, derived from --bench-cmd if omitted)
  --setup-cmd <cmd>          Optional setup command run once before Loop 0
  --parity-cmd <cmd>         Optional behavioral equivalence check after --guardrail-cmd
  --freeze <path>            Repeatable exact repo-relative non-ignored file or directory to freeze
  --declared <path>          Repeatable exact repo-relative path forwarded to security-guard.mjs
  --target <number>          Optional finite target value (<= for min, >= for max)
  --min-delta <number>       Minimum improvement floor (default: 0)
  --k <number>               Dispersion multiplier (default: 2)
  --warmup <int>             Discarded warmup runs (default: 1)
  --runs <int>               Measured runs per batch (default: 5)
  --max-loops <int>          Maximum candidate loops (default: 10)
  --patience <int>           Consecutive non-winning loops before stopping (default: 3)
  --cmd-timeout-ms <int>     Per-command timeout in ms, >= 1000 (default: 120000)
  --log-dir <path>           Cache/log directory strictly outside repo and worktree
  --worktree-dir <path>      Optional parent directory for the linked worktree
  --json                     Emit schema: 1 JSON envelope (default)
  --help, -h                 Show this help text

Eval-loop options:
  --hypothesis <text>        What the candidate edit tries (required)
  --author-model <id>        Repeatable model ID written as an Author-Model: trailer on an accepted commit
`;

const liveChildren = new Set();

class InterruptedError extends Error {
  constructor(signal = null) {
    super(`Interrupted by signal${signal ? ` ${signal}` : ''}.`);
    this.name = 'InterruptedError';
    this.code = 'INTERRUPTED';
    this.signal = signal;
  }
}

function throwIfInterrupted(activeRun) {
  if (activeRun?.interrupted) {
    throw new InterruptedError(activeRun.signal);
  }
}

function entryExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
}

function foldCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function normalizeSlash(p) {
  return String(p).replace(/\\/g, '/');
}

function normalizeZero(n) {
  return Object.is(n, -0) || n === 0 ? 0 : n;
}

function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_ESCAPE_REGEX, '');
}

function redactSecrets(rawText) {
  if (rawText === null || rawText === undefined) return '';
  let out = String(rawText);
  const pemRe = new RegExp(PEM_BLOCK_REGEX.source, PEM_BLOCK_REGEX.flags);
  out = out.replace(pemRe, (match) => `${PEM_BEGIN_TOKEN}... PRIVATE KEY-----(len=${match.length})`);
  const danglingRe = new RegExp(PEM_DANGLING_END_REGEX.source, PEM_DANGLING_END_REGEX.flags);
  out = out.replace(
    danglingRe,
    (match) => `${PEM_BEGIN_TOKEN}... PRIVATE KEY-----(len=${match.length})`,
  );
  for (const rule of PREFIX_SECRET_RULES) {
    const re = new RegExp(rule.source, rule.flags);
    out = out.replace(re, (full, g1) => {
      const val = typeof g1 === 'string' ? g1 : full;
      return rule.redact(val);
    });
  }
  return out;
}

function sanitizeHypothesis(text) {
  return sanitizeSingleLine(redactSecrets(stripAnsi(text)));
}

function sanitizeCommitHypothesis(text) {
  const cleaned = redactSecrets(stripAnsi(text)).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const keptLines = [];
  for (const line of cleaned.split('\n')) {
    if (TEST_REMOVAL_LINE_REGEX.test(line)) continue;
    const trimmed = line.trim();
    if (trimmed.length > 0) keptLines.push(trimmed);
  }
  let joined = keptLines.join(' ').trim();
  joined = joined.replace(CLOSING_KEYWORD_REGEX, '$1 ref-$3');
  joined = sanitizeSingleLine(joined).trim();
  return joined.length > 0 ? joined : '(hypothesis redacted)';
}

function parseAuthorModels(values) {
  for (const value of values) {
    if (!AUTHOR_MODEL_REGEX.test(value)) {
      throw new GuardError(
        'INVALID_ARGS',
        `Invalid value for --author-model: "${sanitizeSingleLine(value)}". Expected a single-line model ID without spaces, not starting with "-".`,
      );
    }
  }
  return [...new Set(values)];
}

// Reads trailers the way landing does, so a passing check means landing sees the same authors.
function readAuthorModelTrailers(worktreePath, env) {
  const { stdout } = runGit(
    [
      '-c',
      'trailer.separators=:',
      'log',
      '-1',
      '--format=%(trailers:key=Author-Model,valueonly,unfold,separator=%x1e)',
      'HEAD',
    ],
    { cwd: worktreePath, env },
  );
  const raw = stripTrailingLineEnd(stdout);
  return raw === '' ? [] : raw.split('\x1e');
}

function formatBoundedLogTail(rawText) {
  if (!rawText) return '';
  const redacted = redactSecrets(stripAnsi(rawText));
  const truncated = truncateLogTail(redacted, {
    maxLines: MAX_LOG_TAIL_LINES_HC,
    maxBytes: MAX_LOG_TAIL_BYTES_HC,
  });
  return truncated ? sanitizeLogLines(truncated) : '';
}

function escapeMdCell(value) {
  return sanitizeSingleLine(redactSecrets(stripAnsi(value))).replace(/\|/g, '\\|');
}

function buildCleanChildEnv(baseEnv = process.env, extras = {}) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv ?? {})) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (upper === 'PR_BODY' || upper === 'NODE_TEST_CONTEXT' || upper.startsWith('GIT_')) {
      continue;
    }
    out[k] = v;
  }
  for (const [k, v] of Object.entries(extras)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function getCommitIdentityEnv(cwd, baseEnv) {
  const env = buildCleanChildEnv(baseEnv);
  const author = runGit(['var', 'GIT_AUTHOR_IDENT'], { cwd, env, allowedExitCodes: [0, 128] });
  if (author.status !== 0) {
    env.GIT_AUTHOR_NAME = 'hill-climb';
    env.GIT_AUTHOR_EMAIL = 'hill-climb@local';
  }
  const committer = runGit(['var', 'GIT_COMMITTER_IDENT'], {
    cwd,
    env,
    allowedExitCodes: [0, 128],
  });
  if (committer.status !== 0) {
    env.GIT_COMMITTER_NAME = 'hill-climb';
    env.GIT_COMMITTER_EMAIL = 'hill-climb@local';
  }
  return env;
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function hashFileSha256Sync(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const fd = fs.openSync(filePath, 'r');
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, HASH_CHUNK_BYTES, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function realpathNative(p) {
  return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p);
}

function canonicalizePathWithAncestor(targetPath) {
  let cur = path.resolve(targetPath);
  const tail = [];
  while (true) {
    try {
      const real = realpathNative(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        const parent = path.dirname(cur);
        if (parent === cur) {
          return path.resolve(targetPath);
        }
        tail.push(path.basename(cur));
        cur = parent;
        continue;
      }
      throw new GuardError(
        'INVALID_PATH_CONTAINMENT',
        `Unable to canonicalize path "${targetPath}": ${err.message}`,
      );
    }
  }
}

export function assertOutsidePath(candidatePath, forbiddenRoots, label = 'path') {
  if (
    typeof candidatePath !== 'string' ||
    candidatePath.trim().length === 0 ||
    candidatePath.includes('\0')
  ) {
    throw new GuardError('INVALID_PATH_CONTAINMENT', `Invalid ${label}: must be a non-empty path.`);
  }
  const canonCand = canonicalizePathWithAncestor(candidatePath);
  const candFold = foldCase(canonCand);
  const candWithSep = candFold.endsWith(path.sep) ? candFold : `${candFold}${path.sep}`;

  for (const root of forbiddenRoots ?? []) {
    if (!root) continue;
    const canonRoot = canonicalizePathWithAncestor(root);
    const rootFold = foldCase(canonRoot);
    const rootWithSep = rootFold.endsWith(path.sep) ? rootFold : `${rootFold}${path.sep}`;
    if (
      candFold === rootFold ||
      candWithSep.startsWith(rootWithSep) ||
      rootWithSep.startsWith(candWithSep)
    ) {
      throw new GuardError(
        'INVALID_PATH_CONTAINMENT',
        `${label} ("${canonCand}") must be strictly outside "${canonRoot}" and must not contain it.`,
      );
    }
  }
  return canonCand;
}

export function parseMetricFromLine(rawLine) {
  const cleaned = stripAnsi(rawLine).replace(/\r/g, '');
  if (!cleaned.startsWith('METRIC=')) {
    return { matched: false };
  }
  const valueStr = cleaned.slice('METRIC='.length);
  if (!STRICT_NUMBER_REGEX.test(valueStr)) {
    return { matched: true, valid: false, raw: cleaned };
  }
  const num = Number(valueStr);
  if (!Number.isFinite(num)) {
    return { matched: true, valid: false, raw: cleaned };
  }
  return { matched: true, valid: true, value: normalizeZero(num) };
}

function medianOfSorted(sorted) {
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function computeDistributionStats(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new GuardError('EMPTY_SAMPLES', 'Cannot compute distribution stats for empty samples.');
  }
  for (let i = 0; i < samples.length; i += 1) {
    if (typeof samples[i] !== 'number' || !Number.isFinite(samples[i])) {
      throw new GuardError(
        'INVALID_SAMPLES',
        `Sample at index ${i} is not a finite number: ${samples[i]}`,
      );
    }
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const min = normalizeZero(sorted[0]);
  const max = normalizeZero(sorted[sorted.length - 1]);
  const median = normalizeZero(medianOfSorted(sorted));

  if (sorted.length === 1) {
    return { min, max, median, mad: 0, sigma: 0, sigmaMethod: 'single-run-zero' };
  }

  const absDevs = sorted.map((x) => Math.abs(x - median)).sort((a, b) => a - b);
  const mad = normalizeZero(medianOfSorted(absDevs));
  if (mad === 0) {
    return { min, max, median, mad: 0, sigma: 0, sigmaMethod: 'zero-spread' };
  }
  return {
    min,
    max,
    median,
    mad,
    sigma: normalizeZero(1.4826 * mad),
    sigmaMethod: 'mad',
  };
}

export function classifyCandidate({
  direction,
  bestMedian,
  bestSigma,
  candMedian,
  candSigma,
  k,
  minDelta,
  target,
}) {
  if (direction !== 'min' && direction !== 'max') {
    throw new GuardError('INVALID_DIRECTION', `Invalid direction "${direction}": expected "min" or "max".`);
  }
  const sigma = normalizeZero(Math.max(bestSigma, candSigma));
  const effectiveThreshold = normalizeZero(Math.max(k * sigma, minDelta));
  const improvement = normalizeZero(
    direction === 'min' ? bestMedian - candMedian : candMedian - bestMedian,
  );

  let verdict;
  if (effectiveThreshold === 0) {
    verdict = improvement > 0 ? 'ACCEPTED' : improvement < 0 ? 'REGRESSION' : 'NOISE';
  } else if (improvement >= effectiveThreshold) {
    verdict = 'ACCEPTED';
  } else if (improvement <= -effectiveThreshold) {
    verdict = 'REGRESSION';
  } else {
    verdict = 'NOISE';
  }

  const targetMet =
    target !== null && target !== undefined
      ? direction === 'min'
        ? candMedian <= target
        : candMedian >= target
      : false;

  return { verdict, targetMet, sigma, effectiveThreshold, improvement };
}

function formatCompactTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    '-',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join('');
}

function tokenizeSimpleCommand(cmd) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(cmd ?? ''))) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

function deriveSlugSource(benchCmd) {
  const tokens = tokenizeSimpleCommand(benchCmd);
  for (const tok of tokens) {
    if (!tok || tok.startsWith('-')) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    const base = path.posix.basename(normalizeSlash(tok));
    const lowerBase = base.toLowerCase();
    if (SCRIPT_RUNNER_TOKENS.has(lowerBase)) continue;
    const stripped = base.replace(/\.(?:mjs|cjs|js|jsx|mts|cts|ts|tsx|py|sh|rb|go|rs|ps1|bat|cmd)$/i, '');
    if (stripped.length > 0) return stripped;
  }
  return `run-${formatCompactTimestamp()}`;
}

export function normalizeSlug(rawSlug, benchCmd) {
  const isExplicit = rawSlug !== undefined && rawSlug !== null;
  const candidate = isExplicit ? String(rawSlug) : deriveSlugSource(benchCmd);
  const trimmedCandidate = candidate.trim();
  const fallbackSlug = () => `run-${formatCompactTimestamp()}`;

  let slug;
  if (trimmedCandidate.length === 0) {
    if (isExplicit) {
      throw new GuardError('INVALID_SLUG', 'Slug must not be empty.');
    }
    slug = fallbackSlug();
  } else if (WINDOWS_RESERVED_NAME_REGEX.test(trimmedCandidate)) {
    if (isExplicit) {
      throw new GuardError('INVALID_SLUG', `Slug "${trimmedCandidate}" is a reserved Windows device name.`);
    }
    slug = fallbackSlug();
  } else {
    slug = trimmedCandidate
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, MAX_SLUG_LENGTH)
      .replace(/-+$/g, '');

    if (slug.length === 0) {
      if (isExplicit) {
        throw new GuardError('INVALID_SLUG', `Slug "${trimmedCandidate}" yields an empty branch name.`);
      }
      slug = fallbackSlug();
    } else if (WINDOWS_RESERVED_NAME_REGEX.test(slug)) {
      if (isExplicit) {
        throw new GuardError('INVALID_SLUG', `Slug "${slug}" is a reserved Windows device name.`);
      }
      slug = fallbackSlug();
    }
  }

  const branchName = `${BRANCH_PREFIX}${slug}`;
  const res = spawnSync('git', ['check-ref-format', '--branch', branchName], {
    cwd: os.tmpdir(),
    env: buildCleanChildEnv(),
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) {
    throw new GuardError(
      'INVALID_SLUG',
      `Branch name "${branchName}" failed git check-ref-format validation.`,
    );
  }
  return slug;
}

function validateExactRepoPath(raw, errorCode, flagLabel) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new GuardError(errorCode, `${flagLabel} path must be a non-empty string.`);
  }
  if (raw.includes('\0')) {
    throw new GuardError(errorCode, `${flagLabel} path must not contain NUL bytes.`);
  }
  const slashed = normalizeSlash(raw);
  if (slashed.startsWith('/')) {
    throw new GuardError(errorCode, `${flagLabel} path "${raw}" must be repo-relative (no leading "/").`);
  }
  if (slashed.includes(':')) {
    throw new GuardError(errorCode, `${flagLabel} path "${raw}" must not contain ":".`);
  }
  if (/[*?[\]{}]/.test(slashed)) {
    throw new GuardError(errorCode, `${flagLabel} path "${raw}" must not contain glob characters.`);
  }
  if (slashed.endsWith('/')) {
    throw new GuardError(errorCode, `${flagLabel} path "${raw}" must not have a trailing "/".`);
  }
  if (slashed.includes('//')) {
    throw new GuardError(errorCode, `${flagLabel} path "${raw}" must not contain "//".`);
  }
  if (slashed.includes('/./') || slashed.endsWith('/.')) {
    throw new GuardError(errorCode, `${flagLabel} path "${raw}" must not contain "/./" segments.`);
  }
  if (slashed.split('/').includes('..')) {
    throw new GuardError(errorCode, `${flagLabel} path "${raw}" must not contain "..".`);
  }
  let normalized;
  try {
    normalized = normalizeRepoPath(slashed);
  } catch (err) {
    throw new GuardError(errorCode, `${flagLabel} path "${raw}" is invalid: ${err.message}`);
  }
  if (normalized.endsWith('/')) {
    throw new GuardError(errorCode, `${flagLabel} path "${raw}" must not have a trailing "/".`);
  }
  if (normalized.split('/').includes('..')) {
    throw new GuardError(errorCode, `${flagLabel} path "${raw}" must not contain "..".`);
  }
  return normalized;
}

function listNonIgnoredPathsForRoot(worktreePath, relRoot) {
  const res = runGit(
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', relRoot],
    { cwd: worktreePath, encoding: 'utf8', env: buildCleanChildEnv() },
  );
  if (!res.stdout) return [];
  const out = [];
  for (const token of res.stdout.split('\0')) {
    if (token.length > 0) out.push(normalizeSlash(token));
  }
  return out;
}

function inspectPathChain(realWorktree, relPath) {
  const worktreeWithSep = foldCase(realWorktree).endsWith(path.sep)
    ? foldCase(realWorktree)
    : `${foldCase(realWorktree)}${path.sep}`;
  const segments = relPath.split('/');
  let cur = realWorktree;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]);
    let stat;
    try {
      stat = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return { kind: 'missing', stat: null, fullPath: cur };
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      return { kind: 'symlink', stat, fullPath: cur };
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !stat.isDirectory()) {
      return { kind: 'parent-not-dir', stat, fullPath: cur };
    }
    if (isLast) {
      const realEntry = realpathNative(cur);
      if (!foldCase(realEntry).startsWith(worktreeWithSep)) {
        return { kind: 'escape', stat, fullPath: cur };
      }
      if (stat.isDirectory()) return { kind: 'dir', stat, fullPath: cur };
      if (stat.isFile()) return { kind: 'file', stat, fullPath: cur };
      return { kind: 'special', stat, fullPath: cur };
    }
  }
  return { kind: 'missing', stat: null, fullPath: realWorktree };
}

export function buildFreezeManifest(worktreePath, roots = [], { hashFiles = true } = {}) {
  if (!Array.isArray(roots)) {
    throw new GuardError('INVALID_FREEZE_PATH', 'Freeze roots must be an array.');
  }
  if (roots.length === 0) {
    return { roots: [], entries: {} };
  }
  let realWorktree;
  try {
    realWorktree = realpathNative(path.resolve(worktreePath));
  } catch (err) {
    throw new GuardError('INVALID_FREEZE_PATH', `Invalid worktree path "${worktreePath}": ${err.message}`);
  }

  const dedupedRoots = [];
  const rootSet = new Set();
  for (const raw of roots) {
    const norm = validateExactRepoPath(raw, 'INVALID_FREEZE_PATH', '--freeze');
    if (!rootSet.has(norm)) {
      rootSet.add(norm);
      dedupedRoots.push(norm);
    }
  }
  dedupedRoots.sort(cmpStr);

  const entriesMap = new Map();
  for (const root of dedupedRoots) {
    const rootInfo = inspectPathChain(realWorktree, root);
    if (rootInfo.kind === 'missing') {
      throw new GuardError('INVALID_FREEZE_PATH', `Freeze path does not exist: "${root}".`);
    }
    if (rootInfo.kind === 'symlink' || rootInfo.kind === 'escape') {
      throw new GuardError('INVALID_FREEZE_PATH', `Freeze path must not be a symlink or cross one: "${root}".`);
    }
    if (rootInfo.kind !== 'file' && rootInfo.kind !== 'dir') {
      throw new GuardError('INVALID_FREEZE_PATH', `Freeze path must be a regular file or directory: "${root}".`);
    }

    const listed = listNonIgnoredPathsForRoot(realWorktree, root);
    const uniqueListed = [...new Set(listed)].sort(cmpStr);
    if (uniqueListed.length === 0) {
      throw new GuardError(
        'INVALID_FREEZE_PATH',
        `Freeze path "${root}" has no non-ignored files (empty or gitignored).`,
      );
    }

    for (const rel of uniqueListed) {
      if (entriesMap.has(rel)) continue;
      const info = inspectPathChain(realWorktree, rel);
      if (info.kind !== 'file') {
        throw new GuardError(
          'INVALID_FREEZE_PATH',
          `Frozen entry "${rel}" is not a regular non-symlink file (${info.kind}).`,
        );
      }
      entriesMap.set(rel, {
        kind: 'file',
        executable: process.platform === 'win32' ? null : (info.stat.mode & 0o111) !== 0,
        sha256: hashFiles ? hashFileSha256Sync(info.fullPath) : null,
      });
    }
  }

  const entries = {};
  for (const key of [...entriesMap.keys()].sort(cmpStr)) {
    entries[key] = entriesMap.get(key);
  }
  return { roots: dedupedRoots, entries };
}

export function verifyFreezeManifest(worktreePath, manifest) {
  const roots = Array.isArray(manifest?.roots) ? manifest.roots : [];
  const expectedEntries = manifest?.entries ?? {};
  if (roots.length === 0 && Object.keys(expectedEntries).length === 0) {
    return { ok: true, added: [], deleted: [], modified: [], typeOrModeChanged: [] };
  }

  const realWorktree = realpathNative(path.resolve(worktreePath));
  const added = new Set();
  const deleted = new Set();
  const modified = new Set();
  const typeOrModeChanged = new Set();
  const currentSet = new Set();

  for (const root of roots) {
    const rootInfo = inspectPathChain(realWorktree, root);
    if (rootInfo.kind === 'symlink' || rootInfo.kind === 'special' || rootInfo.kind === 'escape' || rootInfo.kind === 'parent-not-dir') {
      const matchedExpected = Object.keys(expectedEntries).filter(
        (rel) => rel === root || rel.startsWith(`${root}/`),
      );
      if (matchedExpected.length > 0) {
        for (const rel of matchedExpected) typeOrModeChanged.add(rel);
      } else {
        typeOrModeChanged.add(root);
      }
      continue;
    }

    const listed = listNonIgnoredPathsForRoot(realWorktree, root);
    for (const rel of listed) {
      currentSet.add(rel);
    }
  }

  for (const rel of [...currentSet].sort(cmpStr)) {
    const expected = Object.hasOwn(expectedEntries, rel) ? expectedEntries[rel] : null;
    const info = inspectPathChain(realWorktree, rel);

    if (!expected) {
      if (info.kind === 'symlink' || info.kind === 'special' || info.kind === 'escape' || info.kind === 'parent-not-dir') {
        typeOrModeChanged.add(rel);
      }
      added.add(rel);
      continue;
    }

    if (info.kind === 'missing') {
      deleted.add(rel);
      continue;
    }
    if (info.kind !== 'file') {
      typeOrModeChanged.add(rel);
      continue;
    }
    const actualExec = process.platform === 'win32' ? null : (info.stat.mode & 0o111) !== 0;
    if (expected.executable !== null && actualExec !== null && expected.executable !== actualExec) {
      typeOrModeChanged.add(rel);
    }
    const actualSha = hashFileSha256Sync(info.fullPath);
    if (actualSha !== expected.sha256) {
      modified.add(rel);
    }
  }

  for (const rel of Object.keys(expectedEntries).sort(cmpStr)) {
    if (currentSet.has(rel) || typeOrModeChanged.has(rel)) continue;
    const info = inspectPathChain(realWorktree, rel);
    if (info.kind === 'missing') {
      deleted.add(rel);
    } else {
      typeOrModeChanged.add(rel);
    }
  }

  const out = {
    added: [...added].sort(cmpStr),
    deleted: [...deleted].sort(cmpStr),
    modified: [...modified].sort(cmpStr),
    typeOrModeChanged: [...typeOrModeChanged].sort(cmpStr),
  };
  return {
    ok:
      out.added.length === 0 &&
      out.deleted.length === 0 &&
      out.modified.length === 0 &&
      out.typeOrModeChanged.length === 0,
    ...out,
  };
}

function assertRegularOrAbsent(filePath, errorCode) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw new GuardError(errorCode, `Failed to inspect "${filePath}": ${err.message}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new GuardError(errorCode, `Refusing symlink or non-regular file: "${filePath}".`);
  }
  return true;
}

function ensureDir0700(dirPath) {
  const abs = path.resolve(dirPath);
  const toCreate = [];
  let cur = abs;
  while (true) {
    try {
      const stat = fs.lstatSync(cur);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new GuardError('INVALID_LOG_DIR', `Path is not a regular directory: "${cur}".`);
      }
      break;
    } catch (err) {
      if (err instanceof GuardError) throw err;
      if (err?.code !== 'ENOENT') {
        throw new GuardError('INVALID_LOG_DIR', `Failed to inspect directory "${cur}": ${err.message}`);
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      toCreate.push(cur);
      cur = parent;
    }
  }

  for (let i = toCreate.length - 1; i >= 0; i -= 1) {
    const dir = toCreate[i];
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      if (process.platform !== 'win32') {
        fs.chmodSync(dir, 0o700);
      }
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw new GuardError('INVALID_LOG_DIR', `Failed to create directory "${dir}": ${err.message}`);
      }
    }
  }
}

function acquireLock(logDir, command) {
  const lockPath = path.join(logDir, LOCK_FILENAME);
  assertRegularOrAbsent(lockPath, 'LOCK_ERROR');
  let fd;
  try {
    const flags =
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_WRONLY |
      (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(lockPath, flags, 0o600);
  } catch (err) {
    if (err?.code === 'EEXIST') {
      throw new GuardError(
        'LOCK_HELD',
        `Lock file already exists at "${lockPath}". Another command may be active or a prior process was terminated abruptly (e.g. SIGKILL). Confirm no hill-climb-gate process is running and remove "${lockPath}" manually.`,
      );
    }
    throw new GuardError('LOCK_ERROR', `Failed to acquire lock "${lockPath}": ${err.message}`);
  }
  try {
    fs.writeFileSync(
      fd,
      `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), command })}\n`,
      'utf8',
    );
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, 0o600);
    }
  } finally {
    fs.closeSync(fd);
  }
  return () => {
    try {
      fs.unlinkSync(lockPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        // Best-effort cleanup of own lock file.
      }
    }
  };
}

function writeStateAtomic(logDir, state) {
  const statePath = path.join(logDir, STATE_FILENAME);
  assertRegularOrAbsent(statePath, 'STATE_SYMLINK');
  const tmpPath = path.join(
    logDir,
    `.${STATE_FILENAME}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, 0o600);
    }
    fs.renameSync(tmpPath, statePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup errors.
    }
    throw new GuardError('STATE_WRITE_ERROR', `Failed to write "${statePath}": ${err.message}`);
  }
}

function readState(logDir) {
  const statePath = path.join(logDir, STATE_FILENAME);
  const exists = assertRegularOrAbsent(statePath, 'STATE_SYMLINK');
  if (!exists) {
    throw new GuardError('STATE_NOT_FOUND', `State file not found at "${statePath}".`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (err) {
    throw new GuardError('STATE_INVALID', `Failed to parse "${statePath}": ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schemaVersion !== SCHEMA_VERSION) {
    throw new GuardError(
      'STATE_INVALID',
      `Unsupported or malformed state.json at "${statePath}" (expected schemaVersion: ${SCHEMA_VERSION}).`,
    );
  }
  if (typeof parsed.logDir === 'string' && parsed.logDir.length > 0) {
    const expectedCanon = foldCase(canonicalizePathWithAncestor(logDir));
    const stateCanon = foldCase(canonicalizePathWithAncestor(parsed.logDir));
    if (stateCanon !== expectedCanon) {
      throw new GuardError(
        'STATE_INVALID',
        `state.json logDir ("${parsed.logDir}") does not match --log-dir ("${logDir}").`,
      );
    }
  }
  return parsed;
}

function appendExperimentLog(logDir, row, tailTitle = null, rawTail = '') {
  const logPath = path.join(logDir, LOG_FILENAME);
  const exists = assertRegularOrAbsent(logPath, 'LOG_SYMLINK');
  if (!exists) {
    const flags =
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      fs.constants.O_WRONLY |
      (fs.constants.O_NOFOLLOW || 0);
    let fd;
    try {
      fd = fs.openSync(logPath, flags, 0o600);
      fs.writeFileSync(fd, `${LOG_HEADER}\n`, 'utf8');
      if (process.platform !== 'win32') {
        fs.fchmodSync(fd, 0o600);
      }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  let chunk = `${row}\n`;
  if (tailTitle && rawTail) {
    const formatted = formatBoundedLogTail(rawTail);
    if (formatted) {
      chunk += `\n### ${escapeMdCell(tailTitle)}\n\n\`\`\`text\n${formatted}\n\`\`\`\n\n`;
    }
  }

  const appendFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(logPath, appendFlags, 0o600);
  try {
    fs.writeFileSync(fd, chunk, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function formatLogRow({
  loop,
  hypothesis,
  diffSummary,
  verdict,
  reasonCode,
  bestToCand,
  sigma,
  flags = [],
  wallMs,
  commit,
}) {
  const cols = [
    String(loop),
    escapeMdCell(hypothesis),
    escapeMdCell(diffSummary || '-'),
    escapeMdCell(verdict),
    escapeMdCell(reasonCode || '-'),
    escapeMdCell(bestToCand || '-'),
    sigma === null || sigma === undefined ? '-' : String(sigma),
    flags.length > 0 ? escapeMdCell(flags.join(', ')) : '-',
    `${Math.max(0, Math.round(wallMs ?? 0))}ms`,
    commit ? escapeMdCell(commit.slice(0, 7)) : '-',
  ];
  return `| ${cols.join(' | ')} |`;
}

function deleteSnapshotParentDir(snapshotPath) {
  if (!snapshotPath || typeof snapshotPath !== 'string') return;
  try {
    const parentDir = path.dirname(path.resolve(snapshotPath));
    if (!path.basename(parentDir).startsWith(SNAPSHOT_DIR_PREFIX)) return;
    let stat;
    try {
      stat = fs.lstatSync(parentDir);
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      return;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    const realTmp = foldCase(realpathNative(os.tmpdir()));
    const realParent = foldCase(realpathNative(parentDir));
    if (realParent === realTmp) return;
    if (foldCase(path.dirname(realParent)) !== realTmp) return;
    fs.rmSync(parentDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // Best-effort cleanup; never mask primary error or result.
  }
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

function appendTailChunks(state, chunk, maxBytes = MAX_OUTPUT_TAIL_BYTES) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (buf.length === 0) return;
  state.chunks.push(buf);
  state.totalBytes += buf.length;
  while (state.totalBytes > maxBytes && state.chunks.length > 0) {
    const excess = state.totalBytes - maxBytes;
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

function buildTailText(state, maxBytes = MAX_OUTPUT_TAIL_BYTES) {
  if (state.chunks.length === 0) return '';
  const merged = Buffer.concat(state.chunks, state.totalBytes);
  let start = 0;
  if (merged.length >= maxBytes) {
    while (start < merged.length && (merged[start] & 0xc0) === 0x80) {
      start += 1;
    }
  }
  return merged.subarray(start).toString('utf8');
}

function runShellCommand(cmd, { cwd, env, timeoutMs, parseMetrics = false, activeRun = null }) {
  const startedAt = Date.now();
  if (activeRun?.interrupted) {
    return Promise.reject(new InterruptedError(activeRun.signal));
  }
  return new Promise((resolve, reject) => {
    const tailState = { chunks: [], totalBytes: 0 };
    const stderrTail = { chunks: [], totalBytes: 0 };
    const decoder = parseMetrics ? new StringDecoder('utf8') : null;
    let lineCarry = '';
    let discardingOversizedLine = false;
    let metricMatchCount = 0;
    let lastMetricValue = null;
    let invalidMetricRaw = null;
    let settled = false;
    let timedOut = false;
    let exitCode = null;
    let exitSignal = null;
    let timeoutTimer = null;
    let graceTimer = null;
    let child;

    const handleMetricLine = (line) => {
      if (invalidMetricRaw !== null) return;
      const parsed = parseMetricFromLine(line);
      if (!parsed.matched) return;
      metricMatchCount += 1;
      if (!parsed.valid) {
        invalidMetricRaw = parsed.raw;
        return;
      }
      lastMetricValue = parsed.value;
    };

    const recordOversizedMetricLine = (segment) => {
      const cap = Math.max(0, MAX_METRIC_LINE_BYTES - lineCarry.length);
      const preview = stripAnsi(lineCarry + segment.slice(0, cap)).replace(/\r/g, '');
      if (preview.startsWith('METRIC=') && invalidMetricRaw === null) {
        invalidMetricRaw = preview;
      }
      lineCarry = '';
    };

    const feedStdoutForMetrics = (buf) => {
      const text = decoder.write(buf);
      if (!text) return;
      let offset = 0;
      while (offset < text.length) {
        const nlIdx = text.indexOf('\n', offset);
        if (nlIdx === -1) {
          const chunk = text.slice(offset);
          if (!discardingOversizedLine) {
            if (lineCarry.length + chunk.length > MAX_METRIC_LINE_BYTES) {
              recordOversizedMetricLine(chunk);
              discardingOversizedLine = true;
            } else {
              lineCarry += chunk;
            }
          }
          break;
        }
        const segment = text.slice(offset, nlIdx);
        offset = nlIdx + 1;
        if (discardingOversizedLine) {
          discardingOversizedLine = false;
          lineCarry = '';
          continue;
        }
        if (lineCarry.length + segment.length > MAX_METRIC_LINE_BYTES) {
          recordOversizedMetricLine(segment);
          continue;
        }
        handleMetricLine(lineCarry + segment);
        lineCarry = '';
      }
    };

    const flushStdoutMetrics = () => {
      if (!decoder) return;
      const endText = decoder.end();
      if (discardingOversizedLine) {
        discardingOversizedLine = false;
        lineCarry = '';
        return;
      }
      if (lineCarry.length + endText.length > MAX_METRIC_LINE_BYTES) {
        recordOversizedMetricLine(endText);
        return;
      }
      lineCarry += endText;
      if (lineCarry.length > 0) {
        handleMetricLine(lineCarry);
        lineCarry = '';
      }
    };

    const finalize = (code, signal, spawnError = null) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (child) liveChildren.delete(child);
      if (activeRun?.interrupted) {
        reject(new InterruptedError(activeRun.signal));
        return;
      }
      if (parseMetrics) flushStdoutMetrics();

      const durationMs = Math.max(0, Date.now() - startedAt);
      const outputTail = buildTailText(tailState);
      const errTail = buildTailText(stderrTail);
      resolve({
        exitCode: code,
        signal,
        timedOut,
        spawnError: spawnError ? spawnError.message : null,
        durationMs,
        outputTail,
        stderrTail: errTail,
        metricMatchCount,
        lastMetricValue,
        invalidMetricRaw,
      });
    };

    try {
      child = spawn(cmd, [], {
        cwd,
        env,
        shell: true,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finalize(null, null, err);
      return;
    }

    liveChildren.add(child);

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
          finalize(exitCode, exitSignal);
        }, CLOSE_GRACE_AFTER_TIMEOUT_MS);
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      appendTailChunks(tailState, chunk);
      if (parseMetrics) {
        feedStdoutForMetrics(chunk);
      }
    });
    child.stderr?.on('data', (chunk) => {
      appendTailChunks(tailState, chunk);
      appendTailChunks(stderrTail, chunk);
    });
    child.on('error', (err) => finalize(null, null, err));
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
          finalize(exitCode, exitSignal);
        }, CLOSE_GRACE_AFTER_TIMEOUT_MS);
      }
    });
    child.on('close', (code, signal) => {
      if (!settled) killProcessTreeSync(child);
      finalize(code ?? exitCode, signal ?? exitSignal);
    });
  });
}

function runNodeScript(scriptPath, args, { cwd, env, timeoutMs, activeRun = null }) {
  if (activeRun?.interrupted) {
    return Promise.reject(new InterruptedError(activeRun.signal));
  }
  return new Promise((resolve, reject) => {
    const outChunks = [];
    let outBytes = 0;
    let outOverflow = false;
    const errTail = { chunks: [], totalBytes: 0 };
    let settled = false;
    let timedOut = false;
    let exitCode = null;
    let exitSignal = null;
    let timeoutTimer = null;
    let graceTimer = null;
    let child;

    const finalize = (code, signal, spawnError = null) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (child) liveChildren.delete(child);
      if (activeRun?.interrupted) {
        reject(new InterruptedError(activeRun.signal));
        return;
      }
      resolve({
        exitCode: code,
        signal,
        timedOut,
        outOverflow,
        spawnError: spawnError ? spawnError.message : null,
        stdout: Buffer.concat(outChunks, outBytes).toString('utf8'),
        stderr: buildTailText(errTail),
      });
    };

    try {
      child = spawn(process.execPath, [scriptPath, ...args], {
        cwd,
        env,
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finalize(null, null, err);
      return;
    }

    liveChildren.add(child);
    const effectiveTimeout = Math.max(timeoutMs || DEFAULT_CMD_TIMEOUT_MS, 60000);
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
          finalize(exitCode, exitSignal);
        }, CLOSE_GRACE_AFTER_TIMEOUT_MS);
      }
    }, effectiveTimeout);

    child.stdout?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (outBytes + buf.length > MAX_JSON_STDOUT_BYTES) {
        outOverflow = true;
        return;
      }
      outChunks.push(buf);
      outBytes += buf.length;
    });
    child.stderr?.on('data', (chunk) => appendTailChunks(errTail, chunk));
    child.on('error', (err) => finalize(null, null, err));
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
          finalize(exitCode, exitSignal);
        }, CLOSE_GRACE_AFTER_TIMEOUT_MS);
      }
    });
    child.on('close', (code, signal) => {
      if (!settled) killProcessTreeSync(child);
      finalize(code ?? exitCode, signal ?? exitSignal);
    });
  });
}

function runGitAllowAny(args, { cwd, env }) {
  const res = spawnSync('git', [...GIT_GLOBAL_PREFIX, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: res.status,
    signal: res.signal,
    error: res.error ?? null,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function assertBranchAndHead(worktreePath, expectedSha, branch, env) {
  const headRes = runGitAllowAny(['rev-parse', '--verify', 'HEAD'], { cwd: worktreePath, env });
  const headSha = stripTrailingLineEnd(headRes.stdout).trim();
  if (headRes.error || headRes.status !== 0 || !HEX_OID_REGEX.test(headSha)) {
    return { ok: false, message: `Unable to resolve HEAD in worktree "${worktreePath}".` };
  }
  if (headSha !== expectedSha) {
    return {
      ok: false,
      message: `HEAD drifted from expected bestSha ${expectedSha.slice(0, 7)} to ${headSha.slice(0, 7)}.`,
    };
  }
  const symRes = runGitAllowAny(['symbolic-ref', '-q', 'HEAD'], { cwd: worktreePath, env });
  const symRef = stripTrailingLineEnd(symRes.stdout).trim();
  const expectedRef = `refs/heads/${branch}`;
  if (symRes.error || symRes.status !== 0 || symRef !== expectedRef) {
    return {
      ok: false,
      message: `HEAD symbolic ref drifted (expected "${expectedRef}", got "${symRef || 'detached'}").`,
    };
  }
  return { ok: true };
}

function isWorktreeClean(worktreePath, env) {
  const res = runGit(['status', '--porcelain=v1', '-z', '-uall'], {
    cwd: worktreePath,
    encoding: 'utf8',
    env,
  });
  return res.stdout.length === 0;
}

function listIgnoredPaths(worktreePath, env) {
  const res = runGit(['status', '--ignored=matching', '--porcelain=v1', '-z'], {
    cwd: worktreePath,
    encoding: 'utf8',
    env,
  });
  const ignored = new Set();
  if (!res.stdout) return ignored;
  const tokens = res.stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    if (entry.startsWith('!! ')) {
      ignored.add(normalizeSlash(entry.slice(3)));
    } else if (entry.startsWith('R') || entry.startsWith('C')) {
      i += 1;
    }
  }
  return ignored;
}

function escapeGitignoreExcludePath(relPath) {
  const norm = normalizeSlash(relPath).replace(/^\/+/, '');
  const hasTrailingSlash = norm.endsWith('/');
  const body = hasTrailingSlash ? norm.slice(0, -1) : norm;
  const escaped = body.replace(/[\\*?[\]!#]/g, '\\$&').replace(/ $/g, '\\ ');
  return `/${escaped}${hasTrailingSlash ? '/' : ''}`;
}

function performSelectiveRevert(state, env) {
  const resetRes = runGitAllowAny(['reset', '--hard', state.bestSha], {
    cwd: state.worktreePath,
    env,
  });
  if (resetRes.error || resetRes.status !== 0) {
    return {
      ok: false,
      message: `git reset --hard ${state.bestSha.slice(0, 7)} failed: ${(resetRes.stderr || resetRes.error?.message || '').trim()}`,
      tail: `${resetRes.stdout}${resetRes.stderr}`,
    };
  }

  const cleanArgs = ['clean', '-ffdx'];
  for (const rel of state.setupIgnoredPaths ?? []) {
    cleanArgs.push('-e', escapeGitignoreExcludePath(rel));
  }
  const cleanRes = runGitAllowAny(cleanArgs, {
    cwd: state.worktreePath,
    env,
  });
  if (cleanRes.error || cleanRes.status !== 0) {
    return {
      ok: false,
      message: `git clean failed: ${(cleanRes.stderr || cleanRes.error?.message || '').trim()}`,
      tail: `${cleanRes.stdout}${cleanRes.stderr}`,
    };
  }

  const headCheck = assertBranchAndHead(state.worktreePath, state.bestSha, state.branch, env);
  if (!headCheck.ok) {
    return { ok: false, message: headCheck.message, tail: '' };
  }

  try {
    if (!isWorktreeClean(state.worktreePath, env)) {
      return {
        ok: false,
        message: 'Working tree is not clean after selective revert.',
        tail: '',
      };
    }
  } catch (err) {
    return { ok: false, message: `Post-revert status check failed: ${err.message}`, tail: '' };
  }

  const freezeCheck = verifyFreezeManifest(state.worktreePath, state.freezeManifest);
  if (!freezeCheck.ok) {
    return {
      ok: false,
      message: `Frozen files did not match manifest after selective revert: ${JSON.stringify(freezeCheck)}`,
      tail: JSON.stringify(freezeCheck, null, 2),
    };
  }

  return { ok: true };
}

function resolveCleanRepoContext(cwd, env) {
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

  const verRes = spawnSync('git', ['--version'], {
    cwd: absCwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (verRes.error) {
    if (verRes.error.code === 'ENOBUFS') {
      throw new GuardError('GIT_OUTPUT_TOO_LARGE', 'Git --version output exceeded buffer limit.');
    }
    if (verRes.error.code === 'ENOENT') {
      throw new GuardError('GIT_NOT_FOUND', 'Git executable was not found on PATH.');
    }
    throw new GuardError('GIT_EXEC_ERROR', `Failed to run git --version: ${verRes.error.message}`);
  }
  if (verRes.status !== 0) {
    throw new GuardError('GIT_VERSION_UNSUPPORTED', `git --version exited with code ${verRes.status}.`);
  }
  const verOut = verRes.stdout || '';
  const match = /git version (\d+)\.(\d+)/.exec(verOut);
  if (!match) {
    throw new GuardError(
      'GIT_VERSION_UNSUPPORTED',
      `Unable to parse git version from "${verOut.trim()}".`,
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

  const bareRes = runGit(['rev-parse', '--is-bare-repository'], {
    cwd: absCwd,
    env,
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
    env,
    allowedExitCodes: [0, 128],
  });
  const topRaw = stripTrailingLineEnd(topRes.stdout);
  if (topRes.status !== 0 || !topRaw) {
    throw new GuardError('NOT_A_GIT_REPO', `Not inside a Git work tree: ${absCwd}`);
  }

  const gitDirRes = runGit(['rev-parse', '--git-dir'], { cwd: absCwd, env });
  const gitCommonRes = runGit(['rev-parse', '--git-common-dir'], { cwd: absCwd, env });
  return {
    repoRoot: realpathNative(path.resolve(absCwd, topRaw)),
    gitDir: realpathNative(path.resolve(absCwd, stripTrailingLineEnd(gitDirRes.stdout))),
    gitCommonDir: realpathNative(path.resolve(absCwd, stripTrailingLineEnd(gitCommonRes.stdout))),
  };
}

export function computeIgnoredPathsFingerprint(worktreePath, relPaths) {
  if (!Array.isArray(relPaths) || relPaths.length === 0) return null;
  const hash = crypto.createHash('sha256');
  const sortedRoots = [...new Set(relPaths)].sort(cmpStr);

  const visit = (fullPath, entryRel) => {
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        hash.update(`MISSING\0${entryRel}\0`);
        return;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      hash.update(`SYMLINK\0${entryRel}\0${fs.readlinkSync(fullPath)}\0`);
      return;
    }
    if (stat.isDirectory()) {
      hash.update(`DIR\0${entryRel}\0`);
      const children = fs.readdirSync(fullPath).sort(cmpStr);
      for (const child of children) {
        visit(path.join(fullPath, child), `${entryRel}/${child}`);
      }
      return;
    }
    if (stat.isFile()) {
      const execFlag = process.platform === 'win32' ? '' : String((stat.mode & 0o111) !== 0);
      hash.update(
        `FILE\0${entryRel}\0${execFlag}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}\0${stat.mode}\0`,
      );
      return;
    }
    hash.update(`SPECIAL\0${entryRel}\0`);
  };

  for (const rawRel of sortedRoots) {
    const trimmed = normalizeSlash(rawRel).replace(/\/+$/, '');
    if (!trimmed) continue;
    visit(path.join(worktreePath, trimmed), trimmed);
  }
  return hash.digest('hex');
}

function cleanNonSetupIgnoredPaths(worktreePath, setupIgnoredPaths, env) {
  const setupSet = new Set(setupIgnoredPaths ?? []);
  const targets = [...listIgnoredPaths(worktreePath, env)]
    .filter((rel) => !setupSet.has(rel))
    .sort(cmpStr);
  if (targets.length === 0) {
    return { ok: true, cleaned: [] };
  }
  for (let i = 0; i < targets.length; i += GIT_CLEAN_CHUNK_SIZE) {
    const chunk = targets.slice(i, i + GIT_CLEAN_CHUNK_SIZE);
    const res = runGitAllowAny(['clean', '-ffdX', '--', ...chunk], {
      cwd: worktreePath,
      env,
    });
    if (res.error || res.signal || res.status !== 0) {
      return {
        ok: false,
        message: `git clean -ffdX failed for non-setup ignored paths: ${(res.stderr || res.error?.message || '').trim()}`,
        tail: `${res.stdout}${res.stderr}`,
      };
    }
  }
  return { ok: true, cleaned: targets };
}

function captureWorktreeTreeSha(worktreePath, bestSha, baseEnv) {
  const tmpDir = fs.mkdtempSync(path.join(realpathNative(os.tmpdir()), 'hc-idx-'));
  if (process.platform !== 'win32') {
    fs.chmodSync(tmpDir, 0o700);
  }
  try {
    const idxEnv = buildCleanChildEnv(baseEnv, { GIT_INDEX_FILE: path.join(tmpDir, 'index') });
    runGit(['read-tree', bestSha], { cwd: worktreePath, env: idxEnv });
    runGit(['add', '-A'], { cwd: worktreePath, env: idxEnv });
    return stripTrailingLineEnd(
      runGit(['write-tree'], { cwd: worktreePath, env: idxEnv }).stdout,
    ).trim();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function resolveExistingLogDir(flags, cwd) {
  if (typeof flags['log-dir'] !== 'string' || flags['log-dir'].trim().length === 0) {
    throw new GuardError('INVALID_ARGS', 'Required flag --log-dir <path> is missing.');
  }
  return canonicalizePathWithAncestor(path.resolve(cwd, flags['log-dir']));
}

function resolveDefaultLogDir(repoHash, slug, env) {
  let base;
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA;
    if (typeof localAppData !== 'string' || localAppData.trim().length === 0) {
      throw new GuardError(
        'MISSING_LOCALAPPDATA',
        'Environment variable LOCALAPPDATA is not set; pass --log-dir explicitly.',
      );
    }
    base = localAppData;
  } else {
    const xdg = env.XDG_CACHE_HOME;
    base = typeof xdg === 'string' && xdg.trim().length > 0 ? xdg : path.join(os.homedir(), '.cache');
  }
  const cacheRoot = path.join(base, 'kinasr-hill-climb');
  const primary = path.join(cacheRoot, `${repoHash}-${slug}`);
  const hasArtifacts =
    entryExists(path.join(primary, STATE_FILENAME)) ||
    entryExists(path.join(primary, LOCK_FILENAME)) ||
    entryExists(path.join(primary, LOG_FILENAME));
  if (!hasArtifacts) {
    return primary;
  }
  const stamp = formatCompactTimestamp();
  for (let i = 0; i < 16; i += 1) {
    const suffix = crypto.randomBytes(3).toString('hex');
    const candidate = path.join(cacheRoot, `${repoHash}-${slug}-${stamp}-${suffix}`);
    if (!entryExists(candidate)) {
      return candidate;
    }
  }
  throw new GuardError(
    'STATE_EXISTS',
    `Unable to allocate a unique default log directory under "${cacheRoot}". Pass --log-dir explicitly.`,
  );
}

function parseFiniteNumberFlag(raw, name, { min = -Infinity } = {}) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !STRICT_NUMBER_REGEX.test(raw)) {
    throw new GuardError('INVALID_ARGS', `Flag --${name} must be a finite number (got "${raw}").`);
  }
  const val = Number(raw);
  if (!Number.isFinite(val)) {
    throw new GuardError('INVALID_ARGS', `Flag --${name} must be a finite number (got "${raw}").`);
  }
  if (val < min) {
    throw new GuardError('INVALID_ARGS', `Flag --${name} must be >= ${min} (got ${val}).`);
  }
  return normalizeZero(val);
}

function parseIntFlag(raw, name, { min = 0 } = {}) {
  if (raw === undefined) return undefined;
  const pattern = min >= 1 ? POS_INT_REGEX : NON_NEG_INT_REGEX;
  if (typeof raw !== 'string' || !pattern.test(raw)) {
    throw new GuardError('INVALID_ARGS', `Flag --${name} must be an integer >= ${min} (got "${raw}").`);
  }
  const val = Number(raw);
  if (!Number.isSafeInteger(val) || val < min) {
    throw new GuardError('INVALID_ARGS', `Flag --${name} is out of range (got "${raw}").`);
  }
  return val;
}

function preValidateAndParseSubcommandArgs(argv) {
  if (argv.length === 0) {
    throw new GuardError('INVALID_ARGS', 'Missing subcommand. Run with --help for usage.');
  }
  if (argv[0] === '--help' || argv[0] === '-h') {
    return { help: true, subcommand: null, flags: { help: true, json: true } };
  }
  const subcommand = argv[0];
  if (subcommand.startsWith('-') || !VALID_SUBCOMMANDS.has(subcommand)) {
    throw new GuardError(
      'INVALID_ARGS',
      `Unknown subcommand "${subcommand}". Expected one of: init, begin-loop, eval-loop, finish, status.`,
    );
  }

  const schema = SUBCOMMAND_SCHEMAS[subcommand];
  const boolSet = new Set(schema.booleanFlags);
  const valSet = new Set(schema.valueFlags);
  const repSet = new Set(schema.repeatableFlags);
  const seen = new Set();
  const rest = argv.slice(1);

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '--') {
      throw new GuardError('INVALID_ARGS', 'Unexpected positional separator "--".');
    }
    if (token === '-' || !token.startsWith('-')) {
      throw new GuardError('INVALID_ARGS', `Unexpected positional argument "${token}".`);
    }
    if (token === '-h') {
      if (seen.has('help')) {
        throw new GuardError('INVALID_ARGS', 'Duplicate flag --help.');
      }
      seen.add('help');
      continue;
    }
    const eqIdx = token.indexOf('=');
    const flagName = eqIdx === -1 ? token : token.slice(0, eqIdx);
    const hasInline = eqIdx !== -1;
    if (!flagName.startsWith('--')) {
      throw new GuardError('INVALID_ARGS', `Unknown flag "${flagName}".`);
    }
    const key = flagName.slice(2);
    if (!boolSet.has(key) && !valSet.has(key) && !repSet.has(key)) {
      if (ALL_KNOWN_INIT_ONLY.has(key)) {
        throw new GuardError(
          'INVALID_ARGS',
          `Flag --${key} is only accepted by "init" and locked in state.json.`,
        );
      }
      throw new GuardError('INVALID_ARGS', `Unknown flag "${flagName}" for "${subcommand}".`);
    }
    if (boolSet.has(key)) {
      if (hasInline) {
        throw new GuardError('INVALID_ARGS', `Boolean flag --${key} does not accept a value.`);
      }
      if (seen.has(key)) {
        throw new GuardError('INVALID_ARGS', `Duplicate flag --${key}.`);
      }
      seen.add(key);
    } else if (valSet.has(key)) {
      if (seen.has(key)) {
        throw new GuardError('INVALID_ARGS', `Duplicate flag --${key}.`);
      }
      seen.add(key);
      if (!hasInline) {
        if (i + 1 >= rest.length) {
          throw new GuardError('INVALID_ARGS', `Missing value for flag --${key}.`);
        }
        i += 1;
      }
    } else if (repSet.has(key)) {
      if (!hasInline) {
        if (i + 1 >= rest.length) {
          throw new GuardError('INVALID_ARGS', `Missing value for flag --${key}.`);
        }
        i += 1;
      }
    }
  }

  const { flags } = parseArgs(rest, {
    booleanFlags: schema.booleanFlags,
    valueFlags: schema.valueFlags,
    repeatableFlags: schema.repeatableFlags,
    aliases: { '-h': '--help' },
    allowPositionals: false,
  });

  if (flags.help) {
    return { help: true, subcommand, flags };
  }
  return { help: false, subcommand, flags };
}

function checkRefCollisions(repoRoot, branch, env) {
  const targetRefLower = `refs/heads/${branch}`.toLowerCase();
  const branchLower = branch.toLowerCase();
  const res = runGit(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
  });
  const refs = res.stdout.split(/\r?\n/).filter(Boolean);
  for (const ref of refs) {
    const refLower = ref.toLowerCase();
    if (refLower.startsWith('refs/heads/')) {
      const localNameLower = refLower.slice('refs/heads/'.length);
      if (
        refLower === targetRefLower ||
        branchLower.startsWith(`${localNameLower}/`) ||
        localNameLower.startsWith(`${branchLower}/`)
      ) {
        throw new GuardError(
          'BRANCH_COLLISION',
          `Branch "${branch}" collides with existing local ref "${ref}".`,
        );
      }
    } else if (refLower.startsWith('refs/remotes/')) {
      const withoutPrefix = refLower.slice('refs/remotes/'.length);
      const slashIdx = withoutPrefix.indexOf('/');
      if (slashIdx === -1) continue;
      const remoteBranchLower = withoutPrefix.slice(slashIdx + 1);
      if (
        remoteBranchLower === branchLower ||
        branchLower.startsWith(`${remoteBranchLower}/`) ||
        remoteBranchLower.startsWith(`${branchLower}/`)
      ) {
        throw new GuardError(
          'BRANCH_COLLISION',
          `Branch "${branch}" collides with existing remote ref "${ref}".`,
        );
      }
    }
  }

  const wtRes = runGit(['worktree', 'list', '--porcelain'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
  });
  for (const line of wtRes.stdout.split(/\r?\n/)) {
    if (line.startsWith('branch ')) {
      const wtBranch = line.slice('branch '.length).trim().toLowerCase();
      if (wtBranch === targetRefLower) {
        throw new GuardError(
          'WORKTREE_COLLISION',
          `Branch "${branch}" is already checked out in an existing worktree.`,
        );
      }
    }
  }
}

function buildRecentAttempts(history) {
  const slice = (Array.isArray(history) ? history : []).slice(-MAX_RECENT_ATTEMPTS).map((entry) => ({
    loop: entry.loop,
    hypothesis: sanitizeHypothesis(entry.hypothesis ?? '').slice(0, MAX_RECENT_HYPOTHESIS_CHARS),
    verdict: entry.verdict,
    reasonCode: entry.reasonCode ?? null,
    delta: entry.delta ?? null,
  }));
  while (slice.length > 0 && Buffer.byteLength(JSON.stringify(slice), 'utf8') > MAX_RECENT_ATTEMPTS_BYTES) {
    slice.shift();
  }
  return slice;
}

async function runSecurityGuardSnapshot(worktreePath, env, timeoutMs, activeRun = null) {
  const res = await runNodeScript(
    SECURITY_GUARD_SCRIPT,
    ['snapshot', '--mode', 'write', '--json', '--cwd', worktreePath],
    { cwd: worktreePath, env, timeoutMs, activeRun },
  );
  if (res.spawnError || res.timedOut || res.outOverflow || res.exitCode !== 0) {
    throw new GuardError(
      'SECURITY_GUARD_SNAPSHOT_FAILED',
      `security-guard.mjs snapshot failed (exit ${res.exitCode}): ${(res.stderr || res.stdout || res.spawnError || '').trim()}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (err) {
    throw new GuardError(
      'SECURITY_GUARD_SNAPSHOT_FAILED',
      `Failed to parse security-guard.mjs snapshot JSON: ${err.message}`,
    );
  }
  if (!parsed || typeof parsed.snapshotPath !== 'string' || parsed.snapshotPath.length === 0) {
    throw new GuardError(
      'SECURITY_GUARD_SNAPSHOT_FAILED',
      'security-guard.mjs snapshot did not return a valid snapshotPath.',
    );
  }
  return parsed.snapshotPath;
}

async function runSecurityGuardVerify({
  worktreePath,
  snapshotPath,
  baseSha,
  declaredPaths,
  env,
  timeoutMs,
  activeRun = null,
}) {
  const args = [
    'verify',
    '--mode',
    'write',
    '--snapshot',
    snapshotPath,
    '--base',
    baseSha,
  ];
  for (const p of declaredPaths ?? []) {
    args.push('--declared', p);
  }
  args.push('--cwd', worktreePath, '--json');
  return runNodeScript(SECURITY_GUARD_SCRIPT, args, { cwd: worktreePath, env, timeoutMs, activeRun });
}

function buildWorktreeTempPath(wtParent) {
  const wrapperDir = fs.mkdtempSync(path.join(wtParent, WORKTREE_DIR_PREFIX));
  if (process.platform !== 'win32') {
    fs.chmodSync(wrapperDir, 0o700);
  }
  return { wrapperDir, worktreePath: path.join(wrapperDir, 'wt') };
}

function removeWrapperDirSafe(wrapperDir, forbiddenRoots) {
  try {
    if (!path.basename(wrapperDir).startsWith(WORKTREE_DIR_PREFIX)) return;
    assertOutsidePath(wrapperDir, forbiddenRoots, 'wrapperDir');
    const stat = fs.lstatSync(wrapperDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    fs.rmdirSync(wrapperDir);
  } catch {
    // Only remove if empty and safe.
  }
}

function quotePowerShellLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function quotePosixShellLiteral(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function makeManualCleanupCommands(repoRoot, worktreePath) {
  if (process.platform === 'win32') {
    return [
      `Remove-Item -LiteralPath ${quotePowerShellLiteral(worktreePath)} -Recurse -Force`,
      `git -C ${quotePowerShellLiteral(repoRoot)} worktree prune`,
    ];
  }
  return [
    `rm -rf ${quotePosixShellLiteral(worktreePath)}`,
    `git -C ${quotePosixShellLiteral(repoRoot)} worktree prune`,
  ];
}

function makeManualBranchDeleteCommand(repoRoot, branch) {
  if (process.platform === 'win32') {
    return `git -C ${quotePowerShellLiteral(repoRoot)} branch -D ${quotePowerShellLiteral(branch)}`;
  }
  return `git -C ${quotePosixShellLiteral(repoRoot)} branch -D ${quotePosixShellLiteral(branch)}`;
}

function isSafeWorktreeRemovalTarget(state) {
  if (!state?.worktreePath || typeof state.worktreePath !== 'string') return false;
  if (path.basename(state.worktreePath) !== 'wt') return false;
  if (!path.basename(path.dirname(state.worktreePath)).startsWith(WORKTREE_DIR_PREFIX)) return false;
  try {
    const stat = fs.lstatSync(state.worktreePath);
    if (stat.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  return true;
}

function writeAndEmit(payload, stdout, stderr) {
  emitResult(payload, { json: true, stdout, stderr });
}

async function runBenchBatch(config, worktreePath, env, { isLoop0, activeRun = null }) {
  const warnings = [];
  for (let w = 0; w < config.warmup; w += 1) {
    const res = await runShellCommand(config.benchCmd, {
      cwd: worktreePath,
      env,
      timeoutMs: config.cmdTimeoutMs,
      parseMetrics: false,
      activeRun,
    });
    if (res.spawnError || res.timedOut || res.signal || res.exitCode !== 0) {
      const code = isLoop0 ? 'LOOP0_FAILED' : res.timedOut ? 'BENCH_TIMEOUT' : 'WARMUP_FAILED';
      return {
        ok: false,
        verdict: isLoop0 ? 'HALTED' : 'METRIC_PARSE_ERROR',
        reasonCode: code,
        message: res.timedOut
          ? `Benchmark warmup ${w + 1}/${config.warmup} timed out after ${config.cmdTimeoutMs}ms.`
          : `Benchmark warmup ${w + 1}/${config.warmup} failed (exit ${res.exitCode}${res.spawnError ? `: ${res.spawnError}` : ''}).`,
        tail: res.outputTail || res.stderrTail,
        warnings,
      };
    }
  }

  const samples = [];
  let maxMatchCount = 0;
  const measuredStart = Date.now();
  for (let r = 0; r < config.runs; r += 1) {
    const res = await runShellCommand(config.benchCmd, {
      cwd: worktreePath,
      env,
      timeoutMs: config.cmdTimeoutMs,
      parseMetrics: true,
      activeRun,
    });
    if (res.invalidMetricRaw !== null) {
      return {
        ok: false,
        verdict: isLoop0 ? 'HALTED' : 'METRIC_PARSE_ERROR',
        reasonCode: isLoop0 ? 'LOOP0_FAILED' : 'INVALID_METRIC_LINE',
        message: `Malformed or non-finite METRIC= line in benchmark run ${r + 1}/${config.runs}: ${sanitizeSingleLine(redactSecrets(res.invalidMetricRaw))}`,
        tail: res.outputTail || res.stderrTail || res.invalidMetricRaw,
        warnings,
      };
    }
    if (res.spawnError || res.timedOut || res.signal || res.exitCode !== 0) {
      return {
        ok: false,
        verdict: isLoop0 ? 'HALTED' : 'METRIC_PARSE_ERROR',
        reasonCode: isLoop0 ? 'LOOP0_FAILED' : res.timedOut ? 'BENCH_TIMEOUT' : 'BENCH_FAILED',
        message: res.timedOut
          ? `Benchmark run ${r + 1}/${config.runs} timed out after ${config.cmdTimeoutMs}ms.`
          : `Benchmark run ${r + 1}/${config.runs} failed (exit ${res.exitCode}${res.spawnError ? `: ${res.spawnError}` : ''}).`,
        tail: res.outputTail || res.stderrTail,
        warnings,
      };
    }
    if (res.metricMatchCount === 0 || res.lastMetricValue === null) {
      return {
        ok: false,
        verdict: isLoop0 ? 'HALTED' : 'METRIC_PARSE_ERROR',
        reasonCode: isLoop0 ? 'LOOP0_FAILED' : 'NO_METRIC_LINE',
        message: `Benchmark run ${r + 1}/${config.runs} emitted no METRIC=<number> line on stdout.`,
        tail: res.outputTail || res.stderrTail,
        warnings,
      };
    }
    if (res.metricMatchCount > maxMatchCount) {
      maxMatchCount = res.metricMatchCount;
    }
    samples.push(res.lastMetricValue);
  }
  const wallMs = Math.max(0, Date.now() - measuredStart);
  if (maxMatchCount > 1) {
    warnings.push(`Multiple METRIC= lines detected (${maxMatchCount} in one run); using the last match.`);
  }
  const stats = computeDistributionStats(samples);
  return {
    ok: true,
    samples,
    stats,
    wallMs,
    metricMatchCount: maxMatchCount,
    warnings,
  };
}

async function handleInit(flags, { stdout, stderr, env, cwd, activeRun }) {
  const direction = flags.direction;
  if (direction !== 'min' && direction !== 'max') {
    throw new GuardError('INVALID_ARGS', 'Required flag --direction must be "min" or "max".');
  }
  const benchCmd = flags['bench-cmd'];
  if (typeof benchCmd !== 'string' || benchCmd.trim().length === 0) {
    throw new GuardError('INVALID_ARGS', 'Required flag --bench-cmd must be a non-empty string.');
  }
  const guardrailCmd = flags['guardrail-cmd'];
  if (typeof guardrailCmd !== 'string' || guardrailCmd.trim().length === 0) {
    throw new GuardError('INVALID_ARGS', 'Required flag --guardrail-cmd must be a non-empty string.');
  }
  const setupCmd = flags['setup-cmd'] ?? null;
  if (setupCmd !== null && setupCmd.trim().length === 0) {
    throw new GuardError('INVALID_ARGS', 'Flag --setup-cmd must be a non-empty string.');
  }
  const parityCmd = flags['parity-cmd'] ?? null;
  if (parityCmd !== null && parityCmd.trim().length === 0) {
    throw new GuardError('INVALID_ARGS', 'Flag --parity-cmd must be a non-empty string.');
  }

  const target = flags.target !== undefined ? parseFiniteNumberFlag(flags.target, 'target') : null;
  const minDelta =
    flags['min-delta'] !== undefined
      ? parseFiniteNumberFlag(flags['min-delta'], 'min-delta', { min: 0 })
      : DEFAULT_MIN_DELTA;
  const k =
    flags.k !== undefined ? parseFiniteNumberFlag(flags.k, 'k', { min: 0 }) : DEFAULT_K;
  const warmup =
    flags.warmup !== undefined ? parseIntFlag(flags.warmup, 'warmup', { min: 0 }) : DEFAULT_WARMUP;
  const runs =
    flags.runs !== undefined ? parseIntFlag(flags.runs, 'runs', { min: 1 }) : DEFAULT_RUNS;
  const maxLoops =
    flags['max-loops'] !== undefined
      ? parseIntFlag(flags['max-loops'], 'max-loops', { min: 1 })
      : DEFAULT_MAX_LOOPS;
  const patience =
    flags.patience !== undefined
      ? parseIntFlag(flags.patience, 'patience', { min: 1 })
      : DEFAULT_PATIENCE;
  const cmdTimeoutMs =
    flags['cmd-timeout-ms'] !== undefined
      ? parseIntFlag(flags['cmd-timeout-ms'], 'cmd-timeout-ms', { min: 1000 })
      : DEFAULT_CMD_TIMEOUT_MS;

  const freezeRoots = flags.freeze.map((p) =>
    validateExactRepoPath(p, 'INVALID_FREEZE_PATH', '--freeze'),
  );
  const declaredPaths = flags.declared.map((p) =>
    validateExactRepoPath(p, 'INVALID_DECLARED', '--declared'),
  );

  const cleanEnv = buildCleanChildEnv(env);
  const ctx = resolveCleanRepoContext(cwd, cleanEnv);

  const headRes = runGitAllowAny(['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'], {
    cwd: ctx.repoRoot,
    env: cleanEnv,
  });
  const baseSha = stripTrailingLineEnd(headRes.stdout).trim();
  if (headRes.error || headRes.status !== 0 || !HEX_OID_REGEX.test(baseSha)) {
    throw new GuardError('UNBORN_HEAD', 'Repository HEAD must point to a valid commit.');
  }

  const symRes = runGitAllowAny(['symbolic-ref', '-q', 'HEAD'], {
    cwd: ctx.repoRoot,
    env: cleanEnv,
  });
  if (symRes.error || symRes.status !== 0) {
    throw new GuardError('DETACHED_HEAD', 'Repository HEAD must be on a branch (not detached).');
  }

  if (!isWorktreeClean(ctx.repoRoot, cleanEnv)) {
    throw new GuardError('DIRTY_TREE', 'Working tree must be completely clean before init.');
  }

  const slug = normalizeSlug(flags.slug, benchCmd);
  const branch = `${BRANCH_PREFIX}${slug}`;
  checkRefCollisions(ctx.repoRoot, branch, cleanEnv);

  const repoHash = sha256Hex(foldCase(ctx.gitCommonDir)).slice(0, 16);
  const rawLogDir = flags['log-dir']
    ? path.resolve(cwd, flags['log-dir'])
    : resolveDefaultLogDir(repoHash, slug, env);
  const logDir = assertOutsidePath(rawLogDir, [ctx.repoRoot, ctx.gitCommonDir], '--log-dir');

  let wtParent;
  if (flags['worktree-dir'] !== undefined) {
    if (flags['worktree-dir'].trim().length === 0) {
      throw new GuardError('INVALID_ARGS', 'Flag --worktree-dir must be a non-empty path.');
    }
    const rawWtParent = path.resolve(cwd, flags['worktree-dir']);
    wtParent = assertOutsidePath(
      rawWtParent,
      [ctx.repoRoot, ctx.gitCommonDir, logDir],
      '--worktree-dir',
    );
    assertOutsidePath(logDir, [ctx.repoRoot, ctx.gitCommonDir, wtParent], '--log-dir');
  } else {
    wtParent = realpathNative(os.tmpdir());
  }

  // Validate freeze paths before creating a worktree when no setup command can produce them.
  if (setupCmd === null && freezeRoots.length > 0) {
    buildFreezeManifest(ctx.repoRoot, freezeRoots, { hashFiles: false });
  }

  // Reject pre-existing state.json or symlinked state/log before mutating directories.
  const preStatePath = path.join(logDir, STATE_FILENAME);
  if (assertRegularOrAbsent(preStatePath, 'STATE_SYMLINK')) {
    throw new GuardError(
      'STATE_EXISTS',
      `A session state.json already exists at "${preStatePath}". Choose a new --slug or --log-dir.`,
    );
  }
  assertRegularOrAbsent(path.join(logDir, LOG_FILENAME), 'LOG_SYMLINK');
  assertRegularOrAbsent(path.join(logDir, LOCK_FILENAME), 'LOCK_ERROR');

  ensureDir0700(logDir);
  if (flags['worktree-dir'] !== undefined) {
    ensureDir0700(wtParent);
  }

  const releaseLock = acquireLock(logDir, 'init');
  activeRun.logDir = logDir;
  let snapshotPath = null;
  let wrapperDir = null;
  let worktreePath = null;
  let state = null;
  const setupHint = setupCmd === null
    ? ' Hint: if dependencies or build outputs are missing in the fresh worktree, re-run with --setup-cmd.'
    : '';

  try {
    if (assertRegularOrAbsent(preStatePath, 'STATE_SYMLINK')) {
      throw new GuardError(
        'STATE_EXISTS',
        `A session state.json already exists at "${preStatePath}". Choose a new --slug or --log-dir.`,
      );
    }

    const wtInfo = buildWorktreeTempPath(wtParent);
    wrapperDir = wtInfo.wrapperDir;
    worktreePath = wtInfo.worktreePath;
    assertOutsidePath(logDir, [ctx.repoRoot, ctx.gitCommonDir, worktreePath], '--log-dir');
    assertOutsidePath(worktreePath, [ctx.repoRoot, ctx.gitCommonDir, logDir], 'worktreePath');

    state = {
      schemaVersion: SCHEMA_VERSION,
      status: 'INITIALIZING',
      stopReason: null,
      haltCode: null,
      repoRoot: ctx.repoRoot,
      gitCommonDir: ctx.gitCommonDir,
      repoHash,
      branch,
      worktreePath,
      logDir,
      baseSha,
      bestSha: baseSha,
      config: {
        direction,
        benchCmd,
        guardrailCmd,
        parityCmd,
        setupCmd,
        declaredPaths: [...new Set(declaredPaths)].sort(cmpStr),
        target,
        minDelta,
        k,
        warmup,
        runs,
        maxLoops,
        patience,
        cmdTimeoutMs,
      },
      setupIgnoredPaths: [],
      setupIgnoredFingerprint: null,
      freezeManifest: { roots: [], entries: {} },
      baseline: { samples: [], median: 0, mad: 0, sigma: 0, sigmaMethod: 'mad', wallMs: 0 },
      best: { median: 0, sigma: 0 },
      counters: { loop: 0, acceptedLoops: 0, noImproveCount: 0 },
      activeLoop: null,
      history: [],
    };
    writeStateAtomic(logDir, state);

    throwIfInterrupted(activeRun);
    const wtAddRes = runGitAllowAny(['worktree', 'add', '-b', branch, worktreePath, baseSha], {
      cwd: ctx.repoRoot,
      env: cleanEnv,
    });
    if (wtAddRes.error || wtAddRes.status !== 0) {
      removeWrapperDirSafe(wrapperDir, [ctx.repoRoot, ctx.gitCommonDir, logDir]);
      state.status = 'HALTED';
      state.stopReason = 'HALTED';
      state.haltCode = 'LOOP0_FAILED';
      writeStateAtomic(logDir, state);
      throw new GuardError(
        'WORKTREE_ADD_FAILED',
        `git worktree add failed: ${(wtAddRes.stderr || wtAddRes.error?.message || '').trim()}`,
      );
    }

    state.worktreePath = realpathNative(worktreePath);
    worktreePath = state.worktreePath;
    writeStateAtomic(logDir, state);

    let setupIgnoredPaths = [];
    let freezeManifest = { roots: [], entries: {} };
    let warnings = [];

    const haltInit = (haltCode, message, tail = '', tailTitle = null, extraFields = {}) => {
      state.status = 'HALTED';
      state.stopReason = 'HALTED';
      state.haltCode = haltCode;
      writeStateAtomic(logDir, state);
      appendExperimentLog(
        logDir,
        formatLogRow({
          loop: 0,
          hypothesis: 'baseline',
          diffSummary: '-',
          verdict: 'HALTED',
          reasonCode: haltCode,
          bestToCand: '-',
          sigma: null,
          flags: [],
          wallMs: 0,
          commit: baseSha,
        }),
        tailTitle,
        tail,
      );
      const payload = buildJsonEnvelope({
        check: CHECK_NAME,
        status: 'HALTED',
        summary: `${haltCode}: ${message}`,
        base: baseSha,
        head: baseSha,
        findings: [{ code: haltCode, path: null, message }],
        error: { code: haltCode, message },
        extra: {
          logDir,
          worktreePath,
          branch,
          baseSha,
          baseline: null,
          setupIgnoredPaths,
          freezeCount: Object.keys(freezeManifest.entries).length,
          warnings,
          status: 'HALTED',
          stopReason: 'HALTED',
          haltCode,
          ...extraFields,
        },
      });
      writeAndEmit(payload, stdout, stderr);
      return EXIT_CODES.ERROR;
    };

    const preIgnored = listIgnoredPaths(worktreePath, cleanEnv);
    snapshotPath = await runSecurityGuardSnapshot(worktreePath, cleanEnv, cmdTimeoutMs, activeRun);
    activeRun.snapshotPath = snapshotPath;

    let setupFailure = null;
    if (setupCmd !== null) {
      const setupRes = await runShellCommand(setupCmd, {
        cwd: worktreePath,
        env: cleanEnv,
        timeoutMs: cmdTimeoutMs,
        activeRun,
      });
      if (setupRes.spawnError || setupRes.timedOut || setupRes.signal || setupRes.exitCode !== 0) {
        setupFailure = {
          message: setupRes.timedOut
            ? `--setup-cmd timed out after ${cmdTimeoutMs}ms.`
            : `--setup-cmd failed (exit ${setupRes.exitCode}${setupRes.spawnError ? `: ${setupRes.spawnError}` : ''}).`,
          tail: setupRes.outputTail || setupRes.stderrTail,
        };
      }
    }

    const verifyRes = await runSecurityGuardVerify({
      worktreePath,
      snapshotPath,
      baseSha,
      declaredPaths: state.config.declaredPaths,
      env: cleanEnv,
      timeoutMs: cmdTimeoutMs,
      activeRun,
    });
    deleteSnapshotParentDir(snapshotPath);
    snapshotPath = null;
    activeRun.snapshotPath = null;

    if (verifyRes.spawnError || verifyRes.timedOut || verifyRes.outOverflow || verifyRes.exitCode !== 0) {
      const guardTail = `${verifyRes.stdout}\n${verifyRes.stderr}`.trim();
      return haltInit(
        'SECURITY_GUARD',
        `security-guard.mjs verify failed during init (exit ${verifyRes.exitCode}).`,
        guardTail,
        'Loop 0 (SECURITY_GUARD) Output Tail',
        { guardExitCode: verifyRes.exitCode },
      );
    }

    if (setupFailure) {
      return haltInit(
        'LOOP0_FAILED',
        setupFailure.message,
        setupFailure.tail,
        'Loop 0 (SETUP_FAILED) Output Tail',
      );
    }

    throwIfInterrupted(activeRun);
    if (!isWorktreeClean(worktreePath, cleanEnv)) {
      return haltInit(
        'SETUP_DIRTY_TREE',
        '--setup-cmd left tracked or untracked changes in the worktree.',
      );
    }

    const postIgnored = listIgnoredPaths(worktreePath, cleanEnv);
    setupIgnoredPaths = [...postIgnored].filter((p) => !preIgnored.has(p)).sort(cmpStr);
    warnings = [];
    for (const rel of setupIgnoredPaths) {
      const trimmed = rel.endsWith('/') ? rel.slice(0, -1) : rel;
      const base = path.posix.basename(trimmed);
      if (BUILD_OUTPUT_BASENAMES.has(base)) {
        warnings.push(
          `--setup-cmd created ignored build-output path "${rel}"; it will be excluded from selective reverts.`,
        );
      }
    }
    state.setupIgnoredPaths = setupIgnoredPaths;

    freezeManifest = buildFreezeManifest(worktreePath, freezeRoots);
    state.freezeManifest = freezeManifest;
    writeStateAtomic(logDir, state);

    const haltLoop0 = (message, tail) =>
      haltInit('LOOP0_FAILED', `${message}${setupHint}`, tail, 'Loop 0 (LOOP0_FAILED) Output Tail');

    throwIfInterrupted(activeRun);
    const guardRes = await runShellCommand(guardrailCmd, {
      cwd: worktreePath,
      env: cleanEnv,
      timeoutMs: cmdTimeoutMs,
      activeRun,
    });
    if (guardRes.spawnError || guardRes.timedOut || guardRes.signal || guardRes.exitCode !== 0) {
      return haltLoop0(
        guardRes.timedOut
          ? `Loop 0 --guardrail-cmd timed out after ${cmdTimeoutMs}ms.`
          : `Loop 0 --guardrail-cmd failed (exit ${guardRes.exitCode}${guardRes.spawnError ? `: ${guardRes.spawnError}` : ''}).`,
        guardRes.outputTail || guardRes.stderrTail,
      );
    }

    if (parityCmd !== null) {
      throwIfInterrupted(activeRun);
      const parityRes = await runShellCommand(parityCmd, {
        cwd: worktreePath,
        env: cleanEnv,
        timeoutMs: cmdTimeoutMs,
        activeRun,
      });
      if (parityRes.spawnError || parityRes.timedOut || parityRes.signal || parityRes.exitCode !== 0) {
        return haltLoop0(
          parityRes.timedOut
            ? `Loop 0 --parity-cmd timed out after ${cmdTimeoutMs}ms.`
            : `Loop 0 --parity-cmd failed (exit ${parityRes.exitCode}${parityRes.spawnError ? `: ${parityRes.spawnError}` : ''}).`,
          parityRes.outputTail || parityRes.stderrTail,
        );
      }
    }

    throwIfInterrupted(activeRun);
    const benchRes = await runBenchBatch(state.config, worktreePath, cleanEnv, {
      isLoop0: true,
      activeRun,
    });
    warnings.push(...benchRes.warnings);
    if (!benchRes.ok) {
      return haltLoop0(`Loop 0 benchmark failed: ${benchRes.message}`, benchRes.tail);
    }

    throwIfInterrupted(activeRun);
    state.setupIgnoredFingerprint = computeIgnoredPathsFingerprint(worktreePath, setupIgnoredPaths);

    const baseline = {
      samples: benchRes.samples,
      median: benchRes.stats.median,
      mad: benchRes.stats.mad,
      sigma: benchRes.stats.sigma,
      sigmaMethod: benchRes.stats.sigmaMethod,
      wallMs: benchRes.wallMs,
    };
    state.baseline = baseline;
    state.best = { median: baseline.median, sigma: baseline.sigma };

    const targetMet =
      target !== null && (direction === 'min' ? baseline.median <= target : baseline.median >= target);
    if (targetMet) {
      state.status = 'STOPPED';
      state.stopReason = 'TARGET_MET';
      state.haltCode = null;
    } else {
      state.status = 'READY';
      state.stopReason = null;
      state.haltCode = null;
    }
    writeStateAtomic(logDir, state);

    const logFlags = benchRes.metricMatchCount > 1 ? ['MULTIPLE_METRIC_MATCHES'] : [];
    appendExperimentLog(
      logDir,
      formatLogRow({
        loop: 0,
        hypothesis: 'baseline',
        diffSummary: '-',
        verdict: targetMet ? 'TARGET_MET' : 'BASELINE',
        reasonCode: targetMet ? 'TARGET_MET' : '-',
        bestToCand: String(baseline.median),
        sigma: baseline.sigma,
        flags: logFlags,
        wallMs: baseline.wallMs,
        commit: baseSha,
      }),
    );

    const payload = buildJsonEnvelope({
      check: CHECK_NAME,
      status: state.status,
      summary: targetMet
        ? `Baseline ${baseline.median} already meets target ${target}; run finish.`
        : `Initialized ${branch} at ${baseSha.slice(0, 7)} with baseline median=${baseline.median}, sigma=${baseline.sigma}.`,
      base: baseSha,
      head: baseSha,
      findings: [],
      extra: {
        logDir,
        worktreePath,
        branch,
        baseSha,
        baseline,
        setupIgnoredPaths,
        freezeCount: Object.keys(freezeManifest.entries).length,
        warnings,
        status: state.status,
        stopReason: state.stopReason,
        haltCode: state.haltCode,
      },
    });
    writeAndEmit(payload, stdout, stderr);
    return EXIT_CODES.OK;
  } catch (err) {
    if (err instanceof InterruptedError || activeRun.interrupted) {
      throw err;
    }
    if (state && worktreePath && state.status === 'INITIALIZING') {
      try {
        state.status = 'HALTED';
        state.stopReason = 'HALTED';
        state.haltCode = 'LOOP0_FAILED';
        writeStateAtomic(logDir, state);
      } catch {
        // Ignore secondary persistence error.
      }
    }
    throw err;
  } finally {
    deleteSnapshotParentDir(snapshotPath);
    activeRun.snapshotPath = null;
    releaseLock();
  }
}

async function handleBeginLoop(flags, { stdout, stderr, env, cwd, activeRun }) {
  const logDir = resolveExistingLogDir(flags, cwd);
  const releaseLock = acquireLock(logDir, 'begin-loop');
  activeRun.logDir = logDir;
  let snapshotPath = null;

  try {
    const state = readState(logDir);
    if (state.status !== 'READY') {
      throw new GuardError(
        'INVALID_STATE',
        `begin-loop requires status "READY" (current status: "${state.status}").`,
      );
    }
    const cleanEnv = buildCleanChildEnv(env);
    const headCheck = assertBranchAndHead(state.worktreePath, state.bestSha, state.branch, cleanEnv);
    if (!headCheck.ok) {
      state.status = 'HALTED';
      state.stopReason = 'HALTED';
      state.haltCode = 'REVERT_FAILED';
      writeStateAtomic(logDir, state);
      const payload = buildJsonEnvelope({
        check: CHECK_NAME,
        status: 'HALTED',
        summary: `REVERT_FAILED: ${headCheck.message}`,
        base: state.baseSha,
        head: state.bestSha,
        findings: [{ code: 'REVERT_FAILED', path: null, message: headCheck.message }],
        error: { code: 'REVERT_FAILED', message: headCheck.message },
        extra: {
          status: 'HALTED',
          stopReason: 'HALTED',
          haltCode: 'REVERT_FAILED',
        },
      });
      writeAndEmit(payload, stdout, stderr);
      return EXIT_CODES.ERROR;
    }

    if (!isWorktreeClean(state.worktreePath, cleanEnv)) {
      throw new GuardError(
        'DIRTY_WORKTREE',
        'Worktree must be clean before starting a new loop.',
      );
    }

    throwIfInterrupted(activeRun);
    snapshotPath = await runSecurityGuardSnapshot(
      state.worktreePath,
      cleanEnv,
      state.config.cmdTimeoutMs,
      activeRun,
    );
    activeRun.snapshotPath = snapshotPath;

    if (activeRun.interrupted) {
      deleteSnapshotParentDir(snapshotPath);
      snapshotPath = null;
      activeRun.snapshotPath = null;
      throw new InterruptedError(activeRun.signal);
    }

    const nextLoop = state.counters.loop + 1;
    state.activeLoop = {
      loop: nextLoop,
      snapshotPath,
      startedAt: new Date().toISOString(),
    };
    state.status = 'LOOP_ACTIVE';
    try {
      writeStateAtomic(logDir, state);
    } catch (err) {
      deleteSnapshotParentDir(snapshotPath);
      throw err;
    }
    // Snapshot now owned by activeLoop until eval-loop or finish cleans it up.
    const recentAttempts = buildRecentAttempts(state.history);
    const payload = buildJsonEnvelope({
      check: CHECK_NAME,
      status: state.status,
      summary: `Loop ${nextLoop} started from bestSha ${state.bestSha.slice(0, 7)}.`,
      base: state.baseSha,
      head: state.bestSha,
      findings: [],
      extra: {
        loop: nextLoop,
        bestMedian: state.best.median,
        bestSigma: state.best.sigma,
        noImproveCount: state.counters.noImproveCount,
        remainingLoops: state.config.maxLoops - state.counters.loop,
        recentAttempts,
      },
    });
    writeAndEmit(payload, stdout, stderr);
    return EXIT_CODES.OK;
  } finally {
    activeRun.snapshotPath = null;
    releaseLock();
  }
}

async function handleEvalLoop(flags, { stdout, stderr, env, cwd, activeRun }) {
  const rawHypothesis = flags.hypothesis;
  if (typeof rawHypothesis !== 'string' || rawHypothesis.trim().length === 0) {
    throw new GuardError('INVALID_ARGS', 'Required flag --hypothesis "<text>" must be non-empty.');
  }
  const authorModels = parseAuthorModels(flags['author-model']);
  const logDir = resolveExistingLogDir(flags, cwd);
  const releaseLock = acquireLock(logDir, 'eval-loop');
  activeRun.logDir = logDir;
  let snapshotPath = null;

  try {
    const state = readState(logDir);
    if (state.status !== 'LOOP_ACTIVE' || !state.activeLoop) {
      throw new GuardError(
        'INVALID_STATE',
        `eval-loop requires status "LOOP_ACTIVE" with activeLoop (current status: "${state.status}").`,
      );
    }

    const startedAt = Date.now();
    const loopNum = state.activeLoop.loop;
    snapshotPath = state.activeLoop.snapshotPath;
    activeRun.snapshotPath = snapshotPath;
    const cleanEnv = buildCleanChildEnv(env);
    const displayHypothesis = sanitizeHypothesis(rawHypothesis);

    let candMedian = null;
    let candSigma = null;
    let sigma = state.best.sigma;
    let effectiveThreshold = normalizeZero(
      Math.max(state.config.k * state.best.sigma, state.config.minDelta),
    );
    let delta = null;
    let metricMatchCount = 0;
    let diffSummary = '-';
    let setupFingerprintChecked = false;
    const resultFlags = [];

    const refreshSetupIgnoredFingerprint = () => {
      if (
        !setupFingerprintChecked ||
        !Array.isArray(state.setupIgnoredPaths) ||
        state.setupIgnoredPaths.length === 0
      ) {
        return true;
      }
      try {
        state.setupIgnoredFingerprint = computeIgnoredPathsFingerprint(
          state.worktreePath,
          state.setupIgnoredPaths,
        );
        return true;
      } catch (err) {
        if (err instanceof InterruptedError || activeRun?.interrupted) {
          throw err;
        }
        return finishHalt(
          'REVERT_FAILED',
          `Failed to refresh setup-ignored fingerprint: ${err.message}`,
        );
      }
    };

    const finishHalt = (haltCode, message, tail = '', extraFields = {}) => {
      state.status = 'HALTED';
      state.stopReason = 'HALTED';
      state.haltCode = haltCode;
      state.activeLoop = null;
      const wallMs = Math.max(0, Date.now() - startedAt);
      state.history.push({
        loop: loopNum,
        hypothesis: displayHypothesis,
        verdict: 'HALTED',
        reasonCode: haltCode,
        median: candMedian,
        sigma: candSigma,
        delta,
        sha: null,
        wallMs,
      });
      writeStateAtomic(logDir, state);
      appendExperimentLog(
        logDir,
        formatLogRow({
          loop: loopNum,
          hypothesis: rawHypothesis,
          diffSummary,
          verdict: 'HALTED',
          reasonCode: haltCode,
          bestToCand: candMedian === null ? '-' : `${state.best.median} -> ${candMedian}`,
          sigma,
          flags: resultFlags,
          wallMs,
          commit: null,
        }),
        `Loop ${loopNum} (${haltCode}) Output Tail`,
        tail,
      );
      const payload = buildJsonEnvelope({
        check: CHECK_NAME,
        status: 'HALTED',
        summary: `${haltCode}: ${message}`,
        base: state.baseSha,
        head: state.bestSha,
        findings: [{ code: haltCode, path: null, message }],
        error: { code: haltCode, message },
        extra: {
          loop: loopNum,
          verdict: 'HALTED',
          reasonCode: haltCode,
          bestSha: state.bestSha,
          bestMedian: state.best.median,
          candMedian,
          sigma,
          effectiveThreshold,
          delta,
          metricMatchCount,
          flags: resultFlags,
          status: 'HALTED',
          stopReason: 'HALTED',
          haltCode,
          ...extraFields,
        },
      });
      writeAndEmit(payload, stdout, stderr);
      return EXIT_CODES.ERROR;
    };

    const rejectCandidate = (verdict, reasonCode, message, tail = '') => {
      const revert = performSelectiveRevert(state, cleanEnv);
      if (!revert.ok) {
        return finishHalt(
          'REVERT_FAILED',
          `${revert.message} (during rejection of ${reasonCode})`,
          `${tail}\n${revert.tail}`.trim(),
        );
      }
      const refreshed = refreshSetupIgnoredFingerprint();
      if (refreshed !== true) {
        return refreshed;
      }
      state.counters.loop += 1;
      state.counters.noImproveCount += 1;
      state.activeLoop = null;
      const wallMs = Math.max(0, Date.now() - startedAt);
      state.history.push({
        loop: loopNum,
        hypothesis: displayHypothesis,
        verdict,
        reasonCode,
        median: candMedian,
        sigma: candSigma,
        delta,
        sha: null,
        wallMs,
      });

      if (state.counters.noImproveCount >= state.config.patience) {
        state.status = 'STOPPED';
        state.stopReason = 'PATIENCE_EXHAUSTED';
      } else if (state.counters.loop >= state.config.maxLoops) {
        state.status = 'STOPPED';
        state.stopReason = 'MAX_LOOPS';
      } else {
        state.status = 'READY';
      }
      writeStateAtomic(logDir, state);

      appendExperimentLog(
        logDir,
        formatLogRow({
          loop: loopNum,
          hypothesis: rawHypothesis,
          diffSummary,
          verdict,
          reasonCode,
          bestToCand: candMedian === null ? '-' : `${state.best.median} -> ${candMedian}`,
          sigma,
          flags: resultFlags,
          wallMs,
          commit: null,
        }),
        tail ? `Loop ${loopNum} (${reasonCode}) Output Tail` : null,
        tail,
      );

      const payload = buildJsonEnvelope({
        check: CHECK_NAME,
        status: state.status,
        summary: `Loop ${loopNum} rejected (${verdict}/${reasonCode}): ${message}`,
        base: state.baseSha,
        head: state.bestSha,
        findings: [{ code: reasonCode, path: null, message }],
        extra: {
          loop: loopNum,
          verdict,
          reasonCode,
          bestSha: state.bestSha,
          bestMedian: state.best.median,
          candMedian,
          sigma,
          effectiveThreshold,
          delta,
          metricMatchCount,
          flags: resultFlags,
          status: state.status,
          stopReason: state.stopReason,
          haltCode: state.haltCode,
        },
      });
      writeAndEmit(payload, stdout, stderr);
      return EXIT_CODES.FAIL;
    };

    // Entry precondition: HEAD === bestSha and branch symref.
    const entryHeadCheck = assertBranchAndHead(
      state.worktreePath,
      state.bestSha,
      state.branch,
      cleanEnv,
    );
    if (!entryHeadCheck.ok) {
      return finishHalt('REVERT_FAILED', entryHeadCheck.message);
    }

    // Stage 1: security-guard.mjs verify --mode write (0 retries, exit 4 on any non-zero).
    const sgRes = await runSecurityGuardVerify({
      worktreePath: state.worktreePath,
      snapshotPath,
      baseSha: state.baseSha,
      declaredPaths: state.config.declaredPaths,
      env: cleanEnv,
      timeoutMs: state.config.cmdTimeoutMs,
      activeRun,
    });
    if (sgRes.spawnError || sgRes.timedOut || sgRes.outOverflow || sgRes.exitCode !== 0) {
      const tail = `${sgRes.stdout}\n${sgRes.stderr}`.trim();
      return finishHalt(
        'SECURITY_GUARD',
        `security-guard.mjs verify failed (exit ${sgRes.exitCode}).`,
        tail,
        { guardExitCode: sgRes.exitCode },
      );
    }

    // Stage 2: --freeze manifest check.
    const freezeCheck = verifyFreezeManifest(state.worktreePath, state.freezeManifest);
    if (!freezeCheck.ok) {
      return rejectCandidate(
        'REJECTED_TAMPER',
        'FREEZE_VIOLATION',
        'Candidate modified, deleted, added, or altered mode/type of frozen paths.',
        JSON.stringify(freezeCheck, null, 2),
      );
    }

    // Check setup-created ignored paths for in-place mutations before NO_OP short-circuit.
    if (
      state.setupIgnoredFingerprint &&
      Array.isArray(state.setupIgnoredPaths) &&
      state.setupIgnoredPaths.length > 0
    ) {
      let currentSetupFp;
      try {
        currentSetupFp = computeIgnoredPathsFingerprint(
          state.worktreePath,
          state.setupIgnoredPaths,
        );
      } catch (err) {
        if (err instanceof InterruptedError || activeRun?.interrupted) {
          throw err;
        }
        return finishHalt(
          'REVERT_FAILED',
          `Failed to verify setup-ignored paths fingerprint: ${err.message}`,
        );
      }
      if (currentSetupFp !== state.setupIgnoredFingerprint) {
        return finishHalt(
          'REVERT_FAILED',
          'Setup-created ignored paths were modified in place; cannot safely revert or evaluate.',
          '',
        );
      }
      setupFingerprintChecked = true;
    }

    // Stage 3: Ephemeral commit-tree + check-test-removal.mjs.
    throwIfInterrupted(activeRun);
    let candTreeSha = null;
    const tmpStage3 = fs.mkdtempSync(path.join(realpathNative(os.tmpdir()), 'hc-idx-'));
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpStage3, 0o700);
    }
    try {
      const emptyPrBodyFile = path.resolve(tmpStage3, 'empty-pr-body.txt');
      fs.writeFileSync(emptyPrBodyFile, '', { encoding: 'utf8', flag: 'wx', mode: 0o600 });

      candTreeSha = captureWorktreeTreeSha(state.worktreePath, state.bestSha, env);

      const bestTreeSha = stripTrailingLineEnd(
        runGit(['rev-parse', '--verify', `${state.bestSha}^{tree}`], {
          cwd: state.worktreePath,
          env: cleanEnv,
        }).stdout,
      ).trim();

      if (candTreeSha === bestTreeSha) {
        diffSummary = 'no changes';
        return rejectCandidate('NOISE', 'NO_OP', 'Candidate produced no changes relative to bestSha.');
      }

      diffSummary =
        stripTrailingLineEnd(
          runGit(['diff', '--shortstat', bestTreeSha, candTreeSha], {
            cwd: state.worktreePath,
            env: cleanEnv,
          }).stdout,
        ).trim() || '-';

      const commitEnv = getCommitIdentityEnv(state.worktreePath, env);
      const candCommitSha = stripTrailingLineEnd(
        runGit(['commit-tree', candTreeSha, '-p', state.bestSha, '-m', 'hill-climb-eval'], {
          cwd: state.worktreePath,
          env: commitEnv,
        }).stdout,
      ).trim();

      const ctrRes = await runNodeScript(
        CHECK_TEST_REMOVAL_SCRIPT,
        [
          '--exact-base',
          '--base',
          state.bestSha,
          '--head',
          candCommitSha,
          '--pr-body-file',
          emptyPrBodyFile,
          '--cwd',
          state.worktreePath,
          '--json',
        ],
        { cwd: state.worktreePath, env: cleanEnv, timeoutMs: state.config.cmdTimeoutMs, activeRun },
      );

      let ctrParsed = null;
      try {
        ctrParsed = JSON.parse(ctrRes.stdout);
      } catch {
        ctrParsed = null;
      }

      const ctrFailed =
        ctrRes.spawnError ||
        ctrRes.timedOut ||
        ctrRes.outOverflow ||
        ctrRes.exitCode !== 0 ||
        !ctrParsed ||
        ctrParsed.status !== 'PASS' ||
        !Array.isArray(ctrParsed.findings) ||
        ctrParsed.findings.length > 0 ||
        ctrParsed.justified === true;

      if (ctrFailed) {
        return rejectCandidate(
          'REJECTED_TAMPER',
          'TEST_REMOVAL',
          'check-test-removal.mjs rejected candidate changes.',
          `${ctrRes.stdout}\n${ctrRes.stderr}`.trim(),
        );
      }
    } catch (err) {
      if (err instanceof InterruptedError || activeRun?.interrupted) {
        throw err;
      }
      return finishHalt('REVERT_FAILED', `Stage 3 git evaluation failed: ${err.message}`);
    } finally {
      fs.rmSync(tmpStage3, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }

    // Remove non-setup gitignored paths before running guardrail/parity/benchmark commands.
    throwIfInterrupted(activeRun);
    let cleanIgnoredRes;
    try {
      cleanIgnoredRes = cleanNonSetupIgnoredPaths(
        state.worktreePath,
        state.setupIgnoredPaths,
        cleanEnv,
      );
    } catch (err) {
      if (err instanceof InterruptedError || activeRun?.interrupted) {
        throw err;
      }
      return finishHalt(
        'REVERT_FAILED',
        `Failed to clean non-setup ignored paths: ${err.message}`,
      );
    }
    if (!cleanIgnoredRes.ok) {
      return finishHalt('REVERT_FAILED', cleanIgnoredRes.message, cleanIgnoredRes.tail);
    }

    // Stage 4: --guardrail-cmd.
    throwIfInterrupted(activeRun);
    const guardRes = await runShellCommand(state.config.guardrailCmd, {
      cwd: state.worktreePath,
      env: cleanEnv,
      timeoutMs: state.config.cmdTimeoutMs,
      activeRun,
    });
    if (guardRes.spawnError || guardRes.timedOut || guardRes.signal || guardRes.exitCode !== 0) {
      return rejectCandidate(
        'GUARDRAIL_FAILED',
        guardRes.timedOut ? 'GUARDRAIL_TIMEOUT' : 'GUARDRAIL_FAILED',
        guardRes.timedOut
          ? `--guardrail-cmd timed out after ${state.config.cmdTimeoutMs}ms.`
          : `--guardrail-cmd failed (exit ${guardRes.exitCode}${guardRes.spawnError ? `: ${guardRes.spawnError}` : ''}).`,
        guardRes.outputTail || guardRes.stderrTail,
      );
    }

    // Stage 5: Optional --parity-cmd.
    if (state.config.parityCmd !== null) {
      throwIfInterrupted(activeRun);
      const parityRes = await runShellCommand(state.config.parityCmd, {
        cwd: state.worktreePath,
        env: cleanEnv,
        timeoutMs: state.config.cmdTimeoutMs,
        activeRun,
      });
      if (parityRes.spawnError || parityRes.timedOut || parityRes.signal || parityRes.exitCode !== 0) {
        return rejectCandidate(
          'PARITY_FAILED',
          parityRes.timedOut ? 'PARITY_TIMEOUT' : 'PARITY_FAILED',
          parityRes.timedOut
            ? `--parity-cmd timed out after ${state.config.cmdTimeoutMs}ms.`
            : `--parity-cmd failed (exit ${parityRes.exitCode}${parityRes.spawnError ? `: ${parityRes.spawnError}` : ''}).`,
          parityRes.outputTail || parityRes.stderrTail,
        );
      }
    }

    // Stage 6: --bench-cmd screening (single-batch).
    throwIfInterrupted(activeRun);
    const benchRes = await runBenchBatch(state.config, state.worktreePath, cleanEnv, {
      isLoop0: false,
      activeRun,
    });
    metricMatchCount = benchRes.metricMatchCount ?? 0;
    if (metricMatchCount > 1) {
      resultFlags.push('MULTIPLE_METRIC_MATCHES');
    }
    if (!benchRes.ok) {
      return rejectCandidate('METRIC_PARSE_ERROR', benchRes.reasonCode, benchRes.message, benchRes.tail);
    }

    candMedian = benchRes.stats.median;
    candSigma = benchRes.stats.sigma;
    const cls = classifyCandidate({
      direction: state.config.direction,
      bestMedian: state.best.median,
      bestSigma: state.best.sigma,
      candMedian,
      candSigma,
      k: state.config.k,
      minDelta: state.config.minDelta,
      target: state.config.target,
    });
    sigma = cls.sigma;
    effectiveThreshold = cls.effectiveThreshold;
    delta = normalizeZero(candMedian - state.best.median);

    if (cls.verdict !== 'ACCEPTED') {
      return rejectCandidate(
        cls.verdict,
        cls.verdict,
        `Candidate median ${candMedian} vs best ${state.best.median} (improvement=${cls.improvement}, threshold=${effectiveThreshold}).`,
      );
    }

    // Stage 7: Direct winning commit without --no-verify.
    throwIfInterrupted(activeRun);
    const preCommitHeadCheck = assertBranchAndHead(
      state.worktreePath,
      state.bestSha,
      state.branch,
      cleanEnv,
    );
    if (!preCommitHeadCheck.ok) {
      return finishHalt('REVERT_FAILED', preCommitHeadCheck.message);
    }

    const freezeRecheck = verifyFreezeManifest(state.worktreePath, state.freezeManifest);
    if (!freezeRecheck.ok) {
      return rejectCandidate(
        'REJECTED_TAMPER',
        'FREEZE_VIOLATION',
        'Frozen paths changed during guardrail/parity/benchmark execution.',
        JSON.stringify(freezeRecheck, null, 2),
      );
    }

    // Pre-commit working-tree equality check via temp GIT_INDEX_FILE.
    let postBenchTreeSha;
    let commitEnv;
    try {
      postBenchTreeSha = captureWorktreeTreeSha(state.worktreePath, state.bestSha, env);
      if (postBenchTreeSha !== candTreeSha) {
        return rejectCandidate(
          'GUARDRAIL_FAILED',
          'POST_BENCH_TREE_MUTATED',
          'Working tree changed during guardrail, parity, or benchmark execution.',
        );
      }
      runGit(['add', '-A'], { cwd: state.worktreePath, env: cleanEnv });
      commitEnv = getCommitIdentityEnv(state.worktreePath, env);
    } catch (err) {
      if (err instanceof InterruptedError || activeRun?.interrupted) {
        throw err;
      }
      return finishHalt('REVERT_FAILED', `Stage 7 git commit preparation failed: ${err.message}`);
    }

    const commitMsg = `hill-climb(loop-${loopNum}): ${sanitizeCommitHypothesis(rawHypothesis)}`;
    const commitArgs = ['commit', '-m', commitMsg];
    if (authorModels.length > 0) {
      commitArgs.push('-m', authorModels.map((model) => `Author-Model: ${model}`).join('\n'));
    }
    const commitRes = runGitAllowAny(commitArgs, {
      cwd: state.worktreePath,
      env: commitEnv,
    });
    if (commitRes.error || commitRes.signal || commitRes.status !== 0) {
      return rejectCandidate(
        'GUARDRAIL_FAILED',
        'COMMIT_HOOK_FAILED',
        `git commit failed (exit ${commitRes.status}).`,
        `${commitRes.stdout}\n${commitRes.stderr}`.trim(),
      );
    }

    let headTreeSha;
    let newBestSha;
    try {
      headTreeSha = stripTrailingLineEnd(
        runGit(['rev-parse', '--verify', 'HEAD^{tree}'], {
          cwd: state.worktreePath,
          env: cleanEnv,
        }).stdout,
      ).trim();
      if (headTreeSha !== candTreeSha) {
        return rejectCandidate(
          'GUARDRAIL_FAILED',
          'COMMIT_HOOK_MUTATED',
          'Commit hook modified the committed tree relative to the benchmarked tree.',
        );
      }
      if (authorModels.length > 0) {
        const committedModels = readAuthorModelTrailers(state.worktreePath, cleanEnv);
        if (JSON.stringify(committedModels) !== JSON.stringify(authorModels)) {
          return rejectCandidate(
            'GUARDRAIL_FAILED',
            'COMMIT_HOOK_MUTATED',
            'Commit hook changed the Author-Model: trailers of the winning commit.',
          );
        }
      }
      newBestSha = stripTrailingLineEnd(
        runGit(['rev-parse', '--verify', 'HEAD'], {
          cwd: state.worktreePath,
          env: cleanEnv,
        }).stdout,
      ).trim();
    } catch (err) {
      if (err instanceof InterruptedError || activeRun?.interrupted) {
        throw err;
      }
      return finishHalt('REVERT_FAILED', `Stage 7 post-commit verification failed: ${err.message}`);
    }

    const prevBestMedian = state.best.median;
    if (
      (prevBestMedian > 0 &&
        candMedian > 0 &&
        (candMedian / prevBestMedian > 10 || prevBestMedian / candMedian > 10)) ||
      (state.baseline.wallMs > 0 && benchRes.wallMs < 0.1 * state.baseline.wallMs)
    ) {
      resultFlags.push('IMPLAUSIBLE_JUMP');
    }

    const acceptRefreshed = refreshSetupIgnoredFingerprint();
    if (acceptRefreshed !== true) {
      return acceptRefreshed;
    }
    state.bestSha = newBestSha;
    state.best = { median: candMedian, sigma: candSigma };
    state.counters.acceptedLoops += 1;
    state.counters.loop += 1;
    state.counters.noImproveCount = 0;
    state.activeLoop = null;
    const wallMs = Math.max(0, Date.now() - startedAt);
    const reasonCode = cls.targetMet ? 'TARGET_MET' : 'ACCEPTED';

    state.history.push({
      loop: loopNum,
      hypothesis: displayHypothesis,
      verdict: 'ACCEPTED',
      reasonCode,
      median: candMedian,
      sigma: candSigma,
      delta,
      sha: newBestSha,
      wallMs,
    });

    if (cls.targetMet) {
      state.status = 'STOPPED';
      state.stopReason = 'TARGET_MET';
    } else if (state.counters.loop >= state.config.maxLoops) {
      state.status = 'STOPPED';
      state.stopReason = 'MAX_LOOPS';
    } else {
      state.status = 'READY';
    }
    writeStateAtomic(logDir, state);

    appendExperimentLog(
      logDir,
      formatLogRow({
        loop: loopNum,
        hypothesis: rawHypothesis,
        diffSummary,
        verdict: 'ACCEPTED',
        reasonCode,
        bestToCand: `${prevBestMedian} -> ${candMedian}`,
        sigma,
        flags: resultFlags,
        wallMs,
        commit: newBestSha,
      }),
    );

    const payload = buildJsonEnvelope({
      check: CHECK_NAME,
      status: state.status,
      summary: `Loop ${loopNum} accepted (${prevBestMedian} -> ${candMedian}, sha ${newBestSha.slice(0, 7)}).`,
      base: state.baseSha,
      head: newBestSha,
      findings: [],
      extra: {
        loop: loopNum,
        verdict: 'ACCEPTED',
        reasonCode,
        ...(authorModels.length > 0 ? { authorModels } : {}),
        bestSha: newBestSha,
        bestMedian: candMedian,
        candMedian,
        sigma,
        effectiveThreshold,
        delta,
        metricMatchCount,
        flags: resultFlags,
        status: state.status,
        stopReason: state.stopReason,
        haltCode: state.haltCode,
      },
    });
    writeAndEmit(payload, stdout, stderr);
    return EXIT_CODES.OK;
  } finally {
    deleteSnapshotParentDir(snapshotPath);
    activeRun.snapshotPath = null;
    releaseLock();
  }
}

async function handleFinish(
  flags,
  { stdout, stderr, env, cwd, activeRun, forceStopReason = null, interruptedExit = false },
) {
  const logDir = resolveExistingLogDir(flags, cwd);
  const releaseLock = acquireLock(logDir, 'finish');
  activeRun.logDir = logDir;
  const isInterrupted = forceStopReason === 'INTERRUPTED' || interruptedExit;

  try {
    const state = readState(logDir);
    const cleanEnv = buildCleanChildEnv(env);
    const logPath = path.join(logDir, LOG_FILENAME);

    if (state.activeLoop?.snapshotPath) {
      deleteSnapshotParentDir(state.activeLoop.snapshotPath);
      state.activeLoop = null;
    }

    if (
      forceStopReason &&
      state.stopReason !== 'TARGET_MET' &&
      state.stopReason !== 'PATIENCE_EXHAUSTED' &&
      state.stopReason !== 'MAX_LOOPS'
    ) {
      state.stopReason = forceStopReason;
    } else if (
      flags.abort &&
      state.status !== 'STOPPED' &&
      state.status !== 'HALTED' &&
      state.status !== 'CLEANUP_INCOMPLETE'
    ) {
      state.stopReason = 'ABORTED';
    } else if (state.stopReason === null) {
      state.stopReason = 'ABORTED';
    }

    const emitIncomplete = (message, manualCommands, nextStep, cleanupPath = state.worktreePath) => {
      state.status = 'CLEANUP_INCOMPLETE';
      state.haltCode = 'CLEANUP_INCOMPLETE';
      writeStateAtomic(logDir, state);
      const extra = {
        status: 'CLEANUP_INCOMPLETE',
        stopReason: state.stopReason,
        haltCode: state.haltCode,
        acceptedLoops: state.counters.acceptedLoops,
        branch: state.branch,
        branchDeleted: false,
        logPath,
        declaredPaths: state.config.declaredPaths ?? [],
        cleanupPath,
        manualCommands,
        nextStep,
        ...(isInterrupted ? { interrupted: true, signal: activeRun.signal } : {}),
      };
      const payload = buildJsonEnvelope({
        check: CHECK_NAME,
        status: 'CLEANUP_INCOMPLETE',
        summary: `CLEANUP_INCOMPLETE: ${message}`,
        base: state.baseSha,
        head: state.bestSha,
        findings: [{ code: 'CLEANUP_INCOMPLETE', path: cleanupPath, message }],
        error: { code: 'CLEANUP_INCOMPLETE', message },
        extra,
      });
      writeAndEmit(payload, stdout, stderr);
      return EXIT_CODES.ERROR;
    };

    // Validate containment and non-symlink before attempting removal.
    assertOutsidePath(state.worktreePath, [state.repoRoot, state.gitCommonDir, state.logDir], 'worktreePath');
    let wtStat = null;
    try {
      wtStat = fs.lstatSync(state.worktreePath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        wtStat = { isSymbolicLink: () => false, __error: err.message };
      }
    }

    if (wtStat && wtStat.isSymbolicLink()) {
      return emitIncomplete(
        `Refusing to remove symlinked worktree path "${state.worktreePath}".`,
        makeManualCleanupCommands(state.repoRoot, state.worktreePath),
        'Inspect and remove the symlinked path manually, then re-run finish.',
      );
    }

    if (wtStat) {
      runGitAllowAny(['worktree', 'remove', '--force', state.worktreePath], {
        cwd: state.repoRoot,
        env: cleanEnv,
      });
      const stillThere = entryExists(state.worktreePath);
      if (stillThere && isSafeWorktreeRemovalTarget(state)) {
        try {
          fs.rmSync(state.worktreePath, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100,
          });
        } catch {
          // Handled by presence check below.
        }
      }
    }

    if (entryExists(state.worktreePath)) {
      return emitIncomplete(
        `Worktree could not be removed at "${state.worktreePath}".`,
        makeManualCleanupCommands(state.repoRoot, state.worktreePath),
        'Run the manual cleanup commands, then re-run finish.',
      );
    }

    // Only prune and remove wrapper dir once worktreePath is absent.
    removeWrapperDirSafe(path.dirname(state.worktreePath), [
      state.repoRoot,
      state.gitCommonDir,
      state.logDir,
    ]);
    runGitAllowAny(['worktree', 'prune'], { cwd: state.repoRoot, env: cleanEnv });

    if (state.stopReason === 'HALTED') {
      state.status = 'HALTED';
      if (state.haltCode === 'CLEANUP_INCOMPLETE') {
        state.haltCode = null;
      }
    } else {
      state.status = 'STOPPED';
      state.haltCode = null;
    }

    const refCheck = runGitAllowAny(['show-ref', '--verify', '--quiet', `refs/heads/${state.branch}`], {
      cwd: state.repoRoot,
      env: cleanEnv,
    });
    const branchExists = refCheck.status === 0;
    let branchDeleted = false;
    let nextStep;

    if (state.counters.acceptedLoops === 0) {
      if (branchExists) {
        const delRes = runGitAllowAny(['branch', '-D', state.branch], {
          cwd: state.repoRoot,
          env: cleanEnv,
        });
        if (delRes.error || delRes.signal || delRes.status !== 0) {
          const detail = (delRes.stderr || delRes.error?.message || '').trim();
          return emitIncomplete(
            `Failed to delete branch "${state.branch}"${detail ? `: ${detail}` : '.'}`,
            [makeManualBranchDeleteCommand(state.repoRoot, state.branch)],
            `Delete branch "${state.branch}" manually (ensure it is not checked out), then re-run finish.`,
            null,
          );
        }
        branchDeleted = true;
      }
      nextStep = `No winning loops. Review experiment log: ${logPath}`;
    } else {
      const declaredPaths = state.config.declaredPaths ?? [];
      const declaredNote =
        declaredPaths.length > 0
          ? ` Note: --declared paths (${declaredPaths.join(', ')}) disqualify --auto-merge in /land.`
          : '';
      nextStep = `Run "git checkout ${state.branch}", review commits and ${logPath}, then run /land.${declaredNote}`;
    }

    writeStateAtomic(logDir, state);

    const summary =
      state.counters.acceptedLoops === 0
        ? `Finished with 0 accepted loops; branch ${branchDeleted ? 'deleted' : 'absent'}.`
        : `Finished with ${state.counters.acceptedLoops} accepted loop(s) on ${state.branch}.`;

    const payload = buildJsonEnvelope({
      check: CHECK_NAME,
      status: state.status,
      summary: isInterrupted
        ? `Interrupted${activeRun.signal ? ` (${activeRun.signal})` : ''}; ${summary}`
        : summary,
      base: state.baseSha,
      head: state.bestSha,
      findings: [],
      ...(isInterrupted
        ? {
            error: {
              code: 'INTERRUPTED',
              message: `Run interrupted${activeRun.signal ? ` by ${activeRun.signal}` : ''}; inline finish completed.`,
            },
          }
        : {}),
      extra: {
        status: state.status,
        stopReason: state.stopReason,
        haltCode: state.haltCode,
        acceptedLoops: state.counters.acceptedLoops,
        branch: state.branch,
        branchDeleted,
        logPath,
        declaredPaths: state.config.declaredPaths ?? [],
        cleanupPath: null,
        manualCommands: [],
        nextStep,
        ...(isInterrupted ? { interrupted: true, signal: activeRun.signal } : {}),
      },
    });
    writeAndEmit(payload, stdout, stderr);
    return isInterrupted ? EXIT_CODES.ERROR : EXIT_CODES.OK;
  } finally {
    releaseLock();
  }
}

function handleStatus(flags, { stdout, stderr, cwd }) {
  const logDir = resolveExistingLogDir(flags, cwd);
  const state = readState(logDir);
  const logPath = path.join(state.logDir, LOG_FILENAME);
  const payload = buildJsonEnvelope({
    check: CHECK_NAME,
    status: state.status,
    summary: `Status: ${state.status}${state.stopReason ? ` (${state.stopReason})` : ''}, acceptedLoops=${state.counters.acceptedLoops}.`,
    base: state.baseSha,
    head: state.bestSha,
    findings: [],
    extra: {
      status: state.status,
      stopReason: state.stopReason,
      haltCode: state.haltCode,
      branch: state.branch,
      baseSha: state.baseSha,
      bestSha: state.bestSha,
      bestMedian: state.best.median,
      bestSigma: state.best.sigma,
      counters: state.counters,
      logPath,
    },
  });
  writeAndEmit(payload, stdout, stderr);
  return EXIT_CODES.OK;
}

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, cwd = process.cwd() } = {},
) {
  const activeRun = {
    interrupted: false,
    signal: null,
    logDir: null,
    snapshotPath: null,
  };

  const onSignal = (sig) => {
    if (activeRun.interrupted) return;
    activeRun.interrupted = true;
    activeRun.signal = sig;
    for (const child of [...liveChildren]) {
      killProcessTreeSync(child);
    }
    if (activeRun.snapshotPath) {
      deleteSnapshotParentDir(activeRun.snapshotPath);
      activeRun.snapshotPath = null;
    }
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  let parsed = null;
  const finishInterrupted = async () => {
    const canFinishInline =
      parsed?.subcommand !== 'finish' &&
      activeRun.logDir &&
      entryExists(path.join(activeRun.logDir, STATE_FILENAME));
    if (canFinishInline) {
      try {
        return await handleFinish(
          { 'log-dir': activeRun.logDir, abort: false },
          { stdout, stderr, env, cwd, activeRun, forceStopReason: 'INTERRUPTED', interruptedExit: true },
        );
      } catch {
        // Fall through to emitErrorResult so one JSON envelope is emitted.
      }
    }
    return emitErrorResult(
      CHECK_NAME,
      new GuardError(
        'INTERRUPTED',
        `Run interrupted${activeRun.signal ? ` by ${activeRun.signal}` : ''}.`,
      ),
      { json: true, stdout, stderr, extra: { interrupted: true, signal: activeRun.signal } },
    );
  };

  try {
    parsed = preValidateAndParseSubcommandArgs(argv);
    if (parsed.help) {
      stdout.write(USAGE);
      return EXIT_CODES.OK;
    }

    const io = { stdout, stderr, env, cwd, activeRun };
    let code;
    switch (parsed.subcommand) {
      case 'init':
        code = await handleInit(parsed.flags, io);
        break;
      case 'begin-loop':
        code = await handleBeginLoop(parsed.flags, io);
        break;
      case 'eval-loop':
        code = await handleEvalLoop(parsed.flags, io);
        break;
      case 'finish':
        code = await handleFinish(parsed.flags, io);
        break;
      case 'status':
        code = handleStatus(parsed.flags, io);
        break;
      default:
        throw new GuardError('INVALID_ARGS', `Unknown subcommand "${parsed.subcommand}".`);
    }

    if (activeRun.interrupted) {
      if (parsed.subcommand === 'finish') {
        return EXIT_CODES.ERROR;
      }
      return await finishInterrupted();
    }
    return code;
  } catch (err) {
    if (err instanceof InterruptedError || activeRun.interrupted) {
      return await finishInterrupted();
    }
    return emitErrorResult(CHECK_NAME, err, { json: true, stdout, stderr });
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

if (isMainModule(import.meta.url)) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`INTERNAL_ERROR: ${err?.message || String(err)}\n`);
      process.exitCode = EXIT_CODES.ERROR;
    });
}

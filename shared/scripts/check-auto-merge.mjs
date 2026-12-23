import fs from 'node:fs';
import path from 'node:path';
import {
  EXIT_CODES,
  GIT_DIFF_SUFFIX,
  GuardError,
  buildJsonEnvelope,
  emitErrorResult,
  emitResult,
  isMainModule,
  normalizeRepoPath,
  parseArgs,
  resolveBaseHead,
  resolveRepoContext,
  runGit,
  sanitizeSingleLine,
} from './test-guards-lib.mjs';
import {
  EXIT_CODES as SECURITY_EXIT_CODES,
  runSnapshot,
  runVerify,
} from './security-guard.mjs';
import { runCheckTestRemoval } from './check-test-removal.mjs';

export const CHECK_NAME = 'check-auto-merge';
export const MAX_FILES = 5;
export const MAX_CHANGED_LINES = 200;

export const LOCKFILE_BASENAMES = Object.freeze(new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'bun.lockb',
  'go.sum',
  'go.work.sum',
  'package.resolved',
  'gradle.lockfile',
  'packages.lock.json',
  'shrinkwrap.yaml',
  '.terraform.lock.hcl',
]));

export const MANIFEST_OR_GATE_CONFIG_BASENAMES = Object.freeze(new Set([
  'package.json',
  'cargo.toml',
  'pyproject.toml',
  'go.mod',
  'makefile',
  'pytest.ini',
]));

const MANIFEST_OR_GATE_CONFIG_REGEX = /^(?:vitest|jest)\.config\.[^/]+$/i;

export const MODEL_FAMILY_RULES = Object.freeze([
  Object.freeze({ family: 'anthropic', prefixes: Object.freeze(['claude']) }),
  Object.freeze({ family: 'google', prefixes: Object.freeze(['gemini']) }),
  Object.freeze({
    family: 'openai',
    prefixes: Object.freeze(['gpt', 'codex', 'chatgpt']),
    exactOrDelimitedPrefixes: Object.freeze(['o1', 'o3', 'o4']),
  }),
  Object.freeze({ family: 'meta', prefixes: Object.freeze(['llama']) }),
  Object.freeze({ family: 'mistral', prefixes: Object.freeze(['mistral', 'codestral', 'pixtral']) }),
  Object.freeze({ family: 'deepseek', prefixes: Object.freeze(['deepseek']) }),
  Object.freeze({ family: 'qwen', prefixes: Object.freeze(['qwen']) }),
  Object.freeze({ family: 'xai', prefixes: Object.freeze(['grok']) }),
  Object.freeze({ family: 'cohere', prefixes: Object.freeze(['command']) }),
]);

const BARE_CANONICAL_FAMILIES = Object.freeze(new Set([
  'anthropic',
  'google',
  'openai',
  'meta',
  'mistral',
  'deepseek',
  'qwen',
  'xai',
  'cohere',
]));

const CLAUDE_UNVERSIONED_ALIASES = Object.freeze(new Set([
  'opus',
  'sonnet',
  'haiku',
  'fable',
]));

const SNAPSHOT_DIR_PREFIX = 'kinasr-security-guard-';
const SNAPSHOT_FILE_NAME = 'snapshot.json';
const WORKFLOW_FILE_REGEX = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const LOCK_EXT_REGEX = /^.+\.lock$/i;
const NON_NEG_INT_REGEX = /^\d+$/;
const MAX_UNTRAILERED_COMMIT_SHAS = 20;
const AUTHOR_MODEL_TRAILER_PREFIX_REGEX = /^Author-Model\s*:\s*/i;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

const USAGE = `Usage: node shared/scripts/check-auto-merge.mjs --base <ref-or-sha> [options]

Checks whether HEAD is eligible for automatic merge using live git state,
security-guard.mjs, check-test-removal.mjs, Author-Model: git trailers,
and optional model IDs.

Options:
  --base <ref-or-sha>     Base branch ref or commit SHA (required)
  --exact-base            Compare directly against --base instead of merge-base
  --cwd <repo-path>       Target repository directory (default: cwd)
  --config <path>         Path to JSON config file forwarded to check-test-removal
  --host-model <id>       Host model ID (paired with --reviewer-model; fallback for untrailered commits)
  --reviewer-model <id>   Reviewer model ID (requires --host-model and/or --author-model)
  --author-model <id>     Author model ID (repeatable; unioned with Author-Model: trailers; requires --reviewer-model)
  --json                  Emit schema: 1 JSON output to stdout
  --help, -h              Show this help text
`;

function extractLowerBasename(repoPath) {
  const norm = String(repoPath ?? '').replace(/\\/g, '/');
  const slashIdx = norm.lastIndexOf('/');
  const base = slashIdx === -1 ? norm : norm.slice(slashIdx + 1);
  return base.toLowerCase();
}

export function isLockfilePath(repoPath) {
  const base = extractLowerBasename(repoPath);
  if (!base) return false;
  return LOCKFILE_BASENAMES.has(base) || LOCK_EXT_REGEX.test(base);
}

export function isCodingStandardsPath(repoPath) {
  return extractLowerBasename(repoPath) === 'coding_standards.md';
}

export function isManifestOrGateConfigPath(repoPath) {
  const base = extractLowerBasename(repoPath);
  if (!base) return false;
  return MANIFEST_OR_GATE_CONFIG_BASENAMES.has(base) || MANIFEST_OR_GATE_CONFIG_REGEX.test(base);
}

export function parseNumstatZ(stdout) {
  if (!stdout) return [];
  const records = String(stdout).split('\0');
  if (records.length > 0 && records[records.length - 1] === '') {
    records.pop();
  }

  const entries = [];
  for (const record of records) {
    if (!record) continue;
    const tab1 = record.indexOf('\t');
    if (tab1 === -1) {
      throw new GuardError('GIT_PARSE_ERROR', `Malformed numstat record: "${sanitizeSingleLine(record)}"`);
    }
    const tab2 = record.indexOf('\t', tab1 + 1);
    if (tab2 === -1) {
      throw new GuardError('GIT_PARSE_ERROR', `Malformed numstat record: "${sanitizeSingleLine(record)}"`);
    }
    const addedStr = record.slice(0, tab1);
    const deletedStr = record.slice(tab1 + 1, tab2);
    const rawPath = record.slice(tab2 + 1);
    const binary = addedStr === '-' && deletedStr === '-';

    if (!binary && (!NON_NEG_INT_REGEX.test(addedStr) || !NON_NEG_INT_REGEX.test(deletedStr))) {
      throw new GuardError('GIT_PARSE_ERROR', `Invalid numstat counts: "${sanitizeSingleLine(record)}"`);
    }

    entries.push({
      path: normalizeRepoPath(rawPath),
      added: binary ? 0 : Number(addedStr),
      deleted: binary ? 0 : Number(deletedStr),
      binary,
    });
  }

  return entries;
}

function matchModelToken(token) {
  for (const rule of MODEL_FAMILY_RULES) {
    for (const prefix of rule.prefixes) {
      if (token.startsWith(prefix)) return rule.family;
    }
    for (const prefix of rule.exactOrDelimitedPrefixes ?? []) {
      if (
        token === prefix ||
        token.startsWith(`${prefix}-`) ||
        token.startsWith(`${prefix}.`)
      ) {
        return rule.family;
      }
    }
  }
  return null;
}

export function normalizeModelFamily(modelId) {
  if (typeof modelId !== 'string') return null;
  const trimmed = modelId.trim();
  if (!trimmed) return null;
  const segments = trimmed.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  const rawLast = segments[segments.length - 1];
  const token = rawLast.split(/[:#@]/)[0].toLowerCase();
  if (!token) return null;

  if (BARE_CANONICAL_FAMILIES.has(token)) return token;
  if (CLAUDE_UNVERSIONED_ALIASES.has(token)) return 'anthropic';

  const direct = matchModelToken(token);
  if (direct) return direct;

  for (const part of token.split('.')) {
    if (!part) continue;
    const match = matchModelToken(part);
    if (match) return match;
  }
  return null;
}

export function formatHumanOutput(payload) {
  const lines = [`${payload.status}: ${payload.check} — ${sanitizeSingleLine(payload.summary)}`];
  for (const reason of payload.reasons ?? []) {
    lines.push(`- ${sanitizeSingleLine(reason.code)}: ${sanitizeSingleLine(reason.message)}`);
  }
  return lines.join('\n');
}

function detectWorkflowsPresent(repoRoot, refsToCheck) {
  for (const ref of [...new Set(refsToCheck)]) {
    const res = runGit(
      ['ls-tree', '-r', '--name-only', '-z', '--end-of-options', ref, '--', '.github/workflows'],
      { cwd: repoRoot, allowedExitCodes: [0] },
    );
    if (!res.stdout) continue;
    const paths = res.stdout.split('\0');
    for (const entry of paths) {
      if (entry && WORKFLOW_FILE_REGEX.test(entry)) {
        return true;
      }
    }
  }
  return false;
}

function cleanupSnapshotDir(snapshotPath) {
  if (!snapshotPath || typeof snapshotPath !== 'string') return;
  try {
    if (path.basename(snapshotPath) !== SNAPSHOT_FILE_NAME) return;
    const dir = path.dirname(snapshotPath);
    if (!path.basename(dir).startsWith(SNAPSHOT_DIR_PREFIX)) return;
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of temporary snapshot directory.
  }
}

function assertValidCliModelFlag(flagName, val) {
  if (typeof val !== 'string' || val.trim() === '' || val.startsWith('-')) {
    throw new GuardError(
      'INVALID_ARGS',
      `Invalid value for --${flagName}: "${sanitizeSingleLine(String(val))}". Expected a non-empty model ID not starting with "-".`,
    );
  }
}

export async function runCheckAutoMerge({
  base,
  exactBase = false,
  cwd = process.cwd(),
  configPath = null,
  hostModel = null,
  reviewerModel = null,
  authorModels = [],
  stderrWrite = (msg) => process.stderr.write(msg),
  _securityGuard = { runSnapshot, runVerify },
  _runCheckTestRemoval = runCheckTestRemoval,
} = {}) {
  if (typeof base !== 'string' || base.trim().length === 0) {
    throw new GuardError('MISSING_BASE', 'Required flag --base <ref-or-sha> is missing.');
  }

  if (!Array.isArray(authorModels)) {
    throw new GuardError('INVALID_ARGS', 'Parameter authorModels must be an array of non-empty strings.');
  }
  const normalizedCliAuthorModels = [];
  for (let i = 0; i < authorModels.length; i += 1) {
    const entry = authorModels[i];
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new GuardError(
        'INVALID_ARGS',
        `Parameter authorModels[${i}] must be a non-empty string.`,
      );
    }
    normalizedCliAuthorModels.push(entry.trim());
  }

  const hasHostModel = hostModel !== null && hostModel !== undefined;
  const hasReviewerModel = reviewerModel !== null && reviewerModel !== undefined;
  const hasAuthorModels = normalizedCliAuthorModels.length > 0;
  const modelCheckRequested = hasHostModel || hasReviewerModel || hasAuthorModels;
  if (modelCheckRequested) {
    if (!hasReviewerModel) {
      throw new GuardError(
        'INVALID_ARGS',
        'Flags --host-model and --author-model require --reviewer-model.',
      );
    }
    if (!hasHostModel && !hasAuthorModels) {
      throw new GuardError(
        'INVALID_ARGS',
        'Flag --reviewer-model requires --host-model and/or --author-model.',
      );
    }
  }

  const ctx = resolveRepoContext(cwd);
  const refs = resolveBaseHead(ctx.repoRoot, { base, head: 'HEAD', exactBase });
  const reasons = [];
  const checks = {
    workingTree: 'PASS',
    diffBounds: 'PASS',
    securityGuard: 'PASS',
    testRemoval: 'PASS',
    modelFamily: 'SKIPPED',
  };

  // 1. Working tree cleanliness (non-short-circuiting).
  const statusRes = runGit(['status', '--porcelain=v1', '-z'], { cwd: ctx.repoRoot });
  if (statusRes.stdout && statusRes.stdout.length > 0) {
    checks.workingTree = 'FAIL';
    reasons.push({
      code: 'DIRTY_WORKING_TREE',
      message: 'Working tree has untracked, staged, or unstaged changes.',
    });
  }

  // 2. Diff statistics, binaries, lockfiles, and CODING_STANDARDS.md edits.
  const diffRes = runGit(
    ['diff', '--numstat', '-z', '--no-renames', ...GIT_DIFF_SUFFIX, '--end-of-options', refs.effectiveBase, refs.headSha],
    { cwd: ctx.repoRoot },
  );
  const diffEntries = parseNumstatZ(diffRes.stdout);
  const files = diffEntries.length;
  let added = 0;
  let deleted = 0;
  let binaryFiles = 0;
  let lockfiles = 0;
  let codingStandardsModified = false;
  let manifestOrGateConfigs = 0;
  const binaryPaths = [];
  const lockfilePaths = [];
  const codingStandardsPaths = [];
  const manifestOrGateConfigPaths = [];

  for (const entry of diffEntries) {
    added += entry.added;
    deleted += entry.deleted;
    if (entry.binary) {
      binaryFiles += 1;
      binaryPaths.push(entry.path);
    }
    if (isLockfilePath(entry.path)) {
      lockfiles += 1;
      lockfilePaths.push(entry.path);
    }
    if (isCodingStandardsPath(entry.path)) {
      codingStandardsModified = true;
      codingStandardsPaths.push(entry.path);
    }
    if (isManifestOrGateConfigPath(entry.path)) {
      manifestOrGateConfigs += 1;
      manifestOrGateConfigPaths.push(entry.path);
    }
  }
  const totalChangedLines = added + deleted;

  if (files === 0) {
    checks.diffBounds = 'FAIL';
    reasons.push({
      code: 'EMPTY_DIFF',
      message: `No changed files between ${refs.effectiveBase.slice(0, 7)} and ${refs.headSha.slice(0, 7)}.`,
    });
  }
  if (files > MAX_FILES) {
    checks.diffBounds = 'FAIL';
    reasons.push({
      code: 'TOO_MANY_FILES',
      message: `Changed file count (${files}) exceeds auto-merge limit (${MAX_FILES}).`,
    });
  }
  if (totalChangedLines > MAX_CHANGED_LINES) {
    checks.diffBounds = 'FAIL';
    reasons.push({
      code: 'TOO_MANY_LINES',
      message: `Changed line count (${totalChangedLines}) exceeds auto-merge limit (${MAX_CHANGED_LINES}).`,
    });
  }
  if (binaryFiles > 0) {
    checks.diffBounds = 'FAIL';
    reasons.push({
      code: 'BINARY_FILES_PRESENT',
      message: `Binary file(s) modified: ${binaryPaths.map(sanitizeSingleLine).join(', ')}.`,
    });
  }
  if (codingStandardsModified) {
    checks.diffBounds = 'FAIL';
    reasons.push({
      code: 'CODING_STANDARDS_MODIFIED',
      message: `CODING_STANDARDS.md modified: ${codingStandardsPaths.map(sanitizeSingleLine).join(', ')}.`,
    });
  }
  if (lockfiles > 0) {
    checks.diffBounds = 'FAIL';
    reasons.push({
      code: 'LOCKFILE_MODIFIED',
      message: `Lockfile(s) modified: ${lockfilePaths.map(sanitizeSingleLine).join(', ')}.`,
    });
  }
  if (manifestOrGateConfigs > 0) {
    checks.diffBounds = 'FAIL';
    reasons.push({
      code: 'MANIFEST_OR_GATE_CONFIG_MODIFIED',
      message: `Package manifest or gate/test config file(s) modified: ${manifestOrGateConfigPaths.map(sanitizeSingleLine).join(', ')}.`,
    });
  }

  // 3. Workflow presence across merge-base, base tip, and HEAD for Phase 4 registration grace poll.
  const workflowsPresent = detectWorkflowsPresent(ctx.repoRoot, [
    refs.effectiveBase,
    refs.baseSha,
    refs.headSha,
  ]);

  // 4. Live security-guard.mjs verification (checks diff/secrets/paths/modes, not pre-existing .git/hooks).
  let snapshotPath = null;
  try {
    const snap = await _securityGuard.runSnapshot({ cwd: ctx.repoRoot, mode: 'write' });
    snapshotPath = snap?.snapshotPath ?? null;
    const verify = await _securityGuard.runVerify({
      cwd: ctx.repoRoot,
      snapshotPath,
      mode: 'write',
      base: refs.effectiveBase,
      declared: [],
      allowSymlinks: false,
      allowSubmodules: false,
      ackFinding: [],
      deleteSnapshot: true,
      stderrWrite,
    });
    if (
      !verify ||
      verify.status === 'ERROR' ||
      verify.guardExitCode === SECURITY_EXIT_CODES.GIT_INTEGRITY_DRIFT ||
      verify.guardExitCode === SECURITY_EXIT_CODES.ERROR
    ) {
      checks.securityGuard = 'ERROR';
      const detail = verify?.error?.message || `status=${verify?.status ?? 'missing'} exit=${verify?.guardExitCode ?? 'missing'}`;
      throw new GuardError('SECURITY_GUARD_ERROR', `security-guard failed with error: ${detail}`);
    }
    const sgFindings = verify.findings?.length ?? 0;
    const sgOverrides = verify.overridesApplied?.length ?? 0;
    if (
      verify.status !== 'CLEAN' ||
      verify.guardExitCode !== SECURITY_EXIT_CODES.CLEAN ||
      sgFindings > 0 ||
      sgOverrides > 0
    ) {
      checks.securityGuard = 'FAIL';
      reasons.push({
        code: 'SECURITY_GUARD_FAILED',
        message: `security-guard reported status=${verify.status} (${sgFindings} finding(s), ${sgOverrides} override(s)).`,
      });
    }
  } finally {
    cleanupSnapshotDir(snapshotPath);
  }

  // 5. Live check-test-removal.mjs (no PR body file passed; env cleared to avoid ambient PR_BODY).
  const trRes = _runCheckTestRemoval({
    base: refs.effectiveBase,
    head: refs.headSha,
    exactBase: true,
    cwd: ctx.repoRoot,
    configPath,
    env: {},
    stderrWrite,
  });
  if (!trRes || trRes.exitCode === EXIT_CODES.ERROR || trRes.payload?.status === 'ERROR') {
    checks.testRemoval = 'ERROR';
    const detail = trRes?.payload?.error?.message || `exit=${trRes?.exitCode ?? 'missing'}`;
    throw new GuardError('TEST_REMOVAL_ERROR', `check-test-removal failed with error: ${detail}`);
  }
  const trFindings = trRes.payload.findings?.length ?? 0;
  if (trRes.payload.status !== 'PASS' || trFindings > 0 || trRes.payload.justified === true) {
    checks.testRemoval = 'FAIL';
    const suffix = trRes.payload.justified ? ' (including justified Test-Removal trailer)' : '';
    reasons.push({
      code: 'TEST_REMOVAL_PRESENT',
      message: `check-test-removal detected ${trFindings} test removal finding(s)${suffix}.`,
    });
  }

  // 6. Optional model-family diversity verification with Author-Model: git trailers.
  let hostFamily = null;
  let reviewerFamily = null;
  let authorFamilies = [];
  let untraileredCommitCount = 0;
  let untraileredCommitShas = [];
  const resolvedAuthorModels = [];

  if (modelCheckRequested && refs.effectiveBase !== refs.headSha) {
    hostFamily = hasHostModel ? normalizeModelFamily(hostModel) : null;
    reviewerFamily = normalizeModelFamily(reviewerModel);

    const authorFamilySet = new Set();
    const authorModelSeen = new Set();
    const indeterminateDetails = [];

    const recordAuthorModel = (value, family, provenanceSource) => {
      const key = `${provenanceSource}\0${family ?? ''}\0${value}`;
      if (!authorModelSeen.has(key)) {
        authorModelSeen.add(key);
        resolvedAuthorModels.push({ value, family, provenanceSource });
      }
      if (family !== null) {
        authorFamilySet.add(family);
      }
    };

    const trailerRes = runGit(
      [
        '-c', 'trailer.separators=:',
        'log',
        '-z',
        '--no-merges',
        '--format=%H%x1f%(trailers:key=Author-Model,unfold,separator=%x1e)',
        '--end-of-options',
        `${refs.effectiveBase}..HEAD`,
      ],
      { cwd: ctx.repoRoot, encoding: 'utf8' },
    );

    if (trailerRes.stdout) {
      const records = trailerRes.stdout.split('\0');
      for (const record of records) {
        if (!record) continue;
        const sepIdx = record.indexOf('\x1f');
        if (sepIdx === -1) {
          throw new GuardError(
            'GIT_PARSE_ERROR',
            `Malformed Author-Model log record: "${sanitizeSingleLine(record)}"`,
          );
        }
        const sha = record.slice(0, sepIdx).trim();
        const rawTrailers = record.slice(sepIdx + 1).replace(/\r?\n$/, '');
        if (rawTrailers === '') {
          untraileredCommitCount += 1;
          if (untraileredCommitShas.length < MAX_UNTRAILERED_COMMIT_SHAS) {
            untraileredCommitShas.push(sha);
          }
          if (hasHostModel) {
            const trimmedHost = typeof hostModel === 'string' ? hostModel.trim() : String(hostModel);
            recordAuthorModel(trimmedHost, hostFamily, 'host-default');
          }
          continue;
        }

        const items = rawTrailers.split('\x1e');
        for (const item of items) {
          if (CONTROL_CHAR_REGEX.test(item)) {
            indeterminateDetails.push(
              `control character in Author-Model trailer on ${sha.slice(0, 7)}`,
            );
            continue;
          }
          if (!AUTHOR_MODEL_TRAILER_PREFIX_REGEX.test(item)) {
            indeterminateDetails.push(
              `malformed Author-Model trailer "${sanitizeSingleLine(item)}" on ${sha.slice(0, 7)}`,
            );
            continue;
          }
          const value = item.replace(AUTHOR_MODEL_TRAILER_PREFIX_REGEX, '').trim();
          if (value === '') {
            indeterminateDetails.push(`blank Author-Model trailer on ${sha.slice(0, 7)}`);
            continue;
          }
          const family = normalizeModelFamily(value);
          recordAuthorModel(value, family, 'trailer');
          if (family === null) {
            indeterminateDetails.push(
              `unrecognized Author-Model trailer "${sanitizeSingleLine(value)}" on ${sha.slice(0, 7)}`,
            );
          }
        }
      }
    }

    if (untraileredCommitCount > 0) {
      if (!hasHostModel) {
        indeterminateDetails.push(
          `${untraileredCommitCount} untrailered commit(s) without --host-model (${untraileredCommitShas.slice(0, 5).map((s) => s.slice(0, 7)).join(', ')})`,
        );
      } else if (hostFamily === null) {
        indeterminateDetails.push(
          `unrecognized host model "${sanitizeSingleLine(hostModel)}" for ${untraileredCommitCount} untrailered commit(s)`,
        );
      }
    }

    for (const value of normalizedCliAuthorModels) {
      const family = normalizeModelFamily(value);
      recordAuthorModel(value, family, 'cli');
      if (family === null) {
        indeterminateDetails.push(`unrecognized --author-model "${sanitizeSingleLine(value)}"`);
      }
    }

    if (reviewerFamily === null) {
      indeterminateDetails.push(`unrecognized --reviewer-model "${sanitizeSingleLine(reviewerModel)}"`);
    }

    authorFamilies = [...authorFamilySet].sort();

    if (files > 0 && authorFamilies.length === 0) {
      indeterminateDetails.push(`no author model families resolved for ${files} changed file(s)`);
    } else if (authorFamilies.length === 0 && indeterminateDetails.length === 0) {
      indeterminateDetails.push('no author model families resolved for commit range');
    }

    let modelFamilyFailed = false;
    if (indeterminateDetails.length > 0) {
      modelFamilyFailed = true;
      reasons.push({
        code: 'INDETERMINATE_MODEL_FAMILY',
        message: `Unable to classify model family: ${indeterminateDetails.join('; ')}.`,
      });
    }
    if (reviewerFamily !== null && authorFamilies.includes(reviewerFamily)) {
      modelFamilyFailed = true;
      reasons.push({
        code: 'SAME_MODEL_FAMILY',
        message: `Reviewer model "${sanitizeSingleLine(reviewerModel)}" resolves to author model family "${reviewerFamily}" (authorFamilies: ${authorFamilies.join(', ')}).`,
      });
    }
    checks.modelFamily = modelFamilyFailed ? 'FAIL' : 'PASS';
  }

  const eligible = reasons.length === 0;
  const status = eligible ? 'PASS' : 'FAIL';
  const summary = eligible
    ? `Eligible for auto-merge (${files} file${files === 1 ? '' : 's'}, ${totalChangedLines} line${totalChangedLines === 1 ? '' : 's'}).`
    : `Ineligible for auto-merge (${reasons.length} reason${reasons.length === 1 ? '' : 's'}: ${reasons.map((r) => r.code).join(', ')}).`;

  const payload = buildJsonEnvelope({
    check: CHECK_NAME,
    status,
    summary,
    base: refs.effectiveBase,
    head: refs.headSha,
    findings: reasons,
    error: null,
    extra: {
      eligible,
      reasons,
      metrics: {
        files,
        added,
        deleted,
        totalChangedLines,
        binaryFiles,
        lockfiles,
        codingStandardsModified,
        manifestOrGateConfigs,
        workflowsPresent,
        hostFamily,
        reviewerFamily,
        authorFamilies,
        untraileredCommitCount,
        authorModels: resolvedAuthorModels,
        untraileredCommitShas,
      },
      checks,
    },
  });

  return { exitCode: eligible ? EXIT_CODES.OK : EXIT_CODES.FAIL, payload };
}

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr } = {},
) {
  const wantsJson = argv.includes('--json');
  try {
    const { flags } = parseArgs(argv, {
      booleanFlags: ['exact-base', 'json', 'help'],
      valueFlags: ['base', 'cwd', 'config', 'host-model', 'reviewer-model'],
      repeatableFlags: ['author-model'],
      aliases: { '-h': '--help' },
      allowPositionals: false,
    });

    if (flags.help) {
      stdout.write(USAGE);
      return EXIT_CODES.OK;
    }

    if (flags.base === undefined) {
      throw new GuardError('MISSING_BASE', 'Required flag --base <ref-or-sha> is missing.');
    }

    if (flags['host-model'] !== undefined) {
      assertValidCliModelFlag('host-model', flags['host-model']);
    }
    if (flags['reviewer-model'] !== undefined) {
      assertValidCliModelFlag('reviewer-model', flags['reviewer-model']);
    }
    for (const model of flags['author-model']) {
      assertValidCliModelFlag('author-model', model);
    }

    const { exitCode, payload } = await runCheckAutoMerge({
      base: flags.base,
      exactBase: flags['exact-base'],
      cwd: flags.cwd ?? process.cwd(),
      configPath: flags.config ?? null,
      hostModel: flags['host-model'] ?? null,
      reviewerModel: flags['reviewer-model'] ?? null,
      authorModels: flags['author-model'],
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

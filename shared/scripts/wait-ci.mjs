import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  GuardError,
  HEX_OID_REGEX,
  buildJsonEnvelope,
  isMainModule,
  parseArgs,
  sanitizeSingleLine,
} from './test-guards-lib.mjs';

export const CHECK_NAME = 'wait-ci';
export const DEFAULT_POLL_INTERVAL_SEC = 30;
export const DEFAULT_GRACE_SEC = 30;
export const DEFAULT_DEADLINE_SEC = 1800;
const MAX_GH_BUFFER_BYTES = 16 * 1024 * 1024;

export const WAIT_CI_EXIT_CODES = Object.freeze({
  OK: 0,
  FAIL: 1,
  UNEXPECTED_ERROR: 3,
  CIRCUIT_OPEN: 4,
  TIMEOUT: 124,
});

const PR_NUMBER_REGEX = /^[1-9]\d*$/;
const REPO_REGEX = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const POSITIVE_INT_REGEX = /^[1-9]\d*$/;
const NON_NEG_INT_REGEX = /^\d+$/;
const CIRCUIT_OPEN_REGEX = /HTTP\s+(?:401|403|429)\b|rate\s*limit|bad\s+credentials/i;
const NO_CHECKS_REGEX = /no checks reported/i;
const TRANSIENT_ERROR_REGEX =
  /HTTP\s+5\d{2}\b|timed?\s*out|\bTLS\b|\bEOF\b|connection\s+reset|temporary\s+failure|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i;
const TRANSIENT_ERRNO_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE']);
const PASSING_BUCKETS = new Set(['pass', 'skipping']);
const FAILING_BUCKETS = new Set(['fail', 'cancel']);

const USAGE = `Usage: node shared/scripts/wait-ci.mjs --pr <number> --repo <owner>/<repo> --head <sha> [options]

Polls GitHub PR head sync and check runs until a terminal outcome, circuit open,
unexpected error, or shared deadline timeout.

Options:
  --pr <number>             Pull request number (positive integer, required)
  --repo <owner>/<repo>     GitHub repository in owner/repo form (required)
  --head <sha>              Expected PR head commit SHA (required)
  --deadline-file <path>    File persisting the shared Unix deadline in seconds
  --workflows-present       Wait one grace interval if no check has a non-empty workflow
  --poll-interval-sec <int> Seconds between polls (default: ${DEFAULT_POLL_INTERVAL_SEC})
  --grace-sec <int>         Seconds for the one-time registration grace wait (default: ${DEFAULT_GRACE_SEC})
  --json                    Emit schema: 1 JSON output to stdout
  --help, -h                Show this help text

Exit codes:
  0    All checks pass/skipping, or empty after grace wait
  1    Any check in fail/cancel bucket
  3    Unexpected CLI error or invalid JSON
  4    CIRCUIT_OPEN (auth failure or HTTP 401/403/429 / rate limit)
  124  TIMEOUT (shared deadline expired)
`;

function waitError(code, message, exitCode = WAIT_CI_EXIT_CODES.UNEXPECTED_ERROR) {
  return new GuardError(code, message, exitCode);
}

function validatePrNumber(value) {
  const raw = String(value ?? '').trim();
  if (!PR_NUMBER_REGEX.test(raw)) {
    throw waitError('INVALID_PR', `Invalid --pr value "${sanitizeSingleLine(raw)}" (expected positive integer).`);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw waitError('INVALID_PR', `Invalid --pr value "${sanitizeSingleLine(raw)}" (out of safe integer range).`);
  }
  return num;
}

function validateRepo(value) {
  const raw = String(value ?? '').trim();
  if (!REPO_REGEX.test(raw)) {
    throw waitError('INVALID_REPO', `Invalid --repo value "${sanitizeSingleLine(raw)}" (expected <owner>/<repo>).`);
  }
  const [owner, name] = raw.split('/');
  if (owner === '.' || owner === '..' || name === '.' || name === '..' || owner.startsWith('-') || name.startsWith('-')) {
    throw waitError('INVALID_REPO', `Invalid --repo value "${sanitizeSingleLine(raw)}" (expected <owner>/<repo>).`);
  }
  return raw;
}

function validateHeadSha(value) {
  const raw = String(value ?? '').trim();
  if (!HEX_OID_REGEX.test(raw)) {
    throw waitError('INVALID_HEAD', `Invalid --head value "${sanitizeSingleLine(raw)}" (expected 40- or 64-char hex SHA).`);
  }
  return raw.toLowerCase();
}

function validateIntFlag(name, value, { allowZero = false } = {}) {
  const raw = String(value ?? '').trim();
  const re = allowZero ? NON_NEG_INT_REGEX : POSITIVE_INT_REGEX;
  if (!re.test(raw)) {
    const kind = allowZero ? 'non-negative integer' : 'positive integer';
    throw waitError('INVALID_ARGS', `Invalid --${name} value "${sanitizeSingleLine(raw)}" (expected ${kind}).`);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num)) {
    throw waitError('INVALID_ARGS', `Invalid --${name} value "${sanitizeSingleLine(raw)}" (out of safe integer range).`);
  }
  return num;
}

function validateDeadlineFile(value) {
  if (value === undefined || value === null) return null;
  const raw = String(value);
  if (raw.trim().length === 0 || raw.includes('\0')) {
    throw waitError('INVALID_DEADLINE_FILE', 'Invalid --deadline-file value (must be a non-empty path).');
  }
  return raw;
}

export function defaultRunCommand(cmd, args, { cwd } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    maxBuffer: MAX_GH_BUFFER_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: res.status ?? (res.error ? null : 1),
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error ?? null,
    signal: res.signal ?? null,
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function nowSeconds(nowMs) {
  return Math.floor(nowMs() / 1000);
}

function writeDeadlineAtomic(filePath, deadlineSec) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.wait-ci-deadline.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, `${deadlineSec}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failures; rethrow original write error.
    }
    throw waitError('DEADLINE_FILE_ERROR', `Failed to write deadline file "${sanitizeSingleLine(filePath)}": ${err.message}`);
  }
}

export function resolveDeadline(deadlineFile, { nowSec, deadlineSec = DEFAULT_DEADLINE_SEC } = {}) {
  if (!deadlineFile) {
    return nowSec + deadlineSec;
  }
  let raw = null;
  try {
    raw = fs.readFileSync(deadlineFile, 'utf8').trim();
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw waitError('DEADLINE_FILE_ERROR', `Failed to read deadline file "${sanitizeSingleLine(deadlineFile)}": ${err.message}`);
    }
  }
  if (raw !== null && NON_NEG_INT_REGEX.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  const computed = nowSec + deadlineSec;
  writeDeadlineAtomic(deadlineFile, computed);
  return computed;
}

export function hasWorkflowCheck(checks) {
  return checks.some(
    (entry) => typeof entry?.workflow === 'string' && entry.workflow.trim().length > 0,
  );
}

export function isCircuitOpenResult(res) {
  if (!res) return false;
  if (res.status === 4) return true;
  if (res.error?.code === 'ENOENT') return false;
  if (res.status !== 0 && CIRCUIT_OPEN_REGEX.test(String(res.stderr ?? ''))) {
    return true;
  }
  return false;
}

export function isTransientErrorResult(res) {
  if (!res || res.status === 0) return false;
  if (res.error?.code === 'ENOENT') return false;
  if (res.error?.code && TRANSIENT_ERRNO_CODES.has(res.error.code)) return true;
  const combined = `${res.stderr ?? ''}\n${res.error?.message ?? ''}`;
  return TRANSIENT_ERROR_REGEX.test(combined);
}

export function isNoChecksReported(res) {
  return NO_CHECKS_REGEX.test(String(res?.stderr ?? ''));
}

function summarizeStderr(res, fallback) {
  const cleaned = sanitizeSingleLine(String(res?.stderr ?? '').trim());
  if (cleaned) return cleaned;
  if (res?.error?.message) return sanitizeSingleLine(res.error.message);
  if (res?.signal) return `terminated by signal ${res.signal}`;
  return fallback;
}

function checkFatalSpawnError(res, label) {
  if (res?.error?.code === 'ENOENT') {
    throw waitError('GH_NOT_FOUND', 'GitHub CLI executable "gh" was not found on PATH.');
  }
  if (res?.signal) {
    throw waitError('GH_EXEC_ERROR', `${label} terminated by signal ${res.signal}.`);
  }
}

function normalizeCheckEntry(entry, idx) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw waitError('INVALID_JSON', `Expected check object at index ${idx} in gh pr checks output.`);
  }
  return {
    name: typeof entry.name === 'string' ? entry.name : '',
    state: typeof entry.state === 'string' ? entry.state : '',
    bucket: typeof entry.bucket === 'string' ? entry.bucket : '',
    link: typeof entry.link === 'string' ? entry.link : '',
    workflow: typeof entry.workflow === 'string' ? entry.workflow : '',
  };
}

function parseChecksJson(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw waitError('INVALID_JSON', `Failed to parse gh pr checks JSON output: ${err.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw waitError('INVALID_JSON', 'Expected gh pr checks JSON output to be an array.');
  }
  return parsed.map(normalizeCheckEntry);
}

function parsePrViewJson(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw waitError('INVALID_JSON', `Failed to parse gh pr view JSON output: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.headRefOid !== 'string' || !parsed.headRefOid.trim()) {
    throw waitError('INVALID_RESPONSE', 'Expected gh pr view JSON output to contain a non-empty headRefOid string.');
  }
  return parsed.headRefOid.trim().toLowerCase();
}

function buildPayload({
  status,
  summary,
  head,
  pr,
  repo,
  headRefOid = null,
  workflowsPresent,
  hasWorkflowChecks = false,
  graceWaited = false,
  checks = [],
  findings = [],
  error = null,
}) {
  return buildJsonEnvelope({
    check: CHECK_NAME,
    status,
    summary,
    base: null,
    head,
    findings,
    error,
    extra: {
      pr,
      repo,
      headRefOid,
      workflowsPresent,
      hasWorkflowChecks,
      graceWaited,
      checks,
    },
  });
}

export function formatHumanOutput(payload) {
  const lines = [];
  if (payload.status === 'CIRCUIT_OPEN' || payload.status === 'TIMEOUT' || payload.status === 'ERROR') {
    const code = payload.error?.code ?? payload.status;
    lines.push(`${sanitizeSingleLine(code)}: ${sanitizeSingleLine(payload.error?.message ?? payload.summary)}`);
    return lines.join('\n');
  }
  lines.push(`${payload.status}: ${sanitizeSingleLine(payload.summary)}`);
  for (const check of payload.checks ?? []) {
    const workflow = check.workflow ? ` [${sanitizeSingleLine(check.workflow)}]` : '';
    const link = check.link ? ` ${sanitizeSingleLine(check.link)}` : '';
    lines.push(`  [${sanitizeSingleLine(check.bucket || 'unknown')}] ${sanitizeSingleLine(check.name)}${workflow}${link}`);
  }
  return lines.join('\n');
}

function makeTerminalResult(exitCode, fields) {
  return { exitCode, payload: buildPayload(fields) };
}

export async function runWaitCi({
  pr,
  repo,
  head,
  deadlineFile = null,
  workflowsPresent = false,
  pollIntervalSec = DEFAULT_POLL_INTERVAL_SEC,
  graceSec = DEFAULT_GRACE_SEC,
  deadlineSec = DEFAULT_DEADLINE_SEC,
  runCommand = defaultRunCommand,
  nowMs = () => Date.now(),
  sleep = defaultSleep,
} = {}) {
  const prNumber = validatePrNumber(pr);
  const targetRepo = validateRepo(repo);
  const expectedHead = validateHeadSha(head);
  const normalizedDeadlineFile = validateDeadlineFile(deadlineFile);
  const workflowsFlag = Boolean(workflowsPresent);

  if (!Number.isInteger(pollIntervalSec) || pollIntervalSec < 0) {
    throw waitError('INVALID_ARGS', 'pollIntervalSec must be a non-negative integer.');
  }
  if (!Number.isInteger(graceSec) || graceSec < 0) {
    throw waitError('INVALID_ARGS', 'graceSec must be a non-negative integer.');
  }
  if (!Number.isInteger(deadlineSec) || deadlineSec <= 0) {
    throw waitError('INVALID_ARGS', 'deadlineSec must be a positive integer.');
  }

  const deadline = resolveDeadline(normalizedDeadlineFile, {
    nowSec: nowSeconds(nowMs),
    deadlineSec,
  });

  let observedHead = null;
  let graceWaited = false;
  let lastChecks = [];

  const sleepBeforeRetry = async (waitSec) => {
    const remaining = deadline - nowSeconds(nowMs);
    if (remaining <= 0) return false;
    const boundedSec = Math.min(waitSec, remaining);
    if (boundedSec > 0) {
      await sleep(boundedSec * 1000);
    }
    return true;
  };

  if (nowSeconds(nowMs) >= deadline) {
    return makeTerminalResult(WAIT_CI_EXIT_CODES.TIMEOUT, {
      status: 'TIMEOUT',
      summary: `TIMEOUT: CI deadline expired before polling PR #${prNumber} on ${targetRepo}.`,
      head: expectedHead,
      pr: prNumber,
      repo: targetRepo,
      headRefOid: observedHead,
      workflowsPresent: workflowsFlag,
      hasWorkflowChecks: false,
      graceWaited,
      checks: lastChecks,
      error: {
        code: 'TIMEOUT',
        message: `CI deadline expired before polling PR #${prNumber} on ${targetRepo}.`,
      },
    });
  }

  // Phase 1: wait for GitHub's PR headRefOid to sync with local HEAD.
  while (true) {
    const res = runCommand('gh', [
      'pr',
      'view',
      String(prNumber),
      '-R',
      targetRepo,
      '--json',
      'headRefOid',
    ]);
    checkFatalSpawnError(res, 'gh pr view');

    if (isCircuitOpenResult(res)) {
      const detail = summarizeStderr(res, 'GitHub authentication or rate-limit failure.');
      return makeTerminalResult(WAIT_CI_EXIT_CODES.CIRCUIT_OPEN, {
        status: 'CIRCUIT_OPEN',
        summary: `CIRCUIT_OPEN: ${detail}`,
        head: expectedHead,
        pr: prNumber,
        repo: targetRepo,
        headRefOid: observedHead,
        workflowsPresent: workflowsFlag,
        hasWorkflowChecks: false,
        graceWaited,
        checks: lastChecks,
        error: { code: 'CIRCUIT_OPEN', message: detail },
      });
    }

    if (res.status !== 0) {
      if (isTransientErrorResult(res)) {
        const waited = await sleepBeforeRetry(pollIntervalSec);
        if (!waited) {
          const detail = summarizeStderr(res, 'transient gh pr view failure.');
          return makeTerminalResult(WAIT_CI_EXIT_CODES.TIMEOUT, {
            status: 'TIMEOUT',
            summary: `TIMEOUT: deadline expired during gh pr view retries (${detail}).`,
            head: expectedHead,
            pr: prNumber,
            repo: targetRepo,
            headRefOid: observedHead,
            workflowsPresent: workflowsFlag,
            hasWorkflowChecks: false,
            graceWaited,
            checks: lastChecks,
            error: { code: 'TIMEOUT', message: `Deadline expired during gh pr view retries: ${detail}` },
          });
        }
        continue;
      }
      throw waitError('GH_PR_VIEW_ERROR', summarizeStderr(res, `gh pr view exited with status ${res.status}.`));
    }

    observedHead = parsePrViewJson(res.stdout);
    if (observedHead === expectedHead) {
      break;
    }

    const waited = await sleepBeforeRetry(pollIntervalSec);
    if (!waited) {
      return makeTerminalResult(WAIT_CI_EXIT_CODES.TIMEOUT, {
        status: 'TIMEOUT',
        summary: `TIMEOUT: PR #${prNumber} headRefOid (${observedHead}) did not sync to ${expectedHead} before deadline.`,
        head: expectedHead,
        pr: prNumber,
        repo: targetRepo,
        headRefOid: observedHead,
        workflowsPresent: workflowsFlag,
        hasWorkflowChecks: false,
        graceWaited,
        checks: lastChecks,
        error: {
          code: 'TIMEOUT',
          message: `PR #${prNumber} headRefOid (${observedHead}) did not sync to ${expectedHead} before deadline.`,
        },
      });
    }
  }

  // Phase 2: poll gh pr checks structurally until terminal state, grace expiry, error, or timeout.
  while (true) {
    const res = runCommand('gh', [
      'pr',
      'checks',
      String(prNumber),
      '-R',
      targetRepo,
      '--json',
      'name,state,bucket,link,workflow',
    ]);
    checkFatalSpawnError(res, 'gh pr checks');

    if (isCircuitOpenResult(res)) {
      const detail = summarizeStderr(res, 'GitHub authentication or rate-limit failure.');
      return makeTerminalResult(WAIT_CI_EXIT_CODES.CIRCUIT_OPEN, {
        status: 'CIRCUIT_OPEN',
        summary: `CIRCUIT_OPEN: ${detail}`,
        head: expectedHead,
        pr: prNumber,
        repo: targetRepo,
        headRefOid: observedHead,
        workflowsPresent: workflowsFlag,
        hasWorkflowChecks: hasWorkflowCheck(lastChecks),
        graceWaited,
        checks: lastChecks,
        error: { code: 'CIRCUIT_OPEN', message: detail },
      });
    }

    const trimmedStdout = String(res.stdout ?? '').trim();
    let checks;
    if (trimmedStdout.length === 0) {
      if (isNoChecksReported(res)) {
        checks = [];
      } else if (res.status !== 0 && isTransientErrorResult(res)) {
        const waited = await sleepBeforeRetry(pollIntervalSec);
        if (!waited) {
          const detail = summarizeStderr(res, 'transient gh pr checks failure.');
          return makeTerminalResult(WAIT_CI_EXIT_CODES.TIMEOUT, {
            status: 'TIMEOUT',
            summary: `TIMEOUT: deadline expired during gh pr checks retries (${detail}).`,
            head: expectedHead,
            pr: prNumber,
            repo: targetRepo,
            headRefOid: observedHead,
            workflowsPresent: workflowsFlag,
            hasWorkflowChecks: hasWorkflowCheck(lastChecks),
            graceWaited,
            checks: lastChecks,
            error: { code: 'TIMEOUT', message: `Deadline expired during gh pr checks retries: ${detail}` },
          });
        }
        continue;
      } else {
        throw waitError('GH_PR_CHECKS_ERROR', summarizeStderr(res, `gh pr checks exited with status ${res.status} and empty stdout.`));
      }
    } else {
      checks = parseChecksJson(trimmedStdout);
    }

    lastChecks = checks;
    const hasWorkflowChecks = hasWorkflowCheck(checks);

    let hasPending = false;
    const failingChecks = [];
    for (const entry of checks) {
      const bucket = entry.bucket.trim().toLowerCase();
      if (bucket === 'pending') {
        hasPending = true;
      } else if (FAILING_BUCKETS.has(bucket)) {
        failingChecks.push(entry);
      } else if (!PASSING_BUCKETS.has(bucket)) {
        throw waitError(
          'INVALID_CHECK_BUCKET',
          `Unexpected check bucket "${sanitizeSingleLine(entry.bucket)}" for check "${sanitizeSingleLine(entry.name)}".`,
        );
      }
    }

    if (hasPending) {
      const waited = await sleepBeforeRetry(pollIntervalSec);
      if (!waited) {
        return makeTerminalResult(WAIT_CI_EXIT_CODES.TIMEOUT, {
          status: 'TIMEOUT',
          summary: `TIMEOUT: checks still pending on PR #${prNumber} at deadline.`,
          head: expectedHead,
          pr: prNumber,
          repo: targetRepo,
          headRefOid: observedHead,
          workflowsPresent: workflowsFlag,
          hasWorkflowChecks,
          graceWaited,
          checks,
          error: {
            code: 'TIMEOUT',
            message: `Checks still pending on PR #${prNumber} at deadline.`,
          },
        });
      }
      continue;
    }

    if (failingChecks.length > 0) {
      const findings = failingChecks.map((entry) => ({
        code: entry.bucket.trim().toLowerCase() === 'cancel' ? 'CHECK_CANCELLED' : 'CHECK_FAILED',
        name: entry.name,
        state: entry.state,
        bucket: entry.bucket,
        workflow: entry.workflow,
        link: entry.link,
        message: `Check "${entry.name}" finished with bucket "${entry.bucket}".`,
      }));
      return makeTerminalResult(WAIT_CI_EXIT_CODES.FAIL, {
        status: 'FAIL',
        summary: `${failingChecks.length} of ${checks.length} check(s) failed or were cancelled on PR #${prNumber}.`,
        head: expectedHead,
        pr: prNumber,
        repo: targetRepo,
        headRefOid: observedHead,
        workflowsPresent: workflowsFlag,
        hasWorkflowChecks,
        graceWaited,
        checks,
        findings,
      });
    }

    const needsGraceWait = checks.length === 0 || (workflowsFlag && !hasWorkflowChecks);
    if (needsGraceWait && !graceWaited) {
      graceWaited = true;
      const waited = await sleepBeforeRetry(graceSec);
      if (!waited) {
        return makeTerminalResult(WAIT_CI_EXIT_CODES.TIMEOUT, {
          status: 'TIMEOUT',
          summary: `TIMEOUT: deadline expired before completing registration grace wait on PR #${prNumber}.`,
          head: expectedHead,
          pr: prNumber,
          repo: targetRepo,
          headRefOid: observedHead,
          workflowsPresent: workflowsFlag,
          hasWorkflowChecks,
          graceWaited,
          checks,
          error: {
            code: 'TIMEOUT',
            message: `Deadline expired before completing registration grace wait on PR #${prNumber}.`,
          },
        });
      }
      continue;
    }

    let summary;
    if (checks.length === 0) {
      summary = `No checks reported for PR #${prNumber} after grace wait.`;
    } else if (workflowsFlag && !hasWorkflowChecks) {
      summary = `${checks.length} non-workflow check(s) passed on PR #${prNumber}, with zero workflow checks registered after grace wait.`;
    } else {
      summary = `All ${checks.length} check(s) passed or were skipped on PR #${prNumber}.`;
    }

    return makeTerminalResult(WAIT_CI_EXIT_CODES.OK, {
      status: 'PASS',
      summary,
      head: expectedHead,
      pr: prNumber,
      repo: targetRepo,
      headRefOid: observedHead,
      workflowsPresent: workflowsFlag,
      hasWorkflowChecks,
      graceWaited,
      checks,
    });
  }
}

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, runCommand, nowMs, sleep } = {},
) {
  const wantsJson = argv.includes('--json');
  try {
    const { flags } = parseArgs(argv, {
      booleanFlags: ['workflows-present', 'json', 'help'],
      valueFlags: ['pr', 'repo', 'head', 'deadline-file', 'poll-interval-sec', 'grace-sec'],
      aliases: { '-h': '--help' },
      allowPositionals: false,
    });

    if (flags.help) {
      stdout.write(USAGE);
      return WAIT_CI_EXIT_CODES.OK;
    }

    if (flags.pr === undefined) {
      throw waitError('MISSING_PR', 'Required flag --pr <number> is missing.');
    }
    if (flags.repo === undefined) {
      throw waitError('MISSING_REPO', 'Required flag --repo <owner>/<repo> is missing.');
    }
    if (flags.head === undefined) {
      throw waitError('MISSING_HEAD', 'Required flag --head <sha> is missing.');
    }

    const pollIntervalSec = flags['poll-interval-sec'] === undefined
      ? DEFAULT_POLL_INTERVAL_SEC
      : validateIntFlag('poll-interval-sec', flags['poll-interval-sec'], { allowZero: false });
    const graceSec = flags['grace-sec'] === undefined
      ? DEFAULT_GRACE_SEC
      : validateIntFlag('grace-sec', flags['grace-sec'], { allowZero: true });

    const { exitCode, payload } = await runWaitCi({
      pr: flags.pr,
      repo: flags.repo,
      head: flags.head,
      deadlineFile: flags['deadline-file'] ?? null,
      workflowsPresent: flags['workflows-present'],
      pollIntervalSec,
      graceSec,
      ...(runCommand ? { runCommand } : {}),
      ...(nowMs ? { nowMs } : {}),
      ...(sleep ? { sleep } : {}),
    });

    if (flags.json) {
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else if (exitCode === WAIT_CI_EXIT_CODES.CIRCUIT_OPEN || exitCode === WAIT_CI_EXIT_CODES.TIMEOUT) {
      stderr.write(`${formatHumanOutput(payload)}\n`);
    } else {
      stdout.write(`${formatHumanOutput(payload)}\n`);
    }
    return exitCode;
  } catch (err) {
    const code = err instanceof GuardError ? err.code : 'INTERNAL_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    const exitCode = err instanceof GuardError && err.code === 'CIRCUIT_OPEN'
      ? WAIT_CI_EXIT_CODES.CIRCUIT_OPEN
      : WAIT_CI_EXIT_CODES.UNEXPECTED_ERROR;
    const payload = buildJsonEnvelope({
      check: CHECK_NAME,
      status: 'ERROR',
      summary: `${code}: ${message}`,
      base: null,
      head: null,
      findings: [],
      error: { code, message },
      extra: {
        pr: null,
        repo: null,
        headRefOid: null,
        workflowsPresent: false,
        hasWorkflowChecks: false,
        graceWaited: false,
        checks: [],
      },
    });
    if (wantsJson) {
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      stderr.write(`${sanitizeSingleLine(code)}: ${sanitizeSingleLine(message)}\n`);
    }
    return exitCode;
  }
}

if (isMainModule(import.meta.url)) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

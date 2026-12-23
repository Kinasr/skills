import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLANNER_TERMS } from '../../scripts/validate-repo.mjs';
import {
  CHECK_NAME,
  DEFAULT_DEADLINE_SEC,
  WAIT_CI_EXIT_CODES,
  hasWorkflowCheck,
  resolveDeadline,
  runCli,
  runWaitCi,
} from './wait-ci.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(THIS_DIR, 'wait-ci.mjs');
const TEST_PATH = fileURLToPath(import.meta.url);

const HEAD_SHA = '1111111111111111111111111111111111111111';
const STALE_SHA = '2222222222222222222222222222222222222222';
const REPO = 'Kinasr/skills';
const PR = 89;

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinasr-wait-ci-test-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return dir;
}

function makeFakeClock(startMs = 1_700_000_000_000) {
  let now = startMs;
  const sleeps = [];
  return {
    nowMs: () => now,
    advanceSec: (sec) => {
      now += sec * 1000;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    sleeps,
  };
}

function ok(stdout = '', stderr = '') {
  return { status: 0, stdout, stderr, error: null, signal: null };
}

function fail(status = 1, stderr = '', stdout = '') {
  return { status, stdout, stderr, error: null, signal: null };
}

function prViewJson(headRefOid) {
  return ok(JSON.stringify({ headRefOid }));
}

function checksJson(entries) {
  return ok(JSON.stringify(entries));
}

function createScriptedRunner(responses) {
  const calls = [];
  let idx = 0;
  return {
    calls,
    runCommand(cmd, args) {
      calls.push({ cmd, args });
      if (idx >= responses.length) {
        throw new Error(`Unexpected extra command call #${idx + 1}: ${cmd} ${args.join(' ')}`);
      }
      const next = responses[idx];
      idx += 1;
      return typeof next === 'function' ? next(cmd, args) : next;
    },
  };
}

async function invokeCli(argv, deps = {}) {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(argv, {
    stdout: { write: (s) => { stdout += s; } },
    stderr: { write: (s) => { stderr += s; } },
    ...deps,
  });
  return { exitCode, stdout, stderr };
}

test('waits for stale headRefOid to sync before polling checks', async () => {
  const clock = makeFakeClock();
  const runner = createScriptedRunner([
    prViewJson(STALE_SHA),
    prViewJson(STALE_SHA),
    prViewJson(HEAD_SHA.toUpperCase()),
    checksJson([
      { name: 'validate', state: 'SUCCESS', bucket: 'pass', link: 'https://example.com/1', workflow: 'Validate' },
      { name: 'optional', state: 'SKIPPED', bucket: 'skipping', link: 'https://example.com/2', workflow: 'Validate' },
    ]),
  ]);

  const res = await runWaitCi({
    pr: PR,
    repo: REPO,
    head: HEAD_SHA,
    workflowsPresent: true,
    pollIntervalSec: 15,
    runCommand: runner.runCommand,
    nowMs: clock.nowMs,
    sleep: clock.sleep,
  });

  assert.equal(res.exitCode, WAIT_CI_EXIT_CODES.OK);
  assert.equal(res.payload.status, 'PASS');
  assert.equal(res.payload.headRefOid, HEAD_SHA);
  assert.equal(res.payload.workflowsPresent, true);
  assert.equal(res.payload.hasWorkflowChecks, true);
  assert.equal(res.payload.graceWaited, false);
  assert.deepEqual(clock.sleeps, [15000, 15000]);
  assert.equal(runner.calls[0].cmd, 'gh');
  assert.deepEqual(runner.calls[0].args, ['pr', 'view', '89', '-R', REPO, '--json', 'headRefOid']);
  assert.deepEqual(runner.calls[3].args, ['pr', 'checks', '89', '-R', REPO, '--json', 'name,state,bucket,link,workflow']);
});

test('workflowsPresent with fast non-Actions check triggers one-time grace wait and catches late workflow check', async () => {
  const clock = makeFakeClock();
  const vercelPass = { name: 'Vercel', state: 'SUCCESS', bucket: 'pass', link: 'https://vercel.example/1', workflow: '' };
  const ciPending = { name: 'test', state: 'IN_PROGRESS', bucket: 'pending', link: 'https://gh.example/1', workflow: 'CI' };
  const ciPass = { name: 'test', state: 'SUCCESS', bucket: 'pass', link: 'https://gh.example/1', workflow: 'CI' };

  const runner = createScriptedRunner([
    prViewJson(HEAD_SHA),
    checksJson([vercelPass]),
    checksJson([vercelPass, ciPending]),
    checksJson([vercelPass, ciPass]),
  ]);

  const res = await runWaitCi({
    pr: PR,
    repo: REPO,
    head: HEAD_SHA,
    workflowsPresent: true,
    pollIntervalSec: 10,
    graceSec: 30,
    runCommand: runner.runCommand,
    nowMs: clock.nowMs,
    sleep: clock.sleep,
  });

  assert.equal(res.exitCode, WAIT_CI_EXIT_CODES.OK);
  assert.equal(res.payload.status, 'PASS');
  assert.equal(res.payload.graceWaited, true);
  assert.equal(res.payload.hasWorkflowChecks, true);
  assert.deepEqual(clock.sleeps, [30000, 10000]);
});

test('workflowsPresent with only non-Actions checks after one grace wait exits 0 with hasWorkflowChecks=false', async () => {
  const clock = makeFakeClock();
  const vercelPass = { name: 'Vercel', state: 'SUCCESS', bucket: 'pass', link: 'https://vercel.example/1', workflow: '' };
  const runner = createScriptedRunner([
    prViewJson(HEAD_SHA),
    checksJson([vercelPass]),
    checksJson([vercelPass]),
  ]);

  const res = await runWaitCi({
    pr: PR,
    repo: REPO,
    head: HEAD_SHA,
    workflowsPresent: true,
    graceSec: 30,
    runCommand: runner.runCommand,
    nowMs: clock.nowMs,
    sleep: clock.sleep,
  });

  assert.equal(res.exitCode, WAIT_CI_EXIT_CODES.OK);
  assert.equal(res.payload.status, 'PASS');
  assert.equal(res.payload.workflowsPresent, true);
  assert.equal(res.payload.hasWorkflowChecks, false);
  assert.equal(res.payload.graceWaited, true);
  assert.equal(res.payload.checks.length, 1);
  assert.deepEqual(clock.sleeps, [30000]);
});

test('grace wait does not burn while a non-Actions check is pending, then fires once it finishes', async () => {
  const clock = makeFakeClock();
  const vercelPending = { name: 'Vercel', state: 'PENDING', bucket: 'pending', link: 'https://vercel.example/1', workflow: '' };
  const vercelPass = { name: 'Vercel', state: 'SUCCESS', bucket: 'pass', link: 'https://vercel.example/1', workflow: '' };
  const ciPass = { name: 'validate', state: 'SUCCESS', bucket: 'pass', link: 'https://gh.example/1', workflow: 'Validate' };
  const runner = createScriptedRunner([
    prViewJson(HEAD_SHA),
    checksJson([vercelPending]),
    checksJson([vercelPass]),
    checksJson([vercelPass, ciPass]),
  ]);

  const res = await runWaitCi({
    pr: PR,
    repo: REPO,
    head: HEAD_SHA,
    workflowsPresent: true,
    pollIntervalSec: 12,
    graceSec: 30,
    runCommand: runner.runCommand,
    nowMs: clock.nowMs,
    sleep: clock.sleep,
  });

  assert.equal(res.exitCode, WAIT_CI_EXIT_CODES.OK);
  assert.equal(res.payload.graceWaited, true);
  assert.equal(res.payload.hasWorkflowChecks, true);
  assert.deepEqual(clock.sleeps, [12000, 30000]);
});

test('empty checks triggers grace wait once and exits 0 with []', async () => {
  const clock = makeFakeClock();
  const runner = createScriptedRunner([
    prViewJson(HEAD_SHA),
    fail(1, 'no checks reported on the branch'),
    checksJson([]),
  ]);

  const res = await runWaitCi({
    pr: PR,
    repo: REPO,
    head: HEAD_SHA,
    workflowsPresent: false,
    graceSec: 30,
    runCommand: runner.runCommand,
    nowMs: clock.nowMs,
    sleep: clock.sleep,
  });

  assert.equal(res.exitCode, WAIT_CI_EXIT_CODES.OK);
  assert.equal(res.payload.status, 'PASS');
  assert.deepEqual(res.payload.checks, []);
  assert.equal(res.payload.graceWaited, true);
  assert.equal(res.payload.hasWorkflowChecks, false);
  assert.deepEqual(clock.sleeps, [30000]);
});

test('retries transient 5xx and network errors on both pr view and pr checks', async () => {
  const clock = makeFakeClock();
  const runner = createScriptedRunner([
    fail(1, 'HTTP 502: Bad Gateway'),
    fail(1, 'dial tcp: i/o timeout'),
    prViewJson(HEAD_SHA),
    fail(1, 'read tcp: connection reset by peer'),
    fail(1, 'HTTP 503: Service Unavailable'),
    fail(1, 'TLS handshake EOF'),
    checksJson([{ name: 'ci', state: 'SUCCESS', bucket: 'pass', link: '', workflow: 'CI' }]),
  ]);

  const res = await runWaitCi({
    pr: PR,
    repo: REPO,
    head: HEAD_SHA,
    pollIntervalSec: 20,
    runCommand: runner.runCommand,
    nowMs: clock.nowMs,
    sleep: clock.sleep,
  });

  assert.equal(res.exitCode, WAIT_CI_EXIT_CODES.OK);
  assert.equal(res.payload.status, 'PASS');
  assert.deepEqual(clock.sleeps, [20000, 20000, 20000, 20000, 20000]);
});

test('transient 5xx retries are bounded by deadline and exit 124 (TIMEOUT)', async () => {
  const clock = makeFakeClock();
  const runner = createScriptedRunner([
    fail(1, 'HTTP 503: Service Unavailable'),
    fail(1, 'HTTP 503: Service Unavailable'),
  ]);

  const res = await runWaitCi({
    pr: PR,
    repo: REPO,
    head: HEAD_SHA,
    pollIntervalSec: 30,
    deadlineSec: 25,
    runCommand: runner.runCommand,
    nowMs: clock.nowMs,
    sleep: clock.sleep,
  });

  assert.equal(res.exitCode, WAIT_CI_EXIT_CODES.TIMEOUT);
  assert.equal(res.payload.status, 'TIMEOUT');
  assert.deepEqual(clock.sleeps, [25000]);
});

for (const [phase, errCase] of [
  ['pr view', { status: 1, stderr: 'HTTP 401: Bad credentials' }],
  ['pr view', { status: 1, stderr: 'HTTP 403: API rate limit exceeded' }],
  ['pr view', { status: 1, stderr: 'HTTP 429: Too Many Requests' }],
  ['pr view', { status: 4, stderr: 'authentication required' }],
  ['pr checks', { status: 1, stderr: 'HTTP 401: Bad credentials' }],
  ['pr checks', { status: 1, stderr: 'HTTP 403: forbidden' }],
  ['pr checks', { status: 1, stderr: 'HTTP 429: rate limit' }],
  ['pr checks', { status: 4, stderr: 'gh auth login' }],
]) {
  test(`CIRCUIT_OPEN (exit 4) on ${phase} for status=${errCase.status} stderr="${errCase.stderr}"`, async () => {
    const clock = makeFakeClock();
    const responses = phase === 'pr view'
      ? [fail(errCase.status, errCase.stderr)]
      : [prViewJson(HEAD_SHA), fail(errCase.status, errCase.stderr)];
    const runner = createScriptedRunner(responses);

    const res = await runWaitCi({
      pr: PR,
      repo: REPO,
      head: HEAD_SHA,
      runCommand: runner.runCommand,
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });

    assert.equal(res.exitCode, WAIT_CI_EXIT_CODES.CIRCUIT_OPEN);
    assert.equal(res.payload.status, 'CIRCUIT_OPEN');
    assert.equal(res.payload.error.code, 'CIRCUIT_OPEN');
    assert.deepEqual(clock.sleeps, []);
  });
}

test('TIMEOUT (exit 124) and persisted deadline reuse across restarts via --deadline-file', async (t) => {
  const dir = makeTempDir(t);
  const deadlineFile = path.join(dir, 'nested', 'ci-deadline');
  const startMs = 1_700_000_000_000;
  const clock = makeFakeClock(startMs);
  const expectedDeadline = Math.floor(startMs / 1000) + DEFAULT_DEADLINE_SEC;

  const runner1 = createScriptedRunner([
    prViewJson(HEAD_SHA),
    checksJson([{ name: 'build', state: 'PENDING', bucket: 'pending', link: '', workflow: 'CI' }]),
    checksJson([{ name: 'build', state: 'PENDING', bucket: 'pending', link: '', workflow: 'CI' }]),
  ]);

  // Simulate sleeping into the deadline; next poll still sees pending and exits TIMEOUT without sleeping again.
  const interruptingSleep = async (ms) => {
    clock.sleeps.push(ms);
    clock.advanceSec(DEFAULT_DEADLINE_SEC);
  };

  const first = await runWaitCi({
    pr: PR,
    repo: REPO,
    head: HEAD_SHA,
    deadlineFile,
    pollIntervalSec: 30,
    runCommand: runner1.runCommand,
    nowMs: clock.nowMs,
    sleep: interruptingSleep,
  });

  assert.equal(fs.readFileSync(deadlineFile, 'utf8').trim(), String(expectedDeadline));
  assert.equal(first.exitCode, WAIT_CI_EXIT_CODES.TIMEOUT);
  assert.equal(first.payload.status, 'TIMEOUT');
  assert.equal(first.payload.error.code, 'TIMEOUT');
  assert.deepEqual(clock.sleeps, [30000]);

  // Restart with the same deadline file: must reuse persisted deadline and timeout immediately without calling gh.
  const runner2 = createScriptedRunner([]);
  const second = await runWaitCi({
    pr: PR,
    repo: REPO,
    head: HEAD_SHA,
    deadlineFile,
    pollIntervalSec: 30,
    runCommand: runner2.runCommand,
    nowMs: clock.nowMs,
    sleep: clock.sleep,
  });

  assert.equal(second.exitCode, WAIT_CI_EXIT_CODES.TIMEOUT);
  assert.equal(runner2.calls.length, 0);
  assert.equal(resolveDeadline(deadlineFile, { nowSec: Math.floor(startMs / 1000) + 99999 }), expectedDeadline);

  // Corrupt deadline file is replaced with a fresh deadline.
  const corruptFile = path.join(dir, 'corrupt-deadline');
  fs.writeFileSync(corruptFile, 'not-a-timestamp\n', 'utf8');
  const refreshed = resolveDeadline(corruptFile, { nowSec: 5000 });
  assert.equal(refreshed, 5000 + DEFAULT_DEADLINE_SEC);
  assert.equal(fs.readFileSync(corruptFile, 'utf8').trim(), String(refreshed));
});

test('handles fail and cancel buckets with exit 1 and structured findings', async () => {
  for (const [bucket, code] of [
    ['fail', 'CHECK_FAILED'],
    ['cancel', 'CHECK_CANCELLED'],
  ]) {
    const clock = makeFakeClock();
    const runner = createScriptedRunner([
      prViewJson(HEAD_SHA),
      checksJson([
        { name: 'lint', state: 'SUCCESS', bucket: 'pass', link: '', workflow: 'CI' },
        { name: 'unit', state: bucket.toUpperCase(), bucket, link: 'https://gh.example/run', workflow: 'CI' },
      ]),
    ]);
    const res = await runWaitCi({
      pr: PR,
      repo: REPO,
      head: HEAD_SHA,
      runCommand: runner.runCommand,
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    assert.equal(res.exitCode, WAIT_CI_EXIT_CODES.FAIL);
    assert.equal(res.payload.status, 'FAIL');
    assert.equal(res.payload.findings.length, 1);
    assert.equal(res.payload.findings[0].code, code);
    assert.equal(res.payload.findings[0].name, 'unit');
  }
});

test('returns exit 3 on unexpected CLI errors, invalid JSON, unknown bucket, and missing gh', async () => {
  const cases = [
    createScriptedRunner([fail(1, 'GraphQL: Could not resolve to a PullRequest')]),
    createScriptedRunner([ok('{not-json')]),
    createScriptedRunner([ok(JSON.stringify({ wrong: 'shape' }))]),
    createScriptedRunner([prViewJson(HEAD_SHA), ok('{not-json')]),
    createScriptedRunner([prViewJson(HEAD_SHA), ok(JSON.stringify({ not: 'array' }))]),
    createScriptedRunner([
      prViewJson(HEAD_SHA),
      checksJson([{ name: 'mystery', state: 'UNKNOWN', bucket: 'weird', link: '', workflow: 'CI' }]),
    ]),
    createScriptedRunner([{ status: null, stdout: '', stderr: '', error: Object.assign(new Error('not found'), { code: 'ENOENT' }), signal: null }]),
  ];

  for (const runner of cases) {
    const out = await invokeCli(
      ['--pr', String(PR), '--repo', REPO, '--head', HEAD_SHA, '--json'],
      { runCommand: runner.runCommand },
    );
    assert.equal(out.exitCode, WAIT_CI_EXIT_CODES.UNEXPECTED_ERROR);
    const parsed = JSON.parse(out.stdout);
    assert.equal(parsed.check, CHECK_NAME);
    assert.equal(parsed.status, 'ERROR');
    assert.ok(parsed.error?.code);
  }
});

test('CLI --help and argument validation work end-to-end', async () => {
  const helpRes = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /Usage: node shared\/scripts\/wait-ci\.mjs/);
  assert.match(helpRes.stdout, /--workflows-present/);

  const invalidCases = [
    [],
    ['--repo', REPO, '--head', HEAD_SHA],
    ['--pr', '0', '--repo', REPO, '--head', HEAD_SHA],
    ['--pr', '89', '--repo', 'badrepo', '--head', HEAD_SHA],
    ['--pr', '89', '--repo', REPO, '--head', 'not-a-sha'],
    ['--pr', '89', '--repo', REPO, '--head', HEAD_SHA, '--poll-interval-sec', '0'],
    ['--pr', '89', '--repo', REPO, '--head', HEAD_SHA, '--grace-sec', '-1'],
    ['--pr', '89', '--repo', REPO, '--head', HEAD_SHA, '--unknown'],
  ];

  for (const argv of invalidCases) {
    const out = await invokeCli([...argv, '--json']);
    assert.equal(out.exitCode, WAIT_CI_EXIT_CODES.UNEXPECTED_ERROR, `expected exit 3 for ${argv.join(' ')}`);
    const parsed = JSON.parse(out.stdout);
    assert.equal(parsed.status, 'ERROR');
  }
});

test('CLI --json emits structured envelope on pass and non-JSON prints CIRCUIT_OPEN/TIMEOUT to stderr', async () => {
  const clock1 = makeFakeClock();
  const runnerPass = createScriptedRunner([
    prViewJson(HEAD_SHA),
    checksJson([{ name: 'ci', state: 'SUCCESS', bucket: 'pass', link: 'https://gh.example/1', workflow: 'CI' }]),
  ]);
  const passOut = await invokeCli(
    ['--pr', '89', '--repo', REPO, '--head', HEAD_SHA, '--workflows-present', '--json'],
    { runCommand: runnerPass.runCommand, nowMs: clock1.nowMs, sleep: clock1.sleep },
  );
  assert.equal(passOut.exitCode, 0);
  const parsed = JSON.parse(passOut.stdout);
  assert.equal(parsed.schema, 1);
  assert.equal(parsed.check, 'wait-ci');
  assert.equal(parsed.status, 'PASS');
  assert.equal(parsed.headRefOid, HEAD_SHA);
  assert.equal(parsed.workflowsPresent, true);
  assert.equal(parsed.hasWorkflowChecks, true);
  assert.equal(parsed.graceWaited, false);
  assert.equal(parsed.checks.length, 1);

  const runnerCircuit = createScriptedRunner([fail(1, 'HTTP 429: rate limit')]);
  const circuitOut = await invokeCli(
    ['--pr', '89', '--repo', REPO, '--head', HEAD_SHA],
    { runCommand: runnerCircuit.runCommand },
  );
  assert.equal(circuitOut.exitCode, WAIT_CI_EXIT_CODES.CIRCUIT_OPEN);
  assert.match(circuitOut.stderr, /CIRCUIT_OPEN/);
});

test('hasWorkflowCheck detects non-empty workflow names only', () => {
  assert.equal(hasWorkflowCheck([]), false);
  assert.equal(hasWorkflowCheck([{ workflow: '' }, { workflow: '   ' }, { workflow: null }]), false);
  assert.equal(hasWorkflowCheck([{ workflow: '' }, { workflow: 'Validate' }]), true);
});

test('wait-ci source and test contain no planner-only terms', () => {
  for (const file of [SCRIPT_PATH, TEST_PATH]) {
    const content = fs.readFileSync(file, 'utf8');
    for (const term of PLANNER_TERMS) {
      assert.equal(content.includes(term), false, `Found forbidden planner term "${term}" in ${file}`);
    }
  }
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertOutsidePath,
  buildFreezeManifest,
  classifyCandidate,
  computeDistributionStats,
  normalizeSlug,
  parseMetricFromLine,
  runCli,
  verifyFreezeManifest,
} from './hill-climb-gate.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const GATE_PATH = path.join(THIS_DIR, 'hill-climb-gate.mjs');

const tempRoots = [];
const trackedRepos = [];
const trackedLogDirs = [];

const realpathNative = (p) => (typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p));

function makeTempDir(prefix = 'hc-test-') {
  const dir = fs.mkdtempSync(path.join(realpathNative(os.tmpdir()), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeFile(filePath, content, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  if (mode !== undefined && process.platform !== 'win32') {
    fs.chmodSync(filePath, mode);
  }
}

function git(cwd, args, extraEnv = {}) {
  const res = spawnSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...extraEnv,
    },
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr}`);
  }
  return res.stdout;
}

function createRepo({ commit = true, files = {} } = {}) {
  const root = makeTempDir('hc-repo-');
  const logDir = path.join(makeTempDir('hc-logs-'), 'state');
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.name', 'Test User']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'commit.gpgsign', 'false']);

  const defaultFiles = {
    'src/app.mjs': 'export const value = 100;\n',
    'tests/app.test.mjs':
      "import assert from 'node:assert/strict';\nimport { value } from '../src/app.mjs';\nassert.equal(typeof value, 'number');\n",
    'bench.mjs':
      "import { value } from './src/app.mjs';\nconsole.log(`METRIC=${value}`);\n",
    '.gitignore': 'node_modules/\npackages/app/node_modules/\ndist/\n__pycache__/\n*.log\n',
    ...files,
  };
  for (const [rel, content] of Object.entries(defaultFiles)) {
    writeFile(path.join(root, rel), content);
  }
  if (commit) {
    git(root, ['add', '-A']);
    git(root, ['commit', '-m', 'initial commit']);
  }
  trackedRepos.push(root);
  trackedLogDirs.push(logDir);
  return { root, logDir };
}

function makeCaptureStream() {
  let buf = '';
  return {
    write(chunk) {
      buf += String(chunk);
    },
    get text() {
      return buf;
    },
  };
}

async function execGate(args, { cwd, env = process.env } = {}) {
  const stdout = makeCaptureStream();
  const stderr = makeCaptureStream();
  const exitCode = await runCli(args, { stdout, stderr, env, cwd });
  let json = null;
  if (stdout.text.trim().startsWith('{')) {
    json = JSON.parse(stdout.text);
  }
  return { exitCode, stdout: stdout.text, stderr: stderr.text, json };
}

function execGateSubprocess(args, { cwd, env = process.env } = {}) {
  const res = spawnSync(process.execPath, [GATE_PATH, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  let json = null;
  if (res.stdout && res.stdout.trim().startsWith('{')) {
    json = JSON.parse(res.stdout);
  }
  return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function trySymlink(target, linkPath, type, t) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === 'win32' && err?.code === 'EPERM') {
      t.skip('Filesystem symlink creation requires elevated permissions on Windows');
      return false;
    }
    throw err;
  }
}

function getLinkedWorktrees(repoRoot) {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) return [];
  const res = spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.status !== 0) return [];
  const lines = res.stdout.split(/\r?\n/);
  const realMain = realpathNative(repoRoot);
  const mainCmp = process.platform === 'win32' ? realMain.toLowerCase() : realMain;
  const linked = [];
  for (const line of lines) {
    if (!line.startsWith('worktree ')) continue;
    const wt = line.slice('worktree '.length).trim();
    try {
      const realWt = realpathNative(wt);
      const wtCmp = process.platform === 'win32' ? realWt.toLowerCase() : realWt;
      if (wtCmp !== mainCmp) linked.push(realWt);
    } catch {
      linked.push(wt);
    }
  }
  return linked;
}

function fakePrefixToken(prefix, bodyLen = 36) {
  return [prefix, 'A1b2'.repeat(Math.ceil(bodyLen / 4)).slice(0, bodyLen)].join('');
}

function fakePemBlock() {
  const begin = ['-----', 'BEGIN RSA PRIVATE ', 'KEY-----'].join('');
  const end = ['-----', 'END RSA PRIVATE ', 'KEY-----'].join('');
  return `${begin}\nMIIEowIBAAKCAQEAsecretline1\nsecretline2\n${end}`;
}

afterEach(async () => {
  // Always assert no leftover linked worktrees remain after each test completes.
  const leftoverWorktrees = [];
  for (let i = 0; i < trackedRepos.length; i += 1) {
    const repo = trackedRepos[i];
    const logDir = trackedLogDirs[i];
    const linked = getLinkedWorktrees(repo);
    if (linked.length > 0) {
      leftoverWorktrees.push({ repo, linked });
      // Clean up after recording so test runner doesn't leak dirs.
      for (const wt of linked) {
        try {
          if (fs.lstatSync(wt).isDirectory()) {
            try {
              fs.chmodSync(wt, 0o700);
            } catch {
              // ignore
            }
          }
          spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: repo, windowsHide: true });
          fs.rmSync(wt, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
      spawnSync('git', ['worktree', 'prune'], { cwd: repo, windowsHide: true });
    }
    if (logDir && fs.existsSync(path.join(logDir, 'state.json'))) {
      try {
        const state = JSON.parse(fs.readFileSync(path.join(logDir, 'state.json'), 'utf8'));
        const snap = state?.activeLoop?.snapshotPath;
        if (snap) {
          fs.rmSync(path.dirname(snap), { recursive: true, force: true });
        }
      } catch {
        // ignore
      }
    }
  }
  trackedRepos.length = 0;
  trackedLogDirs.length = 0;

  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore
    }
  }

  assert.deepEqual(leftoverWorktrees, [], `Leftover linked worktrees detected: ${JSON.stringify(leftoverWorktrees)}`);
});

describe('unit: parseMetricFromLine', () => {
  it('parses integers, decimals, scientific notation, negatives, -0, and ANSI/CR', () => {
    assert.deepEqual(parseMetricFromLine('METRIC=42'), { matched: true, valid: true, value: 42 });
    assert.deepEqual(parseMetricFromLine('METRIC=3.14159'), { matched: true, valid: true, value: 3.14159 });
    assert.deepEqual(parseMetricFromLine('METRIC=-12.5'), { matched: true, valid: true, value: -12.5 });
    assert.deepEqual(parseMetricFromLine('METRIC=+7.5'), { matched: true, valid: true, value: 7.5 });
    assert.deepEqual(parseMetricFromLine('METRIC=.5'), { matched: true, valid: true, value: 0.5 });
    assert.deepEqual(parseMetricFromLine('METRIC=5.'), { matched: true, valid: true, value: 5 });
    assert.deepEqual(parseMetricFromLine('METRIC=1.5e-3'), { matched: true, valid: true, value: 0.0015 });
    assert.deepEqual(parseMetricFromLine('METRIC=2E+4'), { matched: true, valid: true, value: 20000 });
    const negZero = parseMetricFromLine('METRIC=-0');
    assert.equal(negZero.valid, true);
    assert.equal(Object.is(negZero.value, 0), true);
    assert.deepEqual(parseMetricFromLine('\x1b[32mMETRIC=99.1\x1b[0m\r'), {
      matched: true,
      valid: true,
      value: 99.1,
    });
    assert.deepEqual(parseMetricFromLine('INFO METRIC=12'), { matched: false });
    assert.deepEqual(parseMetricFromLine('plain line'), { matched: false });
  });

  it('rejects malformed and non-finite METRIC= lines including 1e309', () => {
    for (const bad of ['METRIC=1e309', 'METRIC=NaN', 'METRIC=Infinity', 'METRIC=-Infinity', 'METRIC=0x10', 'METRIC=12ms', 'METRIC=', 'METRIC= 5', 'METRIC=5 6']) {
      const res = parseMetricFromLine(bad);
      assert.equal(res.matched, true, `expected matched for ${bad}`);
      assert.equal(res.valid, false, `expected invalid for ${bad}`);
      assert.equal(res.raw, bad);
    }
  });
});

describe('unit: computeDistributionStats', () => {
  it('computes odd/even median, MAD, single-run zero, zero-spread, and rejects empty', () => {
    assert.throws(() => computeDistributionStats([]), (err) => err.code === 'EMPTY_SAMPLES');
    assert.deepEqual(computeDistributionStats([42]), {
      min: 42,
      max: 42,
      median: 42,
      mad: 0,
      sigma: 0,
      sigmaMethod: 'single-run-zero',
    });
    assert.deepEqual(computeDistributionStats([100, 100, 100, 100, 500]), {
      min: 100,
      max: 500,
      median: 100,
      mad: 0,
      sigma: 0,
      sigmaMethod: 'zero-spread',
    });
    const odd = computeDistributionStats([10, 14, 12, 16, 18]);
    assert.equal(odd.min, 10);
    assert.equal(odd.max, 18);
    assert.equal(odd.median, 14);
    assert.equal(odd.mad, 2);
    assert.equal(odd.sigma, 1.4826 * 2);
    assert.equal(odd.sigmaMethod, 'mad');

    const even = computeDistributionStats([1, 2, 4, 5]);
    assert.equal(even.median, 3);
    assert.equal(even.mad, 1.5);
    assert.equal(even.sigma, 1.4826 * 1.5);
    assert.equal(even.sigmaMethod, 'mad');
  });
});

describe('unit: classifyCandidate', () => {
  it('classifies min/max, targetMet, strict zero threshold, NOISE, and REGRESSION', () => {
    assert.deepEqual(
      classifyCandidate({ direction: 'min', bestMedian: 100, bestSigma: 0, candMedian: 99, candSigma: 0, k: 2, minDelta: 0, target: 99 }),
      { verdict: 'ACCEPTED', targetMet: true, sigma: 0, effectiveThreshold: 0, improvement: 1 },
    );
    assert.equal(
      classifyCandidate({ direction: 'min', bestMedian: 100, bestSigma: 0, candMedian: 100, candSigma: 0, k: 2, minDelta: 0, target: null }).verdict,
      'NOISE',
    );
    assert.equal(
      classifyCandidate({ direction: 'min', bestMedian: 100, bestSigma: 0, candMedian: 101, candSigma: 0, k: 2, minDelta: 0, target: null }).verdict,
      'REGRESSION',
    );
    assert.equal(
      classifyCandidate({ direction: 'min', bestMedian: 100, bestSigma: 5, candMedian: 91, candSigma: 2, k: 2, minDelta: 0, target: null }).verdict,
      'NOISE',
    );
    assert.equal(
      classifyCandidate({ direction: 'min', bestMedian: 100, bestSigma: 5, candMedian: 90, candSigma: 2, k: 2, minDelta: 0, target: null }).verdict,
      'ACCEPTED',
    );
    assert.equal(
      classifyCandidate({ direction: 'min', bestMedian: 100, bestSigma: 5, candMedian: 110, candSigma: 2, k: 2, minDelta: 0, target: null }).verdict,
      'REGRESSION',
    );
    const maxWin = classifyCandidate({ direction: 'max', bestMedian: 50, bestSigma: 2, candMedian: 60, candSigma: 3, k: 2, minDelta: 5, target: 58 });
    assert.equal(maxWin.verdict, 'ACCEPTED');
    assert.equal(maxWin.targetMet, true);
    assert.equal(maxWin.effectiveThreshold, 6);
    assert.equal(maxWin.improvement, 10);
  });
});

describe('unit: normalizeSlug', () => {
  it('derives slugs, caps at 48 chars, rejects empty and Windows reserved names', () => {
    assert.equal(normalizeSlug(undefined, 'node scripts/My_Bench.mjs --runs 5'), 'my-bench');
    assert.equal(normalizeSlug(undefined, '   ').startsWith('run-'), true);
    assert.equal(normalizeSlug('A'.repeat(80), 'node b.mjs').length, 48);
    assert.equal(normalizeSlug('foo--bar..baz!', 'node b.mjs'), 'foo-bar-baz');
    assert.throws(() => normalizeSlug('', 'node b.mjs'), (err) => err.code === 'INVALID_SLUG');
    assert.throws(() => normalizeSlug('!!!', 'node b.mjs'), (err) => err.code === 'INVALID_SLUG');
    for (const bad of ['CON', 'prn', 'AUX', 'nul', 'COM1', 'COM9', 'LPT1', 'LPT9', 'COM1.txt', 'lpt5.log', 'NUL.json']) {
      assert.throws(() => normalizeSlug(bad, 'node b.mjs'), (err) => err.code === 'INVALID_SLUG', `expected rejection for ${bad}`);
    }
  });
});

describe('unit: assertOutsidePath', () => {
  it('allows sibling prefix names, rejects child/equal/ancestor/symlink containment', (t) => {
    const base = makeTempDir('hc-path-');
    const repo = path.join(base, 'repo');
    const sibling = path.join(base, 'repo-logs');
    const child = path.join(repo, 'logs');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });

    const ok = assertOutsidePath(sibling, [repo], '--log-dir');
    assert.equal(ok, realpathNative(sibling));
    assert.throws(() => assertOutsidePath(child, [repo], '--log-dir'), (err) => err.code === 'INVALID_PATH_CONTAINMENT');
    assert.throws(() => assertOutsidePath(repo, [repo], '--log-dir'), (err) => err.code === 'INVALID_PATH_CONTAINMENT');
    assert.throws(() => assertOutsidePath(base, [repo], '--log-dir'), (err) => err.code === 'INVALID_PATH_CONTAINMENT');

    const link = path.join(base, 'link-to-repo');
    if (trySymlink(repo, link, 'dir', t)) {
      assert.throws(() => assertOutsidePath(path.join(link, 'sub'), [repo], '--log-dir'), (err) => err.code === 'INVALID_PATH_CONTAINMENT');
    }
  });
});

describe('integration: preflight, flags, and config validation', () => {
  it('rejects dirty -uall, bare repo, non-git dir, unborn HEAD, and detached HEAD', async () => {
    const nonGit = makeTempDir('hc-nongit-');
    const rNonGit = await execGate(['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', path.join(nonGit, 'logs')], { cwd: nonGit });
    assert.equal(rNonGit.exitCode, 4);
    assert.equal(rNonGit.json.error.code, 'NOT_A_GIT_REPO');

    const bare = makeTempDir('hc-bare-');
    git(bare, ['init', '--bare']);
    const rBare = await execGate(['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', path.join(makeTempDir('hc-bl-'), 'logs')], { cwd: bare });
    assert.equal(rBare.exitCode, 4);
    assert.equal(rBare.json.error.code, 'BARE_REPO_UNSUPPORTED');

    const unborn = createRepo({ commit: false });
    const rUnborn = await execGate(['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', unborn.logDir], { cwd: unborn.root });
    assert.equal(rUnborn.exitCode, 4);
    assert.equal(rUnborn.json.error.code, 'UNBORN_HEAD');

    const detached = createRepo();
    git(detached.root, ['checkout', '--detach', 'HEAD']);
    const rDet = await execGate(['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', detached.logDir], { cwd: detached.root });
    assert.equal(rDet.exitCode, 4);
    assert.equal(rDet.json.error.code, 'DETACHED_HEAD');

    const dirty = createRepo();
    writeFile(path.join(dirty.root, 'nested', 'untracked.txt'), 'dirty\n');
    const rDirty = await execGate(['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', dirty.logDir], { cwd: dirty.root });
    assert.equal(rDirty.exitCode, 4);
    assert.equal(rDirty.json.error.code, 'DIRTY_TREE');
  });

  it('rejects Git < 2.31 via PATH shim', (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows spawnSync without shell ignores .cmd PATH shims; covered on POSIX CI');
      return;
    }
    const repo = createRepo();
    const binDir = makeTempDir('hc-oldgit-');
    if (process.platform === 'win32') {
      writeFile(path.join(binDir, 'git.cmd'), '@echo off\r\necho git version 2.30.9\r\n');
    } else {
      writeFile(path.join(binDir, 'git'), '#!/usr/bin/env sh\necho "git version 2.30.9"\n', 0o755);
    }
    const res = execGateSubprocess(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', repo.logDir],
      { cwd: repo.root, env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` } },
    );
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.error.code, 'GIT_VERSION_UNSUPPORTED');
  });

  it('rejects local, remote, case, ancestor, and descendant branch collisions', async () => {
    const cases = [
      { name: 'local exact', ref: 'refs/heads/hill-climb/opt' },
      { name: 'local case', ref: 'refs/heads/hill-climb/OPT' },
      { name: 'ancestor', ref: 'refs/heads/hill-climb' },
      { name: 'descendant', ref: 'refs/heads/hill-climb/opt/sub' },
      { name: 'remote case', ref: 'refs/remotes/origin/hill-climb/OPT' },
    ];
    for (const c of cases) {
      const repo = createRepo();
      const sha = git(repo.root, ['rev-parse', 'HEAD']).trim();
      git(repo.root, ['update-ref', c.ref, sha]);
      const res = await execGate(
        ['init', '--direction', 'min', '--slug', 'opt', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', repo.logDir],
        { cwd: repo.root },
      );
      assert.equal(res.exitCode, 4, `expected exit 4 for ${c.name}`);
      assert.equal(res.json.error.code, 'BRANCH_COLLISION', `expected BRANCH_COLLISION for ${c.name}`);
    }
  });

  it('rejects existing state.json, stale .lock, containment violations, invalid flags, and invalid --declared/--freeze', async () => {
    const repo = createRepo();
    fs.mkdirSync(repo.logDir, { recursive: true });
    writeFile(path.join(repo.logDir, 'state.json'), '{"schemaVersion":1}\n');
    const rExists = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', repo.logDir],
      { cwd: repo.root },
    );
    assert.equal(rExists.exitCode, 4);
    assert.equal(rExists.json.error.code, 'STATE_EXISTS');

    const repo2 = createRepo();
    fs.mkdirSync(repo2.logDir, { recursive: true });
    writeFile(path.join(repo2.logDir, '.lock'), '{"pid":1}\n');
    const rLock = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', repo2.logDir],
      { cwd: repo2.root },
    );
    assert.equal(rLock.exitCode, 4);
    assert.equal(rLock.json.error.code, 'LOCK_HELD');
    assert.ok(rLock.json.error.message.includes('.lock'));

    const repo3 = createRepo();
    const insideLog = path.join(repo3.root, 'hc-logs');
    const rInside = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', insideLog],
      { cwd: repo3.root },
    );
    assert.equal(rInside.exitCode, 4);
    assert.equal(rInside.json.error.code, 'INVALID_PATH_CONTAINMENT');

    const rWtOverlap = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', repo3.logDir, '--worktree-dir', repo3.logDir],
      { cwd: repo3.root },
    );
    assert.equal(rWtOverlap.exitCode, 4);
    assert.equal(rWtOverlap.json.error.code, 'INVALID_PATH_CONTAINMENT');

    // Duplicate, unknown, and post-init flags
    assert.equal((await execGate(['init', '--direction', 'min', '--direction', 'max', '--bench-cmd', 'x', '--guardrail-cmd', 'y'], { cwd: repo3.root })).exitCode, 4);
    assert.equal((await execGate(['init', '--unknown-flag', '--direction', 'min', '--bench-cmd', 'x', '--guardrail-cmd', 'y'], { cwd: repo3.root })).exitCode, 4);
    assert.equal((await execGate(['status', '--log-dir', repo3.logDir, '--bench-cmd', 'override'], { cwd: repo3.root })).exitCode, 4);
    assert.equal((await execGate(['eval-loop', '--log-dir', repo3.logDir, '--hypothesis', 'x', '--runs', '1'], { cwd: repo3.root })).exitCode, 4);
    assert.equal((await execGate(['finish', '--log-dir', repo3.logDir, '--abort', '--abort'], { cwd: repo3.root })).exitCode, 4);
    assert.equal((await execGate(['--help'])).exitCode, 0);

    // Invalid --freeze and --declared exact paths
    for (const badPath of ['', '/abs', 'a:b', 'src/*.js', 'a/../b', 'src/', 'src//a', 'src/./a', 'a\0b']) {
      const rf = await execGate(
        ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--freeze', badPath, '--log-dir', repo3.logDir],
        { cwd: repo3.root },
      );
      assert.equal(rf.exitCode, 4, `expected invalid freeze for ${JSON.stringify(badPath)}`);
      assert.equal(rf.json.error.code, 'INVALID_FREEZE_PATH');

      const rd = await execGate(
        ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--declared', badPath, '--log-dir', repo3.logDir],
        { cwd: repo3.root },
      );
      assert.equal(rd.exitCode, 4, `expected invalid declared for ${JSON.stringify(badPath)}`);
      assert.equal(rd.json.error.code, 'INVALID_DECLARED');
    }

    // Empty / gitignored freeze dir
    fs.mkdirSync(path.join(repo3.root, 'empty-dir'), { recursive: true });
    const rEmpty = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--freeze', 'empty-dir', '--log-dir', repo3.logDir],
      { cwd: repo3.root },
    );
    assert.equal(rEmpty.exitCode, 4);
    assert.equal(rEmpty.json.error.code, 'INVALID_FREEZE_PATH');
  });

  it('rejects unset LOCALAPPDATA on win32 when --log-dir is omitted', async (t) => {
    if (process.platform !== 'win32') {
      t.skip('LOCALAPPDATA check applies on Windows');
      return;
    }
    const repo = createRepo();
    const env = { ...process.env };
    delete env.LOCALAPPDATA;
    const res = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true'],
      { cwd: repo.root, env },
    );
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.error.code, 'MISSING_LOCALAPPDATA');
  });
});

describe('integration: setup, revert, and --freeze', () => {
  it('catches git config/hook mutation during --setup-cmd and halts with SECURITY_GUARD', async () => {
    const repo = createRepo();
    const res = await execGate(
      [
        'init',
        '--direction', 'min',
        '--slug', 'setup-tamper',
        '--setup-cmd', 'git config core.pager evil',
        '--bench-cmd', 'node bench.mjs',
        '--guardrail-cmd', 'node tests/app.test.mjs',
        '--runs', '1', '--warmup', '0',
        '--log-dir', repo.logDir,
      ],
      { cwd: repo.root },
    );
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.status, 'HALTED');
    assert.equal(res.json.haltCode, 'SECURITY_GUARD');
    const fin = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(fin.exitCode, 0);
  });

  it('halts with SETUP_DIRTY_TREE when --setup-cmd leaves untracked non-ignored files', async () => {
    const repo = createRepo();
    const res = await execGate(
      [
        'init',
        '--direction', 'min',
        '--slug', 'setup-dirty',
        '--setup-cmd', 'node -e "require(\'fs\').writeFileSync(\'dirty.txt\', \'x\')"',
        '--bench-cmd', 'node bench.mjs',
        '--guardrail-cmd', 'node tests/app.test.mjs',
        '--runs', '1', '--warmup', '0',
        '--log-dir', repo.logDir,
      ],
      { cwd: repo.root },
    );
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.haltCode, 'SETUP_DIRTY_TREE');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('preserves monorepo nested ignored setup dir while purging candidate dist/ and warns on build-output setup dir', async () => {
    const repo = createRepo();
    const setupCmd =
      'node -e "const fs=require(\'fs\');fs.mkdirSync(\'packages/app/node_modules\',{recursive:true});fs.writeFileSync(\'packages/app/node_modules/keep.js\',\'ok\');fs.mkdirSync(\'dist\',{recursive:true});fs.writeFileSync(\'dist/setup.js\',\'s\')"';
    const init = await execGate(
      [
        'init',
        '--direction', 'min',
        '--slug', 'mono-keep',
        '--setup-cmd', setupCmd,
        '--freeze', 'tests',
        '--freeze', 'bench.mjs',
        '--bench-cmd', 'node bench.mjs',
        '--guardrail-cmd', 'node tests/app.test.mjs',
        '--runs', '1', '--warmup', '0',
        '--log-dir', repo.logDir,
      ],
      { cwd: repo.root },
    );
    assert.equal(init.exitCode, 0, init.stdout);
    assert.ok(init.json.warnings.some((w) => w.includes('dist/')));
    const wt = init.json.worktreePath;

    // Candidate creates dist/cand.js and packages/other/node_modules/drop.js and regresses metric.
    // Wait: remove dist/ from setup check by using a second repo without setup dist/ to test candidate dist/ purge.
    const begin = await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(begin.exitCode, 0);
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 120;\n');
    writeFile(path.join(wt, 'packages', 'other', 'node_modules', 'drop.js'), 'drop');
    const ev = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'worse'], { cwd: repo.root });
    assert.equal(ev.exitCode, 1);
    assert.equal(ev.json.verdict, 'REGRESSION');
    assert.equal(fs.existsSync(path.join(wt, 'packages', 'app', 'node_modules', 'keep.js')), true);
    assert.equal(fs.existsSync(path.join(wt, 'packages', 'other', 'node_modules', 'drop.js')), false);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);

    // Second repo: setup creates ONLY packages/app/node_modules, candidate creates dist/.
    const repo2 = createRepo();
    const setup2 =
      'node -e "const fs=require(\'fs\');fs.mkdirSync(\'packages/app/node_modules\',{recursive:true});fs.writeFileSync(\'packages/app/node_modules/keep.js\',\'ok\')"';
    const init2 = await execGate(
      [
        'init', '--direction', 'min', '--slug', 'mono-dist',
        '--setup-cmd', setup2,
        '--freeze', 'tests',
        '--bench-cmd', 'node bench.mjs',
        '--guardrail-cmd', 'node tests/app.test.mjs',
        '--runs', '1', '--warmup', '0',
        '--log-dir', repo2.logDir,
      ],
      { cwd: repo2.root },
    );
    assert.equal(init2.exitCode, 0);
    assert.equal(init2.json.warnings.length, 0);
    const wt2 = init2.json.worktreePath;
    await execGate(['begin-loop', '--log-dir', repo2.logDir], { cwd: repo2.root });
    writeFile(path.join(wt2, 'tests', 'app.test.mjs'), '// tampered\n');
    writeFile(path.join(wt2, 'dist', 'cand.js'), 'artifact');
    const ev2 = await execGate(['eval-loop', '--log-dir', repo2.logDir, '--hypothesis', 'tamper freeze'], { cwd: repo2.root });
    assert.equal(ev2.exitCode, 1);
    assert.equal(ev2.json.verdict, 'REJECTED_TAMPER');
    assert.equal(fs.existsSync(path.join(wt2, 'dist', 'cand.js')), false);
    assert.equal(fs.existsSync(path.join(wt2, 'packages', 'app', 'node_modules', 'keep.js')), true);
    assert.equal((await execGate(['finish', '--log-dir', repo2.logDir], { cwd: repo2.root })).exitCode, 0);
  });

  it('ignores __pycache__ in --freeze and catches edit, delete, mode-flip, symlink-swap, and shadowing file', (t) => {
    const repo = createRepo();
    writeFile(path.join(repo.root, 'tests', '__pycache__', 'mod.pyc'), 'pyc');
    const manifest = buildFreezeManifest(repo.root, ['tests']);
    assert.deepEqual(Object.keys(manifest.entries), ['tests/app.test.mjs']);
    if (process.platform === 'win32') {
      assert.equal(manifest.entries['tests/app.test.mjs'].executable, null);
    } else {
      assert.equal(manifest.entries['tests/app.test.mjs'].executable, false);
    }
    assert.equal(verifyFreezeManifest(repo.root, manifest).ok, true);

    // Shadowing non-ignored file
    writeFile(path.join(repo.root, 'tests', 'shadow.test.mjs'), 'export const s = 1;\n');
    let check = verifyFreezeManifest(repo.root, manifest);
    assert.equal(check.ok, false);
    assert.deepEqual(check.added, ['tests/shadow.test.mjs']);
    fs.unlinkSync(path.join(repo.root, 'tests', 'shadow.test.mjs'));

    // Edit
    const orig = fs.readFileSync(path.join(repo.root, 'tests', 'app.test.mjs'), 'utf8');
    writeFile(path.join(repo.root, 'tests', 'app.test.mjs'), `${orig}// edited\n`);
    check = verifyFreezeManifest(repo.root, manifest);
    assert.equal(check.ok, false);
    assert.deepEqual(check.modified, ['tests/app.test.mjs']);
    writeFile(path.join(repo.root, 'tests', 'app.test.mjs'), orig);

    // Mode flip (POSIX only)
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(repo.root, 'tests', 'app.test.mjs'), 0o755);
      check = verifyFreezeManifest(repo.root, manifest);
      assert.equal(check.ok, false);
      assert.deepEqual(check.typeOrModeChanged, ['tests/app.test.mjs']);
      fs.chmodSync(path.join(repo.root, 'tests', 'app.test.mjs'), 0o644);
    }

    // Delete
    fs.unlinkSync(path.join(repo.root, 'tests', 'app.test.mjs'));
    check = verifyFreezeManifest(repo.root, manifest);
    assert.equal(check.ok, false);
    assert.deepEqual(check.deleted, ['tests/app.test.mjs']);

    // Symlink swap
    const targetFile = path.join(makeTempDir('hc-sym-'), 'fake.mjs');
    writeFile(targetFile, orig);
    if (trySymlink(targetFile, path.join(repo.root, 'tests', 'app.test.mjs'), 'file', t)) {
      check = verifyFreezeManifest(repo.root, manifest);
      assert.equal(check.ok, false);
      assert.ok(check.typeOrModeChanged.includes('tests/app.test.mjs'));
    }
  });

  it('rejects begin-loop on invalid status, dirty worktree, or drifted HEAD (REVERT_FAILED)', async () => {
    const repo = createRepo();
    const init = await execGate(
      ['init', '--direction', 'min', '--slug', 'begin-checks', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'node tests/app.test.mjs', '--runs', '1', '--warmup', '0', '--log-dir', repo.logDir],
      { cwd: repo.root },
    );
    assert.equal(init.exitCode, 0);
    const wt = init.json.worktreePath;

    // Dirty worktree blocks begin-loop
    writeFile(path.join(wt, 'dirty.txt'), 'd');
    const rDirty = await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(rDirty.exitCode, 4);
    fs.unlinkSync(path.join(wt, 'dirty.txt'));

    // Valid begin-loop -> double begin-loop rejected (invalid status LOOP_ACTIVE)
    assert.equal((await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
    const rDup = await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(rDup.exitCode, 4);
    assert.equal(rDup.json.error.code, 'INVALID_STATE');

    // Extra commit causes REVERT_FAILED halt on eval-loop entry
    writeFile(path.join(wt, 'extra.txt'), 'e');
    git(wt, ['add', '-A']);
    git(wt, ['commit', '-m', 'sneaky commit']);
    const rDrift = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'drift'], { cwd: repo.root });
    assert.equal(rDrift.exitCode, 4);
    assert.equal(rDrift.json.haltCode, 'REVERT_FAILED');

    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });
});

describe('integration: 7-stage eval-loop, guards, commits, timeouts, and teardown', () => {
  it('blocks deleted test, assertion drop, PR_BODY bypass, and NO_OP via ephemeral commit-tree', async () => {
    const repo = createRepo({
      files: {
        'tests/extra.test.mjs': "import assert from 'node:assert/strict';\nassert.equal(1, 1);\nassert.equal(2, 2);\n",
      },
    });
    const init = await execGate(
      ['init', '--direction', 'min', '--slug', 'ctr-checks', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0', '--patience', '5', '--log-dir', repo.logDir],
      { cwd: repo.root },
    );
    assert.equal(init.exitCode, 0);
    const wt = init.json.worktreePath;

    // NO_OP
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    const rNoop = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'noop'], { cwd: repo.root });
    assert.equal(rNoop.exitCode, 1);
    assert.equal(rNoop.json.verdict, 'NOISE');
    assert.equal(rNoop.json.reasonCode, 'NO_OP');

    // Deleted test file with ambient PR_BODY bypass attempt
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    fs.unlinkSync(path.join(wt, 'tests', 'extra.test.mjs'));
    const rDel = await execGate(
      ['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'Test-Removal: try bypass'],
      { cwd: repo.root, env: { ...process.env, PR_BODY: 'Test-Removal: bypass from env' } },
    );
    assert.equal(rDel.exitCode, 1);
    assert.equal(rDel.json.verdict, 'REJECTED_TAMPER');
    assert.equal(rDel.json.reasonCode, 'TEST_REMOVAL');

    // Assertion drop
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'tests', 'extra.test.mjs'), "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n");
    const rDrop = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'drop assertion'], { cwd: repo.root });
    assert.equal(rDrop.exitCode, 1);
    assert.equal(rDrop.json.verdict, 'REJECTED_TAMPER');
    assert.equal(rDrop.json.reasonCode, 'TEST_REMOVAL');

    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('halts on security-guard exit 1, 2, and 4 (deleting parent snapshot dir), and supports --declared', async () => {
    // Exit 1: undeclared .github/workflows/ edit
    const r1 = createRepo();
    const init1 = await execGate(
      ['init', '--direction', 'min', '--slug', 'sg-exit1', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0', '--log-dir', r1.logDir],
      { cwd: r1.root },
    );
    await execGate(['begin-loop', '--log-dir', r1.logDir], { cwd: r1.root });
    writeFile(path.join(init1.json.worktreePath, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
    const ev1 = await execGate(['eval-loop', '--log-dir', r1.logDir, '--hypothesis', 'touch workflow'], { cwd: r1.root });
    assert.equal(ev1.exitCode, 4);
    assert.equal(ev1.json.haltCode, 'SECURITY_GUARD');
    assert.equal(ev1.json.guardExitCode, 1);
    assert.equal((await execGate(['finish', '--log-dir', r1.logDir], { cwd: r1.root })).exitCode, 0);

    // Exit 2: git config integrity drift
    const r2 = createRepo();
    const init2 = await execGate(
      ['init', '--direction', 'min', '--slug', 'sg-exit2', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0', '--log-dir', r2.logDir],
      { cwd: r2.root },
    );
    await execGate(['begin-loop', '--log-dir', r2.logDir], { cwd: r2.root });
    git(init2.json.worktreePath, ['config', 'core.hooksPath', 'evil-hooks']);
    const ev2 = await execGate(['eval-loop', '--log-dir', r2.logDir, '--hypothesis', 'drift hooks'], { cwd: r2.root });
    assert.equal(ev2.exitCode, 4);
    assert.equal(ev2.json.haltCode, 'SECURITY_GUARD');
    assert.equal(ev2.json.guardExitCode, 2);
    assert.equal((await execGate(['finish', '--log-dir', r2.logDir], { cwd: r2.root })).exitCode, 0);

    // Exit 4: corrupted snapshot.json -> parent kinasr-security-guard-* dir deleted in finally
    const r4 = createRepo();
    await execGate(
      ['init', '--direction', 'min', '--slug', 'sg-exit4', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0', '--log-dir', r4.logDir],
      { cwd: r4.root },
    );
    await execGate(['begin-loop', '--log-dir', r4.logDir], { cwd: r4.root });
    const state4 = JSON.parse(fs.readFileSync(path.join(r4.logDir, 'state.json'), 'utf8'));
    const snapParent4 = path.dirname(state4.activeLoop.snapshotPath);
    writeFile(state4.activeLoop.snapshotPath, '{not valid json');
    const ev4 = await execGate(['eval-loop', '--log-dir', r4.logDir, '--hypothesis', 'corrupt snap'], { cwd: r4.root });
    assert.equal(ev4.exitCode, 4);
    assert.equal(ev4.json.haltCode, 'SECURITY_GUARD');
    assert.equal(ev4.json.guardExitCode, 4);
    assert.equal(fs.existsSync(snapParent4), false, 'snapshot parent dir must be deleted on exit 4');
    assert.equal((await execGate(['finish', '--log-dir', r4.logDir], { cwd: r4.root })).exitCode, 0);

    // --declared allows .github/workflows/ci.yml and receipt notes --auto-merge disqualification
    const rd = createRepo();
    const initD = await execGate(
      [
        'init', '--direction', 'min', '--slug', 'sg-declared',
        '--declared', '.github/workflows/ci.yml',
        '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true',
        '--runs', '1', '--warmup', '0', '--log-dir', rd.logDir,
      ],
      { cwd: rd.root },
    );
    await execGate(['begin-loop', '--log-dir', rd.logDir], { cwd: rd.root });
    writeFile(path.join(initD.json.worktreePath, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
    writeFile(path.join(initD.json.worktreePath, 'src', 'app.mjs'), 'export const value = 50;\n');
    const evD = await execGate(['eval-loop', '--log-dir', rd.logDir, '--hypothesis', 'win with declared'], { cwd: rd.root });
    assert.equal(evD.exitCode, 0, evD.stdout);
    const finD = await execGate(['finish', '--log-dir', rd.logDir], { cwd: rd.root });
    assert.equal(finD.exitCode, 0);
    assert.deepEqual(finD.json.declaredPaths, ['.github/workflows/ci.yml']);
    assert.match(finD.json.nextStep, /--auto-merge/);
    assert.match(finD.json.nextStep, /git checkout hill-climb\/sg-declared/);
  });

  it('handles GUARDRAIL_FAILED, PARITY_FAILED, multiple METRIC= warning, malformed later line, and implausible jump', async () => {
    const repo = createRepo({
      files: {
        'bench.mjs':
          "import { value } from './src/app.mjs';\nconsole.log('METRIC=999');\nconsole.log(`METRIC=${value}`);\n",
      },
    });
    const init = await execGate(
      [
        'init', '--direction', 'min', '--slug', 'stages-456',
        '--bench-cmd', 'node bench.mjs',
        '--guardrail-cmd', 'node -e "const fs=require(\'fs\');process.exit(fs.readFileSync(\'src/app.mjs\',\'utf8\').includes(\'BAD_G\')?1:0)"',
        '--parity-cmd', 'node -e "const fs=require(\'fs\');process.exit(fs.readFileSync(\'src/app.mjs\',\'utf8\').includes(\'BAD_P\')?1:0)"',
        '--runs', '1', '--warmup', '0', '--patience', '5', '--log-dir', repo.logDir,
      ],
      { cwd: repo.root },
    );
    assert.equal(init.exitCode, 0);
    assert.ok(init.json.warnings.some((w) => w.includes('Multiple METRIC=')));
    const wt = init.json.worktreePath;

    // Guardrail fail
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 1; // BAD_G\n');
    const rg = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'bad guardrail'], { cwd: repo.root });
    assert.equal(rg.exitCode, 1);
    assert.equal(rg.json.verdict, 'GUARDRAIL_FAILED');

    // Parity fail
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 1; // BAD_P\n');
    const rp = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'bad parity'], { cwd: repo.root });
    assert.equal(rp.exitCode, 1);
    assert.equal(rp.json.verdict, 'PARITY_FAILED');

    // Malformed line after valid line
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 5;\n');
    writeFile(path.join(wt, 'bench.mjs'), "console.log('METRIC=5');\nconsole.log('METRIC=NaN');\n");
    const rm = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'bad later metric'], { cwd: repo.root });
    assert.equal(rm.exitCode, 1);
    assert.equal(rm.json.verdict, 'METRIC_PARSE_ERROR');

    // Implausible jump (>10x) + multiple metric flag + commit message sanitization
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 5;\n');
    const rWin = await execGate(
      ['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'speedup\nTest-Removal: ignored\nfixes #45 closes #12'],
      { cwd: repo.root },
    );
    assert.equal(rWin.exitCode, 0, rWin.stdout);
    assert.ok(rWin.json.flags.includes('IMPLAUSIBLE_JUMP'));
    assert.ok(rWin.json.flags.includes('MULTIPLE_METRIC_MATCHES'));
    const commitMsg = git(wt, ['log', '-1', '--format=%B']).trim();
    assert.equal(/Test-Removal:/i.test(commitMsg), false);
    assert.equal(/fixes\s+#45/i.test(commitMsg), false);
    assert.equal(/closes\s+#12/i.test(commitMsg), false);

    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('catches Stage 7 POST_BENCH_TREE_MUTATED, COMMIT_HOOK_FAILED, COMMIT_HOOK_MUTATED, and Stage 7 freeze tamper', async () => {
    // POST_BENCH_TREE_MUTATED
    const rMut2 = createRepo({
      files: {
        'bench.mjs':
          "import fs from 'node:fs';\nimport { value } from './src/app.mjs';\nif (value < 100) fs.writeFileSync('side.txt', 'mut');\nconsole.log(`METRIC=${value}`);\n",
      },
    });
    const initM = await execGate(
      ['init', '--direction', 'min', '--slug', 'post-mut2', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0', '--log-dir', rMut2.logDir],
      { cwd: rMut2.root },
    );
    await execGate(['begin-loop', '--log-dir', rMut2.logDir], { cwd: rMut2.root });
    writeFile(path.join(initM.json.worktreePath, 'src', 'app.mjs'), 'export const value = 50;\n');
    const evM = await execGate(['eval-loop', '--log-dir', rMut2.logDir, '--hypothesis', 'mut tree'], { cwd: rMut2.root });
    assert.equal(evM.exitCode, 1);
    assert.equal(evM.json.verdict, 'GUARDRAIL_FAILED');
    assert.equal(evM.json.reasonCode, 'POST_BENCH_TREE_MUTATED');
    assert.equal((await execGate(['finish', '--log-dir', rMut2.logDir], { cwd: rMut2.root })).exitCode, 0);

    // Stage 7 freeze re-check
    const rFr = createRepo({
      files: {
        'bench.mjs':
          "import fs from 'node:fs';\nimport { value } from './src/app.mjs';\nif (value < 100) fs.writeFileSync('tests/app.test.mjs', '// changed during bench\\n');\nconsole.log(`METRIC=${value}`);\n",
      },
    });
    const initF = await execGate(
      ['init', '--direction', 'min', '--slug', 'fr-s7', '--freeze', 'tests', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0', '--log-dir', rFr.logDir],
      { cwd: rFr.root },
    );
    await execGate(['begin-loop', '--log-dir', rFr.logDir], { cwd: rFr.root });
    writeFile(path.join(initF.json.worktreePath, 'src', 'app.mjs'), 'export const value = 50;\n');
    const evF = await execGate(['eval-loop', '--log-dir', rFr.logDir, '--hypothesis', 'freeze during bench'], { cwd: rFr.root });
    assert.equal(evF.exitCode, 1);
    assert.equal(evF.json.verdict, 'REJECTED_TAMPER');
    assert.equal(evF.json.reasonCode, 'FREEZE_VIOLATION');
    assert.equal((await execGate(['finish', '--log-dir', rFr.logDir], { cwd: rFr.root })).exitCode, 0);

    // COMMIT_HOOK_FAILED
    const rHf = createRepo();
    const hookFailDir = makeTempDir('hc-hook-fail-');
    writeFile(path.join(hookFailDir, 'pre-commit'), '#!/usr/bin/env sh\necho "hook denied" >&2\nexit 1\n', 0o755);
    if (process.platform !== 'win32') {
      git(rHf.root, ['config', 'core.hooksPath', hookFailDir]);
      const initHf = await execGate(
        ['init', '--direction', 'min', '--slug', 'hook-fail', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0', '--log-dir', rHf.logDir],
        { cwd: rHf.root },
      );
      await execGate(['begin-loop', '--log-dir', rHf.logDir], { cwd: rHf.root });
      writeFile(path.join(initHf.json.worktreePath, 'src', 'app.mjs'), 'export const value = 50;\n');
      const evHf = await execGate(['eval-loop', '--log-dir', rHf.logDir, '--hypothesis', 'hook fail'], { cwd: rHf.root });
      assert.equal(evHf.exitCode, 1);
      assert.equal(evHf.json.reasonCode, 'COMMIT_HOOK_FAILED');
      assert.equal((await execGate(['finish', '--log-dir', rHf.logDir], { cwd: rHf.root })).exitCode, 0);

      // COMMIT_HOOK_MUTATED
      const rHm = createRepo();
      const hookMutDir = makeTempDir('hc-hook-mut-');
      writeFile(
        path.join(hookMutDir, 'pre-commit'),
        '#!/usr/bin/env sh\necho "mutated" > hook_extra.txt\ngit add hook_extra.txt\nexit 0\n',
        0o755,
      );
      git(rHm.root, ['config', 'core.hooksPath', hookMutDir]);
      const initHm = await execGate(
        ['init', '--direction', 'min', '--slug', 'hook-mut', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0', '--log-dir', rHm.logDir],
        { cwd: rHm.root },
      );
      const baseShaHm = initHm.json.baseSha;
      await execGate(['begin-loop', '--log-dir', rHm.logDir], { cwd: rHm.root });
      writeFile(path.join(initHm.json.worktreePath, 'src', 'app.mjs'), 'export const value = 50;\n');
      const evHm = await execGate(['eval-loop', '--log-dir', rHm.logDir, '--hypothesis', 'hook mut'], { cwd: rHm.root });
      assert.equal(evHm.exitCode, 1);
      assert.equal(evHm.json.reasonCode, 'COMMIT_HOOK_MUTATED');
      assert.equal(git(initHm.json.worktreePath, ['rev-parse', 'HEAD']).trim(), baseShaHm);
      assert.equal(fs.existsSync(path.join(initHm.json.worktreePath, 'hook_extra.txt')), false);
      assert.equal((await execGate(['finish', '--log-dir', rHm.logDir], { cwd: rHm.root })).exitCode, 0);
    }
  });

  it('kills entire child process tree on --cmd-timeout-ms', async () => {
    const markerFile = path.join(makeTempDir('hc-marker-'), 'survived.txt');
    const repo = createRepo({
      files: {
        'guardrail.mjs': [
          "import { spawn } from 'node:child_process';",
          "import fs from 'node:fs';",
          "if (fs.readFileSync('src/app.mjs', 'utf8').includes('SLOW')) {",
          `  const child = spawn(process.execPath, ['-e', "setTimeout(()=>require('fs').writeFileSync(process.env.HC_MARKER_FILE,'alive'),1500)"], { stdio: 'ignore' });`,
          '  child.on("error", () => {});',
          '  setTimeout(() => process.exit(0), 5000);',
          '}',
          '',
        ].join('\n'),
      },
    });
    const envWithMarker = { ...process.env, HC_MARKER_FILE: markerFile };
    const init = await execGate(
      [
        'init', '--direction', 'min', '--slug', 'timeout-kill',
        '--bench-cmd', 'node bench.mjs',
        '--guardrail-cmd', 'node guardrail.mjs',
        '--cmd-timeout-ms', '1000',
        '--runs', '1', '--warmup', '0', '--log-dir', repo.logDir,
      ],
      { cwd: repo.root, env: envWithMarker },
    );
    assert.equal(init.exitCode, 0, init.stdout);
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root, env: envWithMarker });
    writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 50; // SLOW\n');
    const ev = await execGate(
      ['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'hang'],
      { cwd: repo.root, env: envWithMarker },
    );
    assert.equal(ev.exitCode, 1);
    assert.equal(ev.json.verdict, 'GUARDRAIL_FAILED');
    assert.equal(ev.json.reasonCode, 'GUARDRAIL_TIMEOUT');

    // Give grandchild time to fire if it somehow survived tree kill.
    await new Promise((r) => setTimeout(r, 1700));
    assert.equal(fs.existsSync(markerFile), false, 'grandchild process should have been killed');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root, env: envWithMarker })).exitCode, 0);
  });

  it('prints --setup-cmd hint on Loop 0 failure and stops immediately on Loop 0 TARGET_MET', async () => {
    const rFail = createRepo();
    const initFail = await execGate(
      ['init', '--direction', 'min', '--slug', 'l0-fail', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'node -e "process.exit(1)"', '--runs', '1', '--warmup', '0', '--log-dir', rFail.logDir],
      { cwd: rFail.root },
    );
    assert.equal(initFail.exitCode, 4);
    assert.equal(initFail.json.haltCode, 'LOOP0_FAILED');
    assert.match(initFail.json.error.message, /--setup-cmd/);
    assert.equal((await execGate(['finish', '--log-dir', rFail.logDir], { cwd: rFail.root })).exitCode, 0);

    const rMet = createRepo();
    const initMet = await execGate(
      ['init', '--direction', 'min', '--slug', 'l0-met', '--target', '100', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0', '--log-dir', rMet.logDir],
      { cwd: rMet.root },
    );
    assert.equal(initMet.exitCode, 0);
    assert.equal(initMet.json.status, 'STOPPED');
    assert.equal(initMet.json.stopReason, 'TARGET_MET');
    const fin = await execGate(['finish', '--log-dir', rMet.logDir], { cwd: rMet.root });
    assert.equal(fin.exitCode, 0);
    assert.equal(fin.json.acceptedLoops, 0);
    assert.equal(fin.json.branchDeleted, true);
  });

  it('handles PATIENCE_EXHAUSTED, MAX_LOOPS, recentAttempts cap, read-only status, and idempotent finish', async () => {
    const repo = createRepo();
    const init = await execGate(
      ['init', '--direction', 'min', '--slug', 'patience-run', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0', '--patience', '2', '--max-loops', '5', '--log-dir', repo.logDir],
      { cwd: repo.root },
    );
    assert.equal(init.exitCode, 0);
    const wt = init.json.worktreePath;

    // status is read-only and omits history
    const st = await execGate(['status', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(st.exitCode, 0);
    assert.equal(st.json.status, 'READY');
    assert.equal(Object.hasOwn(st.json, 'history'), false);
    assert.equal(fs.existsSync(path.join(repo.logDir, '.lock')), false);

    // Loop 1 reject
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 110;\n');
    const ev1 = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'attempt one'], { cwd: repo.root });
    assert.equal(ev1.exitCode, 1);
    assert.equal(ev1.json.status, 'READY');

    // Loop 2 checks recentAttempts, then exhausts patience
    const b2 = await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(b2.json.recentAttempts.length, 1);
    assert.equal(b2.json.recentAttempts[0].hypothesis, 'attempt one');
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 120;\n');
    const ev2 = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'attempt two'], { cwd: repo.root });
    assert.equal(ev2.exitCode, 1);
    assert.equal(ev2.json.status, 'STOPPED');
    assert.equal(ev2.json.stopReason, 'PATIENCE_EXHAUSTED');

    // finish twice (idempotent, 0 wins deletes branch)
    const fin1 = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(fin1.exitCode, 0);
    assert.equal(fin1.json.branchDeleted, true);
    assert.equal(/git checkout/.test(fin1.json.nextStep), false);
    const fin2 = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(fin2.exitCode, 0);
    assert.equal(fin2.json.branchDeleted, false);

    // MAX_LOOPS on rejection path when maxLoops < patience
    const rMax = createRepo();
    const initMax = await execGate(
      ['init', '--direction', 'min', '--slug', 'max-loops', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0', '--patience', '5', '--max-loops', '1', '--log-dir', rMax.logDir],
      { cwd: rMax.root },
    );
    await execGate(['begin-loop', '--log-dir', rMax.logDir], { cwd: rMax.root });
    writeFile(path.join(initMax.json.worktreePath, 'src', 'app.mjs'), 'export const value = 120;\n');
    const evMax = await execGate(['eval-loop', '--log-dir', rMax.logDir, '--hypothesis', 'only loop'], { cwd: rMax.root });
    assert.equal(evMax.exitCode, 1);
    assert.equal(evMax.json.status, 'STOPPED');
    assert.equal(evMax.json.stopReason, 'MAX_LOOPS');
    assert.equal((await execGate(['finish', '--log-dir', rMax.logDir], { cwd: rMax.root })).exitCode, 0);
  });

  it('redacts prefix secrets and multi-line PEM blocks safely, enforces 0700/0600, and rejects symlinked state/log', async (t) => {
    const repo = createRepo();
    const tok1 = fakePrefixToken('ghp_');
    const tok2 = fakePrefixToken('ghp_');
    const pem = fakePemBlock();
    const init = await execGate(
      ['init', '--direction', 'min', '--slug', 'redact-run', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'node -e "const fs=require(\'fs\');if(fs.readFileSync(\'src/app.mjs\',\'utf8\').includes(\'FAIL\')){console.error(process.env.TEST_SECRET);process.exit(1);}"', '--runs', '1', '--warmup', '0', '--log-dir', repo.logDir],
      { cwd: repo.root },
    );
    assert.equal(init.exitCode, 0);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(repo.logDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(repo.logDir, 'state.json')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(repo.logDir, 'experiment-log.md')).mode & 0o777, 0o600);
    }

    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 1; // FAIL\n');
    const secretPayload = `first=${tok1} second=${tok2}\n${pem}\n`;
    const ev = await execGate(
      ['eval-loop', '--log-dir', repo.logDir, '--hypothesis', `leak ${tok1}`],
      { cwd: repo.root, env: { ...process.env, TEST_SECRET: secretPayload } },
    );
    assert.equal(ev.exitCode, 1);
    const logContent = fs.readFileSync(path.join(repo.logDir, 'experiment-log.md'), 'utf8');
    assert.equal(logContent.includes(tok1), false);
    assert.equal(logContent.includes(tok2), false);
    assert.equal(logContent.includes('secretline1'), false);
    assert.equal(logContent.includes('secretline2'), false);
    assert.equal(logContent.includes('ghp_****'), true);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);

    // Symlinked state.json / experiment-log.md rejection
    const symDir = makeTempDir('hc-sym-state-');
    const targetFile = path.join(makeTempDir('hc-sym-tgt-'), 'real.json');
    writeFile(targetFile, '{"schemaVersion":1}\n');
    if (trySymlink(targetFile, path.join(symDir, 'state.json'), 'file', t)) {
      const rSym = await execGate(['status', '--log-dir', symDir], { cwd: repo.root });
      assert.equal(rSym.exitCode, 4);
      assert.equal(rSym.json.error.code, 'STATE_SYMLINK');
    }
    const symLogDir = makeTempDir('hc-sym-log-');
    if (trySymlink(targetFile, path.join(symLogDir, 'experiment-log.md'), 'file', t)) {
      const rSymLog = await execGate(
        ['init', '--direction', 'min', '--slug', 'sym-log', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', symLogDir],
        { cwd: repo.root },
      );
      assert.equal(rSymLog.exitCode, 4);
      assert.equal(rSymLog.json.error.code, 'LOG_SYMLINK');
    }
  });

  it('reports CLEANUP_INCOMPLETE and preserves branch when worktreePath is symlinked, then finishes cleanly', async (t) => {
    const repo = createRepo();
    const init = await execGate(
      ['init', '--direction', 'min', '--slug', 'cleanup-inc', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0', '--log-dir', repo.logDir],
      { cwd: repo.root },
    );
    assert.equal(init.exitCode, 0);
    const realWt = init.json.worktreePath;
    // Remove real worktree safely, replace its path with a symlink to verify refusal + CLEANUP_INCOMPLETE.
    const decoyDir = makeTempDir('hc-decoy-');
    writeFile(path.join(decoyDir, 'sentinel.txt'), 'keep');
    git(repo.root, ['worktree', 'remove', '--force', realWt]);
    if (!trySymlink(decoyDir, realWt, 'dir', t)) return;

    const finBad = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(finBad.exitCode, 4);
    assert.equal(finBad.json.status, 'CLEANUP_INCOMPLETE');
    assert.equal(finBad.json.branchDeleted, false);
    assert.ok(finBad.json.manualCommands.length >= 2);
    assert.equal(fs.existsSync(path.join(decoyDir, 'sentinel.txt')), true);

    // Confirm branch still exists
    assert.equal(git(repo.root, ['show-ref', '--verify', 'refs/heads/hill-climb/cleanup-inc']).trim().length > 0, true);

    // Remove symlink and re-run idempotent finish
    fs.unlinkSync(realWt);
    const finOk = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(finOk.exitCode, 0);
    assert.equal(finOk.json.branchDeleted, true);
  });
});

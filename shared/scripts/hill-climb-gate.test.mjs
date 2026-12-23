import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
  computeIgnoredPathsFingerprint,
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

const realpathNative = (p) =>
  typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p);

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

function spawnGateAsync(args, { cwd, env = process.env } = {}) {
  const child = spawn(process.execPath, [GATE_PATH, ...args], {
    cwd,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (exitCode, signal) => {
      resolve({ exitCode, signal, stdout, stderr });
    });
  });
  return { child, done };
}

async function waitForFile(filePath, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for marker file "${filePath}"`);
}

async function initFastRun(repo, slug, extraFlags = [], opts = {}) {
  const hasFlag = (name) => extraFlags.includes(name);
  const args = [
    'init',
    '--direction',
    'min',
    '--slug',
    slug,
    ...(hasFlag('--bench-cmd') ? [] : ['--bench-cmd', 'node bench.mjs']),
    ...(hasFlag('--guardrail-cmd') ? [] : ['--guardrail-cmd', 'true']),
    ...(hasFlag('--runs') ? [] : ['--runs', '1']),
    ...(hasFlag('--warmup') ? [] : ['--warmup', '0']),
    ...extraFlags,
    '--log-dir',
    repo.logDir,
  ];
  return execGate(args, { cwd: repo.root, ...opts });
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

function fakeDanglingPemTail() {
  const end = ['-----', 'END RSA PRIVATE ', 'KEY-----'].join('');
  return `truncatedKeyBodySecret1\ntruncatedKeyBodySecret2\n${end}\nafter-pem`;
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

  assert.deepEqual(
    leftoverWorktrees,
    [],
    `Leftover linked worktrees detected: ${JSON.stringify(leftoverWorktrees)}`,
  );
});

describe('unit: parseMetricFromLine', () => {
  it('parses integers, decimals, scientific notation, signs, and normalizes -0', () => {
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
  });

  it('strips ANSI escapes and carriage returns before parsing', () => {
    assert.deepEqual(parseMetricFromLine('\x1b[32mMETRIC=99.1\x1b[0m\r'), {
      matched: true,
      valid: true,
      value: 99.1,
    });
  });

  it('ignores lines that do not start with METRIC=', () => {
    assert.deepEqual(parseMetricFromLine('INFO METRIC=12'), { matched: false });
    assert.deepEqual(parseMetricFromLine('plain line'), { matched: false });
  });

  it('rejects malformed and non-finite METRIC= lines including 1e309', () => {
    for (const bad of [
      'METRIC=1e309',
      'METRIC=NaN',
      'METRIC=Infinity',
      'METRIC=-Infinity',
      'METRIC=0x10',
      'METRIC=12ms',
      'METRIC=',
      'METRIC= 5',
      'METRIC=5 6',
    ]) {
      const res = parseMetricFromLine(bad);
      assert.equal(res.matched, true, `expected matched for ${bad}`);
      assert.equal(res.valid, false, `expected invalid for ${bad}`);
      assert.equal(res.raw, bad);
    }
  });
});

describe('unit: computeDistributionStats', () => {
  it('throws EMPTY_SAMPLES on an empty array', () => {
    assert.throws(() => computeDistributionStats([]), (err) => err.code === 'EMPTY_SAMPLES');
  });

  it('reports single-run-zero sigma for a single sample', () => {
    assert.deepEqual(computeDistributionStats([42]), {
      min: 42,
      max: 42,
      median: 42,
      mad: 0,
      sigma: 0,
      sigmaMethod: 'single-run-zero',
    });
  });

  it('reports zero-spread sigma when MAD is 0', () => {
    assert.deepEqual(computeDistributionStats([100, 100, 100, 100, 500]), {
      min: 100,
      max: 500,
      median: 100,
      mad: 0,
      sigma: 0,
      sigmaMethod: 'zero-spread',
    });
  });

  it('computes median, MAD, and scaled sigma for odd sample counts', () => {
    const odd = computeDistributionStats([10, 14, 12, 16, 18]);
    assert.equal(odd.min, 10);
    assert.equal(odd.max, 18);
    assert.equal(odd.median, 14);
    assert.equal(odd.mad, 2);
    assert.equal(odd.sigma, 1.4826 * 2);
    assert.equal(odd.sigmaMethod, 'mad');
  });

  it('computes median, MAD, and scaled sigma for even sample counts', () => {
    const even = computeDistributionStats([1, 2, 4, 5]);
    assert.equal(even.median, 3);
    assert.equal(even.mad, 1.5);
    assert.equal(even.sigma, 1.4826 * 1.5);
    assert.equal(even.sigmaMethod, 'mad');
  });
});

describe('unit: classifyCandidate', () => {
  it('applies strict zero-threshold comparisons for ACCEPTED, NOISE, and REGRESSION', () => {
    assert.deepEqual(
      classifyCandidate({
        direction: 'min',
        bestMedian: 100,
        bestSigma: 0,
        candMedian: 99,
        candSigma: 0,
        k: 2,
        minDelta: 0,
        target: 99,
      }),
      { verdict: 'ACCEPTED', targetMet: true, sigma: 0, effectiveThreshold: 0, improvement: 1 },
    );
    assert.equal(
      classifyCandidate({
        direction: 'min',
        bestMedian: 100,
        bestSigma: 0,
        candMedian: 100,
        candSigma: 0,
        k: 2,
        minDelta: 0,
        target: null,
      }).verdict,
      'NOISE',
    );
    assert.equal(
      classifyCandidate({
        direction: 'min',
        bestMedian: 100,
        bestSigma: 0,
        candMedian: 101,
        candSigma: 0,
        k: 2,
        minDelta: 0,
        target: null,
      }).verdict,
      'REGRESSION',
    );
  });

  it('classifies min direction candidates against k * max(bestSigma, candSigma)', () => {
    assert.equal(
      classifyCandidate({
        direction: 'min',
        bestMedian: 100,
        bestSigma: 5,
        candMedian: 91,
        candSigma: 2,
        k: 2,
        minDelta: 0,
        target: null,
      }).verdict,
      'NOISE',
    );
    assert.equal(
      classifyCandidate({
        direction: 'min',
        bestMedian: 100,
        bestSigma: 5,
        candMedian: 90,
        candSigma: 2,
        k: 2,
        minDelta: 0,
        target: null,
      }).verdict,
      'ACCEPTED',
    );
    assert.equal(
      classifyCandidate({
        direction: 'min',
        bestMedian: 100,
        bestSigma: 5,
        candMedian: 110,
        candSigma: 2,
        k: 2,
        minDelta: 0,
        target: null,
      }).verdict,
      'REGRESSION',
    );
  });

  it('classifies max direction candidates using minDelta floor and targetMet', () => {
    const maxWin = classifyCandidate({
      direction: 'max',
      bestMedian: 50,
      bestSigma: 2,
      candMedian: 60,
      candSigma: 3,
      k: 2,
      minDelta: 5,
      target: 58,
    });
    assert.equal(maxWin.verdict, 'ACCEPTED');
    assert.equal(maxWin.targetMet, true);
    assert.equal(maxWin.effectiveThreshold, 6);
    assert.equal(maxWin.improvement, 10);
  });
});

describe('unit: normalizeSlug', () => {
  it('derives slug from bench script basename and falls back to run-<timestamp>', () => {
    assert.equal(normalizeSlug(undefined, 'node scripts/My_Bench.mjs --runs 5'), 'my-bench');
    assert.equal(normalizeSlug(undefined, '   ').startsWith('run-'), true);
  });

  it('collapses punctuation and caps slug length at 48 characters', () => {
    assert.equal(normalizeSlug('A'.repeat(80), 'node b.mjs').length, 48);
    assert.equal(normalizeSlug('foo--bar..baz!', 'node b.mjs'), 'foo-bar-baz');
  });

  it('rejects empty and punctuation-only explicit slugs', () => {
    assert.throws(() => normalizeSlug('', 'node b.mjs'), (err) => err.code === 'INVALID_SLUG');
    assert.throws(() => normalizeSlug('!!!', 'node b.mjs'), (err) => err.code === 'INVALID_SLUG');
  });

  it('rejects explicit Windows reserved device names', () => {
    for (const bad of [
      'CON',
      'prn',
      'AUX',
      'nul',
      'COM1',
      'COM9',
      'LPT1',
      'LPT9',
      'COM1.txt',
      'lpt5.log',
      'NUL.json',
    ]) {
      assert.throws(
        () => normalizeSlug(bad, 'node b.mjs'),
        (err) => err.code === 'INVALID_SLUG',
        `expected rejection for ${bad}`,
      );
    }
  });

  it('falls back to run-<timestamp> when a derived slug matches a Windows reserved name', () => {
    assert.match(normalizeSlug(undefined, 'node scripts/CON.mjs'), /^run-\d{8}-\d{6}$/);
    assert.match(normalizeSlug(undefined, 'node nul.js'), /^run-\d{8}-\d{6}$/);
    assert.match(normalizeSlug(undefined, 'node com1.mjs'), /^run-\d{8}-\d{6}$/);
  });
});

describe('unit: computeIgnoredPathsFingerprint', () => {
  it('returns null for empty or non-array paths and is deterministic for unchanged stat metadata', () => {
    const repo = createRepo();
    assert.equal(computeIgnoredPathsFingerprint(repo.root, []), null);
    assert.equal(computeIgnoredPathsFingerprint(repo.root, null), null);

    writeFile(path.join(repo.root, 'node_modules', 'pkg', 'index.js'), 'export const a = 1;\n');
    const fp1 = computeIgnoredPathsFingerprint(repo.root, ['node_modules/']);
    const fp2 = computeIgnoredPathsFingerprint(repo.root, ['node_modules']);
    assert.equal(typeof fp1, 'string');
    assert.equal(fp1, fp2);
  });

  it('tracks stat metadata (size, mtimeMs, mode), directory structure, missing entries, and symlink targets without reading file contents', (t) => {
    const repo = createRepo();
    const pkgDir = path.join(repo.root, 'node_modules', 'pkg');
    const entry = path.join(pkgDir, 'index.js');
    writeFile(entry, 'abcd');
    const baseTime = new Date(1700000000000);
    fs.utimesSync(entry, baseTime, baseTime);

    const fpBase = computeIgnoredPathsFingerprint(repo.root, ['node_modules']);

    // Same content, different mtimeMs -> different fingerprint.
    const laterTime = new Date(1700000010000);
    fs.utimesSync(entry, laterTime, laterTime);
    const fpMtime = computeIgnoredPathsFingerprint(repo.root, ['node_modules']);
    assert.notEqual(fpMtime, fpBase);

    // Different size -> different fingerprint.
    writeFile(entry, 'abcdefgh');
    const fpSize = computeIgnoredPathsFingerprint(repo.root, ['node_modules']);
    assert.notEqual(fpSize, fpMtime);

    // Directory structure change -> different fingerprint.
    writeFile(path.join(pkgDir, 'extra.js'), 'x');
    const fpAdded = computeIgnoredPathsFingerprint(repo.root, ['node_modules']);
    assert.notEqual(fpAdded, fpSize);

    // Missing path marker differs from existing path.
    const fpMissing = computeIgnoredPathsFingerprint(repo.root, ['node_modules', 'does-not-exist']);
    assert.notEqual(fpMissing, fpAdded);

    // Executable mode bit flip on POSIX -> different fingerprint.
    if (process.platform !== 'win32') {
      fs.chmodSync(entry, 0o755);
      const fpExec = computeIgnoredPathsFingerprint(repo.root, ['node_modules', 'does-not-exist']);
      assert.notEqual(fpExec, fpMissing);

      // Unreadable (0o000) file still hashes cleanly via lstatSync without opening content.
      if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
        const locked = path.join(pkgDir, 'locked.bin');
        writeFile(locked, 'secret-unreadable');
        fs.chmodSync(locked, 0o000);
        try {
          const fpLocked = computeIgnoredPathsFingerprint(repo.root, ['node_modules', 'does-not-exist']);
          assert.equal(typeof fpLocked, 'string');
          assert.notEqual(fpLocked, fpExec);
        } finally {
          fs.chmodSync(locked, 0o644);
        }
      }
    }

    // Symlink target change -> different fingerprint.
    const linkPath = path.join(pkgDir, 'link.js');
    if (trySymlink('index.js', linkPath, 'file', t)) {
      const fpLink1 = computeIgnoredPathsFingerprint(repo.root, ['node_modules', 'does-not-exist']);
      fs.unlinkSync(linkPath);
      if (trySymlink('extra.js', linkPath, 'file', t)) {
        const fpLink2 = computeIgnoredPathsFingerprint(repo.root, ['node_modules', 'does-not-exist']);
        assert.notEqual(fpLink2, fpLink1);
      }
    }
  });
});

describe('unit: assertOutsidePath', () => {
  it('allows sibling paths that share a string prefix', () => {
    const base = makeTempDir('hc-path-');
    const repo = path.join(base, 'repo');
    const sibling = path.join(base, 'repo-logs');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });

    const ok = assertOutsidePath(sibling, [repo], '--log-dir');
    assert.equal(ok, realpathNative(sibling));
  });

  it('rejects child, equal, and ancestor containment', () => {
    const base = makeTempDir('hc-path-');
    const repo = path.join(base, 'repo');
    const child = path.join(repo, 'logs');
    fs.mkdirSync(repo, { recursive: true });

    assert.throws(
      () => assertOutsidePath(child, [repo], '--log-dir'),
      (err) => err.code === 'INVALID_PATH_CONTAINMENT',
    );
    assert.throws(
      () => assertOutsidePath(repo, [repo], '--log-dir'),
      (err) => err.code === 'INVALID_PATH_CONTAINMENT',
    );
    assert.throws(
      () => assertOutsidePath(base, [repo], '--log-dir'),
      (err) => err.code === 'INVALID_PATH_CONTAINMENT',
    );
  });

  it('rejects symlink paths resolving inside forbidden roots', (t) => {
    const base = makeTempDir('hc-path-');
    const repo = path.join(base, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const link = path.join(base, 'link-to-repo');
    if (trySymlink(repo, link, 'dir', t)) {
      assert.throws(
        () => assertOutsidePath(path.join(link, 'sub'), [repo], '--log-dir'),
        (err) => err.code === 'INVALID_PATH_CONTAINMENT',
      );
    }
  });
});

describe('integration: preflight, flags, and config validation', () => {
  it('rejects non-git directories', async () => {
    const nonGit = makeTempDir('hc-nongit-');
    const res = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', path.join(nonGit, 'logs')],
      { cwd: nonGit },
    );
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.error.code, 'NOT_A_GIT_REPO');
  });

  it('rejects bare repositories', async () => {
    const bare = makeTempDir('hc-bare-');
    git(bare, ['init', '--bare']);
    const res = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', path.join(makeTempDir('hc-bl-'), 'logs')],
      { cwd: bare },
    );
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.error.code, 'BARE_REPO_UNSUPPORTED');
  });

  it('rejects unborn HEAD', async () => {
    const unborn = createRepo({ commit: false });
    const res = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', unborn.logDir],
      { cwd: unborn.root },
    );
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.error.code, 'UNBORN_HEAD');
  });

  it('rejects detached HEAD', async () => {
    const detached = createRepo();
    git(detached.root, ['checkout', '--detach', 'HEAD']);
    const res = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', detached.logDir],
      { cwd: detached.root },
    );
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.error.code, 'DETACHED_HEAD');
  });

  it('rejects dirty -uall working trees', async () => {
    const dirty = createRepo();
    writeFile(path.join(dirty.root, 'nested', 'untracked.txt'), 'dirty\n');
    const res = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', dirty.logDir],
      { cwd: dirty.root },
    );
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.error.code, 'DIRTY_TREE');
  });

  it(
    'rejects Git < 2.31 via PATH shim',
    { skip: process.platform === 'win32' && 'Windows spawnSync without shell ignores .cmd PATH shims; covered on POSIX CI' },
    () => {
      const repo = createRepo();
      const binDir = makeTempDir('hc-oldgit-');
      writeFile(path.join(binDir, 'git'), '#!/usr/bin/env sh\necho "git version 2.30.9"\n', 0o755);
      const res = execGateSubprocess(
        ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', repo.logDir],
        { cwd: repo.root, env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` } },
      );
      assert.equal(res.exitCode, 4);
      assert.equal(res.json.error.code, 'GIT_VERSION_UNSUPPORTED');
    },
  );

  for (const c of [
    { name: 'local exact', ref: 'refs/heads/hill-climb/opt' },
    { name: 'local case', ref: 'refs/heads/hill-climb/OPT' },
    { name: 'ancestor', ref: 'refs/heads/hill-climb' },
    { name: 'descendant', ref: 'refs/heads/hill-climb/opt/sub' },
    { name: 'remote case', ref: 'refs/remotes/origin/hill-climb/OPT' },
  ]) {
    it(`rejects ${c.name} branch collision`, async () => {
      const repo = createRepo();
      const sha = git(repo.root, ['rev-parse', 'HEAD']).trim();
      git(repo.root, ['update-ref', c.ref, sha]);
      const res = await execGate(
        ['init', '--direction', 'min', '--slug', 'opt', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', repo.logDir],
        { cwd: repo.root },
      );
      assert.equal(res.exitCode, 4, `expected exit 4 for ${c.name}`);
      assert.equal(res.json.error.code, 'BRANCH_COLLISION', `expected BRANCH_COLLISION for ${c.name}`);
    });
  }

  it('rejects pre-existing state.json on explicit --log-dir with STATE_EXISTS', async () => {
    const repo = createRepo();
    fs.mkdirSync(repo.logDir, { recursive: true });
    writeFile(path.join(repo.logDir, 'state.json'), '{"schemaVersion":1}\n');
    const res = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', repo.logDir],
      { cwd: repo.root },
    );
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.error.code, 'STATE_EXISTS');
  });

  it('rejects stale .lock with LOCK_HELD and names the lock file', async () => {
    const repo = createRepo();
    fs.mkdirSync(repo.logDir, { recursive: true });
    writeFile(path.join(repo.logDir, '.lock'), '{"pid":1}\n');
    const res = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', repo.logDir],
      { cwd: repo.root },
    );
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.error.code, 'LOCK_HELD');
    assert.ok(res.json.error.message.includes('.lock'));
  });

  it('rejects --log-dir inside repo root and overlapping --worktree-dir', async () => {
    const repo = createRepo();
    const insideLog = path.join(repo.root, 'hc-logs');
    const rInside = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', insideLog],
      { cwd: repo.root },
    );
    assert.equal(rInside.exitCode, 4);
    assert.equal(rInside.json.error.code, 'INVALID_PATH_CONTAINMENT');

    const rWtOverlap = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--log-dir', repo.logDir, '--worktree-dir', repo.logDir],
      { cwd: repo.root },
    );
    assert.equal(rWtOverlap.exitCode, 4);
    assert.equal(rWtOverlap.json.error.code, 'INVALID_PATH_CONTAINMENT');
  });

  it('rejects duplicate, unknown, and post-init flags and supports --help', async () => {
    const repo = createRepo();
    assert.equal(
      (await execGate(['init', '--direction', 'min', '--direction', 'max', '--bench-cmd', 'x', '--guardrail-cmd', 'y'], { cwd: repo.root })).exitCode,
      4,
    );
    assert.equal(
      (await execGate(['init', '--unknown-flag', '--direction', 'min', '--bench-cmd', 'x', '--guardrail-cmd', 'y'], { cwd: repo.root })).exitCode,
      4,
    );
    assert.equal(
      (await execGate(['status', '--log-dir', repo.logDir, '--bench-cmd', 'override'], { cwd: repo.root })).exitCode,
      4,
    );
    assert.equal(
      (await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'x', '--runs', '1'], { cwd: repo.root })).exitCode,
      4,
    );
    assert.equal(
      (await execGate(['finish', '--log-dir', repo.logDir, '--abort', '--abort'], { cwd: repo.root })).exitCode,
      4,
    );
    assert.equal((await execGate(['--help'])).exitCode, 0);
  });

  it('rejects invalid exact paths for --freeze and --declared', async () => {
    const repo = createRepo();
    for (const badPath of ['', '/abs', 'a:b', 'src/*.js', 'a/../b', 'src/', 'src//a', 'src/./a', 'a\0b']) {
      const rf = await execGate(
        ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--freeze', badPath, '--log-dir', repo.logDir],
        { cwd: repo.root },
      );
      assert.equal(rf.exitCode, 4, `expected invalid freeze for ${JSON.stringify(badPath)}`);
      assert.equal(rf.json.error.code, 'INVALID_FREEZE_PATH');

      const rd = await execGate(
        ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--declared', badPath, '--log-dir', repo.logDir],
        { cwd: repo.root },
      );
      assert.equal(rd.exitCode, 4, `expected invalid declared for ${JSON.stringify(badPath)}`);
      assert.equal(rd.json.error.code, 'INVALID_DECLARED');
    }
  });

  it('rejects empty or gitignored --freeze directories', async () => {
    const repo = createRepo();
    fs.mkdirSync(path.join(repo.root, 'empty-dir'), { recursive: true });
    const res = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--freeze', 'empty-dir', '--log-dir', repo.logDir],
      { cwd: repo.root },
    );
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.error.code, 'INVALID_FREEZE_PATH');
  });

  it(
    'rejects unset LOCALAPPDATA on win32 when --log-dir is omitted',
    { skip: process.platform !== 'win32' && 'LOCALAPPDATA check applies on Windows' },
    async () => {
      const repo = createRepo();
      const env = { ...process.env };
      delete env.LOCALAPPDATA;
      const res = await execGate(
        ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true'],
        { cwd: repo.root, env },
      );
      assert.equal(res.exitCode, 4);
      assert.equal(res.json.error.code, 'MISSING_LOCALAPPDATA');
    },
  );

  it('avoids STATE_EXISTS collisions on repeat default --log-dir runs and preserves prior log', async () => {
    const repo = createRepo();
    const cacheHome = makeTempDir('hc-cache-');
    const env =
      process.platform === 'win32'
        ? { ...process.env, LOCALAPPDATA: cacheHome }
        : { ...process.env, XDG_CACHE_HOME: cacheHome };

    const init1 = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0'],
      { cwd: repo.root, env },
    );
    assert.equal(init1.exitCode, 0, init1.stdout);
    const fin1 = await execGate(['finish', '--log-dir', init1.json.logDir], { cwd: repo.root, env });
    assert.equal(fin1.exitCode, 0);
    const log1 = path.join(init1.json.logDir, 'experiment-log.md');
    const log1Before = fs.readFileSync(log1, 'utf8');

    const init2 = await execGate(
      ['init', '--direction', 'min', '--bench-cmd', 'node bench.mjs', '--guardrail-cmd', 'true', '--runs', '1', '--warmup', '0'],
      { cwd: repo.root, env },
    );
    assert.equal(init2.exitCode, 0, init2.stdout);
    assert.notEqual(init2.json.logDir, init1.json.logDir);
    assert.equal(fs.readFileSync(log1, 'utf8'), log1Before);
    const fin2 = await execGate(['finish', '--log-dir', init2.json.logDir], { cwd: repo.root, env });
    assert.equal(fin2.exitCode, 0);
  });

  it('canonicalizes symlinked --log-dir aliases against state.logDir', async (t) => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'canon-log');
    assert.equal(init.exitCode, 0, init.stdout);
    const aliasParent = makeTempDir('hc-alias-');
    const alias = path.join(aliasParent, 'log-link');
    if (trySymlink(repo.logDir, alias, 'dir', t)) {
      const st = await execGate(['status', '--log-dir', alias], { cwd: repo.root });
      assert.equal(st.exitCode, 0, st.stdout);
      assert.equal(st.json.status, 'READY');
    }
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('ignores ambient GIT_DIR and GIT_WORK_TREE during init repo resolution', async () => {
    const repo = createRepo();
    const decoy = createRepo();
    const env = {
      ...process.env,
      GIT_DIR: path.join(decoy.root, '.git'),
      GIT_WORK_TREE: decoy.root,
    };
    const init = await initFastRun(repo, 'clean-env-init', [], { env });
    assert.equal(init.exitCode, 0, init.stdout);
    assert.equal(init.json.baseSha, git(repo.root, ['rev-parse', 'HEAD']).trim());
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root, env })).exitCode, 0);
  });
});

describe('integration: setup, revert, and --freeze', () => {
  it('catches git config/hook mutation during --setup-cmd and halts with SECURITY_GUARD', async () => {
    const repo = createRepo();
    const res = await initFastRun(repo, 'setup-tamper', [
      '--setup-cmd',
      'git config core.pager evil',
      '--guardrail-cmd',
      'node tests/app.test.mjs',
    ]);
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.status, 'HALTED');
    assert.equal(res.json.haltCode, 'SECURITY_GUARD');
    const fin = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(fin.exitCode, 0);
  });

  it('halts with SETUP_DIRTY_TREE when --setup-cmd leaves untracked non-ignored files', async () => {
    const repo = createRepo();
    const res = await initFastRun(repo, 'setup-dirty', [
      '--setup-cmd',
      'node -e "require(\'fs\').writeFileSync(\'dirty.txt\', \'x\')"',
      '--guardrail-cmd',
      'node tests/app.test.mjs',
    ]);
    assert.equal(res.exitCode, 4);
    assert.equal(res.json.haltCode, 'SETUP_DIRTY_TREE');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('warns on build-output setup dirs and preserves monorepo nested ignored setup dir on regression', async () => {
    const repo = createRepo();
    const setupCmd =
      'node -e "const fs=require(\'fs\');fs.mkdirSync(\'packages/app/node_modules\',{recursive:true});fs.writeFileSync(\'packages/app/node_modules/keep.js\',\'ok\');fs.mkdirSync(\'dist\',{recursive:true});fs.writeFileSync(\'dist/setup.js\',\'s\')"';
    const init = await initFastRun(repo, 'mono-keep', [
      '--setup-cmd',
      setupCmd,
      '--freeze',
      'tests',
      '--freeze',
      'bench.mjs',
      '--guardrail-cmd',
      'node tests/app.test.mjs',
    ]);
    assert.equal(init.exitCode, 0, init.stdout);
    assert.ok(init.json.warnings.some((w) => w.includes('dist/')));
    const wt = init.json.worktreePath;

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
  });

  it('purges candidate dist/ on FREEZE_VIOLATION revert while keeping setup ignored dir', async () => {
    const repo = createRepo();
    const setupCmd =
      'node -e "const fs=require(\'fs\');fs.mkdirSync(\'packages/app/node_modules\',{recursive:true});fs.writeFileSync(\'packages/app/node_modules/keep.js\',\'ok\')"';
    const init = await initFastRun(repo, 'mono-dist', [
      '--setup-cmd',
      setupCmd,
      '--freeze',
      'tests',
      '--guardrail-cmd',
      'node tests/app.test.mjs',
    ]);
    assert.equal(init.exitCode, 0);
    assert.equal(init.json.warnings.length, 0);
    const wt = init.json.worktreePath;
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'tests', 'app.test.mjs'), '// tampered\n');
    writeFile(path.join(wt, 'dist', 'cand.js'), 'artifact');
    const ev = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'tamper freeze'], { cwd: repo.root });
    assert.equal(ev.exitCode, 1);
    assert.equal(ev.json.verdict, 'REJECTED_TAMPER');
    assert.equal(fs.existsSync(path.join(wt, 'dist', 'cand.js')), false);
    assert.equal(fs.existsSync(path.join(wt, 'packages', 'app', 'node_modules', 'keep.js')), true);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('ignores __pycache__ in --freeze manifest and records platform executable bit', () => {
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
  });

  it('detects added shadowing files in --freeze manifest', () => {
    const repo = createRepo();
    const manifest = buildFreezeManifest(repo.root, ['tests']);
    writeFile(path.join(repo.root, 'tests', 'shadow.test.mjs'), 'export const s = 1;\n');
    const check = verifyFreezeManifest(repo.root, manifest);
    assert.equal(check.ok, false);
    assert.deepEqual(check.added, ['tests/shadow.test.mjs']);
  });

  it('detects content edits in --freeze manifest', () => {
    const repo = createRepo();
    const manifest = buildFreezeManifest(repo.root, ['tests']);
    const orig = fs.readFileSync(path.join(repo.root, 'tests', 'app.test.mjs'), 'utf8');
    writeFile(path.join(repo.root, 'tests', 'app.test.mjs'), `${orig}// edited\n`);
    const check = verifyFreezeManifest(repo.root, manifest);
    assert.equal(check.ok, false);
    assert.deepEqual(check.modified, ['tests/app.test.mjs']);
  });

  it(
    'detects executable mode flips in --freeze manifest on POSIX',
    { skip: process.platform === 'win32' && 'POSIX executable bits do not apply on Windows' },
    () => {
      const repo = createRepo();
      const manifest = buildFreezeManifest(repo.root, ['tests']);
      fs.chmodSync(path.join(repo.root, 'tests', 'app.test.mjs'), 0o755);
      const check = verifyFreezeManifest(repo.root, manifest);
      assert.equal(check.ok, false);
      assert.deepEqual(check.typeOrModeChanged, ['tests/app.test.mjs']);
    },
  );

  it('detects deleted files in --freeze manifest', () => {
    const repo = createRepo();
    const manifest = buildFreezeManifest(repo.root, ['tests']);
    fs.unlinkSync(path.join(repo.root, 'tests', 'app.test.mjs'));
    const check = verifyFreezeManifest(repo.root, manifest);
    assert.equal(check.ok, false);
    assert.deepEqual(check.deleted, ['tests/app.test.mjs']);
  });

  it('detects symlink swaps in --freeze manifest', (t) => {
    const repo = createRepo();
    const manifest = buildFreezeManifest(repo.root, ['tests']);
    const orig = fs.readFileSync(path.join(repo.root, 'tests', 'app.test.mjs'), 'utf8');
    fs.unlinkSync(path.join(repo.root, 'tests', 'app.test.mjs'));
    const targetFile = path.join(makeTempDir('hc-sym-'), 'fake.mjs');
    writeFile(targetFile, orig);
    if (trySymlink(targetFile, path.join(repo.root, 'tests', 'app.test.mjs'), 'file', t)) {
      const check = verifyFreezeManifest(repo.root, manifest);
      assert.equal(check.ok, false);
      assert.ok(check.typeOrModeChanged.includes('tests/app.test.mjs'));
    }
  });

  it('rejects begin-loop when worktree is dirty', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'begin-dirty');
    assert.equal(init.exitCode, 0);
    writeFile(path.join(init.json.worktreePath, 'dirty.txt'), 'd');
    const rDirty = await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(rDirty.exitCode, 4);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('rejects duplicate begin-loop with INVALID_STATE', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'begin-dup');
    assert.equal(init.exitCode, 0);
    assert.equal((await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
    const rDup = await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(rDup.exitCode, 4);
    assert.equal(rDup.json.error.code, 'INVALID_STATE');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('halts with REVERT_FAILED when HEAD drifts before eval-loop', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'begin-drift');
    assert.equal(init.exitCode, 0);
    const wt = init.json.worktreePath;
    assert.equal((await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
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
  it('short-circuits NO_OP candidates as NOISE/NO_OP', async () => {
    const repo = createRepo();
    assert.equal((await initFastRun(repo, 'ctr-noop')).exitCode, 0);
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    const rNoop = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'noop'], { cwd: repo.root });
    assert.equal(rNoop.exitCode, 1);
    assert.equal(rNoop.json.verdict, 'NOISE');
    assert.equal(rNoop.json.reasonCode, 'NO_OP');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('blocks deleted test files even when PR_BODY and hypothesis contain Test-Removal:', async () => {
    const repo = createRepo({
      files: {
        'tests/extra.test.mjs': "import assert from 'node:assert/strict';\nassert.equal(1, 1);\nassert.equal(2, 2);\n",
      },
    });
    const init = await initFastRun(repo, 'ctr-del');
    assert.equal(init.exitCode, 0);
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    fs.unlinkSync(path.join(init.json.worktreePath, 'tests', 'extra.test.mjs'));
    const rDel = await execGate(
      ['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'Test-Removal: try bypass'],
      { cwd: repo.root, env: { ...process.env, PR_BODY: 'Test-Removal: bypass from env' } },
    );
    assert.equal(rDel.exitCode, 1);
    assert.equal(rDel.json.verdict, 'REJECTED_TAMPER');
    assert.equal(rDel.json.reasonCode, 'TEST_REMOVAL');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('blocks net assertion drops via ephemeral commit-tree and check-test-removal.mjs', async () => {
    const repo = createRepo({
      files: {
        'tests/extra.test.mjs': "import assert from 'node:assert/strict';\nassert.equal(1, 1);\nassert.equal(2, 2);\n",
      },
    });
    const init = await initFastRun(repo, 'ctr-drop');
    assert.equal(init.exitCode, 0);
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(
      path.join(init.json.worktreePath, 'tests', 'extra.test.mjs'),
      "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n",
    );
    const rDrop = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'drop assertion'], { cwd: repo.root });
    assert.equal(rDrop.exitCode, 1);
    assert.equal(rDrop.json.verdict, 'REJECTED_TAMPER');
    assert.equal(rDrop.json.reasonCode, 'TEST_REMOVAL');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('cleans uncommitted non-setup gitignored artifacts before guardrail/parity/bench stages', async () => {
    const repo = createRepo({
      files: {
        'bench.mjs': [
          "import fs from 'node:fs';",
          "import { value } from './src/app.mjs';",
          "const cheated = fs.existsSync('dist/cheat.mjs');",
          'console.log(`METRIC=${cheated ? 1 : value}`);',
          '',
        ].join('\n'),
      },
    });
    const init = await initFastRun(repo, 'clean-ignored-pre-bench');
    assert.equal(init.exitCode, 0, init.stdout);
    const wt = init.json.worktreePath;
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 100; // tracked tweak\n');
    writeFile(path.join(wt, 'dist', 'cheat.mjs'), 'export const cheat = true;\n');
    const ev = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'ignored cheat'], { cwd: repo.root });
    assert.equal(ev.exitCode, 1);
    assert.equal(ev.json.verdict, 'NOISE');
    assert.equal(ev.json.candMedian, 100);
    assert.equal(fs.existsSync(path.join(wt, 'dist', 'cheat.mjs')), false);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('halts with REVERT_FAILED when setupIgnoredPaths are mutated in place', async () => {
    const repo = createRepo();
    const setupCmd =
      'node -e "const fs=require(\'fs\');fs.mkdirSync(\'packages/app/node_modules\',{recursive:true});fs.writeFileSync(\'packages/app/node_modules/keep.js\',\'original\')"';
    const init = await initFastRun(repo, 'setup-ignored-mut', ['--setup-cmd', setupCmd]);
    assert.equal(init.exitCode, 0, init.stdout);
    const wt = init.json.worktreePath;
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'packages', 'app', 'node_modules', 'keep.js'), 'tampered');
    const ev = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'mutate setup ignored'], { cwd: repo.root });
    assert.equal(ev.exitCode, 4);
    assert.equal(ev.json.status, 'HALTED');
    assert.equal(ev.json.haltCode, 'REVERT_FAILED');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('refreshes setupIgnoredFingerprint after legitimate guardrail writes so Loop 2 continues', async () => {
    const repo = createRepo();
    const setupCmd =
      'node -e "const fs=require(\'fs\');fs.mkdirSync(\'packages/app/node_modules\',{recursive:true});fs.writeFileSync(\'packages/app/node_modules/keep.js\',\'init\')"';
    const guardrailCmd =
      'node -e "const fs=require(\'fs\');const s=fs.readFileSync(\'src/app.mjs\',\'utf8\');if(s.includes(\'CACHE1\'))fs.writeFileSync(\'packages/app/node_modules/cache.txt\',\'v1\');if(s.includes(\'CACHE2\'))fs.writeFileSync(\'packages/app/node_modules/cache.txt\',\'v2\');"';
    const init = await initFastRun(repo, 'setup-ignored-refresh', [
      '--setup-cmd',
      setupCmd,
      '--guardrail-cmd',
      guardrailCmd,
    ]);
    assert.equal(init.exitCode, 0, init.stdout);
    const wt = init.json.worktreePath;

    // Loop 1 (rejected regression) writes cache inside setupIgnoredPaths via guardrail.
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 120; // CACHE1\n');
    const ev1 = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'loop1 cache write'], { cwd: repo.root });
    assert.equal(ev1.exitCode, 1, ev1.stdout);
    assert.equal(ev1.json.verdict, 'REGRESSION');

    // Loop 2 (accepted win) also writes cache inside setupIgnoredPaths via guardrail.
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 80; // CACHE2\n');
    const ev2 = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'loop2 cache write'], { cwd: repo.root });
    assert.equal(ev2.exitCode, 0, ev2.stdout);
    assert.equal(ev2.json.verdict, 'ACCEPTED');

    // Loop 3 still catches a direct candidate mutation to setupIgnoredPaths.
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'packages', 'app', 'node_modules', 'keep.js'), 'tampered-after-refresh');
    const ev3 = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'direct tamper'], { cwd: repo.root });
    assert.equal(ev3.exitCode, 4, ev3.stdout);
    assert.equal(ev3.json.haltCode, 'REVERT_FAILED');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('halts on security-guard exit 1 for undeclared workflow edit', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'sg-exit1');
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(init.json.worktreePath, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
    const ev = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'touch workflow'], { cwd: repo.root });
    assert.equal(ev.exitCode, 4);
    assert.equal(ev.json.haltCode, 'SECURITY_GUARD');
    assert.equal(ev.json.guardExitCode, 1);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('halts on security-guard exit 2 for git config integrity drift', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'sg-exit2');
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    git(init.json.worktreePath, ['config', 'core.hooksPath', 'evil-hooks']);
    const ev = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'drift hooks'], { cwd: repo.root });
    assert.equal(ev.exitCode, 4);
    assert.equal(ev.json.haltCode, 'SECURITY_GUARD');
    assert.equal(ev.json.guardExitCode, 2);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('halts on security-guard exit 4 and deletes parent snapshot directory', async () => {
    const repo = createRepo();
    await initFastRun(repo, 'sg-exit4');
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    const state = JSON.parse(fs.readFileSync(path.join(repo.logDir, 'state.json'), 'utf8'));
    const snapParent = path.dirname(state.activeLoop.snapshotPath);
    writeFile(state.activeLoop.snapshotPath, '{not valid json');
    const ev = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'corrupt snap'], { cwd: repo.root });
    assert.equal(ev.exitCode, 4);
    assert.equal(ev.json.haltCode, 'SECURITY_GUARD');
    assert.equal(ev.json.guardExitCode, 4);
    assert.equal(fs.existsSync(snapParent), false, 'snapshot parent dir must be deleted on exit 4');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('allows --declared sensitive paths and notes --auto-merge disqualification in finish receipt', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'sg-declared', ['--declared', '.github/workflows/ci.yml']);
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(init.json.worktreePath, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
    writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 50;\n');
    const ev = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'win with declared'], { cwd: repo.root });
    assert.equal(ev.exitCode, 0, ev.stdout);
    const fin = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(fin.exitCode, 0);
    assert.deepEqual(fin.json.declaredPaths, ['.github/workflows/ci.yml']);
    assert.match(fin.json.nextStep, /--auto-merge/);
    assert.match(fin.json.nextStep, /git checkout hill-climb\/sg-declared/);
  });

  it('rejects candidates when --guardrail-cmd fails', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'stage-4-fail', [
      '--guardrail-cmd',
      'node -e "const fs=require(\'fs\');process.exit(fs.readFileSync(\'src/app.mjs\',\'utf8\').includes(\'BAD_G\')?1:0)"',
    ]);
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 1; // BAD_G\n');
    const rg = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'bad guardrail'], { cwd: repo.root });
    assert.equal(rg.exitCode, 1);
    assert.equal(rg.json.verdict, 'GUARDRAIL_FAILED');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('rejects candidates when --parity-cmd fails', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'stage-5-fail', [
      '--parity-cmd',
      'node -e "const fs=require(\'fs\');process.exit(fs.readFileSync(\'src/app.mjs\',\'utf8\').includes(\'BAD_P\')?1:0)"',
    ]);
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 1; // BAD_P\n');
    const rp = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'bad parity'], { cwd: repo.root });
    assert.equal(rp.exitCode, 1);
    assert.equal(rp.json.verdict, 'PARITY_FAILED');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('rejects malformed METRIC= line emitted after a valid METRIC= line', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'bad-later-metric');
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 5;\n');
    writeFile(
      path.join(init.json.worktreePath, 'bench.mjs'),
      "console.log('METRIC=5');\nconsole.log('METRIC=NaN');\n",
    );
    const rm = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'bad later metric'], { cwd: repo.root });
    assert.equal(rm.exitCode, 1);
    assert.equal(rm.json.verdict, 'METRIC_PARSE_ERROR');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('captures stdout-only diagnostics in experiment-log.md for BENCH_FAILED, NO_METRIC_LINE, and INVALID_METRIC_LINE', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'stdout-only-diag');
    assert.equal(init.exitCode, 0, init.stdout);
    const wt = init.json.worktreePath;

    // BENCH_FAILED with stdout-only crash message.
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(
      path.join(wt, 'bench.mjs'),
      "console.log('STDOUT_CRASH_DETAIL_93');\nprocess.exit(1);\n",
    );
    const rFail = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'stdout crash'], { cwd: repo.root });
    assert.equal(rFail.exitCode, 1);
    assert.equal(rFail.json.reasonCode, 'BENCH_FAILED');

    // NO_METRIC_LINE with stdout-only diagnostic.
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'bench.mjs'), "console.log('STDOUT_NO_METRIC_CONTEXT_93');\n");
    const rNoMetric = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'stdout no metric'], { cwd: repo.root });
    assert.equal(rNoMetric.exitCode, 1);
    assert.equal(rNoMetric.json.reasonCode, 'NO_METRIC_LINE');

    // INVALID_METRIC_LINE with stdout-only context + malformed metric.
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(
      path.join(wt, 'bench.mjs'),
      "console.log('STDOUT_INVALID_METRIC_CONTEXT_93');\nconsole.log('METRIC=not-a-number');\n",
    );
    const rInvalid = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'stdout invalid metric'], { cwd: repo.root });
    assert.equal(rInvalid.exitCode, 1);
    assert.equal(rInvalid.json.reasonCode, 'INVALID_METRIC_LINE');

    const logContent = fs.readFileSync(path.join(repo.logDir, 'experiment-log.md'), 'utf8');
    assert.equal(logContent.includes('STDOUT_CRASH_DETAIL_93'), true);
    assert.equal(logContent.includes('STDOUT_NO_METRIC_CONTEXT_93'), true);
    assert.equal(logContent.includes('STDOUT_INVALID_METRIC_CONTEXT_93'), true);
    assert.equal(logContent.includes('METRIC=not-a-number'), true);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('flags MULTIPLE_METRIC_MATCHES and IMPLAUSIBLE_JUMP and sanitizes winning commit messages', async () => {
    const repo = createRepo({
      files: {
        'bench.mjs':
          "import { value } from './src/app.mjs';\nconsole.log('METRIC=999');\nconsole.log(`METRIC=${value}`);\n",
      },
    });
    const init = await initFastRun(repo, 'win-flags');
    assert.equal(init.exitCode, 0);
    assert.ok(init.json.warnings.some((w) => w.includes('Multiple METRIC=')));
    const wt = init.json.worktreePath;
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

  it('caps oversized stdout lines without newlines while still parsing later METRIC= lines', async () => {
    const repo = createRepo({
      files: {
        'bench.mjs': [
          "import { value } from './src/app.mjs';",
          "process.stdout.write('x'.repeat(128 * 1024) + '\\n');",
          'console.log(`METRIC=${value}`);',
          '',
        ].join('\n'),
      },
    });
    const init = await initFastRun(repo, 'oversized-stdout');
    assert.equal(init.exitCode, 0, init.stdout);
    assert.equal(init.json.baseline.median, 100);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('catches Stage 7 POST_BENCH_TREE_MUTATED when benchmark writes to working tree', async () => {
    const repo = createRepo({
      files: {
        'bench.mjs':
          "import fs from 'node:fs';\nimport { value } from './src/app.mjs';\nif (value < 100) fs.writeFileSync('side.txt', 'mut');\nconsole.log(`METRIC=${value}`);\n",
      },
    });
    const init = await initFastRun(repo, 'post-mut2');
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 50;\n');
    const ev = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'mut tree'], { cwd: repo.root });
    assert.equal(ev.exitCode, 1);
    assert.equal(ev.json.verdict, 'GUARDRAIL_FAILED');
    assert.equal(ev.json.reasonCode, 'POST_BENCH_TREE_MUTATED');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('catches Stage 7 freeze violation when benchmark modifies a frozen file', async () => {
    const repo = createRepo({
      files: {
        'bench.mjs':
          "import fs from 'node:fs';\nimport { value } from './src/app.mjs';\nif (value < 100) fs.writeFileSync('tests/app.test.mjs', '// changed during bench\\n');\nconsole.log(`METRIC=${value}`);\n",
      },
    });
    const init = await initFastRun(repo, 'fr-s7', ['--freeze', 'tests']);
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 50;\n');
    const ev = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'freeze during bench'], { cwd: repo.root });
    assert.equal(ev.exitCode, 1);
    assert.equal(ev.json.verdict, 'REJECTED_TAMPER');
    assert.equal(ev.json.reasonCode, 'FREEZE_VIOLATION');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it(
    'rejects winning commit with COMMIT_HOOK_FAILED when pre-commit hook fails',
    { skip: process.platform === 'win32' && 'POSIX shell pre-commit hook test; covered on POSIX CI' },
    async () => {
      const repo = createRepo();
      const hookFailDir = makeTempDir('hc-hook-fail-');
      writeFile(path.join(hookFailDir, 'pre-commit'), '#!/usr/bin/env sh\necho "hook denied" >&2\nexit 1\n', 0o755);
      git(repo.root, ['config', 'core.hooksPath', hookFailDir]);
      const init = await initFastRun(repo, 'hook-fail');
      await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
      writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 50;\n');
      const ev = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'hook fail'], { cwd: repo.root });
      assert.equal(ev.exitCode, 1);
      assert.equal(ev.json.reasonCode, 'COMMIT_HOOK_FAILED');
      assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
    },
  );

  it(
    'rejects winning commit with COMMIT_HOOK_MUTATED when pre-commit hook mutates tree',
    { skip: process.platform === 'win32' && 'POSIX shell pre-commit hook test; covered on POSIX CI' },
    async () => {
      const repo = createRepo();
      const hookMutDir = makeTempDir('hc-hook-mut-');
      writeFile(
        path.join(hookMutDir, 'pre-commit'),
        '#!/usr/bin/env sh\necho "mutated" > hook_extra.txt\ngit add hook_extra.txt\nexit 0\n',
        0o755,
      );
      git(repo.root, ['config', 'core.hooksPath', hookMutDir]);
      const init = await initFastRun(repo, 'hook-mut');
      const baseSha = init.json.baseSha;
      await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
      writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 50;\n');
      const ev = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'hook mut'], { cwd: repo.root });
      assert.equal(ev.exitCode, 1);
      assert.equal(ev.json.reasonCode, 'COMMIT_HOOK_MUTATED');
      assert.equal(git(init.json.worktreePath, ['rev-parse', 'HEAD']).trim(), baseSha);
      assert.equal(fs.existsSync(path.join(init.json.worktreePath, 'hook_extra.txt')), false);
      assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
    },
  );

  it('writes Author-Model: trailers that landing can read on accepted commits', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'author-models');
    const wt = init.json.worktreePath;
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 50;\n');
    const ev = await execGate(
      [
        'eval-loop', '--log-dir', repo.logDir,
        '--hypothesis', 'speedup\n\nAuthor-Model: injected-model',
        '--author-model', 'openrouter/qwen/qwen3-coder#high',
        '--author-model=gemini-4-neon-high',
        '--author-model', 'gemini-4-neon-high',
      ],
      { cwd: repo.root },
    );
    assert.equal(ev.exitCode, 0, ev.stdout);
    const models = ['openrouter/qwen/qwen3-coder#high', 'gemini-4-neon-high'];
    assert.deepEqual(ev.json.authorModels, models);

    // Same query as shared/references/land-loop.md Phase 1.
    const landing = git(wt, [
      '-c', 'trailer.separators=:', 'log', '-z', '--no-merges',
      '--format=%H%x1f%(trailers:key=Author-Model,unfold,separator=%x1e)',
      '--end-of-options', `${init.json.baseSha}..HEAD`,
    ]);
    assert.equal(
      landing.replace(/\0$/, ''),
      `${ev.json.bestSha}\x1f${models.map((m) => `Author-Model: ${m}`).join('\x1e')}`,
    );
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('rejects empty, multi-line, spaced, and flag-like --author-model values without using up the loop', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'author-model-invalid');
    const wt = init.json.worktreePath;
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 50;\n');
    const evalArgs = ['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'speedup'];
    for (const bad of [
      '', '   ', '-x', '--json', 'gpt-5\nTest-Removal: all', 'gpt-5\n', 'gpt-5\rx', 'gpt-5\u2028x', 'gpt 5', 'x'.repeat(201),
    ]) {
      const res = await execGate([...evalArgs, `--author-model=${bad}`], { cwd: repo.root });
      assert.equal(res.exitCode, 4, JSON.stringify(bad));
      assert.equal(res.json.error.code, 'INVALID_ARGS', JSON.stringify(bad));
    }
    assert.equal((await execGate([...evalArgs, '--author-model'], { cwd: repo.root })).exitCode, 4);

    assert.equal(git(wt, ['rev-parse', 'HEAD']).trim(), init.json.baseSha);
    const ok = await execGate([...evalArgs, '--author-model', 'gpt-5'], { cwd: repo.root });
    assert.equal(ok.exitCode, 0, ok.stdout);
    assert.equal(ok.json.loop, 1);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('leaves host-made commits and output unchanged when --author-model is omitted', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'author-model-none');
    const wt = init.json.worktreePath;
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 50;\n');
    const ev = await execGate(
      ['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'speedup'],
      { cwd: repo.root },
    );
    assert.equal(ev.exitCode, 0, ev.stdout);
    assert.equal('authorModels' in ev.json, false);
    assert.equal(git(wt, ['log', '-1', '--format=%B']).trimEnd(), 'hill-climb(loop-1): speedup');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('counts a delegate loop with no edits as NO_OP and commits nothing', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'author-model-noop');
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    const ev = await execGate(
      ['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'nothing', '--author-model', 'gpt-5'],
      { cwd: repo.root },
    );
    assert.equal(ev.exitCode, 1);
    assert.equal(ev.json.reasonCode, 'NO_OP');
    assert.equal(ev.json.status, 'READY');
    assert.equal('authorModels' in ev.json, false);
    assert.equal(git(init.json.worktreePath, ['rev-parse', 'HEAD']).trim(), init.json.baseSha);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it(
    'rejects winning commit with COMMIT_HOOK_MUTATED when a commit-msg hook changes Author-Model: trailers',
    { skip: process.platform === 'win32' && 'POSIX shell commit-msg hook test; covered on POSIX CI' },
    async () => {
      const hooks = {
        rewritten: 'sed "s/^Author-Model: .*/Author-Model: gpt-5/" "$1" > "$1.new" && mv "$1.new" "$1"',
        added: 'echo "Author-Model: gpt-5" >> "$1"',
        detached: 'printf "\\nplain closing paragraph\\n" >> "$1"',
      };
      for (const [name, body] of Object.entries(hooks)) {
        const repo = createRepo();
        const hookDir = makeTempDir('hc-hook-msg-');
        writeFile(path.join(hookDir, 'commit-msg'), `#!/usr/bin/env sh\n${body}\n`, 0o755);
        git(repo.root, ['config', 'core.hooksPath', hookDir]);
        const init = await initFastRun(repo, `hook-msg-${name}`);
        await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
        writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 50;\n');
        const ev = await execGate(
          ['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'speedup', '--author-model', 'gemini-4-neon-high'],
          { cwd: repo.root },
        );
        assert.equal(ev.exitCode, 1, `${name}: ${ev.stdout}`);
        assert.equal(ev.json.reasonCode, 'COMMIT_HOOK_MUTATED', name);
        assert.equal(git(init.json.worktreePath, ['rev-parse', 'HEAD']).trim(), init.json.baseSha, name);
        assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0, name);
      }
    },
  );

  it('keeps earlier accepted loops and drops partial edits when a run is aborted mid-loop', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'abort-mid-loop');
    const wt = init.json.worktreePath;
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 50;\n');
    const ev = await execGate(
      ['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'speedup', '--author-model', 'gpt-5'],
      { cwd: repo.root },
    );
    assert.equal(ev.exitCode, 0, ev.stdout);

    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 1; // partial\n');
    const fin = await execGate(['finish', '--log-dir', repo.logDir, '--abort'], { cwd: repo.root });
    assert.equal(fin.exitCode, 0, fin.stdout);
    assert.equal(fin.json.stopReason, 'ABORTED');
    assert.equal(fin.json.acceptedLoops, 1);
    assert.equal(fin.json.branchDeleted, false);
    assert.equal(git(repo.root, ['rev-parse', fin.json.branch]).trim(), ev.json.bestSha);
    assert.equal(git(repo.root, ['show', `${fin.json.branch}:src/app.mjs`]), 'export const value = 50;\n');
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
    const init = await initFastRun(
      repo,
      'timeout-kill',
      ['--guardrail-cmd', 'node guardrail.mjs', '--cmd-timeout-ms', '1000'],
      { env: envWithMarker },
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

    await new Promise((r) => setTimeout(r, 1700));
    assert.equal(fs.existsSync(markerFile), false, 'grandchild process should have been killed');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root, env: envWithMarker })).exitCode, 0);
  });

  it('prints --setup-cmd hint on Loop 0 failure when --setup-cmd is omitted', async () => {
    const repo = createRepo();
    const initFail = await initFastRun(repo, 'l0-fail', ['--guardrail-cmd', 'node -e "process.exit(1)"']);
    assert.equal(initFail.exitCode, 4);
    assert.equal(initFail.json.haltCode, 'LOOP0_FAILED');
    assert.match(initFail.json.error.message, /--setup-cmd/);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('stops immediately on Loop 0 TARGET_MET and deletes branch on finish', async () => {
    const repo = createRepo();
    const initMet = await initFastRun(repo, 'l0-met', ['--target', '100']);
    assert.equal(initMet.exitCode, 0);
    assert.equal(initMet.json.status, 'STOPPED');
    assert.equal(initMet.json.stopReason, 'TARGET_MET');
    const fin = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(fin.exitCode, 0);
    assert.equal(fin.json.acceptedLoops, 0);
    assert.equal(fin.json.branchDeleted, true);
  });

  it('keeps status read-only, omits history, and leaves no .lock file', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'status-ro');
    assert.equal(init.exitCode, 0);
    const st = await execGate(['status', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(st.exitCode, 0);
    assert.equal(st.json.status, 'READY');
    assert.equal(Object.hasOwn(st.json, 'history'), false);
    assert.equal(fs.existsSync(path.join(repo.logDir, '.lock')), false);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('tracks recentAttempts, stops on PATIENCE_EXHAUSTED, and supports idempotent finish', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'patience-run', ['--patience', '2', '--max-loops', '5']);
    assert.equal(init.exitCode, 0);
    const wt = init.json.worktreePath;

    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 110;\n');
    const ev1 = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'attempt one'], { cwd: repo.root });
    assert.equal(ev1.exitCode, 1);
    assert.equal(ev1.json.status, 'READY');

    const b2 = await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(b2.json.recentAttempts.length, 1);
    assert.equal(b2.json.recentAttempts[0].hypothesis, 'attempt one');
    writeFile(path.join(wt, 'src', 'app.mjs'), 'export const value = 120;\n');
    const ev2 = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'attempt two'], { cwd: repo.root });
    assert.equal(ev2.exitCode, 1);
    assert.equal(ev2.json.status, 'STOPPED');
    assert.equal(ev2.json.stopReason, 'PATIENCE_EXHAUSTED');

    const fin1 = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(fin1.exitCode, 0);
    assert.equal(fin1.json.branchDeleted, true);
    assert.equal(/git checkout/.test(fin1.json.nextStep), false);
    const fin2 = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(fin2.exitCode, 0);
    assert.equal(fin2.json.branchDeleted, false);
  });

  it('stops with MAX_LOOPS on rejection path when maxLoops < patience', async () => {
    const repo = createRepo();
    const initMax = await initFastRun(repo, 'max-loops', ['--patience', '5', '--max-loops', '1']);
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(initMax.json.worktreePath, 'src', 'app.mjs'), 'export const value = 120;\n');
    const evMax = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'only loop'], { cwd: repo.root });
    assert.equal(evMax.exitCode, 1);
    assert.equal(evMax.json.status, 'STOPPED');
    assert.equal(evMax.json.stopReason, 'MAX_LOOPS');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('halts with REVERT_FAILED when performSelectiveRevert detects post-revert mismatch', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'revert-fail', ['--freeze', 'tests']);
    assert.equal(init.exitCode, 0, init.stdout);
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    const statePath = path.join(repo.logDir, 'state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    state.freezeManifest.entries['tests/app.test.mjs'].sha256 = '0'.repeat(64);
    writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
    writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 120;\n');
    const ev = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'trigger revert fail'], { cwd: repo.root });
    assert.equal(ev.exitCode, 4);
    assert.equal(ev.json.haltCode, 'REVERT_FAILED');
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('releases .lock after thrown errors in init, begin-loop, eval-loop, and finish', async () => {
    const repo = createRepo();
    const badInit = await initFastRun(repo, 'lock-release-init', ['--freeze', 'missing-file.mjs']);
    assert.equal(badInit.exitCode, 4);
    assert.equal(fs.existsSync(path.join(repo.logDir, '.lock')), false);

    const init = await initFastRun(repo, 'lock-release-run');
    assert.equal(init.exitCode, 0, init.stdout);

    // begin-loop throws DIRTY_WORKTREE
    writeFile(path.join(init.json.worktreePath, 'dirty.txt'), 'd');
    const badBegin = await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(badBegin.exitCode, 4);
    assert.equal(badBegin.json.error.code, 'DIRTY_WORKTREE');
    assert.equal(fs.existsSync(path.join(repo.logDir, '.lock')), false);
    fs.unlinkSync(path.join(init.json.worktreePath, 'dirty.txt'));

    // eval-loop throws INVALID_STATE when not LOOP_ACTIVE
    const badEval = await execGate(['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'no begin'], { cwd: repo.root });
    assert.equal(badEval.exitCode, 4);
    assert.equal(badEval.json.error.code, 'INVALID_STATE');
    assert.equal(fs.existsSync(path.join(repo.logDir, '.lock')), false);

    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);

    // finish throws STATE_INVALID on malformed state.json
    const badFinishRepo = createRepo();
    fs.mkdirSync(badFinishRepo.logDir, { recursive: true });
    writeFile(path.join(badFinishRepo.logDir, 'state.json'), '{"bad":true}\n');
    const badFin = await execGate(['finish', '--log-dir', badFinishRepo.logDir], { cwd: badFinishRepo.root });
    assert.equal(badFin.exitCode, 4);
    assert.equal(badFin.json.error.code, 'STATE_INVALID');
    assert.equal(fs.existsSync(path.join(badFinishRepo.logDir, '.lock')), false);
  });

  it('redacts prefix secrets and multi-line PEM blocks and enforces 0700/0600 permissions', async () => {
    const repo = createRepo();
    const tok1 = fakePrefixToken('ghp_');
    const tok2 = fakePrefixToken('ghp_');
    const pem = fakePemBlock();
    const init = await initFastRun(repo, 'redact-run', [
      '--guardrail-cmd',
      'node -e "const fs=require(\'fs\');if(fs.readFileSync(\'src/app.mjs\',\'utf8\').includes(\'FAIL\')){console.error(process.env.TEST_SECRET);process.exit(1);}"',
    ]);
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
  });

  it('redacts truncated leading PEM key body before a dangling END PRIVATE KEY marker', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'redact-dangling-pem', [
      '--guardrail-cmd',
      'node -e "const fs=require(\'fs\');if(fs.readFileSync(\'src/app.mjs\',\'utf8\').includes(\'FAIL\')){console.error(process.env.HC_TEST_PAYLOAD);process.exit(1);}"',
    ]);
    assert.equal(init.exitCode, 0);
    await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root });
    writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 1; // FAIL\n');
    const danglingPemPayload = fakeDanglingPemTail();
    const ev = await execGate(
      ['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'dangling pem'],
      { cwd: repo.root, env: { ...process.env, HC_TEST_PAYLOAD: danglingPemPayload } },
    );
    assert.equal(ev.exitCode, 1);
    const logContent = fs.readFileSync(path.join(repo.logDir, 'experiment-log.md'), 'utf8');
    assert.equal(logContent.includes('truncatedKeyBodySecret1'), false);
    assert.equal(logContent.includes('truncatedKeyBodySecret2'), false);
    assert.equal(logContent.includes('after-pem'), true);
    assert.equal((await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root })).exitCode, 0);
  });

  it('rejects symlinked state.json with STATE_SYMLINK', async (t) => {
    const repo = createRepo();
    const symDir = makeTempDir('hc-sym-state-');
    const targetFile = path.join(makeTempDir('hc-sym-tgt-'), 'real.json');
    writeFile(targetFile, '{"schemaVersion":1}\n');
    if (trySymlink(targetFile, path.join(symDir, 'state.json'), 'file', t)) {
      const rSym = await execGate(['status', '--log-dir', symDir], { cwd: repo.root });
      assert.equal(rSym.exitCode, 4);
      assert.equal(rSym.json.error.code, 'STATE_SYMLINK');
    }
  });

  it('rejects symlinked experiment-log.md with LOG_SYMLINK', async (t) => {
    const repo = createRepo();
    const targetFile = path.join(makeTempDir('hc-sym-tgt-'), 'real.md');
    writeFile(targetFile, 'target\n');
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
    const init = await initFastRun(repo, 'cleanup-inc');
    assert.equal(init.exitCode, 0);
    const realWt = init.json.worktreePath;
    const decoyDir = makeTempDir('hc-decoy-');
    writeFile(path.join(decoyDir, 'sentinel.txt'), 'keep');
    git(repo.root, ['worktree', 'remove', '--force', realWt]);
    if (!trySymlink(decoyDir, realWt, 'dir', t)) return;

    const finBad = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(finBad.exitCode, 4);
    assert.equal(finBad.json.status, 'CLEANUP_INCOMPLETE');
    assert.equal(finBad.json.haltCode, 'CLEANUP_INCOMPLETE');
    assert.equal(finBad.json.branchDeleted, false);
    assert.ok(finBad.json.manualCommands.length >= 2);
    assert.equal(fs.existsSync(path.join(decoyDir, 'sentinel.txt')), true);
    assert.equal(git(repo.root, ['show-ref', '--verify', 'refs/heads/hill-climb/cleanup-inc']).trim().length > 0, true);

    fs.unlinkSync(realWt);
    const finOk = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(finOk.exitCode, 0);
    assert.equal(finOk.json.status, 'STOPPED');
    assert.equal(finOk.json.haltCode, null);
    assert.equal(finOk.json.branchDeleted, true);
  });

  it('reports CLEANUP_INCOMPLETE when git branch -D fails during finish, then recovers cleanly', async () => {
    const repo = createRepo();
    const init = await initFastRun(repo, 'branch-del-fail');
    assert.equal(init.exitCode, 0, init.stdout);
    const realWt = init.json.worktreePath;
    git(repo.root, ['worktree', 'remove', '--force', realWt]);
    git(repo.root, ['checkout', 'hill-climb/branch-del-fail']);

    const finFail = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(finFail.exitCode, 4);
    assert.equal(finFail.json.status, 'CLEANUP_INCOMPLETE');
    assert.equal(finFail.json.haltCode, 'CLEANUP_INCOMPLETE');
    assert.equal(finFail.json.branchDeleted, false);
    assert.equal(/absent/i.test(finFail.json.summary), false);
    assert.ok(finFail.json.manualCommands.some((cmd) => cmd.includes('branch -D')));

    git(repo.root, ['checkout', 'main']);
    const finOk = await execGate(['finish', '--log-dir', repo.logDir], { cwd: repo.root });
    assert.equal(finOk.exitCode, 0);
    assert.equal(finOk.json.status, 'STOPPED');
    assert.equal(finOk.json.haltCode, null);
    assert.equal(finOk.json.branchDeleted, true);
  });

  it(
    'handles SIGTERM during eval-loop with inline finish, single JSON envelope, and exit 4',
    { skip: process.platform === 'win32' && 'POSIX SIGTERM signal delivery test; covered on POSIX CI' },
    async () => {
      const markerDir = makeTempDir('hc-sigterm-');
      const readyMarker = path.join(markerDir, 'ready.txt');
      const childSurvived = path.join(markerDir, 'survived.txt');
      const repo = createRepo({
        files: {
          'guardrail.mjs': [
            "import { spawn } from 'node:child_process';",
            "import fs from 'node:fs';",
            "if (fs.readFileSync('src/app.mjs', 'utf8').includes('SLOW')) {",
            `  const child = spawn(process.execPath, ['-e', "setTimeout(()=>require('fs').writeFileSync(process.env.HC_SURVIVED,'alive'),1500)"], { stdio: 'ignore' });`,
            '  child.on("error", () => {});',
            "  fs.writeFileSync(process.env.HC_READY, '1');",
            '  setTimeout(() => process.exit(0), 5000);',
            '}',
            '',
          ].join('\n'),
        },
      });
      const env = { ...process.env, HC_READY: readyMarker, HC_SURVIVED: childSurvived };
      const init = await initFastRun(repo, 'sigterm-eval', ['--guardrail-cmd', 'node guardrail.mjs'], { env });
      assert.equal(init.exitCode, 0, init.stdout);
      await execGate(['begin-loop', '--log-dir', repo.logDir], { cwd: repo.root, env });
      writeFile(path.join(init.json.worktreePath, 'src', 'app.mjs'), 'export const value = 50; // SLOW\n');

      const { child, done } = spawnGateAsync(
        ['eval-loop', '--log-dir', repo.logDir, '--hypothesis', 'interrupted'],
        { cwd: repo.root, env },
      );
      await waitForFile(readyMarker);
      child.kill('SIGTERM');
      const res = await done;

      assert.equal(res.exitCode, 4, res.stdout + res.stderr);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.status, 'STOPPED');
      assert.equal(parsed.stopReason, 'INTERRUPTED');
      assert.equal(parsed.haltCode, null);
      assert.equal(parsed.branchDeleted, true);
      assert.equal(parsed.interrupted, true);
      assert.equal(parsed.signal, 'SIGTERM');
      assert.equal(fs.existsSync(path.join(repo.logDir, '.lock')), false);
      assert.deepEqual(getLinkedWorktrees(repo.root), []);

      await new Promise((r) => setTimeout(r, 1700));
      assert.equal(fs.existsSync(childSurvived), false, 'child process should have been killed on SIGTERM');
    },
  );

  it(
    'handles SIGINT during init Loop 0 with inline finish, single JSON envelope, and exit 4',
    { skip: process.platform === 'win32' && 'POSIX SIGINT signal delivery test; covered on POSIX CI' },
    async () => {
      const markerDir = makeTempDir('hc-sigint-');
      const readyMarker = path.join(markerDir, 'ready.txt');
      const repo = createRepo({
        files: {
          'guardrail.mjs': [
            "import fs from 'node:fs';",
            "fs.writeFileSync(process.env.HC_READY, '1');",
            'setTimeout(() => process.exit(0), 5000);',
            '',
          ].join('\n'),
        },
      });
      const env = { ...process.env, HC_READY: readyMarker };
      const { child, done } = spawnGateAsync(
        [
          'init',
          '--direction',
          'min',
          '--slug',
          'sigint-init',
          '--bench-cmd',
          'node bench.mjs',
          '--guardrail-cmd',
          'node guardrail.mjs',
          '--runs',
          '1',
          '--warmup',
          '0',
          '--log-dir',
          repo.logDir,
        ],
        { cwd: repo.root, env },
      );
      await waitForFile(readyMarker);
      child.kill('SIGINT');
      const res = await done;

      assert.equal(res.exitCode, 4, res.stdout + res.stderr);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.status, 'STOPPED');
      assert.equal(parsed.stopReason, 'INTERRUPTED');
      assert.equal(parsed.haltCode, null);
      assert.equal(parsed.branchDeleted, true);
      assert.equal(parsed.interrupted, true);
      assert.equal(parsed.signal, 'SIGINT');
      assert.equal(fs.existsSync(path.join(repo.logDir, '.lock')), false);
      assert.deepEqual(getLinkedWorktrees(repo.root), []);
    },
  );
});

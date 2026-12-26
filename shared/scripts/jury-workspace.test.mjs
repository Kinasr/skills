import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  MAX_FORENSIC_BYTES,
  NONGIT_DEFAULT_IGNORED_DIRS,
  NONGIT_MAX_FILES,
  NONGIT_MAX_FILE_BYTES,
  NONGIT_MAX_SKIPPED_SAMPLES,
  NONGIT_MAX_TOTAL_BYTES,
  buildNongitTargetPrefixes,
  buildNumberedDiff,
  classifyPanel,
  cleanupRun,
  cleanupSnapshotDir,
  prepareRound2Run,
  prepareRun,
  runCli,
  validateOutDir,
  verifySeat,
} from './jury-workspace.mjs';
import { runSnapshot } from './security-guard.mjs';
import { EXIT_CODES, SCHEMA_VERSION } from './test-guards-lib.mjs';
import { verifyRound1Output } from './verify-citations.mjs';

const CLI_PATH = fileURLToPath(new URL('./jury-workspace.mjs', import.meta.url));
const tempPaths = [];
const runRoots = [];

function trackTemp(p) {
  tempPaths.push(p);
  return p;
}

function makeTempDir(prefix = 'jw-fixture-') {
  return trackTemp(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix)));
}

function trackRunRoot(p) {
  runRoots.push(p);
  return p;
}

afterEach(async () => {
  while (runRoots.length > 0) {
    const rr = runRoots.pop();
    try {
      await cleanupRun({ runRoot: rr });
    } catch {
      try {
        fs.rmSync(rr, { recursive: true, force: true });
      } catch {
        // Best-effort test teardown.
      }
    }
  }
  while (tempPaths.length > 0) {
    const p = tempPaths.pop();
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // Best-effort test teardown.
    }
  }
});

function git(cwd, args, { allowFail = false, env } = {}) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(env ? { env } : {}),
  });
  if (!allowFail) {
    assert.equal(res.status, 0, `git ${args.join(' ')} failed (${res.status}): ${res.stderr}`);
  }
  return res;
}

function writeFile(dir, relPath, content) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function writeBinary(dir, relPath, buffer) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, buffer);
  return full;
}

function initRepo({ branch = 'main', commit = true } = {}) {
  const dir = makeTempDir();
  git(dir, ['init', '-b', branch]);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  if (commit) {
    writeFile(dir, 'README.md', '# Fixture\n');
    writeFile(dir, 'src/app.mjs', 'export function greet(name) {\n  return `hi ${name}`;\n}\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'chore: initial commit']);
  }
  return dir;
}

function createMemoryStream() {
  let buf = '';
  return {
    stream: {
      write(chunk) {
        buf += String(chunk);
      },
    },
    read() {
      return buf;
    },
  };
}

function trySymlink(target, linkPath, type = 'dir') {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
      return false;
    }
    throw err;
  }
}

function runSubprocess(argv) {
  return spawnSync(process.execPath, [CLI_PATH, ...argv], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('jury-workspace: git lifecycle and isolation', () => {
  it('prepares standalone clones without origin remote, verifies CLEAN and DISQUALIFIED_WRITE with bounded forensics, and cleans external snapshots', async () => {
    const repo = initRepo();
    const headSha = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
    const origStatus = git(repo, ['status', '--porcelain=v1', '-z', '-uall']).stdout;

    const prep = await prepareRun({ mode: 'git', seats: 2, cwd: repo });
    assert.equal(prep.exitCode, EXIT_CODES.OK);
    assert.equal(prep.payload.status, 'PREPARED');
    assert.equal(prep.payload.schema, SCHEMA_VERSION);
    assert.equal(prep.payload.head, headSha);
    assert.ok(prep.payload.cleanupCommand.includes('cleanup --run-root'));
    assert.equal('r1SnapshotPath' in prep.payload.seats[0], false);

    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    if (process.platform !== 'win32') {
      const mode = fs.statSync(runRoot).mode & 0o777;
      assert.equal(mode, 0o700);
    }

    const meta = JSON.parse(fs.readFileSync(path.join(runRoot, 'meta.json'), 'utf8'));
    assert.equal(meta.schema, 1);
    assert.equal(meta.mode, 'git');
    assert.equal(meta.seats.length, 2);
    assert.ok(fs.existsSync(meta.seats[0].r1SnapshotPath));
    assert.ok(fs.existsSync(meta.seats[1].r1SnapshotPath));

    for (const seat of meta.seats) {
      const ws = path.join(runRoot, seat.workspace);
      assert.equal(git(ws, ['remote']).stdout.trim(), '');
      assert.equal(git(ws, ['rev-parse', 'HEAD']).stdout.trim(), headSha);
    }

    // Mutate Seat 2 heavily to exercise bounded <= 4 KiB forensics.
    const seat2Ws = path.join(runRoot, meta.seats[1].workspace);
    const bigContent = `${'x'.repeat(200)}\n`.repeat(50);
    writeFile(seat2Ws, 'src/app.mjs', `export const mutated = true;\n${bigContent}`);
    writeFile(seat2Ws, 'stray-file.txt', bigContent);

    const v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    assert.equal(v1.exitCode, EXIT_CODES.OK);
    assert.equal(v1.payload.status, 'CLEAN');
    assert.equal(v1.payload.guardExitCode, 0);
    assert.equal(fs.existsSync(path.dirname(meta.seats[0].r1SnapshotPath)), false);

    const v2 = await verifySeat({ runRoot, seatId: 'seat-2', round: 1 });
    assert.equal(v2.exitCode, EXIT_CODES.FAIL);
    assert.notEqual(v2.exitCode, 2);
    assert.equal(v2.payload.status, 'DISQUALIFIED_WRITE');
    assert.equal(v2.payload.guardExitCode, 2);
    assert.ok(v2.payload.guardFindings.length > 0);
    assert.ok(v2.payload.forensic.excerpt.includes('src/app.mjs') || v2.payload.forensic.excerpt.includes('READONLY_'));
    assert.ok(Buffer.byteLength(v2.payload.forensic.excerpt, 'utf8') <= MAX_FORENSIC_BYTES);
    assert.equal(fs.existsSync(path.dirname(meta.seats[1].r1SnapshotPath)), false);

    // Original repo must be completely untouched.
    assert.equal(git(repo, ['status', '--porcelain=v1', '-z', '-uall']).stdout, origStatus);
    assert.equal(git(repo, ['rev-parse', 'HEAD']).stdout.trim(), headSha);

    const cleaned = await cleanupRun({ runRoot });
    assert.equal(cleaned.exitCode, EXIT_CODES.OK);
    assert.equal(cleaned.payload.status, 'CLEANED');
    assert.equal(fs.existsSync(runRoot), false);
  });

  it('disables configured filter.* drivers (including process) during forensic capture without changing file size', async () => {
    const repo = initRepo();
    const fixtureDir = makeTempDir();
    const markerFile = path.join(fixtureDir, 'filter-ran.txt');
    const hookScript = writeFile(
      fixtureDir,
      'evil-filter.mjs',
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(markerFile)}, 'ran');\n`,
    );
    const prep = await prepareRun({ mode: 'git', seats: 2, cwd: repo });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    const meta = JSON.parse(fs.readFileSync(path.join(runRoot, 'meta.json'), 'utf8'));
    const seat1Ws = path.join(runRoot, meta.seats[0].workspace);
    const cmd = `node "${hookScript.replace(/\\/g, '/')}"`;
    writeFile(seat1Ws, '.gitattributes', '*.mjs filter=evil\n');
    git(seat1Ws, ['config', '--local', 'filter.evil.clean', cmd]);
    git(seat1Ws, ['config', '--local', 'filter.evil.smudge', cmd]);
    git(seat1Ws, ['config', '--local', 'filter.evil.process', cmd]);
    const appPath = path.join(seat1Ws, 'src/app.mjs');
    const origContent = fs.readFileSync(appPath, 'utf8');
    // Modify content without changing byte length so git must inspect content (not short-circuit on size).
    const sameSizeContent = origContent.length > 0
      ? `${origContent[0] === 'x' ? 'y' : 'x'}${origContent.slice(1)}`
      : origContent;
    fs.writeFileSync(appPath, sameSizeContent, 'utf8');
    assert.equal(Buffer.byteLength(sameSizeContent, 'utf8'), Buffer.byteLength(origContent, 'utf8'));

    // Stub runVerify so this tests jury-workspace captureForensics directly (security-guard.mjs is out of scope for PR #67).
    const res = await verifySeat({
      runRoot,
      seatId: 'seat-1',
      round: 1,
      _securityGuard: {
        async runVerify() {
          return {
            guardExitCode: 2,
            status: 'REVIEWER_WRITE',
            findings: [{ code: 'READONLY_STATUS_DRIFT' }],
          };
        },
      },
    });
    assert.equal(res.exitCode, EXIT_CODES.FAIL);
    assert.equal(res.payload.status, 'DISQUALIFIED_WRITE');
    assert.equal(fs.existsSync(markerFile), false);
  });

  it('stages .jury-diff.patch before runSnapshot so staged diff seats verify CLEAN and detect tampering', async () => {
    const repo = initRepo();
    const baseSha = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
    writeFile(repo, 'src/app.mjs', 'export const ok = 2;\n');
    git(repo, ['add', 'src/app.mjs']);
    git(repo, ['commit', '-m', 'second commit']);

    const prep = await prepareRun({
      mode: 'git',
      seats: 2,
      cwd: repo,
      diffBase: baseSha,
      stageDiff: true,
    });
    assert.equal(prep.exitCode, EXIT_CODES.OK);
    assert.equal(prep.payload.diffStaged, true);
    assert.ok(prep.payload.diffBytes > 0);
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    const meta = JSON.parse(fs.readFileSync(path.join(runRoot, 'meta.json'), 'utf8'));
    const seat1Patch = path.join(runRoot, meta.seats[0].workspace, '.jury-diff.patch');
    const seat2Patch = path.join(runRoot, meta.seats[1].workspace, '.jury-diff.patch');
    assert.ok(fs.existsSync(seat1Patch));
    assert.ok(fs.existsSync(seat2Patch));

    const v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    assert.equal(v1.exitCode, EXIT_CODES.OK);
    assert.equal(v1.payload.status, 'CLEAN');

    fs.appendFileSync(seat2Patch, '\n// tampered\n', 'utf8');
    const v2 = await verifySeat({ runRoot, seatId: 'seat-2', round: 1 });
    assert.equal(v2.exitCode, EXIT_CODES.FAIL);
    assert.equal(v2.payload.status, 'DISQUALIFIED_WRITE');
  });

  it('drains late snapshots when a signal arrives during async runSnapshot in prepareRun', async () => {
    const repo = initRepo();
    const prevExitCode = process.exitCode;
    let lateSnapshotPath = null;
    try {
      await assert.rejects(
        () =>
          prepareRun({
            mode: 'git',
            seats: 2,
            cwd: repo,
            _securityGuard: {
              async runSnapshot({ cwd, mode }) {
                const snap = await runSnapshot({ cwd, mode });
                lateSnapshotPath = snap.snapshotPath;
                process.emit('SIGINT', 'SIGINT');
                return snap;
              },
            },
          }),
        (err) => err.code === 'INTERRUPTED',
      );
      assert.ok(lateSnapshotPath);
      assert.equal(fs.existsSync(path.dirname(lateSnapshotPath)), false);
    } finally {
      process.exitCode = prevExitCode;
    }
  });

  it('marks r1Status ERROR, cleans snapshot, and preserves foreign GuardError code on non-NOT_A_GIT_REPO guard error', async () => {
    const repo = initRepo();
    const prep = await prepareRun({ mode: 'git', seats: 2, cwd: repo });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    const meta = JSON.parse(fs.readFileSync(path.join(runRoot, 'meta.json'), 'utf8'));
    const snapPath = meta.seats[0].r1SnapshotPath;
    class ForeignGuardError extends Error {
      constructor(code, message, exitCode) {
        super(message);
        this.code = code;
        this.exitCode = exitCode;
      }
    }

    await assert.rejects(
      () =>
        verifySeat({
          runRoot,
          seatId: 'seat-1',
          round: 1,
          _securityGuard: {
            async runVerify() {
              throw new ForeignGuardError('INVALID_SNAPSHOT', 'Synthetic snapshot failure', EXIT_CODES.ERROR);
            },
          },
        }),
      (err) => err.code === 'INVALID_SNAPSHOT',
    );
    assert.equal(fs.existsSync(path.dirname(snapPath)), false);
    const updatedMeta = JSON.parse(fs.readFileSync(path.join(runRoot, 'meta.json'), 'utf8'));
    assert.equal(updatedMeta.seats[0].r1Status, 'ERROR');

    // Also verify runCli preserves the foreign GuardError code when real security-guard rejects a bad snapshot.
    const seat2SnapPath = meta.seats[1].r1SnapshotPath;
    fs.writeFileSync(seat2SnapPath, '{corrupt json', 'utf8');
    const out = createMemoryStream();
    const err = createMemoryStream();
    const code = await runCli(
      ['verify', '--run-root', runRoot, '--seat', 'seat-2', '--round', '1', '--json'],
      { stdout: out.stream, stderr: err.stream },
    );
    assert.equal(code, EXIT_CODES.ERROR);
    const env = JSON.parse(out.read());
    assert.notEqual(env.error.code, 'INTERNAL_ERROR');
    assert.equal(fs.existsSync(path.dirname(seat2SnapPath)), false);
  });

  it('maps NOT_A_GIT_REPO and BARE_REPO_UNSUPPORTED GuardErrors from corrupted seat .git to DISQUALIFIED_WRITE and cleans snapshots', async () => {
    const repo = initRepo();
    const prep = await prepareRun({ mode: 'git', seats: 2, cwd: repo });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    const meta = JSON.parse(fs.readFileSync(path.join(runRoot, 'meta.json'), 'utf8'));
    // Corrupt Seat 1 by removing .git completely -> NOT_A_GIT_REPO.
    const seat1Ws = path.join(runRoot, meta.seats[0].workspace);
    fs.rmSync(path.join(seat1Ws, '.git'), { recursive: true, force: true });

    const v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    assert.equal(v1.exitCode, EXIT_CODES.FAIL);
    assert.equal(v1.payload.status, 'DISQUALIFIED_WRITE');
    assert.deepEqual(v1.payload.guardFindings, ['NOT_A_GIT_REPO']);
    assert.ok(v1.payload.forensic.excerpt.includes('128'));
    assert.equal(fs.existsSync(path.dirname(meta.seats[0].r1SnapshotPath)), false);

    // Corrupt Seat 2 by flipping core.bare = true -> BARE_REPO_UNSUPPORTED.
    const seat2Ws = path.join(runRoot, meta.seats[1].workspace);
    git(seat2Ws, ['config', '--local', 'core.bare', 'true']);

    const v2 = await verifySeat({ runRoot, seatId: 'seat-2', round: 1 });
    assert.equal(v2.exitCode, EXIT_CODES.FAIL);
    assert.equal(v2.payload.status, 'DISQUALIFIED_WRITE');
    assert.deepEqual(v2.payload.guardFindings, ['BARE_REPO_UNSUPPORTED']);
    assert.equal(fs.existsSync(path.dirname(meta.seats[1].r1SnapshotPath)), false);
  });

  it('rejects duplicate verify calls with ALREADY_VERIFIED', async () => {
    const repo = initRepo();
    const prep = await prepareRun({ mode: 'git', seats: 2, cwd: repo });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    await assert.rejects(
      () => verifySeat({ runRoot, seatId: 'seat-1', round: 1 }),
      (err) => err.code === 'ALREADY_VERIFIED' && err.exitCode === EXIT_CODES.FAIL,
    );
  });

  it('rejects dirty worktrees (modified and untracked) with DIRTY_WORKTREE and creates no run root', async () => {
    const repo = initRepo();
    writeFile(repo, 'README.md', '# Dirty\n');
    await assert.rejects(
      () => prepareRun({ mode: 'git', seats: 2, cwd: repo }),
      (err) =>
        err.code === 'DIRTY_WORKTREE' &&
        err.exitCode === EXIT_CODES.FAIL &&
        err.message.includes('git commit') &&
        err.message.includes('git stash push -u'),
    );

    git(repo, ['checkout', '--', 'README.md']);
    writeFile(repo, 'untracked.txt', 'hello\n');
    await assert.rejects(
      () => prepareRun({ mode: 'git', seats: 2, cwd: repo }),
      (err) => err.code === 'DIRTY_WORKTREE' && err.exitCode === EXIT_CODES.FAIL,
    );
  });

  it('rejects unborn HEAD with UNBORN_HEAD', async () => {
    const repo = initRepo({ commit: false });
    await assert.rejects(
      () => prepareRun({ mode: 'git', seats: 2, cwd: repo }),
      (err) => err.code === 'UNBORN_HEAD' && err.exitCode === EXIT_CODES.FAIL,
    );
  });

  it('supports detached HEAD source repos', async () => {
    const repo = initRepo();
    const sha = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
    git(repo, ['checkout', '--detach', sha]);

    const prep = await prepareRun({ mode: 'git', seats: 2, cwd: repo });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);
    assert.equal(prep.payload.head, sha);

    const v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    assert.equal(v1.payload.status, 'CLEAN');
  });

  it('supports linked git worktree as clone source', async () => {
    const repo = initRepo();
    const worktreeDir = path.join(makeTempDir(), 'linked-wt');
    git(repo, ['worktree', 'add', '-b', 'wt-branch', worktreeDir, 'HEAD']);
    writeFile(worktreeDir, 'src/wt.mjs', 'export const wt = 1;\n');
    git(worktreeDir, ['add', 'src/wt.mjs']);
    git(worktreeDir, ['commit', '-m', 'feat: worktree commit']);
    const wtHead = git(worktreeDir, ['rev-parse', 'HEAD']).stdout.trim();

    const prep = await prepareRun({ mode: 'git', seats: 2, cwd: worktreeDir });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);
    assert.equal(prep.payload.head, wtHead);

    const v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    assert.equal(v1.payload.status, 'CLEAN');
  });

  it('handles shallow clone sources (file:// URL + --depth 1) with --no-local and fails clearly on missing shallow --base', async () => {
    const origin = initRepo();
    writeFile(origin, 'src/second.mjs', 'export const two = 2;\n');
    git(origin, ['add', 'src/second.mjs']);
    git(origin, ['commit', '-m', 'feat: second commit']);
    const firstSha = git(origin, ['rev-parse', 'HEAD~1']).stdout.trim();

    const shallowDir = path.join(makeTempDir(), 'shallow');
    git(path.dirname(shallowDir), ['clone', '--depth', '1', pathToFileURL(origin).href, shallowDir]);
    assert.equal(git(shallowDir, ['rev-parse', '--is-shallow-repository']).stdout.trim(), 'true');

    const prep = await prepareRun({ mode: 'git', seats: 2, cwd: shallowDir });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);
    assert.equal(prep.payload.isShallow, true);

    const v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    assert.equal(v1.payload.status, 'CLEAN');

    await assert.rejects(
      () => prepareRun({ mode: 'git', seats: 2, cwd: shallowDir, diffBase: firstSha }),
      (err) =>
        (err.code === 'INVALID_REF' || err.code === 'NO_MERGE_BASE') &&
        err.exitCode === EXIT_CODES.FAIL &&
        /shallow/i.test(err.message),
    );
  });

  it('validates --target paths against normalizeRepoPath, symlinks, and HEAD', async () => {
    const repo = initRepo();
    writeFile(repo, '.gitignore', 'ignored.txt\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-m', 'chore: gitignore']);
    writeFile(repo, 'ignored.txt', 'local only\n');

    const ok = await prepareRun({ mode: 'git', seats: 2, cwd: repo, targets: ['src/app.mjs', 'src/'] });
    trackRunRoot(ok.payload.runRoot);
    assert.deepEqual(ok.payload.targets, ['src/app.mjs', 'src']);

    await assert.rejects(
      () => prepareRun({ mode: 'git', seats: 2, cwd: repo, targets: ['../escape.mjs'] }),
      (err) => err.code === 'INVALID_TARGET' && err.exitCode === EXIT_CODES.FAIL,
    );
    await assert.rejects(
      () => prepareRun({ mode: 'git', seats: 2, cwd: repo, targets: ['missing.mjs'] }),
      (err) => err.code === 'TARGET_NOT_FOUND' && err.exitCode === EXIT_CODES.FAIL,
    );
    await assert.rejects(
      () => prepareRun({ mode: 'git', seats: 2, cwd: repo, targets: ['ignored.txt'] }),
      (err) => err.code === 'TARGET_NOT_FOUND' && err.exitCode === EXIT_CODES.FAIL,
    );
  });

  it('rolls back external snapshots and runRoot when prepare fails midway', async () => {
    const repo = initRepo();
    const captured = [];
    const before = new Set(fs.readdirSync(fs.realpathSync(os.tmpdir())));
    await assert.rejects(
      () =>
        prepareRun({
          mode: 'git',
          seats: 2,
          cwd: repo,
          _securityGuard: {
            async runSnapshot(opts) {
              if (captured.length === 1) {
                throw new Error('simulated snapshot failure');
              }
              const res = await runSnapshot(opts);
              captured.push(res.snapshotPath);
              return res;
            },
          },
        }),
      /simulated snapshot failure/,
    );
    assert.equal(captured.length, 1);
    assert.equal(fs.existsSync(path.dirname(captured[0])), false);
    const after = fs.readdirSync(fs.realpathSync(os.tmpdir()));
    const leaked = after.filter((name) => !before.has(name) && name.startsWith('kinasr-jury-'));
    assert.deepEqual(leaked, []);
  });

  it('restores SIGINT/SIGTERM listener counts after prepareRun and cleanupRun', async () => {
    const repo = initRepo();
    const sigintBefore = process.listenerCount('SIGINT');
    const sigtermBefore = process.listenerCount('SIGTERM');
    const prep = await prepareRun({ mode: 'git', seats: 2, cwd: repo });
    assert.equal(process.listenerCount('SIGINT'), sigintBefore);
    assert.equal(process.listenerCount('SIGTERM'), sigtermBefore);
    await cleanupRun({ runRoot: prep.payload.runRoot });
    assert.equal(process.listenerCount('SIGINT'), sigintBefore);
    assert.equal(process.listenerCount('SIGTERM'), sigtermBefore);
  });
});

describe('jury-workspace: buildNumberedDiff', () => {
  it('uses effectiveBase (not baseSha), emits L<n>/[DEL]/160000/\\ No newline/binary/mode-only, and detects empty diff', async () => {
    const repo = initRepo();
    const subRepo = initRepo();
    const subSha = git(subRepo, ['rev-parse', 'HEAD']).stdout.trim();

    // Base commit files for no-newline, delete, mode change, and binary change.
    writeFile(repo, 'no-newline.txt', 'old-line');
    writeFile(repo, 'deleted.txt', 'gone 1\ngone 2\n');
    writeFile(repo, 'mode-only.sh', '#!/bin/sh\necho hi\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: base fixtures']);

    // Advance main (baseSha) so merge-base differs from baseSha.
    git(repo, ['checkout', '-b', 'feature']);
    writeFile(repo, 'no-newline.txt', 'new-line');
    fs.rmSync(path.join(repo, 'deleted.txt'));
    writeFile(repo, 'src/fake-header.txt', 'diff --git a/x b/x\n@@ -1 +1 @@\n');
    writeBinary(repo, 'asset.bin', Buffer.from([0x00, 0x01, 0x02, 0xff]));
    git(repo, ['add', '-A']);
    git(repo, ['update-index', '--chmod=+x', 'mode-only.sh']);
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(repo, 'mode-only.sh'), 0o755);
    }
    git(repo, ['update-index', '--add', '--cacheinfo', `160000,${subSha},vendor/sub`]);
    git(repo, ['commit', '-m', 'feat: feature changes']);
    const headSha = git(repo, ['rev-parse', 'HEAD']).stdout.trim();

    // Advance main with an unrelated commit so baseSha !== effectiveBase.
    git(repo, ['checkout', 'main']);
    writeFile(repo, 'main-only.txt', 'only on main\n');
    git(repo, ['add', 'main-only.txt']);
    git(repo, ['commit', '-m', 'chore: main moved']);
    const baseSha = git(repo, ['rev-parse', 'main']).stdout.trim();
    const effectiveBase = git(repo, ['merge-base', 'main', 'feature']).stdout.trim();
    assert.notEqual(baseSha, effectiveBase);

    git(repo, ['checkout', 'feature']);
    const diff = buildNumberedDiff(repo, effectiveBase, headSha);
    assert.equal(diff.isEmpty, false);
    assert.equal(diff.patch.includes('main-only.txt'), false);
    assert.ok(diff.patch.includes('L1 | +new-line'));
    assert.ok(diff.patch.includes('[DEL] | -old-line'));
    assert.ok(diff.patch.includes('\\ No newline at end of file'));
    assert.ok(diff.patch.includes('[DEL] | -gone 1'));
    assert.ok(diff.patch.includes('[DEL] | -gone 2'));
    assert.ok(diff.patch.includes('L1 | +diff --git a/x b/x'));
    assert.ok(diff.patch.includes('L2 | +@@ -1 +1 @@'));
    assert.ok(diff.patch.includes('Binary files'));
    assert.ok(diff.patch.includes('new mode 100755'));
    assert.ok(diff.patch.includes('[GITLINK 160000]'));
    assert.equal(/L\d+ \| \+Subproject commit/.test(diff.patch), false);

    // Prepare with --diff writes diff-numbered.patch.
    const prep = await prepareRun({ mode: 'git', seats: 2, cwd: repo, diffBase: 'main' });
    trackRunRoot(prep.payload.runRoot);
    assert.equal(prep.payload.base, effectiveBase);
    assert.equal(prep.payload.diffPath, 'diff-numbered.patch');
    assert.ok(fs.existsSync(path.join(prep.payload.runRoot, 'diff-numbered.patch')));

    // Empty diff fails closed before creating runRoot or clones.
    const emptyRes = buildNumberedDiff(repo, headSha, headSha);
    assert.equal(emptyRes.isEmpty, true);
    assert.equal(emptyRes.patch, '');
    await assert.rejects(
      () => prepareRun({ mode: 'git', seats: 2, cwd: repo, diffBase: 'HEAD' }),
      (err) => err.code === 'EMPTY_DIFF' && err.exitCode === EXIT_CODES.FAIL,
    );
  });
});

describe('jury-workspace: prepare-round2', () => {
  it('reuses verified CLEAN clones, captures new r2SnapshotPath, rejects non-CLEAN seats, and rolls back on error', async () => {
    const repo = initRepo();
    const prep = await prepareRun({ mode: 'git', seats: 3, cwd: repo });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    const metaBefore = JSON.parse(fs.readFileSync(path.join(runRoot, 'meta.json'), 'utf8'));
    const seat1Ws = path.join(runRoot, metaBefore.seats[0].workspace);
    const seat2Ws = path.join(runRoot, metaBefore.seats[1].workspace);
    writeFile(seat2Ws, 'dirty.txt', 'bad write\n');

    await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    await verifySeat({ runRoot, seatId: 'seat-2', round: 1 });
    // Leave seat-3 PENDING.

    await assert.rejects(
      () => prepareRound2Run({ runRoot, seatIds: ['seat-1', 'seat-2'] }),
      (err) => err.code === 'SEAT_NOT_CLEAN' && err.exitCode === EXIT_CODES.FAIL,
    );
    await assert.rejects(
      () => prepareRound2Run({ runRoot, seatIds: ['seat-3'] }),
      (err) => err.code === 'SEAT_NOT_CLEAN' && err.exitCode === EXIT_CODES.FAIL,
    );
    await assert.rejects(
      () => prepareRound2Run({ runRoot, seatIds: ['seat-9'] }),
      (err) => err.code === 'UNKNOWN_SEAT' && err.exitCode === EXIT_CODES.FAIL,
    );

    // Rollback check on snapshot error.
    await assert.rejects(
      () =>
        prepareRound2Run({
          runRoot,
          seatIds: ['seat-1'],
          _securityGuard: {
            async runSnapshot() {
              throw new Error('r2 snap boom');
            },
          },
        }),
      /r2 snap boom/,
    );
    assert.equal(fs.existsSync(path.join(runRoot, 'seats', 'seat-1', 'out-r2')), false);

    // Happy path: reuse seat-1 clone.
    const r2 = await prepareRound2Run({ runRoot, seatIds: ['seat-1'] });
    assert.equal(r2.exitCode, EXIT_CODES.OK);
    assert.equal(r2.payload.status, 'PREPARED_ROUND2');
    assert.equal(r2.payload.seats[0].workspace, metaBefore.seats[0].workspace);
    assert.ok(fs.existsSync(path.join(runRoot, 'seats', 'seat-1', 'out-r2')));

    const metaAfter = JSON.parse(fs.readFileSync(path.join(runRoot, 'meta.json'), 'utf8'));
    assert.notEqual(metaAfter.seats[0].r2SnapshotPath, metaBefore.seats[0].r1SnapshotPath);
    assert.ok(fs.existsSync(metaAfter.seats[0].r2SnapshotPath));

    const v2Clean = await verifySeat({ runRoot, seatId: 'seat-1', round: 2 });
    assert.equal(v2Clean.exitCode, EXIT_CODES.OK);
    assert.equal(v2Clean.payload.status, 'CLEAN');
    assert.ok(fs.existsSync(seat1Ws));
  });
});

describe('jury-workspace: proposal mode', () => {
  it('ignores dirty git state, rejects --diff/--target, passes empty dir, and fails stray file', async () => {
    const repo = initRepo();
    writeFile(repo, 'README.md', '# Dirty repo ignored\n');

    await assert.rejects(
      () => prepareRun({ mode: 'proposal', seats: 2, cwd: repo, diffBase: 'main' }),
      (err) => err.code === 'INVALID_ARGS' && err.exitCode === EXIT_CODES.ERROR,
    );
    await assert.rejects(
      () => prepareRun({ mode: 'proposal', seats: 2, cwd: repo, targets: ['README.md'] }),
      (err) => err.code === 'INVALID_ARGS' && err.exitCode === EXIT_CODES.ERROR,
    );

    const prep = await prepareRun({ mode: 'proposal', seats: 2, cwd: repo });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    const seat2Ws = path.join(runRoot, 'seats', 'seat-2', 'workspace');
    writeFile(seat2Ws, 'stray.md', 'oops\n');

    const v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    assert.equal(v1.exitCode, EXIT_CODES.OK);
    assert.equal(v1.payload.status, 'CLEAN');

    const v2 = await verifySeat({ runRoot, seatId: 'seat-2', round: 1 });
    assert.equal(v2.exitCode, EXIT_CODES.FAIL);
    assert.equal(v2.payload.status, 'DISQUALIFIED_WRITE');
    assert.deepEqual(v2.payload.guardFindings, ['PROPOSAL_DIR_NOT_EMPTY']);

    const cleaned = await cleanupRun({ runRoot });
    assert.equal(cleaned.exitCode, EXIT_CODES.OK);
    assert.equal(cleaned.payload.status, 'CLEANED');
  });

  it('reuses clean empty workspaces in proposal Round 2 and rejects dirty or non-CLEAN seats', async () => {
    const repo = initRepo();
    const prep = await prepareRun({ mode: 'proposal', seats: 3, cwd: repo });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    const seat1Ws = path.join(runRoot, 'seats', 'seat-1', 'workspace');
    const seat2Ws = path.join(runRoot, 'seats', 'seat-2', 'workspace');
    const seat3Ws = path.join(runRoot, 'seats', 'seat-3', 'workspace');

    const r1v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    const r1v2 = await verifySeat({ runRoot, seatId: 'seat-2', round: 1 });
    writeFile(seat3Ws, 'r1-stray.txt', 'disqualified in r1\n');
    const r1v3 = await verifySeat({ runRoot, seatId: 'seat-3', round: 1 });
    assert.equal(r1v1.payload.status, 'CLEAN');
    assert.equal(r1v2.payload.status, 'CLEAN');
    assert.equal(r1v3.payload.status, 'DISQUALIFIED_WRITE');

    // Reject seat-3 (DISQUALIFIED_WRITE in Round 1).
    await assert.rejects(
      () => prepareRound2Run({ runRoot, seatIds: ['seat-1', 'seat-3'] }),
      (err) => err.code === 'SEAT_NOT_CLEAN' && err.exitCode === EXIT_CODES.FAIL,
    );

    // Reject seat-2 if a stray file appeared between Round 1 verify and prepare-round2.
    writeFile(seat2Ws, 'between-rounds.txt', 'tampered\n');
    await assert.rejects(
      () => prepareRound2Run({ runRoot, seatIds: ['seat-2'] }),
      (err) => err.code === 'SEAT_NOT_CLEAN' && err.exitCode === EXIT_CODES.FAIL,
    );
    fs.rmSync(path.join(seat2Ws, 'between-rounds.txt'));

    // Prepare Round 2 for both clean empty seats.
    const r2Prep = await prepareRound2Run({ runRoot, seatIds: ['seat-1', 'seat-2'] });
    assert.equal(r2Prep.exitCode, EXIT_CODES.OK);
    assert.equal(r2Prep.payload.status, 'PREPARED_ROUND2');
    assert.match(r2Prep.payload.summary, /empty workspaces/);
    assert.ok(fs.existsSync(path.join(runRoot, 'seats', 'seat-1', 'out-r2')));
    assert.ok(fs.existsSync(path.join(runRoot, 'seats', 'seat-2', 'out-r2')));

    const metaAfter = JSON.parse(fs.readFileSync(path.join(runRoot, 'meta.json'), 'utf8'));
    assert.equal(metaAfter.seats[0].r2SnapshotPath, null);
    assert.equal(metaAfter.seats[0].r2ManifestPath, null);
    assert.equal(metaAfter.seats[0].r2Status, 'PENDING');

    // Duplicate prepare-round2 rejected.
    await assert.rejects(
      () => prepareRound2Run({ runRoot, seatIds: ['seat-1'] }),
      (err) => err.code === 'ALREADY_PREPARED_R2' && err.exitCode === EXIT_CODES.FAIL,
    );

    // Verify Round 2: seat-1 remains empty (CLEAN), seat-2 writes a file (DISQUALIFIED_WRITE).
    writeFile(seat2Ws, 'r2-stray.md', 'bad write in r2\n');
    const r2v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 2 });
    const r2v2 = await verifySeat({ runRoot, seatId: 'seat-2', round: 2 });
    assert.equal(r2v1.exitCode, EXIT_CODES.OK);
    assert.equal(r2v1.payload.status, 'CLEAN');
    assert.equal(r2v2.exitCode, EXIT_CODES.FAIL);
    assert.equal(r2v2.payload.status, 'DISQUALIFIED_WRITE');
    assert.deepEqual(r2v2.payload.guardFindings, ['PROPOSAL_DIR_NOT_EMPTY']);
    assert.ok(fs.existsSync(seat1Ws));

    const cleaned = await cleanupRun({ runRoot });
    assert.equal(cleaned.exitCode, EXIT_CODES.OK);
    assert.equal(cleaned.payload.status, 'CLEANED');
  });
});

describe('jury-workspace: cleanup and cleanupSnapshotDir guards', () => {
  it('cleans surviving external snapshots and enforces path guards', async () => {
    const repo = initRepo();
    const prep = await prepareRun({ mode: 'git', seats: 2, cwd: repo });
    const { runRoot } = prep.payload;
    const meta = JSON.parse(fs.readFileSync(path.join(runRoot, 'meta.json'), 'utf8'));
    assert.ok(fs.existsSync(meta.seats[0].r1SnapshotPath));
    assert.ok(fs.existsSync(meta.seats[1].r1SnapshotPath));

    // Cleanup without verify removes surviving external snapshots too.
    const cleaned = await cleanupRun({ runRoot });
    assert.equal(cleaned.exitCode, EXIT_CODES.OK);
    assert.equal(cleaned.payload.status, 'CLEANED');
    assert.equal(fs.existsSync(path.dirname(meta.seats[0].r1SnapshotPath)), false);
    assert.equal(fs.existsSync(path.dirname(meta.seats[1].r1SnapshotPath)), false);

    // Guard: outside tmpdir.
    const outsideDir = makeTempDir();
    const fakeSnapDir = path.join(outsideDir, 'kinasr-security-guard-fake');
    fs.mkdirSync(fakeSnapDir, { recursive: true });
    const fakeSnap = path.join(fakeSnapDir, 'snapshot.json');
    fs.writeFileSync(fakeSnap, '{}', 'utf8');
    const rOutside = cleanupSnapshotDir(fakeSnap);
    assert.equal(rOutside.cleaned, false);
    assert.equal(rOutside.reason, 'OUTSIDE_TMPDIR');
    assert.ok(fs.existsSync(fakeSnap));

    // Guard: wrong basename / prefix.
    const tmpReal = fs.realpathSync(os.tmpdir());
    const badPrefixDir = trackTemp(fs.mkdtempSync(path.join(tmpReal, 'other-prefix-')));
    const badPrefixSnap = path.join(badPrefixDir, 'snapshot.json');
    fs.writeFileSync(badPrefixSnap, '{}', 'utf8');
    assert.equal(cleanupSnapshotDir(badPrefixSnap).cleaned, false);
    assert.ok(fs.existsSync(badPrefixSnap));

    const wrongNameDir = trackTemp(fs.mkdtempSync(path.join(tmpReal, 'kinasr-security-guard-')));
    const wrongNameFile = path.join(wrongNameDir, 'other.json');
    fs.writeFileSync(wrongNameFile, '{}', 'utf8');
    assert.equal(cleanupSnapshotDir(wrongNameFile).cleaned, false);
    assert.ok(fs.existsSync(wrongNameFile));

    // Guard: symlinked snapshot dir.
    const symTarget = makeTempDir();
    const symDir = path.join(tmpReal, `kinasr-security-guard-sym-${Date.now()}`);
    if (trySymlink(symTarget, symDir, 'dir')) {
      trackTemp(symDir);
      const rSym = cleanupSnapshotDir(path.join(symDir, 'snapshot.json'));
      assert.equal(rSym.cleaned, false);
      assert.equal(rSym.reason, 'SYMLINK_OR_NOT_DIR');
      assert.ok(fs.existsSync(symTarget));
    }

    // Corrupt meta.json -> CLEANUP_INCOMPLETE (exit 1) with META_UNREADABLE warning.
    const prepCorrupt = await prepareRun({ mode: 'proposal', seats: 2, cwd: repo });
    fs.writeFileSync(path.join(prepCorrupt.payload.runRoot, 'meta.json'), '{not-json', 'utf8');
    const corruptCleaned = await cleanupRun({ runRoot: prepCorrupt.payload.runRoot });
    assert.equal(corruptCleaned.exitCode, EXIT_CODES.FAIL);
    assert.equal(corruptCleaned.payload.status, 'CLEANUP_INCOMPLETE');
    assert.equal(corruptCleaned.payload.metaUnreadable, true);
    assert.equal(corruptCleaned.payload.warningCode, 'META_UNREADABLE');
    assert.equal(fs.existsSync(prepCorrupt.payload.runRoot), false);

    // Cleanup guards on runRoot.
    const wrongRunDir = trackTemp(fs.mkdtempSync(path.join(tmpReal, 'not-jury-')));
    await assert.rejects(
      () => cleanupRun({ runRoot: wrongRunDir }),
      (err) => err.code === 'INVALID_RUN_ROOT' && err.exitCode === EXIT_CODES.FAIL,
    );
    const nestedOutside = path.join(outsideDir, 'kinasr-jury-nested');
    fs.mkdirSync(nestedOutside, { recursive: true });
    await assert.rejects(
      () => cleanupRun({ runRoot: nestedOutside }),
      (err) => err.code === 'INVALID_RUN_ROOT' && err.exitCode === EXIT_CODES.FAIL,
    );
    assert.ok(fs.existsSync(nestedOutside));
    const symRun = path.join(tmpReal, `kinasr-jury-sym-${Date.now()}`);
    if (trySymlink(symTarget, symRun, 'dir')) {
      trackTemp(symRun);
      await assert.rejects(
        () => cleanupRun({ runRoot: symRun }),
        (err) => err.code === 'INVALID_RUN_ROOT' && err.exitCode === EXIT_CODES.FAIL,
      );
    }
  });

  it('reports CLEANUP_INCOMPLETE (exit 1) with surviving paths and manual delete command when snapshot cleanup is refused', async () => {
    const prep = await prepareRun({ mode: 'proposal', seats: 2 });
    const { runRoot } = prep.payload;
    const outsideDir = makeTempDir();
    const fakeSnap = path.join(outsideDir, 'kinasr-security-guard-stuck', 'snapshot.json');
    fs.mkdirSync(path.dirname(fakeSnap), { recursive: true });
    fs.writeFileSync(fakeSnap, '{}', 'utf8');

    const metaPath = path.join(runRoot, 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    meta.seats[0].r1SnapshotPath = fakeSnap;
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');

    const res = await cleanupRun({ runRoot });
    assert.equal(res.exitCode, EXIT_CODES.FAIL);
    assert.equal(res.payload.status, 'CLEANUP_INCOMPLETE');
    assert.ok(res.payload.survivingPaths.includes(path.dirname(fakeSnap)));
    assert.ok(res.payload.manualDeleteCommand.length > 0);
    assert.ok(fs.existsSync(fakeSnap));
  });
});

describe('jury-workspace: validateOutDir', () => {
  it('accepts missing/empty out-of-repo dirs and ancestor symlinks, rejects in-repo, .git, leaf symlink, regular file, and non-empty dir', () => {
    const repo = initRepo();
    const outside = makeTempDir();

    const missingOut = path.join(outside, 'does-not-exist', 'nested');
    const rMissing = validateOutDir({ path: missingOut, repoCwd: repo });
    assert.equal(rMissing.exitCode, EXIT_CODES.OK);
    assert.equal(rMissing.payload.status, 'VALID');
    assert.equal(rMissing.payload.exists, false);

    const emptyOut = path.join(outside, 'empty');
    fs.mkdirSync(emptyOut);
    const rEmpty = validateOutDir({ path: emptyOut, repoCwd: repo });
    assert.equal(rEmpty.exitCode, EXIT_CODES.OK);
    assert.equal(rEmpty.payload.exists, true);

    // Sibling prefix (repo-extra) must NOT be falsely rejected.
    const sibling = `${repo}-extra`;
    assert.equal(validateOutDir({ path: sibling, repoCwd: repo }).exitCode, EXIT_CODES.OK);

    // In-repo (existing, missing nested, and .git).
    assert.throws(
      () => validateOutDir({ path: path.join(repo, 'out-nested', 'sub'), repoCwd: repo }),
      (err) => err.code === 'OUT_DIR_IN_REPO' && err.exitCode === EXIT_CODES.FAIL,
    );
    assert.throws(
      () => validateOutDir({ path: path.join(repo, '.git', 'jury-out'), repoCwd: repo }),
      (err) => err.code === 'OUT_DIR_IN_REPO' && err.exitCode === EXIT_CODES.FAIL,
    );

    // Regular file.
    const regFile = writeFile(outside, 'file.txt', 'hello\n');
    assert.throws(
      () => validateOutDir({ path: regFile }),
      (err) => err.code === 'INVALID_OUT_DIR' && err.exitCode === EXIT_CODES.FAIL,
    );

    // Non-empty dir.
    const nonEmpty = path.join(outside, 'non-empty');
    writeFile(nonEmpty, 'item.txt', 'x');
    assert.throws(
      () => validateOutDir({ path: nonEmpty }),
      (err) => err.code === 'OUT_DIR_NOT_EMPTY' && err.exitCode === EXIT_CODES.FAIL,
    );

    // Leaf symlink (to empty dir and dangling).
    const leafLink = path.join(outside, 'leaf-link');
    if (trySymlink(emptyOut, leafLink, 'dir')) {
      assert.throws(
        () => validateOutDir({ path: leafLink }),
        (err) => err.code === 'SYMLINK_REJECTED' && err.exitCode === EXIT_CODES.FAIL,
      );
    }
    const danglingLink = path.join(outside, 'dangling-link');
    if (trySymlink(path.join(outside, 'missing-target'), danglingLink, 'dir')) {
      assert.throws(
        () => validateOutDir({ path: danglingLink }),
        (err) => err.code === 'SYMLINK_REJECTED' && err.exitCode === EXIT_CODES.FAIL,
      );
      // Dangling symlink as nearest existing ancestor (missing child below it).
      assert.throws(
        () => validateOutDir({ path: path.join(danglingLink, 'nested-child') }),
        (err) => err.code === 'SYMLINK_REJECTED' && err.exitCode === EXIT_CODES.FAIL,
      );
    }

    // Ancestor symlink (macOS /var -> /private/var or /tmp -> /private/tmp).
    if (process.platform === 'darwin' && fs.existsSync('/var/folders')) {
      const macPath = `/var/folders/kinasr-jury-nonexistent-${Date.now()}/out`;
      const rMac = validateOutDir({ path: macPath });
      assert.equal(rMac.exitCode, EXIT_CODES.OK);
      assert.ok(rMac.payload.path.startsWith('/private/var/folders/'));
    }
  });
});

describe('jury-workspace: classifyPanel', () => {
  it('encodes empty model as null and emits all 4 canonical diversity badge forms', () => {
    const cross = classifyPanel({ models: ['claude-sonnet-4', 'gpt-5', 'gemini-2.5-pro'] });
    assert.equal(cross.exitCode, EXIT_CODES.OK);
    assert.deepEqual(cross.payload.confirmedFamilies, ['anthropic', 'google', 'openai']);
    assert.equal(cross.payload.indeterminateCount, 0);
    assert.equal(cross.payload.badge, 'Cross-family: 3 confirmed families');

    const crossInd = classifyPanel({ models: ['claude-sonnet-4', 'gemini-2.5-pro', ''] });
    assert.deepEqual(crossInd.payload.families, ['anthropic', 'google', null]);
    assert.equal(crossInd.payload.indeterminateCount, 1);
    assert.equal(crossInd.payload.badge, 'Cross-family: 2 confirmed families + 1 indeterminate');

    const same = classifyPanel({ models: ['claude-sonnet-4', 'anthropic/claude-opus-4'] });
    assert.deepEqual(same.payload.confirmedFamilies, ['anthropic']);
    assert.equal(same.payload.badge, 'Same-family: correlated (anthropic)');

    const sameInd = classifyPanel({ models: ['gpt-5', 'mystery-model-x'] });
    assert.deepEqual(sameInd.payload.families, ['openai', null]);
    assert.equal(sameInd.payload.badge, 'Same-family: correlated (openai) + 1 indeterminate');

    const ind = classifyPanel({ models: ['', 'unknown-local-llm'] });
    assert.deepEqual(ind.payload.families, [null, null]);
    assert.equal(ind.payload.indeterminateCount, 2);
    assert.equal(ind.payload.badge, 'Indeterminate: potentially correlated');
  });
});

describe('jury-workspace: CLI contract and exit codes', () => {
  it('handles --help/-h before positional validation and exits 0, 1, 4 only (never 2)', async () => {
    const out = createMemoryStream();
    const err = createMemoryStream();
    const helpCode = await runCli(['unexpected-pos', '--help'], { stdout: out.stream, stderr: err.stream });
    assert.equal(helpCode, EXIT_CODES.OK);
    assert.ok(out.read().includes('Usage:'));

    const subHelp = runSubprocess(['prepare', '-h']);
    assert.equal(subHelp.status, 0);
    assert.ok(subHelp.stdout.includes('prepare --mode'));

    // Missing/unknown/invalid args exit 4 (never 2).
    for (const argv of [
      [],
      ['bogus'],
      ['prepare', '--mode', 'invalid-mode', '--seats', '2', '--json'],
      ['prepare', '--mode', 'proposal', '--seats', '1', '--json'],
      ['prepare', '--mode', 'proposal', '--seats', '6', '--json'],
      ['prepare', '--mode', 'proposal', '--seats', '2abc', '--json'],
      ['verify', '--run-root', '/tmp/x', '--seat', 'seat-1', '--round', '3', '--json'],
      ['classify-panel', '--json'],
    ]) {
      const res = runSubprocess(argv);
      assert.equal(res.status, EXIT_CODES.ERROR, `expected exit 4 for ${argv.join(' ')}`);
      assert.notEqual(res.status, 2);
      if (argv.includes('--json')) {
        const parsed = JSON.parse(res.stdout);
        assert.equal(parsed.schema, SCHEMA_VERSION);
        assert.equal(parsed.status, 'ERROR');
      }
    }

    // classify-panel --model "" via CLI encodes null.
    const cp = runSubprocess(['classify-panel', '--model', 'claude-sonnet-4', '--model', '', '--json']);
    assert.equal(cp.status, 0);
    const cpJson = JSON.parse(cp.stdout);
    assert.deepEqual(cpJson.families, ['anthropic', null]);
    assert.equal(cpJson.badge, 'Same-family: correlated (anthropic) + 1 indeterminate');
  });
});

describe('jury-workspace: nongit mode', () => {
  function listRunRootsInTmp() {
    const tmpReal = fs.realpathSync(os.tmpdir());
    return new Set(fs.readdirSync(tmpReal).filter((name) => name.startsWith('kinasr-jury-')));
  }

  it('stages single directory and single file targets with 0700/0600 POSIX permissions, verifies CLEAN, and cleans up', async () => {
    const dir = makeTempDir('jw-nongit-dir-');
    writeFile(dir, 'index.js', 'export const a = 1;\nexport const b = 2;\n');
    writeFile(dir, 'nested/util.js', 'export function add(x, y) {\n  return x + y;\n}\n');

    const prep = await prepareRun({ mode: 'nongit', seats: 2, cwd: dir, targets: ['.'] });
    assert.equal(prep.exitCode, EXIT_CODES.OK);
    assert.equal(prep.payload.status, 'PREPARED');
    assert.equal(prep.payload.mode, 'nongit');
    assert.equal(prep.payload.stagedFileCount, 2);
    assert.equal(prep.payload.skippedCount, 0);
    assert.deepEqual(Object.keys(prep.payload.sourceMap).sort(), ['index.js', 'nested/util.js']);

    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    const ws1 = path.join(runRoot, prep.payload.seats[0].workspace);
    const ws2 = path.join(runRoot, prep.payload.seats[1].workspace);
    assert.ok(fs.existsSync(path.join(ws1, 'index.js')));
    assert.ok(fs.existsSync(path.join(ws2, 'nested', 'util.js')));
    assert.equal(fs.existsSync(path.join(ws1, '.git')), false);

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(runRoot).mode & 0o777, 0o700);
      assert.equal(fs.statSync(ws1).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(ws1, 'nested')).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(ws1, 'index.js')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(runRoot, 'seats', 'seat-1', 'manifest-r1.json')).mode & 0o777, 0o600);
    }

    const v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    assert.equal(v1.exitCode, EXIT_CODES.OK);
    assert.equal(v1.payload.status, 'CLEAN');
    assert.equal(v1.payload.guardExitCode, 0);

    const v2 = await verifySeat({ runRoot, seatId: 'seat-2', round: 1 });
    assert.equal(v2.exitCode, EXIT_CODES.OK);
    assert.equal(v2.payload.status, 'CLEAN');

    const cleaned = await cleanupRun({ runRoot });
    assert.equal(cleaned.exitCode, EXIT_CODES.OK);
    assert.equal(cleaned.payload.status, 'CLEANED');
    assert.equal(fs.existsSync(runRoot), false);

    // Single file target.
    const singleFile = writeFile(makeTempDir('jw-nongit-file-'), 'only.txt', 'hello world\n');
    const prepFile = await prepareRun({ mode: 'nongit', seats: 2, targets: [singleFile] });
    assert.equal(prepFile.exitCode, EXIT_CODES.OK);
    assert.equal(prepFile.payload.stagedFileCount, 1);
    assert.equal(prepFile.payload.sourceMap['only.txt'], path.resolve(singleFile));
    trackRunRoot(prepFile.payload.runRoot);
    assert.equal((await verifySeat({ runRoot: prepFile.payload.runRoot, seatId: 'seat-1', round: 1 })).payload.status, 'CLEAN');
  });

  it('disambiguates colliding basenames, Windows drive roots, and case-insensitive names deterministically', async () => {
    const prefixes = buildNongitTargetPrefixes([
      { rawPath: 'C:\\' },
      { rawPath: 'D:\\' },
      { rawPath: '/a/Src' },
      { rawPath: '/b/src' },
      { rawPath: '/c/unique' },
    ]);
    assert.equal(prefixes.length, 5);
    assert.equal(prefixes[0], 'drive-c');
    assert.equal(prefixes[1], 'drive-d');
    assert.equal(prefixes[2], '3-Src');
    assert.equal(prefixes[3], '4-src');
    assert.equal(prefixes[4], 'unique');
    assert.equal(new Set(prefixes.map((p) => p.toLowerCase())).size, 5);

    const parent = makeTempDir('jw-nongit-collide-');
    const f1 = writeFile(parent, 'dirA/app.js', 'export const from = "A";\n');
    const f2 = writeFile(parent, 'dirB/app.js', 'export const from = "B";\n');
    const prep = await prepareRun({ mode: 'nongit', seats: 2, targets: [f1, f2] });
    assert.equal(prep.exitCode, EXIT_CODES.OK);
    trackRunRoot(prep.payload.runRoot);
    const keys = Object.keys(prep.payload.sourceMap).sort();
    assert.deepEqual(keys, ['1-app.js', '2-app.js']);
    assert.equal(prep.payload.sourceMap['1-app.js'], path.resolve(f1));
    assert.equal(prep.payload.sourceMap['2-app.js'], path.resolve(f2));
  });

  it('skips default-ignored dirs, .env files, symlinks, oversized files, and binaries, and rejects top-level symlinks', async () => {
    const dir = makeTempDir('jw-nongit-skip-');
    const outsideSecret = writeFile(makeTempDir('jw-nongit-secret-'), 'secret.txt', 'TOP_SECRET\n');
    writeFile(dir, 'keep.txt', 'safe content\n');
    writeFile(dir, '.env', 'API_KEY=secret\n');
    writeFile(dir, '.env.local', 'DB_PASS=secret\n');
    for (const ignoredDir of NONGIT_DEFAULT_IGNORED_DIRS) {
      writeFile(dir, `${ignoredDir}/skip.txt`, 'ignored\n');
    }
    writeBinary(dir, 'image.bin', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeBinary(dir, 'huge.txt', Buffer.alloc(NONGIT_MAX_FILE_BYTES + 1, 0x61));

    const innerLink = path.join(dir, 'escape-link.txt');
    const hasSymlink = trySymlink(outsideSecret, innerLink, 'file');

    const prep = await prepareRun({ mode: 'nongit', seats: 2, cwd: dir, targets: ['.'] });
    assert.equal(prep.exitCode, EXIT_CODES.OK);
    trackRunRoot(prep.payload.runRoot);
    assert.equal(prep.payload.stagedFileCount, 1);
    assert.deepEqual(Object.keys(prep.payload.sourceMap), ['keep.txt']);
    assert.equal(prep.payload.skippedByReason.IGNORED_DIR, NONGIT_DEFAULT_IGNORED_DIRS.length);
    assert.equal(prep.payload.skippedByReason.IGNORED_SECRET, 2);
    assert.equal(prep.payload.skippedByReason.BINARY_SKIPPED, 1);
    assert.equal(prep.payload.skippedByReason.FILE_TOO_LARGE, 1);
    if (hasSymlink) {
      assert.equal(prep.payload.skippedByReason.SYMLINK_SKIPPED, 1);
    }

    const ws1 = path.join(prep.payload.runRoot, prep.payload.seats[0].workspace);
    assert.equal(fs.existsSync(path.join(ws1, '.env')), false);
    assert.equal(fs.existsSync(path.join(ws1, 'escape-link.txt')), false);

    // Top-level symlink target must fail closed with SYMLINK_REJECTED.
    const topLink = path.join(makeTempDir('jw-nongit-toplink-'), 'link-to-dir');
    if (trySymlink(dir, topLink, 'dir')) {
      await assert.rejects(
        () => prepareRun({ mode: 'nongit', seats: 2, targets: [topLink] }),
        (err) => err.code === 'SYMLINK_REJECTED' && err.exitCode === EXIT_CODES.FAIL,
      );
    }

    // Regular .git gitfile (linked worktree / submodule) must be skipped and never staged.
    const wtDir = makeTempDir('jw-nongit-gitfile-');
    const gitfilePath = writeFile(wtDir, '.git', 'gitdir: /path/to/live-repo/.git/worktrees/wt\n');
    writeFile(wtDir, 'code.js', 'export const safe = true;\n');
    const wtPrep = await prepareRun({ mode: 'nongit', seats: 2, cwd: wtDir, targets: ['.'] });
    assert.equal(wtPrep.exitCode, EXIT_CODES.OK);
    trackRunRoot(wtPrep.payload.runRoot);
    assert.equal(wtPrep.payload.stagedFileCount, 1);
    assert.equal(wtPrep.payload.skippedByReason.IGNORED_GITFILE, 1);
    assert.equal(fs.existsSync(path.join(wtPrep.payload.runRoot, wtPrep.payload.seats[0].workspace, '.git')), false);
    await assert.rejects(
      () => prepareRun({ mode: 'nongit', seats: 2, targets: [gitfilePath] }),
      (err) => err.code === 'EMPTY_STAGING' && err.exitCode === EXIT_CODES.FAIL,
    );
  });

  it('fails closed on >10 MiB byte cap, >500 file cap, and empty staging with zero leftover temp dirs', async () => {
    const before = listRunRootsInTmp();

    // >10 MiB total (6 x 1.8 MiB; each file stays under the 2 MiB per-file cap).
    const bigDir = makeTempDir('jw-nongit-big-');
    const chunkBuf = Buffer.alloc(Math.floor(1.8 * 1024 * 1024), 0x61);
    for (let i = 0; i < Math.ceil(NONGIT_MAX_TOTAL_BYTES / chunkBuf.length); i += 1) {
      writeBinary(bigDir, `f-${i}.txt`, chunkBuf);
    }
    await assert.rejects(
      () => prepareRun({ mode: 'nongit', seats: 2, cwd: bigDir, targets: ['.'] }),
      (err) => err.code === 'STAGING_BYTE_CAP_EXCEEDED' && err.exitCode === EXIT_CODES.FAIL,
    );

    // >500 files.
    const manyDir = makeTempDir('jw-nongit-many-');
    for (let i = 0; i <= NONGIT_MAX_FILES; i += 1) {
      writeFile(manyDir, `file-${String(i).padStart(4, '0')}.txt`, 'x\n');
    }
    await assert.rejects(
      () => prepareRun({ mode: 'nongit', seats: 2, cwd: manyDir, targets: ['.'] }),
      (err) => err.code === 'STAGING_FILE_CAP_EXCEEDED' && err.exitCode === EXIT_CODES.FAIL,
    );

    // Empty staging (only ignored/binary files).
    const emptyDir = makeTempDir('jw-nongit-empty-');
    writeFile(emptyDir, '.env', 'SECRET=1\n');
    writeBinary(emptyDir, 'bin.dat', Buffer.from([0x00, 0x01]));
    await assert.rejects(
      () => prepareRun({ mode: 'nongit', seats: 2, cwd: emptyDir, targets: ['.'] }),
      (err) => err.code === 'EMPTY_STAGING' && err.exitCode === EXIT_CODES.FAIL,
    );

    const after = listRunRootsInTmp();
    assert.deepEqual([...after], [...before]);
  });

  it('rejects --diff, --stage-diff, missing/unknown targets, and overlapping targets in nongit mode', async () => {
    const dir = makeTempDir('jw-nongit-args-');
    writeFile(dir, 'sub/a.js', 'export const a = 1;\n');

    await assert.rejects(
      () => prepareRun({ mode: 'nongit', seats: 2, cwd: dir, diffBase: 'main', targets: ['.'] }),
      (err) => err.code === 'INVALID_ARGS' && err.exitCode === EXIT_CODES.ERROR,
    );
    await assert.rejects(
      () => prepareRun({ mode: 'nongit', seats: 2, cwd: dir, stageDiff: true, targets: ['.'] }),
      (err) => err.code === 'INVALID_ARGS' && err.exitCode === EXIT_CODES.ERROR,
    );
    await assert.rejects(
      () => prepareRun({ mode: 'nongit', seats: 2, cwd: dir, targets: [] }),
      (err) => err.code === 'MISSING_TARGETS' && err.exitCode === EXIT_CODES.FAIL,
    );
    await assert.rejects(
      () => prepareRun({ mode: 'nongit', seats: 2, cwd: dir, targets: ['does-not-exist'] }),
      (err) => err.code === 'TARGET_NOT_FOUND' && err.exitCode === EXIT_CODES.FAIL,
    );
    await assert.rejects(
      () => prepareRun({ mode: 'nongit', seats: 2, cwd: dir, targets: ['.', 'sub'] }),
      (err) => err.code === 'OVERLAPPING_TARGETS' && err.exitCode === EXIT_CODES.FAIL,
    );
  });

  it('detects added/modified/deleted files, added dirs, and symlink swaps as DISQUALIFIED_WRITE with bounded forensics', async () => {
    const dir = makeTempDir('jw-nongit-mutate-');
    writeFile(dir, 'a.txt', 'alpha\n');
    writeFile(dir, 'b.txt', 'beta\n');
    const external = writeFile(makeTempDir('jw-nongit-ext-'), 'ext.txt', 'external\n');

    const prep = await prepareRun({ mode: 'nongit', seats: 2, cwd: dir, targets: ['.'] });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    const ws1 = path.join(runRoot, prep.payload.seats[0].workspace);
    fs.writeFileSync(path.join(ws1, 'extra.txt'), 'intruder\n', 'utf8');
    fs.writeFileSync(path.join(ws1, 'a.txt'), 'tampered\n', 'utf8');
    fs.unlinkSync(path.join(ws1, 'b.txt'));
    fs.mkdirSync(path.join(ws1, 'new-dir'));
    const swapped = trySymlink(external, path.join(ws1, 'sym-inject'), 'file');

    const v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    assert.equal(v1.exitCode, EXIT_CODES.FAIL);
    assert.equal(v1.payload.status, 'DISQUALIFIED_WRITE');
    assert.equal(v1.payload.guardExitCode, 2);
    assert.ok(v1.payload.guardFindings.includes('NONGIT_ADDED_FILE'));
    assert.ok(v1.payload.guardFindings.includes('NONGIT_MODIFIED_FILE'));
    assert.ok(v1.payload.guardFindings.includes('NONGIT_DELETED_FILE'));
    assert.ok(v1.payload.guardFindings.includes('NONGIT_DIR_CHANGED'));
    if (swapped) {
      assert.ok(v1.payload.guardFindings.includes('NONGIT_SYMLINK_OR_SPECIAL'));
    }
    assert.ok(Buffer.byteLength(v1.payload.forensic.excerpt, 'utf8') <= MAX_FORENSIC_BYTES);
    assert.equal(fs.existsSync(path.join(runRoot, 'seats', 'seat-1', 'manifest-r1.json')), false);

    // Duplicate verify rejected.
    await assert.rejects(
      () => verifySeat({ runRoot, seatId: 'seat-1', round: 1 }),
      (err) => err.code === 'ALREADY_VERIFIED' && err.exitCode === EXIT_CODES.FAIL,
    );
  });

  it('reuses CLEAN nongit workspaces for prepare-round2 and verifies Round 2 CLEAN and DISQUALIFIED_WRITE', async () => {
    const dir = makeTempDir('jw-nongit-r2-');
    writeFile(dir, 'mod.js', 'export const answer = 42;\n');

    const prep = await prepareRun({ mode: 'nongit', seats: 3, cwd: dir, targets: ['.'] });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    const ws3 = path.join(runRoot, prep.payload.seats[2].workspace);
    fs.writeFileSync(path.join(ws3, 'dirty.txt'), 'nope\n', 'utf8');

    assert.equal((await verifySeat({ runRoot, seatId: 'seat-1', round: 1 })).payload.status, 'CLEAN');
    assert.equal((await verifySeat({ runRoot, seatId: 'seat-2', round: 1 })).payload.status, 'CLEAN');
    assert.equal((await verifySeat({ runRoot, seatId: 'seat-3', round: 1 })).payload.status, 'DISQUALIFIED_WRITE');

    await assert.rejects(
      () => prepareRound2Run({ runRoot, seatIds: ['seat-3'] }),
      (err) => err.code === 'SEAT_NOT_CLEAN' && err.exitCode === EXIT_CODES.FAIL,
    );

    const r2Prep = await prepareRound2Run({ runRoot, seatIds: ['seat-1', 'seat-2'] });
    assert.equal(r2Prep.exitCode, EXIT_CODES.OK);
    assert.equal(r2Prep.payload.status, 'PREPARED_ROUND2');

    const ws2 = path.join(runRoot, prep.payload.seats[1].workspace);
    fs.writeFileSync(path.join(ws2, 'mod.js'), 'export const answer = 99;\n', 'utf8');

    const r2v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 2 });
    assert.equal(r2v1.exitCode, EXIT_CODES.OK);
    assert.equal(r2v1.payload.status, 'CLEAN');

    const r2v2 = await verifySeat({ runRoot, seatId: 'seat-2', round: 2 });
    assert.equal(r2v2.exitCode, EXIT_CODES.FAIL);
    assert.equal(r2v2.payload.status, 'DISQUALIFIED_WRITE');
    assert.ok(r2v2.payload.guardFindings.includes('NONGIT_MODIFIED_FILE'));
  });

  it('integrates with verify-citations against a nongit staged workspace and runs end-to-end via CLI', async () => {
    const dir = makeTempDir('jw-nongit-cli-');
    writeFile(dir, 'service.mjs', 'export function compute(x) {\n  return x * 2;\n}\n');

    const prepRes = runSubprocess(['prepare', '--mode', 'nongit', '--seats', '2', '--cwd', dir, '--target', '.', '--json']);
    assert.equal(prepRes.status, EXIT_CODES.OK, prepRes.stderr);
    const prepJson = JSON.parse(prepRes.stdout);
    const { runRoot } = prepJson;
    trackRunRoot(runRoot);
    assert.equal(prepJson.mode, 'nongit');
    assert.equal(prepJson.stagedFileCount, 1);

    const ws1 = path.join(runRoot, prepJson.seats[0].workspace);
    const citeRes = verifyRound1Output(
      {
        schema: 1,
        scores: [
          { criterion: 'Correctness', score: 3, rationale: 'Missing input validation.' },
        ],
        findings: [
          {
            severity: 'P2',
            criterion: 'Correctness',
            title: 'Unvalidated input',
            explanation: 'Non-numeric x yields NaN.',
            citation: {
              path: 'service.mjs',
              startLine: 1,
              endLine: 2,
              quote: 'export function compute(x) {\n  return x * 2;',
            },
          },
        ],
      },
      ws1,
      { seatId: 'seat-1', criteria: ['Correctness'] },
    );
    assert.equal(citeRes.counts.verified, 1);
    assert.equal(citeRes.counts.unverified, 0);
    assert.equal(citeRes.counts.quarantined, 0);

    const verifyRes = runSubprocess(['verify', '--run-root', runRoot, '--seat', 'seat-1', '--round', '1', '--json']);
    assert.equal(verifyRes.status, EXIT_CODES.OK, verifyRes.stderr);
    assert.equal(JSON.parse(verifyRes.stdout).status, 'CLEAN');

    const cleanRes = runSubprocess(['cleanup', '--run-root', runRoot, '--json']);
    assert.equal(cleanRes.status, EXIT_CODES.OK, cleanRes.stderr);
    assert.equal(JSON.parse(cleanRes.stdout).status, 'CLEANED');
  });

  it('works with git absent from PATH for validate-out-dir and full nongit lifecycle', () => {
    const emptyPathDir = makeTempDir('jw-empty-path-');
    const targetDir = makeTempDir('jw-nogit-src-');
    writeFile(targetDir, 'main.js', 'export const ok = true;\n');
    const outDir = path.join(makeTempDir('jw-nogit-out-'), 'report');
    const env = { ...process.env, PATH: emptyPathDir };
    const runNoGit = (argv) => spawnSync(process.execPath, [CLI_PATH, ...argv], {
      encoding: 'utf8',
      windowsHide: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const outCheck = runNoGit(['validate-out-dir', '--path', outDir, '--json']);
    assert.equal(outCheck.status, EXIT_CODES.OK, outCheck.stderr);
    assert.equal(JSON.parse(outCheck.stdout).status, 'VALID');

    const prepRes = runNoGit(['prepare', '--mode', 'nongit', '--seats', '2', '--cwd', targetDir, '--target', '.', '--json']);
    assert.equal(prepRes.status, EXIT_CODES.OK, prepRes.stderr);
    const { runRoot } = JSON.parse(prepRes.stdout);
    trackRunRoot(runRoot);

    const v1 = runNoGit(['verify', '--run-root', runRoot, '--seat', 'seat-1', '--round', '1', '--json']);
    assert.equal(v1.status, EXIT_CODES.OK, v1.stderr);
    assert.equal(JSON.parse(v1.stdout).status, 'CLEAN');

    const r2 = runNoGit(['prepare-round2', '--run-root', runRoot, '--seat', 'seat-1', '--json']);
    assert.equal(r2.status, EXIT_CODES.OK, r2.stderr);
    assert.equal(JSON.parse(r2.stdout).status, 'PREPARED_ROUND2');

    const v1r2 = runNoGit(['verify', '--run-root', runRoot, '--seat', 'seat-1', '--round', '2', '--json']);
    assert.equal(v1r2.status, EXIT_CODES.OK, v1r2.stderr);
    assert.equal(JSON.parse(v1r2.stdout).status, 'CLEAN');

    const cleanRes = runNoGit(['cleanup', '--run-root', runRoot, '--json']);
    assert.equal(cleanRes.status, EXIT_CODES.OK, cleanRes.stderr);
    assert.equal(JSON.parse(cleanRes.stdout).status, 'CLEANED');
  });

  it('isolates WORKSPACE_TAMPERED and POSIX chmod 000 entries as DISQUALIFIED_WRITE and blocks manifest schema/symlink escapes', async () => {
    const dir = makeTempDir('jw-nongit-tamper-');
    writeFile(dir, 'sub/inside.txt', 'hello\n');
    writeFile(dir, 'top.txt', 'world\n');

    const prep = await prepareRun({ mode: 'nongit', seats: 3, cwd: dir, targets: ['.'] });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    // seat-1: deleted workspace -> WORKSPACE_TAMPERED.
    const ws1 = path.join(runRoot, prep.payload.seats[0].workspace);
    fs.rmSync(ws1, { recursive: true, force: true });
    const v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    assert.equal(v1.exitCode, EXIT_CODES.FAIL);
    assert.equal(v1.payload.status, 'DISQUALIFIED_WRITE');
    assert.equal(v1.payload.guardExitCode, 2);
    assert.ok(v1.payload.guardFindings.includes('WORKSPACE_TAMPERED'));

    // seat-2: symlinked workspace -> WORKSPACE_TAMPERED.
    const ws2 = path.join(runRoot, prep.payload.seats[1].workspace);
    const outsideTarget = makeTempDir('jw-nongit-symws-');
    fs.rmSync(ws2, { recursive: true, force: true });
    if (trySymlink(outsideTarget, ws2, 'dir')) {
      const v2 = await verifySeat({ runRoot, seatId: 'seat-2', round: 1 });
      assert.equal(v2.exitCode, EXIT_CODES.FAIL);
      assert.equal(v2.payload.status, 'DISQUALIFIED_WRITE');
      assert.ok(v2.payload.guardFindings.includes('WORKSPACE_TAMPERED'));
    }

    // seat-3: POSIX chmod 000 on staged file and subdirectory -> DISQUALIFIED_WRITE (not exit 4 ERROR).
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const ws3 = path.join(runRoot, prep.payload.seats[2].workspace);
      const subDir = path.join(ws3, 'sub');
      const topFile = path.join(ws3, 'top.txt');
      fs.chmodSync(topFile, 0o000);
      fs.chmodSync(subDir, 0o000);
      try {
        const v3 = await verifySeat({ runRoot, seatId: 'seat-3', round: 1 });
        assert.equal(v3.exitCode, EXIT_CODES.FAIL);
        assert.equal(v3.payload.status, 'DISQUALIFIED_WRITE');
        assert.equal(v3.payload.guardExitCode, 2);
        assert.ok(v3.payload.guardFindings.includes('NONGIT_SYMLINK_OR_SPECIAL'));
      } finally {
        fs.chmodSync(topFile, 0o600);
        fs.chmodSync(subDir, 0o700);
      }
    }

    // Manifest schema mismatch throws INVALID_META.
    const prepBad = await prepareRun({ mode: 'nongit', seats: 2, cwd: dir, targets: ['.'] });
    const badRoot = prepBad.payload.runRoot;
    trackRunRoot(badRoot);
    const mPath = path.join(badRoot, 'seats', 'seat-1', 'manifest-r1.json');
    const badManifest = JSON.parse(fs.readFileSync(mPath, 'utf8'));
    badManifest.schema = 999;
    fs.writeFileSync(mPath, JSON.stringify(badManifest), 'utf8');
    await assert.rejects(
      () => verifySeat({ runRoot: badRoot, seatId: 'seat-1', round: 1 }),
      (err) => err.code === 'INVALID_META',
    );

    // Intermediate symlink dir escaping runRoot throws INVALID_META without deleting outside file.
    const outsideSeatDir = makeTempDir('jw-nongit-outside-seat-');
    const outsideManifest = writeFile(outsideSeatDir, 'manifest-r1.json', JSON.stringify({
      schema: SCHEMA_VERSION,
      dirs: [],
      files: [],
      unexpected: [],
    }));
    const seat2Dir = path.join(badRoot, 'seats', 'seat-2');
    fs.rmSync(seat2Dir, { recursive: true, force: true });
    if (trySymlink(outsideSeatDir, seat2Dir, 'dir')) {
      await assert.rejects(
        () => verifySeat({ runRoot: badRoot, seatId: 'seat-2', round: 1 }),
        (err) => err.code === 'INVALID_META' && err.exitCode === EXIT_CODES.FAIL,
      );
      assert.equal(fs.existsSync(outsideManifest), true);
    }
  });

  it('rejects duplicate prepareRound2Run (ALREADY_PREPARED_R2) and rolls back created Round 2 artifacts on mid-loop failure', async () => {
    const dir = makeTempDir('jw-nongit-r2-rb-');
    writeFile(dir, 'mod.js', 'export const n = 1;\n');

    const prep = await prepareRun({ mode: 'nongit', seats: 2, cwd: dir, targets: ['.'] });
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    assert.equal((await verifySeat({ runRoot, seatId: 'seat-1', round: 1 })).payload.status, 'CLEAN');
    assert.equal((await verifySeat({ runRoot, seatId: 'seat-2', round: 1 })).payload.status, 'CLEAN');

    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const ws2 = path.join(runRoot, prep.payload.seats[1].workspace);
      fs.chmodSync(ws2, 0o000);
      try {
        await assert.rejects(
          () => prepareRound2Run({ runRoot, seatIds: ['seat-1', 'seat-2'] }),
          (err) => err.code === 'WORKSPACE_TAMPERED',
        );
      } finally {
        fs.chmodSync(ws2, 0o700);
      }
      assert.equal(fs.existsSync(path.join(runRoot, 'seats', 'seat-1', 'out-r2')), false);
      assert.equal(fs.existsSync(path.join(runRoot, 'seats', 'seat-1', 'manifest-r2.json')), false);
    }

    const r2Ok = await prepareRound2Run({ runRoot, seatIds: ['seat-1'] });
    assert.equal(r2Ok.exitCode, EXIT_CODES.OK);
    await assert.rejects(
      () => prepareRound2Run({ runRoot, seatIds: ['seat-1'] }),
      (err) => err.code === 'ALREADY_PREPARED_R2' && err.exitCode === EXIT_CODES.FAIL,
    );
  });

  it('disambiguates multi-directory colliding targets end-to-end and truncates skipped samples at NONGIT_MAX_SKIPPED_SAMPLES', async () => {
    const parent = makeTempDir('jw-nongit-multidir-');
    const fileA = writeFile(parent, 'dirA/src/mod.js', 'export const a = 1;\n');
    const fileB = writeFile(parent, 'dirB/src/mod.js', 'export const b = 2;\n');
    const dirA = path.dirname(fileA);
    const dirB = path.dirname(fileB);

    const prep = await prepareRun({ mode: 'nongit', seats: 2, targets: [dirA, dirB] });
    assert.equal(prep.exitCode, EXIT_CODES.OK);
    trackRunRoot(prep.payload.runRoot);
    assert.deepEqual(Object.keys(prep.payload.sourceMap).sort(), ['1-src/mod.js', '2-src/mod.js']);
    assert.equal(prep.payload.sourceMap['1-src/mod.js'], path.resolve(fileA));
    assert.equal(prep.payload.sourceMap['2-src/mod.js'], path.resolve(fileB));

    const skipDir = makeTempDir('jw-nongit-skipsample-');
    writeFile(skipDir, 'keep.txt', 'ok\n');
    const totalSkips = NONGIT_MAX_SKIPPED_SAMPLES + 5;
    for (let i = 0; i < totalSkips; i += 1) {
      writeFile(skipDir, `.env.s${String(i).padStart(2, '0')}`, 'SECRET=1\n');
    }
    const skipPrep = await prepareRun({ mode: 'nongit', seats: 2, cwd: skipDir, targets: ['.'] });
    assert.equal(skipPrep.exitCode, EXIT_CODES.OK);
    trackRunRoot(skipPrep.payload.runRoot);
    assert.equal(skipPrep.payload.skippedCount, totalSkips);
    assert.equal(skipPrep.payload.skippedByReason.IGNORED_SECRET, totalSkips);
    assert.equal(skipPrep.payload.skipped.length, NONGIT_MAX_SKIPPED_SAMPLES);
  });

  it('skips KEY_FILE_RULES matches and credential dotfiles while staging .pub keys in nongit mode', async () => {
    const dir = makeTempDir('jw-nongit-keys-');
    writeFile(dir, 'keep.txt', 'safe\n');
    writeFile(dir, 'id_rsa.pub', 'ssh-rsa AAAAB3NzaC1yc2EAAA user@host\n');
    writeFile(dir, 'id_ed25519.pub', 'ssh-ed25519 AAAAC3NzaC1lZDI1 user@host\n');
    writeFile(dir, 'nested/ID_RSA.PUB', 'ssh-rsa AAAAB3NzaC1yc2EAAA user@host\n');

    const secretFiles = [
      'certs/server.pem',
      'certs/private.KEY',
      'certs/bundle.p12',
      'ssh/id_rsa',
      'ssh/id_rsa.bak',
      'ssh/id_ed25519',
      'ssh/id_ed25519.old',
      '.npmrc',
      'sub/.NETRC',
      '.pypirc',
      '.pgpass',
    ];
    for (const rel of secretFiles) {
      writeFile(dir, rel, 'sensitive-ascii-payload\n');
    }

    const prep = await prepareRun({ mode: 'nongit', seats: 2, cwd: dir, targets: ['.'] });
    assert.equal(prep.exitCode, EXIT_CODES.OK);
    trackRunRoot(prep.payload.runRoot);

    assert.deepEqual(
      Object.keys(prep.payload.sourceMap).sort(),
      ['id_ed25519.pub', 'id_rsa.pub', 'keep.txt', 'nested/ID_RSA.PUB'],
    );
    assert.equal(prep.payload.skippedByReason.IGNORED_SECRET, secretFiles.length);
    const ws1 = path.join(prep.payload.runRoot, prep.payload.seats[0].workspace);
    assert.equal(fs.existsSync(path.join(ws1, 'id_rsa.pub')), true);
    assert.equal(fs.existsSync(path.join(ws1, 'id_ed25519.pub')), true);
    assert.equal(fs.existsSync(path.join(ws1, 'nested', 'ID_RSA.PUB')), true);
    for (const rel of secretFiles) {
      assert.equal(fs.existsSync(path.join(ws1, rel)), false, `expected ${rel} not to be staged`);
    }
  });
});

describe('jury-workspace: git --host-seat', () => {
  it('supports a 2-seat hybrid panel (--seats 2 --host-seat seat-2) through prepare, prepare-round2, verify rejection, and cleanup', async () => {
    const repo = initRepo();
    const baseSha = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
    writeFile(repo, 'src/app.mjs', 'export const changed = true;\n');
    git(repo, ['add', 'src/app.mjs']);
    git(repo, ['commit', '-m', 'feat: change app']);

    const prepRes = runSubprocess([
      'prepare',
      '--mode', 'git',
      '--seats', '2',
      '--cwd', repo,
      '--diff', baseSha,
      '--stage-diff',
      '--host-seat', 'seat-2',
      '--json',
    ]);
    assert.equal(prepRes.status, EXIT_CODES.OK, prepRes.stderr);
    const prepJson = JSON.parse(prepRes.stdout);
    const { runRoot } = prepJson;
    trackRunRoot(runRoot);

    assert.equal(prepJson.diffStaged, true);
    assert.ok(fs.existsSync(path.join(runRoot, 'diff-numbered.patch')));
    assert.equal(prepJson.seats[0].isHostSeat, false);
    assert.equal(prepJson.seats[0].r1Status, 'PENDING');
    assert.equal(prepJson.seats[1].isHostSeat, true);
    assert.equal(prepJson.seats[1].workspace, null);
    assert.equal(prepJson.seats[1].r1Status, 'HOST_MANAGED');

    const meta = JSON.parse(fs.readFileSync(path.join(runRoot, 'meta.json'), 'utf8'));
    assert.ok(fs.existsSync(path.join(runRoot, meta.seats[0].workspace, '.jury-diff.patch')));
    assert.ok(fs.existsSync(meta.seats[0].r1SnapshotPath));
    assert.equal(meta.seats[1].isHostSeat, true);
    assert.equal(meta.seats[1].workspace, null);
    assert.equal(meta.seats[1].r1SnapshotPath, null);
    assert.equal(meta.seats[1].r2SnapshotPath, null);
    assert.equal(meta.seats[1].r1Status, 'HOST_MANAGED');
    assert.equal(fs.existsSync(path.join(runRoot, 'seats', 'seat-2', 'out')), true);
    assert.equal(fs.existsSync(path.join(runRoot, 'seats', 'seat-2', 'workspace')), false);

    // verify rejects host-managed seat with structured HOST_MANAGED_SEAT error (exit 1, never 2).
    const vHostCli = runSubprocess(['verify', '--run-root', runRoot, '--seat', 'seat-2', '--round', '1', '--json']);
    assert.equal(vHostCli.status, EXIT_CODES.FAIL);
    assert.notEqual(vHostCli.status, 2);
    const vHostEnv = JSON.parse(vHostCli.stdout);
    assert.equal(vHostEnv.schema, SCHEMA_VERSION);
    assert.equal(vHostEnv.error.code, 'HOST_MANAGED_SEAT');

    // Delegate seat verifies CLEAN.
    const v1 = await verifySeat({ runRoot, seatId: 'seat-1', round: 1 });
    assert.equal(v1.exitCode, EXIT_CODES.OK);
    assert.equal(v1.payload.status, 'CLEAN');

    // Rollback check: host seat's out-r2 is removed when delegate seat snapshot fails.
    await assert.rejects(
      () =>
        prepareRound2Run({
          runRoot,
          seatIds: ['seat-2', 'seat-1'],
          _securityGuard: {
            async runSnapshot() {
              throw new Error('hybrid r2 snap boom');
            },
          },
        }),
      /hybrid r2 snap boom/,
    );
    assert.equal(fs.existsSync(path.join(runRoot, 'seats', 'seat-2', 'out-r2')), false);

    // Happy-path prepare-round2 for both delegate and host seat.
    const r2 = await prepareRound2Run({ runRoot, seatIds: ['seat-1', 'seat-2'] });
    assert.equal(r2.exitCode, EXIT_CODES.OK);
    assert.equal(r2.payload.status, 'PREPARED_ROUND2');
    assert.equal(r2.payload.seats[0].isHostSeat, false);
    assert.equal(r2.payload.seats[0].r2Status, 'PENDING');
    assert.equal(r2.payload.seats[1].isHostSeat, true);
    assert.equal(r2.payload.seats[1].workspace, null);
    assert.equal(r2.payload.seats[1].r2Status, 'HOST_MANAGED');
    assert.ok(fs.existsSync(path.join(runRoot, 'seats', 'seat-1', 'out-r2')));
    assert.ok(fs.existsSync(path.join(runRoot, 'seats', 'seat-2', 'out-r2')));
    assert.equal(fs.existsSync(path.join(runRoot, 'seats', 'seat-2', 'workspace')), false);

    const metaR2 = JSON.parse(fs.readFileSync(path.join(runRoot, 'meta.json'), 'utf8'));
    assert.equal(metaR2.seats[1].r2SnapshotPath, null);
    assert.equal(metaR2.seats[1].r2ManifestPath, null);
    assert.ok(fs.existsSync(metaR2.seats[0].r2SnapshotPath));

    // Duplicate prepare-round2 rejected for host seat too.
    await assert.rejects(
      () => prepareRound2Run({ runRoot, seatIds: ['seat-2'] }),
      (err) => err.code === 'ALREADY_PREPARED_R2' && err.exitCode === EXIT_CODES.FAIL,
    );

    // verify rejects host-managed seat in round 2 as well.
    await assert.rejects(
      () => verifySeat({ runRoot, seatId: 'seat-2', round: 2 }),
      (err) => err.code === 'HOST_MANAGED_SEAT' && err.exitCode === EXIT_CODES.FAIL,
    );

    const v1r2 = await verifySeat({ runRoot, seatId: 'seat-1', round: 2 });
    assert.equal(v1r2.exitCode, EXIT_CODES.OK);
    assert.equal(v1r2.payload.status, 'CLEAN');

    const cleaned = await cleanupRun({ runRoot });
    assert.equal(cleaned.exitCode, EXIT_CODES.OK);
    assert.equal(cleaned.payload.status, 'CLEANED');
    assert.equal(fs.existsSync(runRoot), false);
  });

  it('supports an all-host panel (--seats 2 --host-seat seat-1 --host-seat seat-2) with zero clones or snapshots', async () => {
    const repo = initRepo();
    const prep = await prepareRun({
      mode: 'git',
      seats: 2,
      cwd: repo,
      hostSeats: ['seat-1', 'seat-2'],
    });
    assert.equal(prep.exitCode, EXIT_CODES.OK);
    const { runRoot } = prep.payload;
    trackRunRoot(runRoot);

    const meta = JSON.parse(fs.readFileSync(path.join(runRoot, 'meta.json'), 'utf8'));
    for (const seat of meta.seats) {
      assert.equal(seat.isHostSeat, true);
      assert.equal(seat.workspace, null);
      assert.equal(seat.r1SnapshotPath, null);
      assert.equal(seat.r2SnapshotPath, null);
      assert.equal(seat.r1Status, 'HOST_MANAGED');
      assert.ok(fs.existsSync(path.join(runRoot, 'seats', seat.seatId, 'out')));
      assert.equal(fs.existsSync(path.join(runRoot, 'seats', seat.seatId, 'workspace')), false);
    }

    await assert.rejects(
      () => verifySeat({ runRoot, seatId: 'seat-1', round: 1 }),
      (err) => err.code === 'HOST_MANAGED_SEAT' && err.exitCode === EXIT_CODES.FAIL,
    );

    const r2 = await prepareRound2Run({ runRoot, seatIds: ['seat-1', 'seat-2'] });
    assert.equal(r2.exitCode, EXIT_CODES.OK);
    assert.equal(r2.payload.status, 'PREPARED_ROUND2');
    for (const seat of r2.payload.seats) {
      assert.equal(seat.isHostSeat, true);
      assert.equal(seat.workspace, null);
      assert.equal(seat.r2Status, 'HOST_MANAGED');
      assert.ok(fs.existsSync(path.join(runRoot, 'seats', seat.seatId, 'out-r2')));
      assert.equal(fs.existsSync(path.join(runRoot, 'seats', seat.seatId, 'workspace')), false);
    }

    const cleaned = await cleanupRun({ runRoot });
    assert.equal(cleaned.exitCode, EXIT_CODES.OK);
    assert.equal(cleaned.payload.status, 'CLEANED');
    assert.equal(fs.existsSync(runRoot), false);
  });

  it('rejects invalid, out-of-range, duplicate --host-seat values and --host-seat in nongit/proposal modes', async () => {
    const repo = initRepo();
    const nonGitDir = makeTempDir('jw-host-nongit-');
    writeFile(nonGitDir, 'a.txt', 'ok\n');

    for (const badHostSeats of [
      ['seat-0'],
      ['seat-01'],
      ['seat-3'],
      ['invalid'],
      ['seat-1', 'seat-1'],
    ]) {
      await assert.rejects(
        () => prepareRun({ mode: 'git', seats: 2, cwd: repo, hostSeats: badHostSeats }),
        (err) => err.code === 'INVALID_HOST_SEAT' && err.exitCode === EXIT_CODES.ERROR,
        `expected INVALID_HOST_SEAT for ${JSON.stringify(badHostSeats)}`,
      );
    }

    await assert.rejects(
      () => prepareRun({ mode: 'nongit', seats: 2, cwd: nonGitDir, targets: ['.'], hostSeats: ['seat-1'] }),
      (err) => err.code === 'INVALID_HOST_SEAT' && err.exitCode === EXIT_CODES.ERROR,
    );

    await assert.rejects(
      () => prepareRun({ mode: 'proposal', seats: 2, cwd: repo, hostSeats: ['seat-1'] }),
      (err) => err.code === 'INVALID_HOST_SEAT' && err.exitCode === EXIT_CODES.ERROR,
    );

    // Also verify CLI rejects duplicate/invalid --host-seat with exit 4 (never 2).
    const dupCli = runSubprocess([
      'prepare', '--mode', 'git', '--seats', '2', '--cwd', repo,
      '--host-seat', 'seat-1', '--host-seat', 'seat-1', '--json',
    ]);
    assert.equal(dupCli.status, EXIT_CODES.ERROR);
    assert.notEqual(dupCli.status, 2);
    assert.equal(JSON.parse(dupCli.stdout).error.code, 'INVALID_HOST_SEAT');
  });
});

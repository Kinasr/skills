import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EXIT_CODES,
  MAX_FINDINGS,
  PRE_PUSH_SHIM,
  SCHEMA_VERSION,
  SECRET_RULES,
  runInstallHook,
  runPrePush,
  runSnapshot,
  runVerify,
} from './security-guard.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const GUARD_PATH = path.join(THIS_DIR, 'security-guard.mjs');
const TEST_PATH = path.join(THIS_DIR, 'security-guard.test.mjs');
const ZERO_OID = '0'.repeat(40);
const tempDirs = [];

function makeTempDir(prefix = 'sg-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup races on Windows.
    }
  }
});

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function git(cwd, args, { env } = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: env ? { ...process.env, ...env } : process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initRepo({ withInitialCommit = true, branch = 'main' } = {}) {
  const dir = makeTempDir('sg-repo-');
  git(dir, ['init', '-b', branch]);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  if (withInitialCommit) {
    writeFile(path.join(dir, 'README.md'), '# Sample Repo\n');
    git(dir, ['add', 'README.md']);
    git(dir, ['commit', '-m', 'Initial commit']);
  }
  return dir;
}

function commitFile(repo, relPath, content, message = `Add ${relPath}`) {
  writeFile(path.join(repo, relPath), content);
  git(repo, ['add', relPath]);
  git(repo, ['commit', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']);
}

function runCli(args, { cwd = process.cwd(), input = undefined, env = undefined, script = GUARD_PATH } = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: env ? { ...process.env, ...env } : process.env,
    maxBuffer: 16 * 1024 * 1024,
  });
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

function fakeTokens() {
  const pemBegin = ['-----', 'BEGIN ', 'RSA ', 'PRIVATE ', 'KEY-----'].join('');
  const pemEnd = ['-----', 'END ', 'RSA ', 'PRIVATE ', 'KEY-----'].join('');
  const pgpBegin = ['-----', 'BEGIN ', 'PGP ', 'PRIVATE ', 'KEY ', 'BLOCK-----'].join('');
  const pgpEnd = ['-----', 'END ', 'PGP ', 'PRIVATE ', 'KEY ', 'BLOCK-----'].join('');
  return {
    pem: `${pemBegin}\nMIIEpAIBAAKCAQEA\n${pemEnd}`,
    pgp: `${pgpBegin}\nlQOYBG...\n${pgpEnd}`,
    ghp: ['ghp', '_', 'a'.repeat(36)].join(''),
    gho: ['gho', '_', 'b'.repeat(36)].join(''),
    ghu: ['ghu', '_', 'c'.repeat(36)].join(''),
    ghs: ['ghs', '_', 'd'.repeat(36)].join(''),
    ghr: ['ghr', '_', 'e'.repeat(36)].join(''),
    githubPat: ['github', '_pat_', '11A'.repeat(10)].join(''),
    glpat: ['glpat', '-', 'XyZ9876543210AbCdEfGh'].join(''),
    awsAkia: ['AKIA', '0123456789ABCDEF'].join(''),
    awsAsia: ['ASIA', 'FEDCBA9876543210'].join(''),
    google: ['AIza', 'SyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q'].join(''),
    slack: ['xoxb', '-', '1234567890-abcdef12345'].join(''),
    anthropic: ['sk-ant-', 'api03-AbCdEf1234567890XyZ'].join(''),
    openaiProj: ['sk-proj-', 'AbCdEf1234567890XyZ12345'].join(''),
    openaiClassic: ['sk-', 'AbCdEf1234567890XyZ12345'].join(''),
    npmToken: ['npm', '_', 'n'.repeat(36)].join(''),
    urlPass: ['db', 'Pass', '9482716', 'Live'].join(''),
    bearer: ['qW9xZ2mN7pL4vK8rT3yB', '1a'].join(''),
    apiKey: ['kL7mN2pQ9rS4tU6vW8xY', '0z'].join(''),
    cookieVal: ['sess9876543210AbCdEf', 'Gh'].join(''),
    assignVal: ['mN8pQ3rS6tU1vW4xY7zA', '2b'].join(''),
  };
}

function findRawSh() {
  const res = spawnSync('sh', ['-c', 'echo ok'], { encoding: 'utf8' });
  return res.status === 0 ? 'sh' : null;
}

describe('single-file isolation & self-scan', () => {
  it('runs standalone when copied into an empty os.tmpdir() directory', () => {
    const isolatedDir = makeTempDir('sg-isolated-');
    const copyPath = path.join(isolatedDir, 'security-guard.mjs');
    fs.copyFileSync(GUARD_PATH, copyPath);

    const help = runCli(['--help'], { cwd: isolatedDir, script: copyPath });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage:/);

    const repo = initRepo();
    const snap = runCli(['snapshot', '--mode', 'write', '--cwd', repo], { cwd: isolatedDir, script: copyPath });
    assert.equal(snap.status, 0, snap.stderr);
    const snapPath = snap.stdout.trim();
    assert.ok(fs.existsSync(snapPath));
    fs.rmSync(path.dirname(snapPath), { recursive: true, force: true });
  });

  it('produces zero SECRET_MATCH findings when self-scanning implementation and tests', async () => {
    const repo = initRepo();
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      fs.copyFileSync(GUARD_PATH, path.join(repo, 'security-guard.mjs'));
      fs.copyFileSync(TEST_PATH, path.join(repo, 'security-guard.test.mjs'));
      const res = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath, deleteSnapshot: true });
      assert.equal(res.guardExitCode, EXIT_CODES.CLEAN, JSON.stringify(res.findings, null, 2));
      assert.equal(res.totalFindings, 0);
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });
});

describe('write mode: sensitive paths, --declared, and file modes', () => {
  it('returns CLEAN (0) on normal edits and enforces Sensitive Set rules & case-insensitivity', async () => {
    const repo = initRepo();
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      commitFile(repo, 'src/app.js', 'export const ok = true;\n');
      const clean = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.equal(clean.guardExitCode, EXIT_CODES.CLEAN);
      assert.equal(clean.status, 'CLEAN');

      // Nested & root sensitive paths, mixed case.
      writeFile(path.join(repo, 'sub', 'aGeNtS.Md'), '# instructions\n');
      writeFile(path.join(repo, 'nested', '.CLAUDE', 'settings.json'), '{}\n');
      writeFile(path.join(repo, '.gitattributes'), '* text=auto\n');
      writeFile(path.join(repo, '.gitmodules'), '[submodule "x"]\n');
      writeFile(path.join(repo, '.github', 'actions', 'ci', 'action.yml'), 'name: ci\n');
      writeFile(path.join(repo, 'sub', 'GeMiNi.Md'), '# gemini\n');
      writeFile(path.join(repo, 'nested', 'OpenCode.JSON'), '{}\n');
      writeFile(path.join(repo, 'nested', 'opencode.jsonc'), '{}\n');
      writeFile(path.join(repo, 'apps', 'web', '.MCP.json'), '{}\n');
      writeFile(path.join(repo, '.gemini', 'settings.json'), '{}\n');
      writeFile(path.join(repo, 'nested', '.CODEX', 'config.toml'), '\n');
      writeFile(path.join(repo, '.opencode', 'plugin.json'), '{}\n');
      writeFile(path.join(repo, '.delegate', 'lanes.json'), '{}\n');
      writeFile(path.join(repo, '.husky', 'pre-commit'), '#!/bin/sh\necho hi\n');
      writeFile(path.join(repo, '.env.local'), 'FOO=bar\n');
      writeFile(path.join(repo, '.env.example'), 'FOO=placeholder\n');

      const blocked = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.equal(blocked.guardExitCode, EXIT_CODES.BLOCKED);
      const flaggedPaths = blocked.findings.map((f) => f.path);
      assert.ok(flaggedPaths.includes('sub/aGeNtS.Md'));
      assert.ok(flaggedPaths.includes('nested/.CLAUDE/settings.json'));
      assert.ok(flaggedPaths.includes('.gitattributes'));
      assert.ok(flaggedPaths.includes('.gitmodules'));
      assert.ok(flaggedPaths.includes('.github/actions/ci/action.yml'));
      assert.ok(flaggedPaths.includes('sub/GeMiNi.Md'));
      assert.ok(flaggedPaths.includes('nested/OpenCode.JSON'));
      assert.ok(flaggedPaths.includes('nested/opencode.jsonc'));
      assert.ok(flaggedPaths.includes('apps/web/.MCP.json'));
      assert.ok(flaggedPaths.includes('.gemini/settings.json'));
      assert.ok(flaggedPaths.includes('nested/.CODEX/config.toml'));
      assert.ok(flaggedPaths.includes('.opencode/plugin.json'));
      assert.ok(flaggedPaths.includes('.delegate/lanes.json'));
      assert.ok(flaggedPaths.includes('.husky/pre-commit'));
      assert.ok(flaggedPaths.includes('.env.local'));
      assert.ok(!flaggedPaths.includes('.env.example'));

      // Deleting AGENTS.md is still a Sensitive Set modification (blocks unless declared).
      commitFile(repo, 'AGENTS.md', '# old\n');
      const snap2 = await runSnapshot({ cwd: repo, mode: 'write' });
      try {
        git(repo, ['rm', 'AGENTS.md']);
        git(repo, ['commit', '-m', 'Delete AGENTS.md']);
        const delCheck = await runVerify({ cwd: repo, snapshotPath: snap2.snapshotPath });
        assert.equal(delCheck.guardExitCode, EXIT_CODES.BLOCKED);
        assert.ok(delCheck.findings.some((f) => f.code === 'SENSITIVE_PATH_UNDECLARED' && f.path === 'AGENTS.md'));
      } finally {
        fs.rmSync(path.dirname(snap2.snapshotPath), { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });

  it('exempts exact --declared paths, allows foo..bar.ts, and rejects invalid --declared values', async () => {
    const repo = initRepo();
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      commitFile(repo, 'AGENTS.md', '# Updated\n');
      commitFile(repo, 'src/foo..bar.ts', 'export const x = 1;\n');

      const allowed = await runVerify({
        cwd: repo,
        snapshotPath: snap.snapshotPath,
        declared: ['./AGENTS.md', 'src/foo..bar.ts'],
      });
      assert.equal(allowed.guardExitCode, EXIT_CODES.CLEAN, JSON.stringify(allowed.findings));
      assert.ok(allowed.overridesApplied.some((o) => o.type === 'declared' && o.value === 'AGENTS.md'));

      // Secrets inside .env.example still block even though path is exempt.
      const tok = fakeTokens();
      writeFile(path.join(repo, '.env.example'), `TOKEN=${tok.ghp}\n`);
      const envBlocked = await runVerify({
        cwd: repo,
        snapshotPath: snap.snapshotPath,
        declared: ['AGENTS.md', '.env.example'],
      });
      assert.equal(envBlocked.guardExitCode, EXIT_CODES.BLOCKED);
      assert.ok(envBlocked.findings.some((f) => f.code === 'SECRET_MATCH' && f.path === '.env.example'));

      for (const bad of ['', '../secret', 'a/../b', '/abs/path', 'C:foo', '*.md', 'dir/file?.txt']) {
        const res = runCli(['verify', '--snapshot', snap.snapshotPath, '--declared', bad, '--json'], { cwd: repo });
        assert.equal(res.status, EXIT_CODES.ERROR, `expected exit 4 for --declared ${JSON.stringify(bad)}`);
        const parsed = JSON.parse(res.stdout);
        assert.equal(parsed.error.code, 'INVALID_DECLARED');
      }
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });

  it('blocks staged/committed 120000/160000, untracked nested repos, and untracked symlinks; allows deletes and explicit flags', async (t) => {
    const repo = initRepo();
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      // Create a blob using stdin via spawnSync so it works on all OSes.
      const blobRes = spawnSync('git', ['hash-object', '-w', '--stdin'], {
        cwd: repo,
        input: 'README.md',
        encoding: 'utf8',
      });
      const blobOid = blobRes.stdout.trim();
      const headCommit = git(repo, ['rev-parse', 'HEAD']);

      git(repo, ['update-index', '--add', '--cacheinfo', `120000,${blobOid},linked-file`]);
      git(repo, ['update-index', '--add', '--cacheinfo', `160000,${headCommit},submod-entry`]);
      git(repo, ['commit', '-m', 'Add symlink and submodule entries']);

      // --declared must NOT exempt 120000 or 160000.
      const blocked = await runVerify({
        cwd: repo,
        snapshotPath: snap.snapshotPath,
        declared: ['linked-file', 'submod-entry'],
      });
      assert.equal(blocked.guardExitCode, EXIT_CODES.BLOCKED);
      assert.ok(blocked.findings.some((f) => f.code === 'SYMLINK_DISALLOWED' && f.path === 'linked-file'));
      assert.ok(blocked.findings.some((f) => f.code === 'SUBMODULE_DISALLOWED' && f.path === 'submod-entry'));

      // Explicit flags exempt respective modes and record overridesApplied.
      const allowed = await runVerify({
        cwd: repo,
        snapshotPath: snap.snapshotPath,
        allowSymlinks: true,
        allowSubmodules: true,
      });
      assert.equal(allowed.guardExitCode, EXIT_CODES.CLEAN);
      assert.ok(allowed.overridesApplied.some((o) => o.type === 'allow-symlinks'));
      assert.ok(allowed.overridesApplied.some((o) => o.type === 'allow-submodules'));

      // Deleting existing symlink/submodule is exempt (status === 'D').
      const snapAfter = await runSnapshot({ cwd: repo, mode: 'write' });
      try {
        git(repo, ['rm', '--cached', 'linked-file', 'submod-entry']);
        git(repo, ['commit', '-m', 'Delete symlink and submodule']);
        const delOk = await runVerify({ cwd: repo, snapshotPath: snapAfter.snapshotPath });
        assert.equal(delOk.guardExitCode, EXIT_CODES.CLEAN, JSON.stringify(delOk.findings));
      } finally {
        fs.rmSync(path.dirname(snapAfter.snapshotPath), { recursive: true, force: true });
      }

      // Untracked nested repo created via git init.
      const snapNested = await runSnapshot({ cwd: repo, mode: 'write' });
      try {
        const nested = path.join(repo, 'nested-repo');
        fs.mkdirSync(nested);
        git(nested, ['init']);
        const nestedRes = await runVerify({ cwd: repo, snapshotPath: snapNested.snapshotPath });
        assert.equal(nestedRes.guardExitCode, EXIT_CODES.BLOCKED);
        assert.ok(nestedRes.findings.some((f) => f.code === 'SUBMODULE_DISALLOWED' && f.path === 'nested-repo'));

        // Untracked symlink (isolated subtest so win32 EPERM skips only symlink check).
        await t.test('untracked symlink is disallowed', async (st) => {
          const linkPath = path.join(repo, 'untracked-link');
          if (!trySymlink(path.join(repo, 'README.md'), linkPath, 'file', st)) return;
          const linkRes = await runVerify({ cwd: repo, snapshotPath: snapNested.snapshotPath });
          assert.ok(linkRes.findings.some((f) => f.code === 'SYMLINK_DISALLOWED' && f.path === 'untracked-link'));
        });
      } finally {
        fs.rmSync(path.dirname(snapNested.snapshotPath), { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });
});

describe('write mode: secret rules, key files, streaming, and --ack-finding', () => {
  it('detects every SECRET_RULES category, redacts raw values, and honors --ack-finding surgically', async () => {
    const repo = initRepo();
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    const tok = fakeTokens();
    try {
      const lines = [
        tok.pem,
        tok.ghp,
        tok.gho,
        tok.ghu,
        tok.ghs,
        tok.ghr,
        tok.githubPat,
        tok.glpat,
        tok.awsAkia,
        tok.awsAsia,
        tok.google,
        tok.slack,
        tok.anthropic,
        tok.openaiProj,
        tok.openaiClassic,
        tok.npmToken,
        `postgres://admin:${tok.urlPass}@db.internal:5432/prod`,
        `Authorization: Bearer ${tok.bearer}`,
        `X-API-Key: ${tok.apiKey}`,
        `Set-Cookie: session_token=${tok.cookieVal}; Path=/; HttpOnly`,
        `export SERVICE_SECRET="${tok.assignVal}"`,
      ].join('\n');

      commitFile(repo, 'secrets.txt', `${lines}\n`);
      const cli = runCli(['verify', '--snapshot', snap.snapshotPath, '--json'], { cwd: repo });
      assert.equal(cli.status, EXIT_CODES.BLOCKED);
      const parsed = JSON.parse(cli.stdout);
      assert.equal(parsed.schema, SCHEMA_VERSION);
      assert.equal(parsed.status, 'BLOCKED');

      const matchedRules = new Set(parsed.findings.map((f) => f.ruleId));
      for (const rule of SECRET_RULES) {
        assert.ok(matchedRules.has(rule.id), `expected rule ${rule.id} to match; got ${[...matchedRules].join(', ')}`);
      }

      // Raw secret strings must never appear in stdout or stderr.
      for (const raw of [tok.ghp, tok.glpat, tok.awsAkia, tok.google, tok.slack, tok.anthropic, tok.npmToken, tok.urlPass, tok.bearer, tok.apiKey, tok.cookieVal, tok.assignVal]) {
        assert.ok(!cli.stdout.includes(raw), `stdout leaked raw secret for ${raw.slice(0, 6)}`);
        assert.ok(!cli.stderr.includes(raw), `stderr leaked raw secret for ${raw.slice(0, 6)}`);
      }
      const npmRule = SECRET_RULES.find((r) => r.id === 'npm-access-token');
      assert.equal(npmRule?.tier, 'prefix');
      const npmFinding = parsed.findings.find((f) => f.ruleId === 'npm-access-token');
      assert.equal(npmFinding?.redactedMatch, 'npm_****(len=40)');

      // Surgical --ack-finding suppresses only the matched fingerprint.
      const targetFinding = parsed.findings.find((f) => f.ruleId === 'github-pat-classic');
      assert.match(targetFinding.fingerprint, /^[0-9a-f]{16}$/);
      const ackCli = runCli(['verify', '--snapshot', snap.snapshotPath, '--ack-finding', targetFinding.fingerprint, '--json'], { cwd: repo });
      assert.equal(ackCli.status, EXIT_CODES.BLOCKED);
      const ackParsed = JSON.parse(ackCli.stdout);
      assert.ok(!ackParsed.findings.some((f) => f.fingerprint === targetFinding.fingerprint));
      assert.ok(ackParsed.findings.some((f) => f.ruleId === 'gitlab-pat'));
      assert.ok(ackParsed.overridesApplied.some((o) => o.type === 'ack-finding' && o.fingerprint === targetFinding.fingerprint));

      // Malformed --ack-finding exits 4.
      const badAck = runCli(['verify', '--snapshot', snap.snapshotPath, '--ack-finding', 'NOTHEX', '--json'], { cwd: repo });
      assert.equal(badAck.status, EXIT_CODES.ERROR);
      assert.equal(JSON.parse(badAck.stdout).error.code, 'INVALID_ACK_FINDING');
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });

  it('catches commit-1-added-commit-2-deleted secrets, commit-message secrets, and historical key files while ignoring merge parent diffs and false positives', async () => {
    const repo = initRepo();
    const baseHead = git(repo, ['rev-parse', 'HEAD']);
    const tok = fakeTokens();

    // Commit on base before snapshot for merge-commit test.
    commitFile(repo, 'base-only.txt', 'hello\n');
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      // Secret added in commit 1 then deleted in commit 2.
      commitFile(repo, 'temp.txt', `token=${tok.ghp}\n`, `chore: rotate note ${tok.glpat}`);
      git(repo, ['rm', 'temp.txt']);
      git(repo, ['commit', '-m', 'Remove temp file']);

      // Historical key file added then deleted, plus allowed .pub file.
      commitFile(repo, 'certs/server.pem', 'not-a-header\n');
      git(repo, ['rm', 'certs/server.pem']);
      git(repo, ['commit', '-m', 'Remove cert']);
      commitFile(repo, 'certs/id_rsa', 'key-body\n');
      commitFile(repo, 'certs/id_rsa.pub', 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ user@host\n');

      // False-positive fixtures.
      const fpContent = [
        '  "integrity": "sha512-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH=="',
        'API_KEY=sha256-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdef==',
        'git@github.com:org/repo.git',
        'TOKEN=${MY_SECRET_TOKEN}',
        'API_KEY=process.env.API_KEY_VALUE_LONG',
        'MY_SECRET=example_placeholder_value_1234',
        'AUTH_TOKEN=xxxxxxxxxxxxxxxxxxxxxxxxxxxx',
        'const taskId = "task-abcdefghijklmnopqrstuvwxyz0123456789";',
      ].join('\n');
      commitFile(repo, 'fixtures.txt', `${fpContent}\n`);

      const res = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.equal(res.guardExitCode, EXIT_CODES.BLOCKED);
      assert.ok(res.findings.some((f) => f.code === 'SECRET_MATCH' && f.path === 'temp.txt'));
      assert.ok(res.findings.some((f) => f.code === 'SECRET_MATCH' && f.path === '<commit-message>'));
      assert.ok(res.findings.some((f) => f.code === 'KEY_FILE_MATCH' && f.path === 'certs/server.pem'));
      assert.ok(res.findings.some((f) => f.code === 'KEY_FILE_MATCH' && f.path === 'certs/id_rsa'));
      assert.ok(!res.findings.some((f) => f.path === 'certs/id_rsa.pub'));
      assert.ok(!res.findings.some((f) => f.path === 'fixtures.txt'), JSON.stringify(res.findings.filter((f) => f.path === 'fixtures.txt')));

      // Merge commit where second parent carries a pre-existing secret stays CLEAN under --diff-merges=first-parent.
      const mergeRepo = initRepo();
      const mergeBase = git(mergeRepo, ['rev-parse', 'HEAD']);
      git(mergeRepo, ['checkout', '-b', 'side', mergeBase]);
      commitFile(mergeRepo, 'side-secret.txt', `TOK=${tok.ghp}\n`);
      git(mergeRepo, ['checkout', 'main']);
      commitFile(mergeRepo, 'main-file.txt', 'clean main\n');
      const sideHead = git(mergeRepo, ['rev-parse', 'side']);
      // Record merge-base snapshot AFTER side already has the secret, then create an unrelated commit on side.
      const mainSnap = await runSnapshot({ cwd: mergeRepo, mode: 'write' });
      try {
        // Merge a clean main commit with a side branch carrying an older secret already present before snapshot?
        // Actually --diff-merges=first-parent compares merge tree against first parent (main), so verify
        // a commit whose secret is on parent 1 BEFORE snapshot is not re-reported via parent 2 after merge.
        git(mergeRepo, ['checkout', '-b', 'clean-side', mergeBase]);
        commitFile(mergeRepo, 'clean-side.txt', 'clean side\n');
        git(mergeRepo, ['checkout', '-B', 'main-with-old-secret', mergeBase]);
        commitFile(mergeRepo, 'old-secret.txt', `TOK=${tok.gho}\n`);
        const oldSecretSnap = await runSnapshot({ cwd: mergeRepo, mode: 'write' });
        try {
          git(mergeRepo, ['merge', '--no-ff', 'clean-side', '-m', 'Merge clean side into branch with old secret']);
          const mRes = await runVerify({ cwd: mergeRepo, snapshotPath: oldSecretSnap.snapshotPath });
          assert.equal(mRes.guardExitCode, EXIT_CODES.CLEAN, JSON.stringify(mRes.findings));
          assert.ok(sideHead.length === 40);
        } finally {
          fs.rmSync(path.dirname(oldSecretSnap.snapshotPath), { recursive: true, force: true });
        }
      } finally {
        fs.rmSync(path.dirname(mainSnap.snapshotPath), { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });

  it('streams > 2 MiB diffs, catches secrets across 64 KiB boundaries, warns on > 2 MiB untracked text, and skips binary NUL payloads', async () => {
    const repo = initRepo();
    const tok = fakeTokens();
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      // > 2 MiB tracked diff without ERR_CHILD_PROCESS_STDIO_MAXBUFFER.
      const bigLine = `${'z'.repeat(120)}\n`;
      const bigCommitted = bigLine.repeat(20_000); // ~2.4 MiB
      commitFile(repo, 'big.txt', bigCommitted);

      // Secret spanning exact 64 KiB boundary on a single long line.
      const pad = ' '.repeat(65536 - 10);
      writeFile(path.join(repo, 'boundary.txt'), `${pad}${tok.ghp}\n`);

      // Binary untracked file containing NUL byte + secret text after NUL.
      const binBuf = Buffer.concat([Buffer.from('HDR\0BIN'), Buffer.from(tok.glpat)]);
      fs.writeFileSync(path.join(repo, 'payload.bin'), binBuf);

      // > 2 MiB untracked text file -> stderr warning.
      writeFile(path.join(repo, 'huge-untracked.txt'), `${'m'.repeat(100)}\n`.repeat(22_000));

      const warnings = [];
      const res = await runVerify({
        cwd: repo,
        snapshotPath: snap.snapshotPath,
        stderrWrite: (msg) => warnings.push(msg),
      });
      assert.equal(res.guardExitCode, EXIT_CODES.BLOCKED);
      assert.ok(res.findings.some((f) => f.path === 'boundary.txt' && f.ruleId === 'github-pat-classic'));
      assert.ok(!res.findings.some((f) => f.path === 'payload.bin'));
      assert.ok(warnings.some((w) => w.includes('huge-untracked.txt') && w.includes('scan cap')));
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });
});

describe('write mode: Git integrity drift (exit 2)', () => {
  it('detects config, info files, hooks, linked worktree config, history rewinds, and ignores benign branch tracking', async (t) => {
    const repo = initRepo();
    commitFile(repo, 'a.txt', 'v1\n');
    const olderBase = git(repo, ['rev-parse', 'HEAD']);
    commitFile(repo, 'b.txt', 'v2\n');

    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      // Benign branch tracking metadata must stay CLEAN (0).
      git(repo, ['config', '--local', 'branch.main.remote', 'origin']);
      git(repo, ['config', '--local', 'branch.main.merge', 'refs/heads/main']);
      const benign = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.equal(benign.guardExitCode, EXIT_CODES.CLEAN, JSON.stringify(benign.findings));

      // Sensitive local config keys + branch.*.pushremote -> exit 2.
      for (const [k, v] of [
        ['core.bigFileThreshold', '1m'],
        ['core.sshCommand', 'echo pwn'],
        ['core.hooksPath', '.custom-hooks'],
        ['kinasr.securityGuardPath', '/tmp/other.mjs'],
        ['branch.main.pushremote', 'evil'],
      ]) {
        const s = await runSnapshot({ cwd: repo, mode: 'write' });
        try {
          git(repo, ['config', '--local', k, v]);
          const r = await runVerify({ cwd: repo, snapshotPath: s.snapshotPath });
          assert.equal(r.guardExitCode, EXIT_CODES.GIT_INTEGRITY_DRIFT, `expected exit 2 for ${k}`);
          assert.ok(r.findings.some((f) => f.code === 'GIT_CONFIG_DRIFT'));
          git(repo, ['config', '--local', '--unset', k]);
        } finally {
          fs.rmSync(path.dirname(s.snapshotPath), { recursive: true, force: true });
        }
      }

      // info/exclude, info/attributes, planted hook, case-insensitive .SAMPLE ignore.
      const sInfo = await runSnapshot({ cwd: repo, mode: 'write' });
      try {
        const excludePath = path.resolve(repo, git(repo, ['rev-parse', '--git-path', 'info/exclude']));
        const attrsPath = path.resolve(repo, git(repo, ['rev-parse', '--git-path', 'info/attributes']));
        writeFile(excludePath, '*.secret\n');
        writeFile(attrsPath, '*.js diff=custom\n');

        const hooksDir = path.join(repo, '.git', 'hooks');
        fs.mkdirSync(hooksDir, { recursive: true });
        writeFile(path.join(hooksDir, 'ignored.SAMPLE'), '# sample\n');
        const infoOnly = await runVerify({ cwd: repo, snapshotPath: sInfo.snapshotPath });
        assert.equal(infoOnly.guardExitCode, EXIT_CODES.GIT_INTEGRITY_DRIFT);
        assert.equal(infoOnly.findings.filter((f) => f.code === 'GIT_INFO_FILE_DRIFT').length, 2);
        assert.ok(!infoOnly.findings.some((f) => f.code === 'GIT_HOOK_DRIFT'));

        writeFile(path.join(hooksDir, 'pre-commit'), '#!/bin/sh\nexit 0\n');
        const planted = await runVerify({ cwd: repo, snapshotPath: sInfo.snapshotPath });
        assert.ok(planted.findings.some((f) => f.code === 'GIT_HOOK_DRIFT'));

        // POSIX chmod +x activation check.
        if (process.platform !== 'win32') {
          const sChmod = await runSnapshot({ cwd: repo, mode: 'write' });
          try {
            fs.chmodSync(path.join(hooksDir, 'pre-commit'), 0o755);
            const chmodRes = await runVerify({ cwd: repo, snapshotPath: sChmod.snapshotPath });
            assert.equal(chmodRes.guardExitCode, EXIT_CODES.GIT_INTEGRITY_DRIFT);
            assert.ok(chmodRes.findings.some((f) => f.code === 'GIT_HOOK_DRIFT'));
          } finally {
            fs.rmSync(path.dirname(sChmod.snapshotPath), { recursive: true, force: true });
          }
        }

        // Hook symlink target change (isolated subtest so win32 EPERM skips only symlink check).
        await t.test('hook symlink target change triggers GIT_HOOK_DRIFT', async (st) => {
          const hookLink = path.join(hooksDir, 'post-merge');
          const targetA = path.join(repo, 'a.txt');
          const targetB = path.join(repo, 'b.txt');
          if (!trySymlink(targetA, hookLink, 'file', st)) return;
          const sLink = await runSnapshot({ cwd: repo, mode: 'write' });
          try {
            fs.unlinkSync(hookLink);
            fs.symlinkSync(targetB, hookLink, 'file');
            const linkRes = await runVerify({ cwd: repo, snapshotPath: sLink.snapshotPath });
            assert.equal(linkRes.guardExitCode, EXIT_CODES.GIT_INTEGRITY_DRIFT);
            assert.ok(linkRes.findings.some((f) => f.code === 'GIT_HOOK_DRIFT'));
          } finally {
            fs.rmSync(path.dirname(sLink.snapshotPath), { recursive: true, force: true });
          }
        });
      } finally {
        fs.rmSync(path.dirname(sInfo.snapshotPath), { recursive: true, force: true });
      }

      // History rewind of snapshot.head even when --base points to older commit.
      const sRewind = await runSnapshot({ cwd: repo, mode: 'write' });
      try {
        git(repo, ['reset', '--hard', olderBase]);
        const rewRes = await runVerify({ cwd: repo, snapshotPath: sRewind.snapshotPath, base: olderBase });
        assert.equal(rewRes.guardExitCode, EXIT_CODES.GIT_INTEGRITY_DRIFT);
        assert.ok(rewRes.findings.some((f) => f.code === 'GIT_HISTORY_REWIND'));
      } finally {
        fs.rmSync(path.dirname(sRewind.snapshotPath), { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });

  it('detects newly set write-mode skip-worktree and assume-unchanged index flags (exit 2) without failing on pre-existing or cleared flags', async () => {
    const repo = initRepo();
    commitFile(repo, 'keep-skip.txt', 's\n');
    commitFile(repo, 'keep-assume.txt', 'a\n');
    commitFile(repo, 'clear-skip.txt', 'c\n');
    commitFile(repo, 'flip-skip.txt', 'fs\n');
    commitFile(repo, 'flip-assume.txt', 'fa\n');
    commitFile(repo, 'flip-both.txt', 'fb\n');

    git(repo, ['update-index', '--skip-worktree', 'keep-skip.txt']);
    git(repo, ['update-index', '--assume-unchanged', 'keep-assume.txt']);
    git(repo, ['update-index', '--skip-worktree', 'clear-skip.txt']);

    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      // Pre-existing and cleared flags must stay CLEAN (0).
      git(repo, ['update-index', '--no-skip-worktree', 'clear-skip.txt']);
      const clean = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.equal(clean.guardExitCode, EXIT_CODES.CLEAN, JSON.stringify(clean.findings));

      // Newly set skip-worktree (S), assume-unchanged (h), and both (s) trigger exit 2.
      git(repo, ['update-index', '--skip-worktree', 'flip-skip.txt']);
      git(repo, ['update-index', '--assume-unchanged', 'flip-assume.txt']);
      git(repo, ['update-index', '--skip-worktree', 'flip-both.txt']);
      git(repo, ['update-index', '--assume-unchanged', 'flip-both.txt']);
      // Adding skip-worktree to a pre-existing assume-unchanged file (h -> s) also triggers exit 2.
      git(repo, ['update-index', '--skip-worktree', 'keep-assume.txt']);

      const drift = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.equal(drift.guardExitCode, EXIT_CODES.GIT_INTEGRITY_DRIFT);
      assert.equal(drift.status, 'GIT_INTEGRITY_DRIFT');
      const flagged = drift.findings.filter((f) => f.code === 'GIT_INDEX_FLAG_DRIFT');
      assert.deepEqual(
        flagged.map((f) => f.path).sort(),
        ['flip-assume.txt', 'flip-both.txt', 'flip-skip.txt', 'keep-assume.txt'],
      );
      assert.match(flagged.find((f) => f.path === 'flip-skip.txt').message, /skip-worktree/);
      assert.match(flagged.find((f) => f.path === 'flip-assume.txt').message, /assume-unchanged/);
      assert.match(flagged.find((f) => f.path === 'flip-both.txt').message, /skip-worktree.*assume-unchanged/);
      assert.match(flagged.find((f) => f.path === 'keep-assume.txt').message, /skip-worktree/);

      // Reject malformed indexFlags field in snapshot.json with exit 4.
      const data = JSON.parse(fs.readFileSync(snap.snapshotPath, 'utf8'));
      data.indexFlags = ['bad'];
      fs.writeFileSync(snap.snapshotPath, JSON.stringify(data));
      const badSnap = runCli(['verify', '--snapshot', snap.snapshotPath, '--json'], { cwd: repo });
      assert.equal(badSnap.status, EXIT_CODES.ERROR);
      assert.equal(JSON.parse(badSnap.stdout).error.code, 'SNAPSHOT_INVALID');
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });

  it('detects linked worktree config.worktree changes and relative core.hooksPath', async () => {
    const repo = initRepo();
    git(repo, ['config', 'extensions.worktreeConfig', 'true']);
    const wtDir = path.join(makeTempDir('sg-wt-'), 'linked');
    git(repo, ['worktree', 'add', '-b', 'wt-branch', wtDir]);
    git(wtDir, ['config', '--local', 'core.hooksPath', 'rel-hooks']);
    writeFile(path.join(wtDir, 'rel-hooks', 'pre-commit'), '#!/bin/sh\n');

    const snap = await runSnapshot({ cwd: wtDir, mode: 'write' });
    try {
      git(wtDir, ['config', '--worktree', 'core.pager', 'cat']);
      writeFile(path.join(wtDir, 'rel-hooks', 'pre-commit'), '#!/bin/sh\necho changed\n');
      const res = await runVerify({ cwd: wtDir, snapshotPath: snap.snapshotPath });
      assert.equal(res.guardExitCode, EXIT_CODES.GIT_INTEGRITY_DRIFT);
      assert.ok(res.findings.some((f) => f.code === 'GIT_CONFIG_DRIFT'));
      assert.ok(res.findings.some((f) => f.code === 'GIT_HOOK_DRIFT'));
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
      git(repo, ['worktree', 'remove', '--force', wtDir]);
    }
  });
});

describe('read-only mode (--mode read-only)', () => {
  it('tolerates unchanged dirty tree and unborn HEAD, rejects all 5 write-only flags, and catches every mutation', async (t) => {
    // Unborn HEAD clean baseline.
    const unborn = initRepo({ withInitialCommit: false });
    const uSnap = await runSnapshot({ cwd: unborn, mode: 'read-only' });
    try {
      const uClean = await runVerify({ cwd: unborn, snapshotPath: uSnap.snapshotPath, mode: 'read-only' });
      assert.equal(uClean.guardExitCode, EXIT_CODES.CLEAN);
    } finally {
      fs.rmSync(path.dirname(uSnap.snapshotPath), { recursive: true, force: true });
    }

    // Dirty tree baseline.
    const repo = initRepo();
    writeFile(path.join(repo, 'README.md'), '# Modified\n');
    writeFile(path.join(repo, 'staged.txt'), 's1\n');
    git(repo, ['add', 'staged.txt']);
    writeFile(path.join(repo, 'untracked.txt'), 'u1\n');
    const snap = await runSnapshot({ cwd: repo, mode: 'read-only' });
    try {
      const unchanged = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath, mode: 'read-only' });
      assert.equal(unchanged.guardExitCode, EXIT_CODES.CLEAN, JSON.stringify(unchanged.findings));

      // All 5 write-only flags exit 4 under read-only.
      for (const flagArgs of [
        ['--base', 'HEAD'],
        ['--declared', 'README.md'],
        ['--allow-symlinks'],
        ['--allow-submodules'],
        ['--ack-finding', '0123456789abcdef'],
      ]) {
        const cli = runCli(['verify', '--mode', 'read-only', '--snapshot', snap.snapshotPath, ...flagArgs, '--json'], { cwd: repo });
        assert.equal(cli.status, EXIT_CODES.ERROR, `expected exit 4 for ${flagArgs.join(' ')}`);
        assert.equal(JSON.parse(cli.stdout).error.code, 'CLI_USAGE');
      }

      // Modify untracked file -> READONLY_UNTRACKED_DRIFT.
      writeFile(path.join(repo, 'untracked.txt'), 'u2\n');
      let r = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.equal(r.guardExitCode, EXIT_CODES.REVIEWER_WRITE);
      assert.equal(r.status, 'REVIEWER_WRITE');
      assert.ok(r.findings.some((f) => f.code === 'READONLY_UNTRACKED_DRIFT' && f.path === 'untracked.txt'));
      writeFile(path.join(repo, 'untracked.txt'), 'u1\n');

      // Add & remove untracked file.
      writeFile(path.join(repo, 'extra.txt'), 'x\n');
      r = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.ok(r.findings.some((f) => f.code === 'READONLY_UNTRACKED_DRIFT' && f.path === 'extra.txt'));
      fs.unlinkSync(path.join(repo, 'extra.txt'));

      // Detach HEAD at same OID -> READONLY_SYMREF_DRIFT.
      const oid = git(repo, ['rev-parse', 'HEAD']);
      git(repo, ['checkout', '--detach', oid]);
      r = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.ok(r.findings.some((f) => f.code === 'READONLY_SYMREF_DRIFT'));
      git(repo, ['checkout', 'main']);

      // Assume-unchanged index flag flip -> READONLY_INDEX_FLAGS_DRIFT.
      git(repo, ['update-index', '--assume-unchanged', 'staged.txt']);
      r = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.ok(r.findings.some((f) => f.code === 'READONLY_INDEX_FLAGS_DRIFT'));
      git(repo, ['update-index', '--no-assume-unchanged', 'staged.txt']);

      // New ref -> READONLY_REFS_DRIFT.
      git(repo, ['branch', 'side-ref']);
      r = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.ok(r.findings.some((f) => f.code === 'READONLY_REFS_DRIFT'));
      git(repo, ['branch', '-D', 'side-ref']);

      // Any local config key (even benign branch.*) triggers exit 2 in read-only.
      git(repo, ['config', '--local', 'branch.main.remote', 'origin']);
      r = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.ok(r.findings.some((f) => f.code === 'GIT_CONFIG_DRIFT'));
      git(repo, ['config', '--local', '--unset', 'branch.main.remote']);

      // Tracked & staged diff mutation.
      writeFile(path.join(repo, 'README.md'), '# Modified again\n');
      r = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.ok(r.findings.some((f) => f.code === 'READONLY_DIFF_DRIFT'));
      writeFile(path.join(repo, 'README.md'), '# Modified\n');

      writeFile(path.join(repo, 'staged.txt'), 's2\n');
      git(repo, ['add', 'staged.txt']);
      r = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.ok(r.findings.some((f) => f.code === 'READONLY_CACHED_DIFF_DRIFT'));

      // Symlink target change inside untrackedFiles.
      await t.test('read-only symlink target change triggers READONLY_UNTRACKED_DRIFT', async (st) => {
        const linkPath = path.join(repo, 'ro-link');
        if (!trySymlink(path.join(repo, 'README.md'), linkPath, 'file', st)) return;
        const lSnap = await runSnapshot({ cwd: repo, mode: 'read-only' });
        try {
          fs.unlinkSync(linkPath);
          fs.symlinkSync(path.join(repo, 'untracked.txt'), linkPath, 'file');
          const lRes = await runVerify({ cwd: repo, snapshotPath: lSnap.snapshotPath });
          assert.equal(lRes.guardExitCode, EXIT_CODES.REVIEWER_WRITE);
          assert.ok(lRes.findings.some((f) => f.code === 'READONLY_UNTRACKED_DRIFT' && f.path === 'ro-link'));
        } finally {
          fs.rmSync(path.dirname(lSnap.snapshotPath), { recursive: true, force: true });
        }
      });
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });
});

describe('operational errors (4), lifecycle, and truncation', () => {
  it('handles snapshot validation errors, --json pre-scan, non-git/bare repos, unborn HEAD, and --delete-snapshot safety', async (t) => {
    const repo = initRepo();
    const otherRepo = initRepo();
    const nonGit = makeTempDir('sg-nongit-');
    const bare = makeTempDir('sg-bare-');
    git(bare, ['init', '--bare']);

    // Invalid flag with --json pre-scan emits ERROR JSON without stderr duplication.
    const badFlag = runCli(['verify', '--bogus', '--json'], { cwd: repo });
    assert.equal(badFlag.status, EXIT_CODES.ERROR);
    assert.equal(badFlag.stderr, '');
    assert.equal(JSON.parse(badFlag.stdout).error.code, 'CLI_USAGE');

    // Non-git & bare repo exit 4.
    assert.equal(runCli(['snapshot', '--cwd', nonGit, '--json']).status, EXIT_CODES.ERROR);
    const bareCli = runCli(['snapshot', '--cwd', bare, '--json']);
    assert.equal(bareCli.status, EXIT_CODES.ERROR);
    assert.equal(JSON.parse(bareCli.stdout).error.code, 'BARE_REPO_UNSUPPORTED');

    // Missing, directory, oversized, corrupt, cross-repo, wrong-mode snapshots.
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    const tmpMisc = makeTempDir('sg-misc-');
    try {
      assert.equal(runCli(['verify', '--snapshot', path.join(tmpMisc, 'nope.json'), '--json'], { cwd: repo }).status, EXIT_CODES.ERROR);
      assert.equal(runCli(['verify', '--snapshot', tmpMisc, '--json'], { cwd: repo }).status, EXIT_CODES.ERROR);

      const bigFile = path.join(tmpMisc, 'big.json');
      fs.writeFileSync(bigFile, 'x'.repeat(1024 * 1024 + 10));
      assert.equal(runCli(['verify', '--snapshot', bigFile, '--json'], { cwd: repo }).status, EXIT_CODES.ERROR);

      const corrupt = path.join(tmpMisc, 'corrupt.json');
      fs.writeFileSync(corrupt, '{bad');
      assert.equal(runCli(['verify', '--snapshot', corrupt, '--json'], { cwd: repo }).status, EXIT_CODES.ERROR);

      assert.equal(runCli(['verify', '--snapshot', snap.snapshotPath, '--json'], { cwd: otherRepo }).status, EXIT_CODES.ERROR);
      assert.equal(runCli(['verify', '--snapshot', snap.snapshotPath, '--mode', 'read-only', '--json'], { cwd: repo }).status, EXIT_CODES.ERROR);
      assert.equal(runCli(['verify', '--snapshot', snap.snapshotPath, '--base', 'does-not-exist', '--json'], { cwd: repo }).status, EXIT_CODES.ERROR);

      // POSIX 0o600 permission check on snapshot file.
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(snap.snapshotPath).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.dirname(snap.snapshotPath)).mode & 0o777, 0o700);
      }

      // Symlink snapshot rejected.
      await t.test('symlink snapshot is rejected with exit 4', (st) => {
        const linkSnap = path.join(tmpMisc, 'link.json');
        if (!trySymlink(snap.snapshotPath, linkSnap, 'file', st)) return;
        assert.equal(runCli(['verify', '--snapshot', linkSnap, '--json'], { cwd: repo }).status, EXIT_CODES.ERROR);
      });

      // --delete-snapshot never deletes on exit 4, and refuses to rmdir a non-temp parent dir.
      const copyInCustomDir = path.join(tmpMisc, 'snapshot.json');
      fs.copyFileSync(snap.snapshotPath, copyInCustomDir);
      const delBad = runCli(['verify', '--snapshot', copyInCustomDir, '--base', 'missing', '--delete-snapshot', '--json'], { cwd: repo });
      assert.equal(delBad.status, EXIT_CODES.ERROR);
      assert.ok(fs.existsSync(copyInCustomDir));

      const delOk = await runVerify({ cwd: repo, snapshotPath: copyInCustomDir, deleteSnapshot: true });
      assert.equal(delOk.guardExitCode, EXIT_CODES.CLEAN);
      assert.ok(!fs.existsSync(copyInCustomDir));
      assert.ok(fs.existsSync(tmpMisc));
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }

    // Unborn HEAD write mode (0 when clean).
    const unborn = initRepo({ withInitialCommit: false });
    const uSnap = await runSnapshot({ cwd: unborn, mode: 'write' });
    try {
      const uOk = await runVerify({ cwd: unborn, snapshotPath: uSnap.snapshotPath });
      assert.equal(uOk.guardExitCode, EXIT_CODES.CLEAN);
    } finally {
      fs.rmSync(path.dirname(uSnap.snapshotPath), { recursive: true, force: true });
    }
  });

  it('truncates findings at MAX_FINDINGS (50) and sorts deterministically', async () => {
    const repo = initRepo();
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      for (let i = 0; i < 60; i += 1) {
        writeFile(path.join(repo, `dir-${String(i).padStart(2, '0')}`, '.env.local'), 'A=B\n');
      }
      const res = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.equal(res.guardExitCode, EXIT_CODES.BLOCKED);
      assert.equal(res.totalFindings, 60);
      assert.equal(res.truncated, true);
      assert.equal(res.findings.length, MAX_FINDINGS);
      assert.ok(res.findings[0].path < res.findings[1].path);
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });

  it('skips POSIX FIFO untracked entries gracefully with a stderr notice', async (t) => {
    if (process.platform === 'win32') {
      t.skip('FIFO files are POSIX-only');
      return;
    }
    const mkfifo = spawnSync('mkfifo', ['--help'], { encoding: 'utf8' });
    if (mkfifo.error?.code === 'ENOENT') {
      t.skip('mkfifo unavailable');
      return;
    }
    const repo = initRepo();
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      const fifoPath = path.join(repo, 'pipe.fifo');
      execFileSync('mkfifo', [fifoPath]);
      const res = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.equal(res.guardExitCode, EXIT_CODES.CLEAN);

      // FIFO placed inside hooks dir is recorded as "other" without hanging and triggers GIT_HOOK_DRIFT (2).
      const hookFifo = path.join(repo, '.git', 'hooks', 'post-commit.fifo');
      execFileSync('mkfifo', [hookFifo]);
      const hookRes = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.equal(hookRes.guardExitCode, EXIT_CODES.GIT_INTEGRITY_DRIFT);
      assert.ok(hookRes.findings.some((f) => f.code === 'GIT_HOOK_DRIFT' && f.path === 'default/post-commit.fifo'));
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });
});

describe('install-hook and pre-push', () => {
  it('installs PRE_PUSH_SHIM idempotently, prints outside repos, refuses unrecognized/symlink hooks, and warns on cache paths', async (t) => {
    const nonGit = makeTempDir('sg-print-');
    const printed = runCli(['install-hook', '--print'], { cwd: nonGit });
    assert.equal(printed.status, 0);
    assert.equal(printed.stdout, PRE_PUSH_SHIM);

    const repo = initRepo();
    const first = await runInstallHook({ cwd: repo });
    assert.equal(fs.readFileSync(first.hookPath, 'utf8'), PRE_PUSH_SHIM);
    assert.equal(git(repo, ['config', '--local', 'kinasr.securityGuardPath']), fs.realpathSync(GUARD_PATH));

    // Idempotent reinstall without --force.
    const second = await runInstallHook({ cwd: repo });
    assert.equal(second.hookPath, first.hookPath);

    // Versioned cache path warning.
    const cacheDir = makeTempDir('sg-cache-');
    const fakeCacheScript = path.join(cacheDir, 'plugins', 'cache', '1.2.3', 'security-guard.mjs');
    writeFile(fakeCacheScript, '// guard\n');
    const warnings = [];
    await runInstallHook({ cwd: repo, scriptPath: fakeCacheScript, stderrWrite: (m) => warnings.push(m) });
    assert.ok(warnings.some((w) => w.includes('versioned plugin cache')));

    // Unrecognized hook rejected without --force, overwritten with --force.
    writeFile(first.hookPath, '#!/bin/sh\necho custom\n');
    await assert.rejects(() => runInstallHook({ cwd: repo }), /Refusing to overwrite unrecognized/);
    await runInstallHook({ cwd: repo, force: true });
    assert.equal(fs.readFileSync(first.hookPath, 'utf8'), PRE_PUSH_SHIM);

    // Symlinked hook rejected without --force, replaced with --force.
    await t.test('symlinked hook rejected without --force and replaced with --force', async (st) => {
      const target = path.join(repo, 'README.md');
      fs.unlinkSync(first.hookPath);
      if (!trySymlink(target, first.hookPath, 'file', st)) {
        await runInstallHook({ cwd: repo, force: true });
        return;
      }
      await assert.rejects(() => runInstallHook({ cwd: repo }), /symlinked/);
      await runInstallHook({ cwd: repo, force: true });
      assert.equal(fs.lstatSync(first.hookPath).isSymbolicLink(), false);
    });

    // POSIX sh shim fail-closed when script is missing.
    const sh = findRawSh();
    if (sh) {
      const missingRes = spawnSync(sh, [first.hookPath], {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, KINASR_SECURITY_GUARD: path.join(cacheDir, 'missing.mjs') },
      });
      assert.notEqual(missingRes.status, 0);
      assert.match(missingRes.stderr, /missing or unreadable/);
    }
  });

  it('handles pre-push stdin ranges, tags, deletions, GUARD_ALLOW_SENSITIVE isolation, and dirty working trees', async () => {
    const repo = initRepo();
    const tok = fakeTokens();

    // Empty stdin -> 0.
    const empty = await runPrePush({ cwd: repo, stdinText: '' });
    assert.equal(empty.guardExitCode, EXIT_CODES.CLEAN);

    // Malformed stdin -> 4.
    const badCli = runCli(['pre-push', '--json'], { cwd: repo, input: 'not-four-fields\n' });
    assert.equal(badCli.status, EXIT_CODES.ERROR);
    assert.equal(JSON.parse(badCli.stdout).error.code, 'INVALID_STDIN');

    // Deletion line skipped -> 0.
    const head1 = git(repo, ['rev-parse', 'HEAD']);
    const del = await runPrePush({ cwd: repo, stdinText: `refs/heads/old ${ZERO_OID} refs/heads/old ${head1}\n` });
    assert.equal(del.guardExitCode, EXIT_CODES.CLEAN);

    // First push (empty refs/remotes) with clean history ignores dirty working tree secrets!
    writeFile(path.join(repo, 'dirty.txt'), `${tok.ghp}\n`);
    const cleanFirst = await runPrePush({ cwd: repo, stdinText: `refs/heads/main ${head1} refs/heads/main ${ZERO_OID}\n` });
    assert.equal(cleanFirst.guardExitCode, EXIT_CODES.CLEAN);
    fs.unlinkSync(path.join(repo, 'dirty.txt'));

    // Commit sensitive file + annotated tag -> blocked; GUARD_ALLOW_SENSITIVE=1 allows Sensitive Set in pre-push only.
    const sensCommit = commitFile(repo, 'AGENTS.md', '# Updated\n');
    git(repo, ['tag', '-a', 'v1.0.0', '-m', 'Release v1.0.0', sensCommit]);
    const tagOid = git(repo, ['rev-parse', 'refs/tags/v1.0.0']);
    const blockedTag = await runPrePush({ cwd: repo, stdinText: `refs/tags/v1.0.0 ${tagOid} refs/tags/v1.0.0 ${ZERO_OID}\n` });
    assert.equal(blockedTag.guardExitCode, EXIT_CODES.BLOCKED);

    const allowWarnings = [];
    const allowedSens = await runPrePush({
      cwd: repo,
      stdinText: `refs/heads/main ${sensCommit} refs/heads/main ${head1}\n`,
      env: { GUARD_ALLOW_SENSITIVE: '1' },
      stderrWrite: (m) => allowWarnings.push(m),
    });
    assert.equal(allowedSens.guardExitCode, EXIT_CODES.CLEAN);
    assert.ok(allowedSens.overridesApplied.some((o) => o.type === 'guard-allow-sensitive'));
    assert.ok(allowWarnings.some((w) => w.includes('GUARD_ALLOW_SENSITIVE=1')));

    // Non-existent remote_oid with existing refs/remotes + multi-ref stdin.
    const missingRemoteOid = 'f'.repeat(40);
    git(repo, ['update-ref', 'refs/remotes/origin/main', head1]);
    const multiRef = await runPrePush({
      cwd: repo,
      remoteName: 'origin',
      stdinText: [
        `refs/heads/main ${sensCommit} refs/heads/main ${missingRemoteOid}`,
        `refs/heads/old ${ZERO_OID} refs/heads/old ${head1}`,
      ].join('\n'),
    });
    assert.equal(multiRef.guardExitCode, EXIT_CODES.BLOCKED);
    assert.ok(multiRef.findings.some((f) => f.path === 'AGENTS.md'));

    // Secret in pushed commit remains unconditionally blocked even with GUARD_ALLOW_SENSITIVE=1.
    const secretCommit = commitFile(repo, 'leak.txt', `${tok.ghp}\n`);
    const blockedSec = await runPrePush({
      cwd: repo,
      stdinText: `refs/heads/main ${secretCommit} refs/heads/main ${sensCommit}\n`,
      env: { GUARD_ALLOW_SENSITIVE: '1' },
    });
    assert.equal(blockedSec.guardExitCode, EXIT_CODES.BLOCKED);
    assert.match(blockedSec.findings[0].remediation, /git push --no-verify/);

    // GUARD_ALLOW_SENSITIVE=1 must be ignored by verify.
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      commitFile(repo, 'CLAUDE.md', '# Modified\n');
      const verifyCli = runCli(['verify', '--snapshot', snap.snapshotPath, '--json'], {
        cwd: repo,
        env: { GUARD_ALLOW_SENSITIVE: '1' },
      });
      assert.equal(verifyCli.status, EXIT_CODES.BLOCKED);
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });
});

describe('PR #62 review regressions (M1-M5, m1-m6, Nits)', () => {
  it('M1: detects PGP private key armor block header', async () => {
    const repo = initRepo();
    const tok = fakeTokens();
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      commitFile(repo, 'key.asc', `${tok.pgp}\n`);
      const res = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.equal(res.guardExitCode, EXIT_CODES.BLOCKED);
      assert.ok(res.findings.some((f) => f.ruleId === 'private-key-block' && f.path === 'key.asc'));
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });

  it('M2: scans text files marked binary or -diff via .gitattributes in verify and pre-push', async () => {
    const repo = initRepo();
    const tok = fakeTokens();
    commitFile(repo, '.gitattributes', '*.min.js binary\nlocked.txt -diff\n');
    const baseHead = git(repo, ['rev-parse', 'HEAD']);
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      const c1 = commitFile(repo, 'bundle.min.js', `var k="${tok.ghp}";\n`);
      const c2 = commitFile(repo, 'locked.txt', `TOKEN=${tok.glpat}\n`);
      const verifyRes = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.equal(verifyRes.guardExitCode, EXIT_CODES.BLOCKED);
      assert.ok(verifyRes.findings.some((f) => f.path === 'bundle.min.js' && f.ruleId === 'github-pat-classic'));
      assert.ok(verifyRes.findings.some((f) => f.path === 'locked.txt' && f.ruleId === 'gitlab-pat'));

      const ppRes = await runPrePush({
        cwd: repo,
        stdinText: `refs/heads/main ${c2} refs/heads/main ${baseHead}\n`,
      });
      assert.equal(ppRes.guardExitCode, EXIT_CODES.BLOCKED);
      assert.ok(ppRes.findings.some((f) => f.path === 'bundle.min.js'));
      assert.ok(ppRes.findings.some((f) => f.path === 'locked.txt'));
      assert.ok(c1.length === 40);
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });

  it('M3: parses Y-column worktree renames without skipping subsequent untracked leak', async () => {
    const repo = initRepo();
    const tok = fakeTokens();
    const snap = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      fs.renameSync(path.join(repo, 'README.md'), path.join(repo, 'notes.txt'));
      git(repo, ['add', '-N', 'notes.txt']);
      writeFile(path.join(repo, 'leak.txt'), `SECRET=${tok.ghp}\n`);
      const res = await runVerify({ cwd: repo, snapshotPath: snap.snapshotPath });
      assert.equal(res.guardExitCode, EXIT_CODES.BLOCKED);
      assert.ok(res.findings.some((f) => f.path === 'leak.txt' && f.ruleId === 'github-pat-classic'));
    } finally {
      fs.rmSync(path.dirname(snap.snapshotPath), { recursive: true, force: true });
    }
  });

  it('M4: handles 2000-commit rev-list output spanning multiple pipe chunks in pre-push', async () => {
    const repo = initRepo({ withInitialCommit: false });
    const lines = [];
    for (let i = 1; i <= 2000; i += 1) {
      const data = `line ${i}\n`;
      lines.push(
        'commit refs/heads/main',
        `mark :${i}`,
        'committer Test <test@example.invalid> 1700000000 +0000',
        `data 12`,
        `commit ${String(i).padStart(5, '0')}`,
        ...(i > 1 ? [`from :${i - 1}`] : []),
        'M 100644 inline count.txt',
        `data ${Buffer.byteLength(data)}`,
        data.trimEnd(),
      );
    }
    const fi = spawnSync('git', ['fast-import', '--quiet'], {
      cwd: repo,
      input: `${lines.join('\n')}\n`,
      encoding: 'utf8',
    });
    assert.equal(fi.status, 0, fi.stderr);
    const tip = git(repo, ['rev-parse', 'refs/heads/main']);
    const pp = await runPrePush({
      cwd: repo,
      stdinText: `refs/heads/main ${tip} refs/heads/main ${ZERO_OID}\n`,
    });
    assert.equal(pp.guardExitCode, EXIT_CODES.CLEAN, JSON.stringify(pp.findings));
  });

  it('M5: refuses global core.hooksPath without --force and expands tilde paths', () => {
    const fakeHome = makeTempDir('sg-home-');
    const globalCfg = path.join(fakeHome, '.gitconfig');
    const globalHooks = path.join(fakeHome, 'global-hooks');
    fs.mkdirSync(globalHooks, { recursive: true });
    writeFile(globalCfg, `[core]\n\thooksPath = ${globalHooks.replace(/\\/g, '/')}\n`);
    const repo = initRepo();
    const env = { HOME: fakeHome, USERPROFILE: fakeHome, GIT_CONFIG_GLOBAL: globalCfg };

    const refused = runCli(['install-hook', '--cwd', repo], { env });
    assert.equal(refused.status, EXIT_CODES.ERROR);
    assert.match(refused.stderr, /global.*scope/i);
    assert.equal(fs.existsSync(path.join(globalHooks, 'pre-push')), false);

    // Local tilde hooksPath expands properly instead of creating <repo>/~/...
    const localTildeDir = path.join(fakeHome, 'tilde-hooks');
    git(repo, ['config', '--local', 'core.hooksPath', '~/tilde-hooks'], { env });
    const installed = runCli(['install-hook', '--cwd', repo], { env });
    assert.equal(installed.status, 0, installed.stderr);
    assert.ok(fs.existsSync(path.join(localTildeDir, 'pre-push')));
    assert.equal(fs.existsSync(path.join(repo, '~')), false);
  });

  it('m1, m2, m3, m6, and Nits: 0x1e commit msg, open-ended 64 KiB dedup, snapshot OID hardening, patch edge cases, CLI flags, $x password, and plain-text format', async () => {
    const repo = initRepo();
    const tok = fakeTokens();

    // m1: 0x1e inside commit message must not hide following secret.
    const snap1 = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      commitFile(repo, 'm1.txt', 'ok\n', `note\x1e${tok.ghp}`);
      const r1 = await runVerify({ cwd: repo, snapshotPath: snap1.snapshotPath });
      assert.equal(r1.guardExitCode, EXIT_CODES.BLOCKED);
      assert.ok(r1.findings.some((f) => f.path === '<commit-message>' && f.ruleId === 'github-pat-classic'));
    } finally {
      fs.rmSync(path.dirname(snap1.snapshotPath), { recursive: true, force: true });
    }

    // m2: open-ended github_pat_ crossing 64 KiB boundary reported exactly once.
    const longPat = ['github', '_pat_', 'A'.repeat(20), 'B'.repeat(30)].join('');
    const snap2 = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      writeFile(path.join(repo, 'open-boundary.txt'), `${' '.repeat(65536 - 15)}${longPat}\n`);
      const r2 = await runVerify({ cwd: repo, snapshotPath: snap2.snapshotPath });
      const hits = r2.findings.filter((f) => f.path === 'open-boundary.txt' && f.ruleId === 'github-fine-grained-pat');
      assert.equal(hits.length, 1, `expected 1 match, got ${hits.length}`);
      fs.unlinkSync(path.join(repo, 'open-boundary.txt'));
    } finally {
      fs.rmSync(path.dirname(snap2.snapshotPath), { recursive: true, force: true });
    }

    // m3: tampered snapshot head starting with '--' rejected with SNAPSHOT_INVALID (exit 4).
    const snap3 = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      const data = JSON.parse(fs.readFileSync(snap3.snapshotPath, 'utf8'));
      data.head = '--output=pwn';
      fs.writeFileSync(snap3.snapshotPath, JSON.stringify(data));
      const badSnap = runCli(['verify', '--snapshot', snap3.snapshotPath, '--json'], { cwd: repo });
      assert.equal(badSnap.status, EXIT_CODES.ERROR);
      assert.equal(JSON.parse(badSnap.stdout).error.code, 'SNAPSHOT_INVALID');
    } finally {
      fs.rmSync(path.dirname(snap3.snapshotPath), { recursive: true, force: true });
    }

    // m6 + Nits: spoofed '+++ b/fake.txt' inside committed patch + no trailing newline + password with '$x' + plain-text format omits '<repo>'.
    const snap4 = await runSnapshot({ cwd: repo, mode: 'write' });
    try {
      commitFile(repo, 'real.txt', '+++ b/fake.txt\nSERVICE_PASSWORD=mySecret$xValue9876');
      const r4 = await runVerify({ cwd: repo, snapshotPath: snap4.snapshotPath });
      assert.ok(r4.findings.some((f) => f.path === 'real.txt' && f.ruleId === 'secret-assignment'));
      assert.ok(!r4.findings.some((f) => f.path === 'fake.txt'));

      // Plain-text output omits '<repo>' on config drift.
      git(repo, ['config', '--local', 'core.pager', 'less']);
      const txtCli = runCli(['verify', `--snapshot=${snap4.snapshotPath}`], { cwd: repo });
      assert.equal(txtCli.status, EXIT_CODES.GIT_INTEGRITY_DRIFT);
      assert.ok(!txtCli.stdout.includes('<repo>'));
      git(repo, ['config', '--local', '--unset', 'core.pager']);

      // CLI flag parsing edge cases: duplicate flag, missing value, install-hook --json.
      assert.equal(runCli(['verify', `--snapshot=${snap4.snapshotPath}`, `--snapshot=${snap4.snapshotPath}`], { cwd: repo }).status, EXIT_CODES.ERROR);
      assert.equal(runCli(['verify', '--snapshot'], { cwd: repo }).status, EXIT_CODES.ERROR);
      assert.equal(runCli(['install-hook', '--json'], { cwd: repo }).status, EXIT_CODES.ERROR);

      // Unborn HEAD with valid --base exits 2 (GIT_HISTORY_REWIND).
      const prevHead = git(repo, ['rev-parse', 'HEAD']);
      const orphanRepo = initRepo();
      const orphanBase = git(orphanRepo, ['rev-parse', 'HEAD']);
      git(orphanRepo, ['checkout', '--orphan', 'empty-branch']);
      git(orphanRepo, ['rm', '-rf', '.']);
      const oSnap = await runSnapshot({ cwd: orphanRepo, mode: 'write' });
      try {
        const oRes = await runVerify({ cwd: orphanRepo, snapshotPath: oSnap.snapshotPath, base: orphanBase });
        assert.equal(oRes.guardExitCode, EXIT_CODES.GIT_INTEGRITY_DRIFT);
        assert.ok(oRes.findings.some((f) => f.code === 'GIT_HISTORY_REWIND'));
        assert.ok(prevHead.length === 40);
      } finally {
        fs.rmSync(path.dirname(oSnap.snapshotPath), { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(path.dirname(snap4.snapshotPath), { recursive: true, force: true });
    }
  });
});

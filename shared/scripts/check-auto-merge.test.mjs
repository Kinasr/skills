import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CHECK_NAME,
  MAX_CHANGED_LINES,
  MAX_FILES,
  isCodingStandardsPath,
  isLockfilePath,
  normalizeModelFamily,
  parseNumstatZ,
  runCheckAutoMerge,
  runCli,
} from './check-auto-merge.mjs';
import { EXIT_CODES } from './test-guards-lib.mjs';
import { EXIT_CODES as SECURITY_EXIT_CODES } from './security-guard.mjs';

const CLI_PATH = fileURLToPath(new URL('./check-auto-merge.mjs', import.meta.url));
const tempDirs = [];

function makeTempDir(prefix = 'kinasr-auto-merge-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function git(cwd, args, { input } = {}) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

function writeFile(repoDir, relPath, content) {
  const full = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function writeBinary(repoDir, relPath, buffer) {
  const full = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, buffer);
  return full;
}

function linesText(count, prefix = 'line') {
  return `${Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join('\n')}\n`;
}

function initRepo({ withWorkflow = false } = {}) {
  const dir = makeTempDir();
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'core.autocrlf', 'false']);

  writeFile(dir, 'README.md', '# Fixture\n');
  writeFile(dir, 'src/app.mjs', 'export function add(a, b) {\n  return a + b;\n}\n');
  writeFile(
    dir,
    'src/app.test.mjs',
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { add } from './app.mjs';",
      '',
      "test('add', () => {",
      '  assert.equal(add(1, 2), 3);',
      '  assert.equal(add(2, 3), 5);',
      '});',
      '',
    ].join('\n'),
  );
  if (withWorkflow) {
    writeFile(dir, '.github/workflows/ci.yml', 'name: CI\non: [push]\n');
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'chore: initial commit']);
  const baseSha = git(dir, ['rev-parse', 'HEAD']).trim();
  git(dir, ['checkout', '-b', 'feat/sample']);
  return { dir, baseSha };
}

function commitAll(dir, message) {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}

function makeFakeCapture() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
    getOut: () => out,
    getErr: () => err,
  };
}

describe('pure helpers', () => {
  it('classifies lockfiles case-insensitively and excludes bare .lock dotfiles', () => {
    assert.equal(isLockfilePath('package-lock.json'), true);
    assert.equal(isLockfilePath('packages/web/pnpm-lock.yaml'), true);
    assert.equal(isLockfilePath('packages\\web\\PNPM-LOCK.YAML'), true);
    assert.equal(isLockfilePath('nested/Cargo.lock'), true);
    assert.equal(isLockfilePath('nested\\UPPER.LOCK'), true);
    assert.equal(isLockfilePath('go.sum'), true);
    assert.equal(isLockfilePath('bun.lockb'), true);
    assert.equal(isLockfilePath('gradle.lockfile'), true);
    assert.equal(isLockfilePath('packages.lock.json'), true);
    assert.equal(isLockfilePath('Package.Resolved'), true);
    assert.equal(isLockfilePath('shrinkwrap.yaml'), true);
    assert.equal(isLockfilePath('npm-shrinkwrap.json'), true);
    assert.equal(isLockfilePath('.terraform.lock.hcl'), true);
    assert.equal(isLockfilePath('modules/vpc/.terraform.lock.hcl'), true);
    assert.equal(isLockfilePath('go.work.sum'), true);
    assert.equal(isLockfilePath('.lock'), false);
    assert.equal(isLockfilePath('nested/.lock'), false);
    assert.equal(isLockfilePath('nested\\.lock'), false);
    assert.equal(isLockfilePath('src/lock.mjs'), false);
  });

  it('classifies CODING_STANDARDS.md across POSIX and Windows paths', () => {
    assert.equal(isCodingStandardsPath('CODING_STANDARDS.md'), true);
    assert.equal(isCodingStandardsPath('docs/coding_standards.md'), true);
    assert.equal(isCodingStandardsPath('docs\\sub\\Coding_Standards.MD'), true);
    assert.equal(isCodingStandardsPath('docs/other_standards.md'), false);
  });

  it('parses NUL-delimited numstat records including spaces, tabs, quotes, Unicode, and binaries', () => {
    const sample = [
      '12\t3\tdir with spaces/café "quote"\ttab.mjs',
      '-\t-\tassets/logo.png',
      '',
    ].join('\0');
    const parsed = parseNumstatZ(sample);
    assert.deepEqual(parsed, [
      { path: 'dir with spaces/café "quote"\ttab.mjs', added: 12, deleted: 3, binary: false },
      { path: 'assets/logo.png', added: 0, deleted: 0, binary: true },
    ]);
    assert.deepEqual(parseNumstatZ(''), []);
    assert.throws(() => parseNumstatZ('12\t3\0'), /Malformed numstat/);
    assert.throws(() => parseNumstatZ('abc\t1\tfile.mjs\0'), /Invalid numstat/);
  });

  it('normalizes model IDs through closed family rules with namespace stripping', () => {
    assert.equal(normalizeModelFamily('claude-sonnet-4'), 'anthropic');
    assert.equal(normalizeModelFamily('openrouter/anthropic/claude-opus-4'), 'anthropic');
    assert.equal(normalizeModelFamily('google/gemini-2.5-pro'), 'google');
    assert.equal(normalizeModelFamily('openai/o3'), 'openai');
    assert.equal(normalizeModelFamily('gpt-4.1'), 'openai');
    assert.equal(normalizeModelFamily('o1-preview'), 'openai');
    assert.equal(normalizeModelFamily('o1-mini'), 'openai');
    assert.equal(normalizeModelFamily('o3-mini'), 'openai');
    assert.equal(normalizeModelFamily('o4-mini'), 'openai');
    assert.equal(normalizeModelFamily('o3foo'), null);
    assert.equal(normalizeModelFamily('o100'), null);
    assert.equal(normalizeModelFamily('anthropic.claude-3-7-sonnet-20250219-v1:0'), 'anthropic');
    assert.equal(normalizeModelFamily('us.anthropic.claude-opus-4-1-v1:0'), 'anthropic');
    assert.equal(normalizeModelFamily('codex-mini'), 'openai');
    assert.equal(normalizeModelFamily('chatgpt-4o-latest'), 'openai');
    assert.equal(normalizeModelFamily('meta/llama-3.3-70b'), 'meta');
    assert.equal(normalizeModelFamily('mistral-large-latest'), 'mistral');
    assert.equal(normalizeModelFamily('codestral-latest'), 'mistral');
    assert.equal(normalizeModelFamily('pixtral-12b'), 'mistral');
    assert.equal(normalizeModelFamily('deepseek-r1'), 'deepseek');
    assert.equal(normalizeModelFamily('qwen2.5-coder-32b'), 'qwen');
    assert.equal(normalizeModelFamily('grok-3'), 'xai');
    assert.equal(normalizeModelFamily('command-r-plus'), 'cohere');
    assert.equal(normalizeModelFamily('vendor/custom-unknown-9b'), null);
    assert.equal(normalizeModelFamily(''), null);
    assert.equal(normalizeModelFamily(null), null);
  });
});

describe('runCheckAutoMerge eligibility and bounds', () => {
  it('passes an eligible 3-file / 110-line commit with cross-model IDs and workflow detection', async () => {
    const { dir, baseSha } = initRepo({ withWorkflow: true });
    writeFile(dir, 'src/a.txt', linesText(40, 'a'));
    writeFile(dir, 'src/b.txt', linesText(40, 'b'));
    writeFile(dir, 'src/c.txt', linesText(30, 'c'));
    const headSha = commitAll(dir, 'feat: add three small files');

    const res = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'openrouter/anthropic/claude-sonnet-4',
      reviewerModel: 'google/gemini-2.5-pro',
    });

    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.equal(res.payload.schema, 1);
    assert.equal(res.payload.check, CHECK_NAME);
    assert.equal(res.payload.status, 'PASS');
    assert.equal(res.payload.eligible, true);
    assert.equal(res.payload.base, baseSha);
    assert.equal(res.payload.head, headSha);
    assert.deepEqual(res.payload.reasons, []);
    assert.equal(res.payload.metrics.files, 3);
    assert.equal(res.payload.metrics.totalChangedLines, 110);
    assert.equal(res.payload.metrics.workflowsPresent, true);
    assert.equal(res.payload.metrics.hostFamily, 'anthropic');
    assert.equal(res.payload.metrics.reviewerFamily, 'google');
    assert.equal(res.payload.checks.modelFamily, 'PASS');
  });

  it('passes exact boundary (5 files, 200 lines) with omitted model IDs and workflowsPresent=false', async () => {
    const { dir } = initRepo({ withWorkflow: false });
    for (let i = 1; i <= MAX_FILES; i += 1) {
      writeFile(dir, `src/f${i}.txt`, linesText(MAX_CHANGED_LINES / MAX_FILES, `f${i}`));
    }
    commitAll(dir, 'feat: exact boundary');

    const res = await runCheckAutoMerge({ base: 'main', cwd: dir });
    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.equal(res.payload.metrics.files, 5);
    assert.equal(res.payload.metrics.totalChangedLines, 200);
    assert.equal(res.payload.metrics.workflowsPresent, false);
    assert.equal(res.payload.checks.modelFamily, 'SKIPPED');
  });

  it('detects workflow files added on base tip after branching', async () => {
    const { dir, baseSha } = initRepo({ withWorkflow: false });
    writeFile(dir, 'src/feat.txt', 'feature change\n');
    commitAll(dir, 'feat: branch change');

    git(dir, ['checkout', 'main']);
    writeFile(dir, '.github/workflows/ci.yml', 'name: CI\non: [pull_request]\n');
    commitAll(dir, 'ci: add workflow after branch point');
    git(dir, ['checkout', 'feat/sample']);

    const res = await runCheckAutoMerge({ base: 'main', cwd: dir });
    assert.equal(res.exitCode, EXIT_CODES.OK);
    assert.equal(res.payload.base, baseSha);
    assert.equal(res.payload.metrics.workflowsPresent, true);
  });

  it('fails EMPTY_DIFF, TOO_MANY_FILES, TOO_MANY_LINES, DIRTY_WORKING_TREE, and BINARY_FILES_PRESENT', async () => {
    const emptyRepo = initRepo();
    const emptyRes = await runCheckAutoMerge({ base: 'main', cwd: emptyRepo.dir });
    assert.equal(emptyRes.exitCode, EXIT_CODES.FAIL);
    assert.ok(emptyRes.payload.reasons.some((r) => r.code === 'EMPTY_DIFF'));

    const boundsRepo = initRepo();
    for (let i = 1; i <= 6; i += 1) {
      writeFile(boundsRepo.dir, `src/f${i}.txt`, linesText(i === 1 ? 196 : 1, `x${i}`));
    }
    writeBinary(boundsRepo.dir, 'assets/blob.bin', Buffer.from([0x00, 0x01, 0x02, 0xff]));
    commitAll(boundsRepo.dir, 'feat: exceed bounds');
    writeFile(boundsRepo.dir, 'untracked.tmp', 'dirty\n');

    const res = await runCheckAutoMerge({ base: 'main', cwd: boundsRepo.dir });
    const codes = res.payload.reasons.map((r) => r.code);
    assert.equal(res.exitCode, EXIT_CODES.FAIL);
    assert.ok(codes.includes('TOO_MANY_FILES'));
    assert.ok(codes.includes('TOO_MANY_LINES'));
    assert.ok(codes.includes('BINARY_FILES_PRESENT'));
    assert.ok(codes.includes('DIRTY_WORKING_TREE'));
  });

  it('handles spaces/Unicode filenames, nested lockfiles, bare .lock, and CODING_STANDARDS.md', async () => {
    const dotLockRepo = initRepo();
    writeFile(dotLockRepo.dir, 'nested/.lock', 'not a lockfile\n');
    writeFile(dotLockRepo.dir, 'notes/café résumé.txt', 'hello\n');
    commitAll(dotLockRepo.dir, 'feat: unicode and bare dotlock');

    const passRes = await runCheckAutoMerge({ base: 'main', cwd: dotLockRepo.dir });
    assert.equal(passRes.exitCode, EXIT_CODES.OK);
    assert.equal(passRes.payload.metrics.lockfiles, 0);

    const badRepo = initRepo();
    writeFile(badRepo.dir, 'packages/app/pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
    writeFile(badRepo.dir, 'nested/UPPER.LOCK', 'locked\n');
    writeFile(badRepo.dir, 'docs/coding_standards.md', '# weakened\n');
    commitAll(badRepo.dir, 'chore: lockfiles and standards');

    const failRes = await runCheckAutoMerge({ base: 'main', cwd: badRepo.dir });
    const codes = failRes.payload.reasons.map((r) => r.code);
    assert.equal(failRes.exitCode, EXIT_CODES.FAIL);
    assert.ok(codes.includes('LOCKFILE_MODIFIED'));
    assert.ok(codes.includes('CODING_STANDARDS_MODIFIED'));
    assert.equal(failRes.payload.metrics.lockfiles, 2);
    assert.equal(failRes.payload.metrics.codingStandardsModified, true);
  });
});

describe('live security-guard and check-test-removal integrations', () => {
  it('blocks Sensitive Set edits, secrets, symlink (120000), and submodule (160000) via security-guard', async () => {
    const agentsRepo = initRepo();
    writeFile(agentsRepo.dir, 'AGENTS.md', '# modified instructions\n');
    commitAll(agentsRepo.dir, 'chore: edit AGENTS');
    const agentsRes = await runCheckAutoMerge({ base: 'main', cwd: agentsRepo.dir });
    assert.equal(agentsRes.exitCode, EXIT_CODES.FAIL);
    assert.ok(agentsRes.payload.reasons.some((r) => r.code === 'SECURITY_GUARD_FAILED'));

    const wfRepo = initRepo();
    writeFile(wfRepo.dir, '.github/workflows/ci.yml', 'name: CI\non: [push]\n');
    commitAll(wfRepo.dir, 'ci: add workflow');
    const wfRes = await runCheckAutoMerge({ base: 'main', cwd: wfRepo.dir });
    assert.equal(wfRes.exitCode, EXIT_CODES.FAIL);
    assert.ok(wfRes.payload.reasons.some((r) => r.code === 'SECURITY_GUARD_FAILED'));

    const secretRepo = initRepo();
    const fakeToken = ['ghp_', 'a1B2c3D4e5F6g7H8i9J0', 'k1L2m3N4o5P6q7R8'].join('');
    writeFile(secretRepo.dir, 'src/cfg.mjs', `export const token = '${fakeToken}';\n`);
    commitAll(secretRepo.dir, 'feat: leak token');
    const secretRes = await runCheckAutoMerge({ base: 'main', cwd: secretRepo.dir });
    assert.equal(secretRes.exitCode, EXIT_CODES.FAIL);
    assert.ok(secretRes.payload.reasons.some((r) => r.code === 'SECURITY_GUARD_FAILED'));

    const symlinkRepo = initRepo();
    const blobOid = git(symlinkRepo.dir, ['hash-object', '-w', '--stdin'], { input: 'README.md' }).trim();
    git(symlinkRepo.dir, ['update-index', '--add', '--cacheinfo', `120000,${blobOid},link.txt`]);
    git(symlinkRepo.dir, ['commit', '-m', 'feat: add symlink']);
    git(symlinkRepo.dir, ['checkout', '--', '.']);
    const symRes = await runCheckAutoMerge({ base: 'main', cwd: symlinkRepo.dir });
    assert.equal(symRes.exitCode, EXIT_CODES.FAIL);
    assert.ok(symRes.payload.reasons.some((r) => r.code === 'SECURITY_GUARD_FAILED'));

    const submodRepo = initRepo();
    git(submodRepo.dir, ['update-index', '--add', '--cacheinfo', `160000,${submodRepo.baseSha},submod`]);
    git(submodRepo.dir, ['commit', '-m', 'feat: add gitlink']);
    const subRes = await runCheckAutoMerge({ base: 'main', cwd: submodRepo.dir });
    assert.equal(subRes.exitCode, EXIT_CODES.FAIL);
    assert.ok(subRes.payload.reasons.some((r) => r.code === 'SECURITY_GUARD_FAILED'));
  });

  it('blocks deleted test file and net assertion removal even with Test-Removal commit trailer', async () => {
    const delRepo = initRepo();
    fs.unlinkSync(path.join(delRepo.dir, 'src/app.test.mjs'));
    commitAll(delRepo.dir, 'chore: remove test\n\nTest-Removal: valid reason');
    const delRes = await runCheckAutoMerge({ base: 'main', cwd: delRepo.dir });
    assert.equal(delRes.exitCode, EXIT_CODES.FAIL);
    assert.ok(delRes.payload.reasons.some((r) => r.code === 'TEST_REMOVAL_PRESENT'));

    const dropRepo = initRepo();
    writeFile(
      dropRepo.dir,
      'src/app.test.mjs',
      [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { add } from './app.mjs';",
        '',
        "test('add', () => {",
        '  assert.equal(add(1, 2), 3);',
        '});',
        '',
      ].join('\n'),
    );
    commitAll(dropRepo.dir, 'test: drop assertion\n\nTest-Removal: valid reason');
    const dropRes = await runCheckAutoMerge({ base: 'main', cwd: dropRepo.dir });
    assert.equal(dropRes.exitCode, EXIT_CODES.FAIL);
    assert.ok(dropRes.payload.reasons.some((r) => r.code === 'TEST_REMOVAL_PRESENT'));
  });

  it('forwards --config to check-test-removal and catches custom test pattern removals', async () => {
    const { dir } = initRepo();
    writeFile(dir, 'checks/verify.custom', 'check(1);\ncheck(2);\n');
    git(dir, ['add', 'checks/verify.custom']);
    git(dir, ['commit', '-m', 'chore: add custom check']);
    git(dir, ['branch', '-f', 'main', 'HEAD']);

    const cfgPath = path.join(makeTempDir('cfg-'), 'guard.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        testPatterns: ['\\.custom$'],
        assertionPatterns: { custom: ['\\bcheck\\s*\\('] },
      }),
      'utf8',
    );
    writeFile(dir, 'checks/verify.custom', 'check(1);\n');
    commitAll(dir, 'chore: drop custom assertion');

    const res = await runCheckAutoMerge({ base: 'main', cwd: dir, configPath: cfgPath });
    assert.equal(res.exitCode, EXIT_CODES.FAIL);
    assert.ok(res.payload.reasons.some((r) => r.code === 'TEST_REMOVAL_PRESENT'));
  });

  it('propagates security-guard exit 2/4 and check-test-removal ERROR to exit 4 and cleans snapshot dir', async () => {
    const { dir } = initRepo();
    writeFile(dir, 'src/ok.txt', 'ok\n');
    commitAll(dir, 'feat: ok');

    for (const badExit of [SECURITY_EXIT_CODES.GIT_INTEGRITY_DRIFT, SECURITY_EXIT_CODES.ERROR]) {
      const snapDir = makeTempDir('kinasr-security-guard-');
      const snapPath = path.join(snapDir, 'snapshot.json');
      fs.writeFileSync(snapPath, '{}', 'utf8');
      await assert.rejects(
        () =>
          runCheckAutoMerge({
            base: 'main',
            cwd: dir,
            _securityGuard: {
              runSnapshot: async () => ({ snapshotPath: snapPath }),
              runVerify: async () => ({
                status: badExit === 2 ? 'GIT_INTEGRITY_DRIFT' : 'ERROR',
                guardExitCode: badExit,
                findings: [],
                overridesApplied: [],
                error: { code: 'TEST_ERR', message: 'boom' },
              }),
            },
          }),
        (err) => err.exitCode === EXIT_CODES.ERROR,
      );
      assert.equal(fs.existsSync(snapDir), false);
    }

    const thrownSnapDir = makeTempDir('kinasr-security-guard-');
    const thrownSnapPath = path.join(thrownSnapDir, 'snapshot.json');
    fs.writeFileSync(thrownSnapPath, '{}', 'utf8');
    await assert.rejects(
      () =>
        runCheckAutoMerge({
          base: 'main',
          cwd: dir,
          _securityGuard: {
            runSnapshot: async () => ({ snapshotPath: thrownSnapPath }),
            runVerify: async () => {
              throw new Error('verify crashed');
            },
          },
        }),
      /verify crashed/,
    );
    assert.equal(fs.existsSync(thrownSnapDir), false);

    await assert.rejects(
      () =>
        runCheckAutoMerge({
          base: 'main',
          cwd: dir,
          _runCheckTestRemoval: () => ({
            exitCode: EXIT_CODES.ERROR,
            payload: { status: 'ERROR', error: { code: 'CONFIG_ERROR', message: 'bad cfg' } },
          }),
        }),
      (err) => err.exitCode === EXIT_CODES.ERROR && /bad cfg/.test(err.message),
    );
  });

  it('fails SECURITY_GUARD_FAILED when security-guard reports overridesApplied > 0', async () => {
    const { dir } = initRepo();
    writeFile(dir, 'src/ok.txt', 'ok\n');
    commitAll(dir, 'feat: ok');

    const res = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      _securityGuard: {
        runSnapshot: async () => ({ snapshotPath: null }),
        runVerify: async () => ({
          status: 'CLEAN',
          guardExitCode: SECURITY_EXIT_CODES.CLEAN,
          findings: [],
          overridesApplied: [{ type: 'declared', value: 'AGENTS.md' }],
        }),
      },
    });
    assert.equal(res.exitCode, EXIT_CODES.FAIL);
    assert.equal(res.payload.checks.securityGuard, 'FAIL');
    assert.ok(res.payload.reasons.some((r) => r.code === 'SECURITY_GUARD_FAILED'));
  });
});

describe('model-family rules, CLI behavior, and multi-failure aggregation', () => {
  it('flags INDETERMINATE_MODEL_FAMILY, SAME_MODEL_FAMILY, and unpaired model flags', async () => {
    const { dir } = initRepo();
    writeFile(dir, 'src/a.txt', 'hello\n');
    commitAll(dir, 'feat: single file');

    const unknownRes = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'claude-sonnet-4',
      reviewerModel: 'mystery/model-x',
    });
    assert.equal(unknownRes.exitCode, EXIT_CODES.FAIL);
    assert.deepEqual(
      unknownRes.payload.reasons.map((r) => r.code),
      ['INDETERMINATE_MODEL_FAMILY'],
    );

    const sameRes = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'openrouter/anthropic/claude-opus-4',
    });
    assert.equal(sameRes.exitCode, EXIT_CODES.FAIL);
    assert.deepEqual(
      sameRes.payload.reasons.map((r) => r.code),
      ['SAME_MODEL_FAMILY'],
    );

    const io = makeFakeCapture();
    const unpairedCode = await runCli(
      ['--base', 'main', '--cwd', dir, '--host-model', 'claude-sonnet-4', '--json'],
      io,
    );
    assert.equal(unpairedCode, EXIT_CODES.ERROR);
    const errPayload = JSON.parse(io.getOut());
    assert.equal(errPayload.schema, 1);
    assert.equal(errPayload.status, 'ERROR');
  });

  it('handles runCli --help, plain-text output, --json, --exact-base, and invalid args', async () => {
    const { dir, baseSha } = initRepo();
    writeFile(dir, 'src/ok.txt', 'ok\n');
    commitAll(dir, 'feat: ok');

    const helpIo = makeFakeCapture();
    assert.equal(await runCli(['--help'], helpIo), EXIT_CODES.OK);
    assert.match(helpIo.getOut(), /Usage:/);

    const hIo = makeFakeCapture();
    assert.equal(await runCli(['-h'], hIo), EXIT_CODES.OK);
    assert.match(hIo.getOut(), /--exact-base/);

    const textIo = makeFakeCapture();
    assert.equal(await runCli(['--base', baseSha, '--exact-base', '--cwd', dir], textIo), EXIT_CODES.OK);
    assert.match(textIo.getOut(), /^PASS: check-auto-merge/);

    const jsonIo = makeFakeCapture();
    assert.equal(await runCli(['--base', baseSha, '--exact-base', '--cwd', dir, '--json'], jsonIo), EXIT_CODES.OK);
    const parsed = JSON.parse(jsonIo.getOut());
    assert.equal(parsed.status, 'PASS');
    assert.equal(parsed.base, baseSha);

    const missingBaseIo = makeFakeCapture();
    assert.equal(await runCli(['--cwd', dir, '--json'], missingBaseIo), EXIT_CODES.ERROR);
    assert.equal(JSON.parse(missingBaseIo.getOut()).schema, 1);

    const unknownFlagIo = makeFakeCapture();
    assert.equal(await runCli(['--base', 'main', '--bogus'], unknownFlagIo), EXIT_CODES.ERROR);
    assert.match(unknownFlagIo.getErr(), /INVALID_ARGS/);
  });

  it('aggregates all failing reason codes without short-circuiting', async () => {
    const { dir } = initRepo();
    writeFile(dir, 'packages/app/pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
    writeFile(dir, 'AGENTS.md', '# changed\n');
    writeFile(dir, 'CODING_STANDARDS.md', '# weakened\n');
    writeFile(
      dir,
      'src/app.test.mjs',
      [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { add } from './app.mjs';",
        '',
        "test('add', () => {",
        '  assert.equal(add(1, 2), 3);',
        '});',
        '',
      ].join('\n'),
    );
    commitAll(dir, 'chore: multi failure\n\nTest-Removal: cleanup');

    const io = makeFakeCapture();
    const code = await runCli(
      [
        '--base', 'main',
        '--cwd', dir,
        '--host-model', 'claude-sonnet-4',
        '--reviewer-model', 'anthropic/claude-opus-4',
        '--json',
      ],
      io,
    );
    assert.equal(code, EXIT_CODES.FAIL);
    const payload = JSON.parse(io.getOut());
    assert.equal(payload.eligible, false);
    assert.equal(
      payload.reasons.map((r) => r.code).sort().join(','),
      [
        'CODING_STANDARDS_MODIFIED',
        'LOCKFILE_MODIFIED',
        'SAME_MODEL_FAMILY',
        'SECURITY_GUARD_FAILED',
        'TEST_REMOVAL_PRESENT',
      ].sort().join(','),
    );
  });

  it('runs as a standalone CLI subprocess and emits exit-4 JSON envelope on guard error', async () => {
    const { dir, baseSha } = initRepo();
    writeFile(dir, 'src/ok.txt', 'ok\n');
    commitAll(dir, 'feat: ok');

    const passProc = spawnSync(
      process.execPath,
      [CLI_PATH, '--base', baseSha, '--exact-base', '--cwd', dir, '--json'],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(passProc.status, EXIT_CODES.OK, passProc.stderr);
    const passJson = JSON.parse(passProc.stdout);
    assert.equal(passJson.eligible, true);
    assert.equal(passJson.status, 'PASS');

    const failProc = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        '--base', baseSha,
        '--exact-base',
        '--cwd', dir,
        '--host-model', 'claude-sonnet-4',
        '--reviewer-model', 'anthropic/claude-opus-4',
        '--json',
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(failProc.status, EXIT_CODES.FAIL, failProc.stderr);
    assert.equal(JSON.parse(failProc.stdout).eligible, false);

    const missingBaseProc = spawnSync(
      process.execPath,
      [CLI_PATH, '--cwd', dir, '--json'],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(missingBaseProc.status, EXIT_CODES.ERROR);
    const missingBaseJson = JSON.parse(missingBaseProc.stdout);
    assert.equal(missingBaseJson.schema, 1);
    assert.equal(missingBaseJson.status, 'ERROR');

    const badCfgIo = makeFakeCapture();
    const badCfgCode = await runCli(
      ['--base', baseSha, '--exact-base', '--cwd', dir, '--config', path.join(dir, 'missing-guard.json'), '--json'],
      badCfgIo,
    );
    assert.equal(badCfgCode, EXIT_CODES.ERROR);
    const badCfgJson = JSON.parse(badCfgIo.getOut());
    assert.equal(badCfgJson.schema, 1);
    assert.equal(badCfgJson.status, 'ERROR');
    assert.ok(badCfgJson.error?.code);
  });
});

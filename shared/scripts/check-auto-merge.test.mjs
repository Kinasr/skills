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
  isManifestOrGateConfigPath,
  normalizeModelFamily,
  parseNumstatZ,
  runCheckAutoMerge,
  runCli,
} from './check-auto-merge.mjs';
import { EXIT_CODES } from './test-guards-lib.mjs';
import { EXIT_CODES as SECURITY_EXIT_CODES } from './security-guard.mjs';
import { classifyPanel } from './jury-workspace.mjs';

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

function commitAll(dir, message, { allowEmpty = false } = {}) {
  git(dir, ['add', '-A']);
  const args = ['commit', ...(allowEmpty ? ['--allow-empty'] : []), '-F', '-'];
  git(dir, args, { input: message });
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

  it('classifies package manifests and gate/test config files case-insensitively at any depth', () => {
    for (const p of [
      'package.json',
      'packages/web/PACKAGE.JSON',
      'packages\\api\\Cargo.toml',
      'services/ml/PyProject.TOML',
      'go.mod',
      'cmd/tool/GO.MOD',
      'Makefile',
      'nested/makefile',
      'vitest.config.ts',
      'apps/ui/Vitest.Config.mts',
      'jest.config.js',
      'packages\\core\\JEST.CONFIG.cjs',
      'pytest.ini',
      'python/PYTEST.INI',
    ]) {
      assert.equal(isManifestOrGateConfigPath(p), true, `expected ${p} to match`);
    }
    for (const p of [
      'package.json.bak',
      'go.mod.txt',
      'Makefile.local',
      'vitest.config.',
      'my-vitest.config.ts',
      'jest.config',
      'src/app.mjs',
      'docs/README.md',
    ]) {
      assert.equal(isManifestOrGateConfigPath(p), false, `expected ${p} not to match`);
    }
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
    assert.equal(normalizeModelFamily('   '), null);
    assert.equal(normalizeModelFamily('///'), null);
    assert.equal(normalizeModelFamily(null), null);
    assert.equal(normalizeModelFamily(undefined), null);
    assert.equal(normalizeModelFamily(123), null);
  });

  it('handles bare canonical families, suffix delimiters, Claude aliases, defaults, and /jury compatibility', () => {
    for (const family of [
      'anthropic',
      'google',
      'openai',
      'meta',
      'mistral',
      'deepseek',
      'qwen',
      'xai',
      'cohere',
    ]) {
      assert.equal(normalizeModelFamily(family), family);
      assert.equal(normalizeModelFamily(`  ${family.toUpperCase()}  `), family);
      assert.equal(normalizeModelFamily(`provider/${family}:latest`), family);
    }

    assert.equal(normalizeModelFamily('openai/o3:latest'), 'openai');
    assert.equal(normalizeModelFamily('openai/o3#high'), 'openai');
    assert.equal(normalizeModelFamily('vertex/o3@default#high'), 'openai');
    assert.equal(normalizeModelFamily('anthropic/claude-sonnet-4@20250514'), 'anthropic');
    assert.equal(normalizeModelFamily('openrouter/anthropic/opus:beta#max'), 'anthropic');
    assert.equal(normalizeModelFamily(':latest'), null);
    assert.equal(normalizeModelFamily('#high'), null);
    assert.equal(normalizeModelFamily('@default'), null);

    for (const alias of ['opus', 'sonnet', 'haiku', 'fable']) {
      assert.equal(normalizeModelFamily(alias), 'anthropic');
      assert.equal(normalizeModelFamily(`anthropic/${alias}`), 'anthropic');
      assert.equal(normalizeModelFamily(`${alias.toUpperCase()}#high`), 'anthropic');
      assert.equal(normalizeModelFamily(`${alias}:latest`), 'anthropic');
      assert.equal(normalizeModelFamily(`${alias}@default`), 'anthropic');
    }

    assert.equal(normalizeModelFamily('claude-default'), 'anthropic');
    assert.equal(normalizeModelFamily('codex-default'), 'openai');

    // Bare canonical names and unversioned Claude aliases match full token only, not dot segments.
    assert.equal(normalizeModelFamily('anthropic.unknown'), null);
    assert.equal(normalizeModelFamily('vendor.opus'), null);
    assert.equal(normalizeModelFamily('foo.openai.bar'), null);
    assert.equal(normalizeModelFamily('us.google.unknown-v1:0'), null);

    const panel = classifyPanel({
      models: [
        'anthropic/claude-sonnet-4',
        'openai/o3#high',
        'google/gemini-2.5-pro',
      ],
    });
    assert.deepEqual(panel.payload.families, ['anthropic', 'openai', 'google']);
    assert.deepEqual(panel.payload.confirmedFamilies, ['anthropic', 'google', 'openai']);
    assert.equal(panel.payload.indeterminateCount, 0);

    const mixedPanel = classifyPanel({
      models: [
        'anthropic/claude-sonnet-4',
        'anthropic.unknown',
        'vertex/o3@default#high',
        'opus',
        'mystery/model-9b',
      ],
    });
    assert.deepEqual(mixedPanel.payload.families, ['anthropic', null, 'openai', 'anthropic', null]);
    assert.deepEqual(mixedPanel.payload.confirmedFamilies, ['anthropic', 'openai']);
    assert.equal(mixedPanel.payload.indeterminateCount, 2);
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
    assert.deepEqual(res.payload.metrics.authorFamilies, ['anthropic']);
    assert.equal(res.payload.metrics.untraileredCommitCount, 1);
    assert.deepEqual(res.payload.metrics.untraileredCommitShas, [headSha]);
    assert.deepEqual(res.payload.metrics.authorModels, [
      { value: 'openrouter/anthropic/claude-sonnet-4', family: 'anthropic', provenanceSource: 'host-default' },
    ]);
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
    assert.deepEqual(res.payload.metrics.authorFamilies, []);
    assert.equal(res.payload.metrics.untraileredCommitCount, 0);
    assert.deepEqual(res.payload.metrics.authorModels, []);
    assert.deepEqual(res.payload.metrics.untraileredCommitShas, []);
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

    const cfgRepo = initRepo();
    writeFile(cfgRepo.dir, 'package.json', '{"name":"demo"}\n');
    writeFile(cfgRepo.dir, 'services/api/Cargo.toml', '[package]\nname = "api"\n');
    writeFile(cfgRepo.dir, 'apps/web/VITEST.CONFIG.ts', 'export default {};\n');
    writeFile(cfgRepo.dir, 'nested/Makefile', 'test:\n\techo ok\n');
    commitAll(cfgRepo.dir, 'chore: update manifests and test configs');

    const cfgFailRes = await runCheckAutoMerge({ base: 'main', cwd: cfgRepo.dir });
    assert.equal(cfgFailRes.exitCode, EXIT_CODES.FAIL);
    assert.equal(cfgFailRes.payload.eligible, false);
    assert.ok(cfgFailRes.payload.reasons.some((r) => r.code === 'MANIFEST_OR_GATE_CONFIG_MODIFIED'));
    assert.equal(cfgFailRes.payload.metrics.manifestOrGateConfigs, 4);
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

describe('Author-Model trailers, repeatable --author-model, and diversity rules', () => {
  it('supports 2-provider non-fallback pass, ignores clean merges, and ignores unrecognized hostModel when fully trailered', async () => {
    const { dir } = initRepo();
    writeFile(dir, 'src/feat.txt', 'hello\n');
    commitAll(dir, 'feat: delegated edit\n\nAuthor-Model: openai/o3#high');

    // Advance main and merge cleanly so a merge commit sits in effectiveBase..HEAD.
    git(dir, ['checkout', 'main']);
    writeFile(dir, 'docs/note.txt', 'main update\n');
    commitAll(dir, 'docs: main update');
    git(dir, ['checkout', 'feat/sample']);
    git(dir, ['merge', '--no-ff', 'main', '-m', 'chore: sync main']);

    const passRes = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'anthropic/claude-opus-4',
    });
    assert.equal(passRes.exitCode, EXIT_CODES.OK);
    assert.equal(passRes.payload.schema, 1);
    assert.equal(passRes.payload.checks.modelFamily, 'PASS');
    assert.equal(passRes.payload.metrics.hostFamily, 'anthropic');
    assert.equal(passRes.payload.metrics.reviewerFamily, 'anthropic');
    assert.deepEqual(passRes.payload.metrics.authorFamilies, ['openai']);
    assert.equal(passRes.payload.metrics.untraileredCommitCount, 0);
    assert.deepEqual(passRes.payload.metrics.untraileredCommitShas, []);
    assert.deepEqual(passRes.payload.metrics.authorModels, [
      { value: 'openai/o3#high', family: 'openai', provenanceSource: 'trailer' },
    ]);
    assert.equal('commitSha' in passRes.payload.metrics.authorModels[0], false);

    // Unrecognized hostModel does not fail when untraileredCommitCount === 0.
    const unknownHostRes = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'mystery/host-model',
      reviewerModel: 'anthropic/claude-opus-4',
    });
    assert.equal(unknownHostRes.exitCode, EXIT_CODES.OK);
    assert.equal(unknownHostRes.payload.checks.modelFamily, 'PASS');
    assert.equal(unknownHostRes.payload.metrics.hostFamily, null);
    assert.equal(unknownHostRes.payload.metrics.untraileredCommitCount, 0);
    assert.deepEqual(unknownHostRes.payload.reasons, []);
  });

  it('enforces trailer.separators=:, case-insensitive keys, prose ignoring, and multi-trailer %x1e union', async () => {
    const { dir } = initRepo();
    git(dir, ['config', 'trailer.separators', '=#']);
    writeFile(dir, 'src/a.txt', 'a\n');
    commitAll(
      dir,
      [
        'feat: delegated work',
        '',
        'Body prose mentioning Author-Model: anthropic/claude-sonnet-4 should be ignored.',
        '',
        'Non-trailer paragraph keeps the line above out of the trailer block.',
        '',
        'author-model: openai/o3',
        'AuThOr-MoDeL: google/gemini-2.5-pro',
        'Author-Model: openai/o3',
      ].join('\n'),
    );

    const passRes = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'anthropic/claude-opus-4',
    });
    assert.equal(passRes.exitCode, EXIT_CODES.OK);
    assert.equal(passRes.payload.checks.modelFamily, 'PASS');
    assert.deepEqual(passRes.payload.metrics.authorFamilies, ['google', 'openai']);
    assert.equal(passRes.payload.metrics.untraileredCommitCount, 0);
    assert.deepEqual(passRes.payload.metrics.authorModels, [
      { value: 'openai/o3', family: 'openai', provenanceSource: 'trailer' },
      { value: 'google/gemini-2.5-pro', family: 'google', provenanceSource: 'trailer' },
    ]);

    const failRes = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'google/gemini-2.5-flash',
    });
    assert.equal(failRes.exitCode, EXIT_CODES.FAIL);
    assert.deepEqual(failRes.payload.reasons.map((r) => r.code), ['SAME_MODEL_FAMILY']);

    // An "=" trailer under repo config trailer.separators="=#" is ignored under -c trailer.separators=:
    writeFile(dir, 'src/b.txt', 'b\n');
    const eqSha = commitAll(dir, 'feat: eq separator\n\nAuthor-Model=meta/llama-3.3-70b');
    const eqRes = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'meta/llama-3.3-70b',
    });
    assert.equal(eqRes.exitCode, EXIT_CODES.OK);
    assert.equal(eqRes.payload.checks.modelFamily, 'PASS');
    assert.equal(eqRes.payload.metrics.untraileredCommitCount, 1);
    assert.deepEqual(eqRes.payload.metrics.untraileredCommitShas, [eqSha]);
    assert.deepEqual(eqRes.payload.metrics.authorFamilies, ['anthropic', 'google', 'openai']);
  });

  it('ignores body-prose Author-Model when no trailer block exists and falls back to hostModel', async () => {
    const { dir } = initRepo();
    writeFile(dir, 'src/a.txt', 'a\n');
    const sha = commitAll(
      dir,
      [
        'feat: prose only',
        '',
        'Author-Model: openai/o3',
        '',
        'Trailing prose breaks the trailer block.',
      ].join('\n'),
    );

    const res = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'anthropic/claude-opus-4',
    });
    assert.equal(res.exitCode, EXIT_CODES.FAIL);
    assert.equal(res.payload.checks.modelFamily, 'FAIL');
    assert.equal(res.payload.metrics.untraileredCommitCount, 1);
    assert.deepEqual(res.payload.metrics.untraileredCommitShas, [sha]);
    assert.deepEqual(res.payload.metrics.authorFamilies, ['anthropic']);
    assert.deepEqual(res.payload.reasons.map((r) => r.code), ['SAME_MODEL_FAMILY']);
  });

  it('fails 2-provider diversity when one commit is untrailered', async () => {
    const { dir } = initRepo();
    writeFile(dir, 'src/a.txt', 'a\n');
    commitAll(dir, 'feat: delegated\n\nAuthor-Model: openai/o3');
    writeFile(dir, 'src/b.txt', 'b\n');
    const untraileredSha = commitAll(dir, 'fix: host edit without trailer');

    const failTwoProv = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'anthropic/claude-opus-4',
    });
    assert.equal(failTwoProv.exitCode, EXIT_CODES.FAIL);
    assert.equal(failTwoProv.payload.metrics.untraileredCommitCount, 1);
    assert.deepEqual(failTwoProv.payload.metrics.untraileredCommitShas, [untraileredSha]);
    assert.deepEqual(failTwoProv.payload.metrics.authorFamilies, ['anthropic', 'openai']);
    assert.deepEqual(failTwoProv.payload.reasons.map((r) => r.code), ['SAME_MODEL_FAMILY']);
  });

  it('fails INDETERMINATE_MODEL_FAMILY when an untrailered commit has no --host-model', async () => {
    const { dir } = initRepo();
    writeFile(dir, 'src/a.txt', 'a\n');
    commitAll(dir, 'feat: delegated\n\nAuthor-Model: openai/o3');
    writeFile(dir, 'src/b.txt', 'b\n');
    const untraileredSha = commitAll(dir, 'fix: host edit without trailer');

    const noHostRes = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      authorModels: ['openai/o3'],
      reviewerModel: 'google/gemini-2.5-pro',
    });
    assert.equal(noHostRes.exitCode, EXIT_CODES.FAIL);
    assert.equal(noHostRes.payload.metrics.untraileredCommitCount, 1);
    assert.deepEqual(noHostRes.payload.metrics.untraileredCommitShas, [untraileredSha]);
    assert.deepEqual(noHostRes.payload.reasons.map((r) => r.code), ['INDETERMINATE_MODEL_FAMILY']);
  });

  it('caps untraileredCommitShas at the first 20 SHAs in git log order', async () => {
    const manyDir = initRepo().dir;
    const expectedShasNewestFirst = [];
    for (let i = 1; i <= 22; i += 1) {
      writeFile(manyDir, 'src/c.txt', `${i}\n`);
      expectedShasNewestFirst.unshift(commitAll(manyDir, `chore: untrailered ${i}`));
    }
    const manyRes = await runCheckAutoMerge({
      base: 'main',
      cwd: manyDir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'openai/o3',
    });
    assert.equal(manyRes.exitCode, EXIT_CODES.OK);
    assert.equal(manyRes.payload.metrics.untraileredCommitCount, 22);
    assert.deepEqual(
      manyRes.payload.metrics.untraileredCommitShas,
      expectedShasNewestFirst.slice(0, 20),
    );
  });

  it('handles blank trailers, mixed valid+blank trailers, control chars, and simultaneous INDETERMINATE + SAME_MODEL_FAMILY', async () => {
    const blankDir = initRepo().dir;
    writeFile(blankDir, 'src/a.txt', 'a\n');
    commitAll(blankDir, 'feat: blank trailer\n\nAuthor-Model:   ');

    const blankRes = await runCheckAutoMerge({
      base: 'main',
      cwd: blankDir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'openai/o3',
    });
    assert.equal(blankRes.exitCode, EXIT_CODES.FAIL);
    assert.equal(blankRes.payload.metrics.untraileredCommitCount, 0);
    assert.deepEqual(blankRes.payload.metrics.untraileredCommitShas, []);
    assert.deepEqual(blankRes.payload.metrics.authorFamilies, []);
    assert.deepEqual(blankRes.payload.reasons.map((r) => r.code), ['INDETERMINATE_MODEL_FAMILY']);
    assert.match(blankRes.payload.reasons[0].message, /blank Author-Model trailer/);

    // Mixed valid + blank trailer on the same commit emits both INDETERMINATE and SAME_MODEL_FAMILY.
    const mixedDir = initRepo().dir;
    writeFile(mixedDir, 'src/a.txt', 'a\n');
    commitAll(mixedDir, 'feat: mixed trailer\n\nAuthor-Model: anthropic/claude-sonnet-4\nAuthor-Model:   ');

    const mixedRes = await runCheckAutoMerge({
      base: 'main',
      cwd: mixedDir,
      hostModel: 'google/gemini-2.5-pro',
      reviewerModel: 'anthropic/claude-opus-4',
    });
    assert.equal(mixedRes.exitCode, EXIT_CODES.FAIL);
    assert.equal(mixedRes.payload.metrics.untraileredCommitCount, 0);
    assert.deepEqual(mixedRes.payload.metrics.authorFamilies, ['anthropic']);
    assert.deepEqual(
      mixedRes.payload.reasons.map((r) => r.code).sort(),
      ['INDETERMINATE_MODEL_FAMILY', 'SAME_MODEL_FAMILY'],
    );

    // Control char in trailer fails closed with INDETERMINATE_MODEL_FAMILY and sanitizes message.
    const ctrlDir = initRepo().dir;
    writeFile(ctrlDir, 'src/a.txt', 'a\n');
    commitAll(ctrlDir, 'feat: ctrl trailer\n\nAuthor-Model: openai/o3\x1b[31m');

    const ctrlRes = await runCheckAutoMerge({
      base: 'main',
      cwd: ctrlDir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'google/gemini-2.5-pro',
    });
    assert.equal(ctrlRes.exitCode, EXIT_CODES.FAIL);
    assert.deepEqual(ctrlRes.payload.reasons.map((r) => r.code), ['INDETERMINATE_MODEL_FAMILY']);
    assert.match(ctrlRes.payload.reasons[0].message, /control character/);
    assert.equal(/[\x00-\x1f\x7f]/.test(ctrlRes.payload.reasons[0].message), false);

    // Reviewer with control chars is sanitized in reason message.
    const sanitizeDir = initRepo().dir;
    writeFile(sanitizeDir, 'src/a.txt', 'a\n');
    commitAll(sanitizeDir, 'feat: clean\n\nAuthor-Model: openai/o3');
    const sanRes = await runCheckAutoMerge({
      base: 'main',
      cwd: sanitizeDir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'bad\nreviewer\x1b[0m',
    });
    assert.equal(sanRes.exitCode, EXIT_CODES.FAIL);
    assert.equal(/[\x00-\x1f\x7f]/.test(sanRes.payload.reasons[0].message), false);
    assert.match(sanRes.payload.reasons[0].message, /\\n/);
  });

  it('supports host-edit attribution passing with 3rd provider and failing in 2-provider', async () => {
    const { dir } = initRepo();
    writeFile(dir, 'src/a.txt', 'a\n');
    commitAll(dir, 'feat: delegated\n\nAuthor-Model: openai/o3');
    writeFile(dir, 'src/b.txt', 'b\n');
    commitAll(dir, 'fix: host edit\n\nAuthor-Model: anthropic/claude-sonnet-4');

    const passThird = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'google/gemini-2.5-pro',
    });
    assert.equal(passThird.exitCode, EXIT_CODES.OK);
    assert.equal(passThird.payload.checks.modelFamily, 'PASS');
    assert.deepEqual(passThird.payload.metrics.authorFamilies, ['anthropic', 'openai']);
    assert.equal(passThird.payload.metrics.untraileredCommitCount, 0);

    const failTwo = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'anthropic/claude-opus-4',
    });
    assert.equal(failTwo.exitCode, EXIT_CODES.FAIL);
    assert.deepEqual(failTwo.payload.reasons.map((r) => r.code), ['SAME_MODEL_FAMILY']);
  });

  it('fails closed on merge-only range (evil merge) with files > 0 and zero authorFamilies', async () => {
    const { dir, baseSha } = initRepo();
    git(dir, ['checkout', 'main']);
    writeFile(dir, 'docs/main-tip.txt', 'main update\n');
    const mainTip = commitAll(dir, 'docs: advance main');

    git(dir, ['checkout', 'feat/sample']);
    git(dir, ['read-tree', mainTip]);
    writeFile(dir, 'src/evil.txt', 'sneaky change\n');
    git(dir, ['add', 'src/evil.txt']);
    const treeSha = git(dir, ['write-tree']).trim();
    const evilMergeSha = git(
      dir,
      ['commit-tree', treeSha, '-p', baseSha, '-p', mainTip, '-m', 'merge: evil merge'],
    ).trim();
    git(dir, ['reset', '--hard', evilMergeSha]);

    const res = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'google/gemini-2.5-pro',
    });
    assert.equal(res.exitCode, EXIT_CODES.FAIL);
    assert.equal(res.payload.metrics.files, 1);
    assert.deepEqual(res.payload.metrics.authorFamilies, []);
    assert.equal(res.payload.metrics.untraileredCommitCount, 0);
    assert.deepEqual(res.payload.reasons.map((r) => r.code), ['INDETERMINATE_MODEL_FAMILY']);
  });

  it('skips trailer attribution on 0-commit EMPTY_DIFF with valid flags and rejects invalid flags with exit 4', async () => {
    const { dir } = initRepo();

    const emptyValid = await runCheckAutoMerge({
      base: 'main',
      cwd: dir,
      hostModel: 'anthropic/claude-sonnet-4',
      reviewerModel: 'anthropic/claude-opus-4',
      authorModels: ['mystery/unknown'],
    });
    assert.equal(emptyValid.exitCode, EXIT_CODES.FAIL);
    assert.equal(emptyValid.payload.checks.modelFamily, 'SKIPPED');
    assert.deepEqual(emptyValid.payload.reasons.map((r) => r.code), ['EMPTY_DIFF']);
    assert.deepEqual(emptyValid.payload.metrics.authorFamilies, []);
    assert.equal(emptyValid.payload.metrics.untraileredCommitCount, 0);
    assert.deepEqual(emptyValid.payload.metrics.authorModels, []);
    assert.deepEqual(emptyValid.payload.metrics.untraileredCommitShas, []);

    const invalidArgsCases = [
      ['--base', 'main', '--cwd', dir, '--host-model', 'anthropic/claude-sonnet-4', '--json'],
      ['--base', 'main', '--cwd', dir, '--author-model', 'openai/o3', '--json'],
      ['--base', 'main', '--cwd', dir, '--reviewer-model', 'google/gemini-2.5-pro', '--json'],
      [
        '--base', 'main', '--cwd', dir,
        '--host-model', 'anthropic/claude-sonnet-4',
        '--author-model', 'openai/o3',
        '--json',
      ],
    ];
    for (const argv of invalidArgsCases) {
      const io = makeFakeCapture();
      const code = await runCli(argv, io);
      assert.equal(code, EXIT_CODES.ERROR, `expected exit 4 for ${argv.join(' ')}`);
      assert.equal(JSON.parse(io.getOut()).error.code, 'INVALID_ARGS');
    }
  });

  it('handles repeatable --author-model, deduplication, inline syntax, invalid values, and subprocess exit codes 0/1/4', async () => {
    const { dir, baseSha } = initRepo();
    writeFile(dir, 'src/a.txt', 'hello\n');
    commitAll(dir, 'feat: trailered\n\nAuthor-Model: openai/o3');

    // Repeatable CLI flags union with trailers and deduplicate per (value, family, provenanceSource).
    const cliPassIo = makeFakeCapture();
    const cliPassCode = await runCli(
      [
        '--base', baseSha,
        '--exact-base',
        '--cwd', dir,
        '--author-model', 'openai/o3',
        '--author-model=openai/o3',
        '--author-model=google/gemini-2.5-pro',
        '--reviewer-model', 'anthropic/claude-sonnet-4',
        '--json',
      ],
      cliPassIo,
    );
    assert.equal(cliPassCode, EXIT_CODES.OK, cliPassIo.getErr());
    const cliPassJson = JSON.parse(cliPassIo.getOut());
    assert.equal(cliPassJson.checks.modelFamily, 'PASS');
    assert.deepEqual(cliPassJson.metrics.authorFamilies, ['google', 'openai']);
    assert.deepEqual(cliPassJson.metrics.authorModels, [
      { value: 'openai/o3', family: 'openai', provenanceSource: 'trailer' },
      { value: 'openai/o3', family: 'openai', provenanceSource: 'cli' },
      { value: 'google/gemini-2.5-pro', family: 'google', provenanceSource: 'cli' },
    ]);

    // Validate library authorModels parameter.
    for (const bad of ['openai/o3', [123], [''], ['   ']]) {
      await assert.rejects(
        () =>
          runCheckAutoMerge({
            base: baseSha,
            exactBase: true,
            cwd: dir,
            authorModels: bad,
            reviewerModel: 'anthropic/claude-sonnet-4',
          }),
        (err) => err.code === 'INVALID_ARGS' && err.exitCode === EXIT_CODES.ERROR,
      );
    }

    // Reject empty, whitespace-only, and flag-like CLI model values with exit 4.
    const badCliValues = [
      ['--base', baseSha, '--cwd', dir, '--author-model=', '--reviewer-model', 'openai/o3', '--json'],
      ['--base', baseSha, '--cwd', dir, '--author-model', '   ', '--reviewer-model', 'openai/o3', '--json'],
      ['--base', baseSha, '--cwd', dir, '--author-model', '--json', '--reviewer-model', 'openai/o3'],
      ['--base', baseSha, '--cwd', dir, '--author-model', '-x', '--reviewer-model', 'openai/o3', '--json'],
      ['--base', baseSha, '--cwd', dir, '--host-model=', '--reviewer-model', 'openai/o3', '--json'],
      ['--base', baseSha, '--cwd', dir, '--host-model', '-x', '--reviewer-model', 'openai/o3', '--json'],
      ['--base', baseSha, '--cwd', dir, '--author-model', 'openai/o3', '--reviewer-model=', '--json'],
      ['--base', baseSha, '--cwd', dir, '--author-model', 'openai/o3', '--reviewer-model', '--json'],
    ];
    for (const argv of badCliValues) {
      const io = makeFakeCapture();
      const code = await runCli(argv, io);
      assert.equal(code, EXIT_CODES.ERROR, `expected exit 4 for ${argv.join(' ')}`);
    }

    // Subprocess exit 0 (2-provider non-fallback pass via trailer), exit 1 (CLI author collision), exit 4 (invalid flag-like value).
    const subPass = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        '--base', baseSha,
        '--exact-base',
        '--cwd', dir,
        '--host-model', 'anthropic/claude-sonnet-4',
        '--reviewer-model', 'anthropic/claude-opus-4',
        '--json',
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(subPass.status, EXIT_CODES.OK, subPass.stderr);
    assert.equal(JSON.parse(subPass.stdout).checks.modelFamily, 'PASS');

    const subFail = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        '--base', baseSha,
        '--exact-base',
        '--cwd', dir,
        '--author-model=anthropic/claude-sonnet-4',
        '--reviewer-model', 'anthropic/claude-opus-4',
        '--json',
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(subFail.status, EXIT_CODES.FAIL, subFail.stderr);
    assert.deepEqual(JSON.parse(subFail.stdout).reasons.map((r) => r.code), ['SAME_MODEL_FAMILY']);

    const subErr = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        '--base', baseSha,
        '--cwd', dir,
        '--author-model', '--json',
        '--reviewer-model', 'google/gemini-2.5-pro',
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(subErr.status, EXIT_CODES.ERROR, subErr.stderr);
    assert.equal(JSON.parse(subErr.stdout).error.code, 'INVALID_ARGS');
  });
});

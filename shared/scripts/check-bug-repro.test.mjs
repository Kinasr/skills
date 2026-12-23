import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLANNER_TERMS } from '../../scripts/validate-repo.mjs';
import { EXIT_CODES, GuardError } from './test-guards-lib.mjs';
import {
  classifyRunnerError,
  formatHumanOutput,
  importsNodeTest,
  resolveTestCommand,
  runCheckBugRepro,
  runCli,
} from './check-bug-repro.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(THIS_DIR, 'check-bug-repro.mjs');
const TEST_PATH = fileURLToPath(import.meta.url);

function makeTempDir(t, prefix = 'kinasr-repro-test-') {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return dir;
}

function git(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

function initRepo(t) {
  const dir = makeTempDir(t, 'kinasr-repro-repo-');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

function writeFiles(repoDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function commitAll(repoDir, message) {
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', message]);
  return git(repoDir, ['rev-parse', 'HEAD']);
}

function listWorktrees(repoDir) {
  const out = git(repoDir, ['worktree', 'list', '--porcelain']);
  return out
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim());
}

function runScriptProcess(args, { cwd = process.cwd(), env = process.env } = {}) {
  const res = spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    exitCode: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

async function runCheck(options) {
  let stderr = '';
  const result = await runCheckBugRepro({
    ...options,
    stderrWrite: (msg) => {
      stderr += msg;
    },
  });
  return { ...result, stderr };
}

async function invokeCliInMemory(argv) {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(argv, {
    stdout: { write: (s) => { stdout += s; } },
    stderr: { write: (s) => { stderr += s; } },
  });
  return { exitCode, stdout, stderr };
}

function createPassingBugFixRepo(t) {
  const repo = initRepo(t);
  writeFiles(repo, {
    'src/math.mjs': 'export function add(a, b) {\n  return a - b;\n}\n',
  });
  const baseSha = commitAll(repo, 'base with bug');

  git(repo, ['checkout', '-b', 'fix-bug']);
  writeFiles(repo, {
    'src/math.mjs': 'export function add(a, b) {\n  return a + b;\n}\n',
    'tests/math.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { add } from '../src/math.mjs';",
      '',
      "test('add sums two numbers', () => {",
      '  assert.equal(add(2, 3), 5);',
      '});',
      '',
    ].join('\n'),
  });
  const headSha = commitAll(repo, 'fix add bug and add repro test');
  return { repo, baseSha, headSha };
}

function withIsolatedTmp(t) {
  const tmpDir = makeTempDir(t, 'kinasr-repro-isolated-tmp-');
  const env = {
    ...process.env,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
  };
  return { tmpDir, env };
}

function listReproTmpEntries(tmpDir) {
  return fs
    .readdirSync(tmpDir)
    .filter((name) => name.startsWith('kinasr-repro-head-') || name.startsWith('kinasr-repro-base-'));
}

test('PASS: auto-detects node:test without package.json when repro fails on base and passes on HEAD', async (t) => {
  const { repo, baseSha, headSha } = createPassingBugFixRepo(t);
  const { tmpDir, env } = withIsolatedTmp(t);

  const res = runScriptProcess(['--base', 'main', '--cwd', repo, '--json'], { env });
  assert.equal(res.exitCode, EXIT_CODES.OK, res.stderr || res.stdout);
  assert.equal(res.stderr, '');

  const json = JSON.parse(res.stdout);
  assert.equal(json.schema, 1);
  assert.equal(json.check, 'check-bug-repro');
  assert.equal(json.status, 'PASS');
  assert.equal(json.base, baseSha);
  assert.equal(json.head, headSha);
  assert.deepEqual(json.findings, []);
  assert.equal(json.totalFindings, 0);
  assert.equal(json.truncated, false);
  assert.equal(json.error, null);
  assert.deepEqual(json.testFiles, ['tests/math.test.mjs']);
  assert.deepEqual(json.extraPaths, []);
  assert.equal(json.command, 'node --test tests/math.test.mjs');
  assert.equal(json.headExitCode, 0);
  assert.equal(typeof json.baseExitCode, 'number');
  assert.notEqual(json.baseExitCode, 0);
  assert.equal(typeof json.headLogTail, 'string');
  assert.equal(typeof json.baseLogTail, 'string');
  assert.ok(json.baseLogTail.length > 0);

  assert.equal(listWorktrees(repo).length, 1);
  assert.deepEqual(listReproTmpEntries(tmpDir), []);
});

test('FAIL: BASE_TESTS_PASSED when test already passes on base commit', async (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    'src/math.mjs': 'export function add(a, b) { return a + b; }\n',
  });
  const baseSha = commitAll(repo, 'base already working');

  git(repo, ['checkout', '-b', 'weak-repro']);
  writeFiles(repo, {
    'tests/math.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { add } from '../src/math.mjs';",
      "test('already passes on base', () => { assert.equal(add(1, 2), 3); });",
      '',
    ].join('\n'),
  });
  const headSha = commitAll(repo, 'add non-repro test');

  const { exitCode, stdout, stderr } = await invokeCliInMemory([
    '--base', 'main',
    '--cwd', repo,
    '--json',
  ]);
  assert.equal(exitCode, EXIT_CODES.FAIL);
  assert.equal(stderr, '');
  const json = JSON.parse(stdout);
  assert.equal(json.status, 'FAIL');
  assert.equal(json.base, baseSha);
  assert.equal(json.head, headSha);
  assert.equal(json.headExitCode, 0);
  assert.equal(json.baseExitCode, 0);
  assert.equal(json.totalFindings, 1);
  assert.equal(json.findings[0].code, 'BASE_TESTS_PASSED');
  assert.equal(json.findings[0].path, null);
  assert.equal(listWorktrees(repo).length, 1);
});

test('FAIL: HEAD_TESTS_FAILED when test fails on HEAD', async (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    'src/math.mjs': 'export function add(a, b) { return a - b; }\n',
  });
  commitAll(repo, 'base with bug');

  git(repo, ['checkout', '-b', 'broken-head']);
  writeFiles(repo, {
    'tests/math.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { add } from '../src/math.mjs';",
      "test('fails on head too', () => { assert.equal(add(2, 3), 5); });",
      '',
    ].join('\n'),
  });
  commitAll(repo, 'add failing test without fix');

  const { exitCode, stdout, stderr } = await invokeCliInMemory([
    '--base', 'main',
    '--cwd', repo,
    '--json',
  ]);
  assert.equal(exitCode, EXIT_CODES.FAIL);
  assert.equal(stderr, '');
  const json = JSON.parse(stdout);
  assert.equal(json.status, 'FAIL');
  assert.equal(json.findings[0].code, 'HEAD_TESTS_FAILED');
  assert.equal(json.findings[0].path, null);
  assert.notEqual(json.headExitCode, 0);
  assert.equal(json.baseExitCode, null);
  assert.ok(json.headLogTail.length > 0);
  assert.equal(json.baseLogTail, '');
  assert.equal(listWorktrees(repo).length, 1);
});

test('FAIL: NO_TEST_FILES_CHANGED when only source files changed', async (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    'src/app.mjs': 'export const value = 1;\n',
  });
  commitAll(repo, 'base');

  git(repo, ['checkout', '-b', 'no-tests']);
  writeFiles(repo, {
    'src/app.mjs': 'export const value = 2;\n',
  });
  commitAll(repo, 'change source only');

  const { exitCode, stdout, stderr } = await invokeCliInMemory([
    '--base', 'main',
    '--cwd', repo,
    '--json',
  ]);
  assert.equal(exitCode, EXIT_CODES.FAIL);
  assert.equal(stderr, '');
  const json = JSON.parse(stdout);
  assert.equal(json.status, 'FAIL');
  assert.equal(json.findings[0].code, 'NO_TEST_FILES_CHANGED');
  assert.equal(json.findings[0].path, null);
  assert.deepEqual(json.testFiles, []);
  assert.equal(json.command, '');
});

test('SKIPPED: non-code-only changes skip without --force and fail NO_TEST_FILES_CHANGED with --force', async (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    'README.md': '# Title\n',
    'styles/app.css': 'body { color: black; }\n',
    '.github/workflows/ci.yml': 'name: CI\n',
  });
  const baseSha = commitAll(repo, 'base');

  git(repo, ['checkout', '-b', 'fix/docs-css-ci']);
  writeFiles(repo, {
    'README.md': '# Updated Title\n',
    'styles/app.css': 'body { color: navy; }\n',
    '.github/workflows/ci.yml': 'name: CI Updated\n',
  });
  const headSha = commitAll(repo, 'fix docs, css, and ci');

  const skipped = await invokeCliInMemory([
    '--base', 'main',
    '--ticket-type', 'bug',
    '--cwd', repo,
    '--json',
  ]);
  assert.equal(skipped.exitCode, EXIT_CODES.OK);
  assert.equal(skipped.stderr, '');
  const skippedJson = JSON.parse(skipped.stdout);
  assert.equal(skippedJson.schema, 1);
  assert.equal(skippedJson.check, 'check-bug-repro');
  assert.equal(skippedJson.status, 'SKIPPED');
  assert.equal(skippedJson.base, baseSha);
  assert.equal(skippedJson.head, headSha);
  assert.deepEqual(skippedJson.findings, []);
  assert.equal(skippedJson.error, null);

  const forced = await invokeCliInMemory([
    '--base', 'main',
    '--ticket-type', 'bug',
    '--force',
    '--cwd', repo,
    '--json',
  ]);
  assert.equal(forced.exitCode, EXIT_CODES.FAIL);
  assert.equal(forced.stderr, '');
  const forcedJson = JSON.parse(forced.stdout);
  assert.equal(forcedJson.status, 'FAIL');
  assert.equal(forcedJson.findings[0].code, 'NO_TEST_FILES_CHANGED');
});

test('FAIL: NO_TEST_FILES_CHANGED for unsupported-language source and ignored code paths', async (t) => {
  const cases = [
    { name: 'java', file: 'src/Main.java', content: 'class Main { int x = 1; }\n' },
    { name: 'shell', file: 'scripts/deploy.sh', content: '#!/bin/sh\necho ok\n' },
    { name: 'conftest', file: 'tests/conftest.py', content: 'VALUE = 1\n' },
    { name: 'init-py', file: 'pkg/__init__.py', content: 'VERSION = "1"\n' },
    { name: 'docs-code', file: 'docs/helper.py', content: 'def f(): return 1\n' },
    { name: 'github-js', file: '.github/scripts/check.mjs', content: 'export const ok = true;\n' },
  ];

  for (const tc of cases) {
    const repo = initRepo(t);
    writeFiles(repo, { [tc.file]: tc.content });
    commitAll(repo, `base ${tc.name}`);

    git(repo, ['checkout', '-b', `fix/${tc.name}`]);
    writeFiles(repo, { [tc.file]: `${tc.content}// changed\n` });
    commitAll(repo, `fix ${tc.name}`);

    const res = await invokeCliInMemory([
      '--base', 'main',
      '--ticket-type', 'bug',
      '--cwd', repo,
      '--json',
    ]);
    assert.equal(res.exitCode, EXIT_CODES.FAIL, `expected FAIL for ${tc.file}, got ${res.stdout}`);
    const json = JSON.parse(res.stdout);
    assert.equal(json.status, 'FAIL', tc.file);
    assert.equal(json.findings[0].code, 'NO_TEST_FILES_CHANGED', tc.file);
  }
});

test('FAIL: NO_TEST_FILES_CHANGED when base and head have zero changed files', async (t) => {
  const repo = initRepo(t);
  writeFiles(repo, { 'README.md': '# Title\n' });
  const sha = commitAll(repo, 'base');

  const res = await invokeCliInMemory([
    '--base', sha,
    '--head', sha,
    '--ticket-type', 'bug',
    '--cwd', repo,
    '--json',
  ]);
  assert.equal(res.exitCode, EXIT_CODES.FAIL);
  const json = JSON.parse(res.stdout);
  assert.equal(json.status, 'FAIL');
  assert.equal(json.findings[0].code, 'NO_TEST_FILES_CHANGED');
});

test('CLI forwards --test-cmd to check-bug-repro execution', async (t) => {
  const { repo } = createPassingBugFixRepo(t);
  const customCmd = `"${process.execPath}" -e "const fs = require('node:fs'); const ok = fs.readFileSync('src/math.mjs', 'utf8').includes('a + b'); console.log('forwarded-cli-cmd'); process.exit(ok ? 0 : 1);"`;
  const res = await invokeCliInMemory([
    '--base', 'main',
    '--ticket-type', 'bug',
    '--test-cmd', customCmd,
    '--cwd', repo,
    '--json',
  ]);
  assert.equal(res.exitCode, EXIT_CODES.OK, res.stderr || res.stdout);
  const json = JSON.parse(res.stdout);
  assert.equal(json.status, 'PASS');
  assert.equal(json.command, customCmd);
  assert.match(json.headLogTail, /forwarded-cli-cmd/);
});

test('SKIPPED: --ticket-type feature skips without requiring --base or git repo', async (t) => {
  const nonRepo = makeTempDir(t, 'kinasr-repro-nonrepo-');
  const { exitCode, stdout, stderr } = await invokeCliInMemory([
    '--ticket-type', 'Feature',
    '--cwd', nonRepo,
    '--json',
  ]);
  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(stderr, '');
  const json = JSON.parse(stdout);
  assert.equal(json.schema, 1);
  assert.equal(json.check, 'check-bug-repro');
  assert.equal(json.status, 'SKIPPED');
  assert.equal(json.base, null);
  assert.equal(json.head, null);
  assert.deepEqual(json.findings, []);
  assert.equal(json.error, null);
});

test('--ticket-type "" does not skip and runs check (or requires --base)', async (t) => {
  const missingBase = await invokeCliInMemory(['--ticket-type', '', '--json']);
  assert.equal(missingBase.exitCode, EXIT_CODES.ERROR);
  const errJson = JSON.parse(missingBase.stdout);
  assert.equal(errJson.status, 'ERROR');
  assert.equal(errJson.error.code, 'MISSING_BASE');

  const { repo } = createPassingBugFixRepo(t);
  const res = await invokeCliInMemory([
    '--ticket-type', '',
    '--base', 'main',
    '--cwd', repo,
    '--json',
  ]);
  assert.equal(res.exitCode, EXIT_CODES.OK);
  assert.equal(JSON.parse(res.stdout).status, 'PASS');
});

test('resolveTestCommand covers auto-detection precedence, CJS require, comments, and Windows npm handling', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    'tests/cjs.test.cjs': "const test = require('node:test');\n",
    'tests/comment-only.test.js': "// import test from 'node:test'\n/* require('node:test') */\n",
    'tests/unit.test.ts': "import { test } from 'vitest';\n",
    'tests/test_app.py': 'def test_ok():\n    assert True\n',
    'root_test.go': 'package main\n',
    'pkg/sub/sub_test.go': 'package sub\n',
  });
  const headSha = commitAll(repo, 'seed');

  // 1. CJS require('node:test') without package.json -> node --test
  const cjsCmd = resolveTestCommand({
    repoRoot: repo,
    headSha,
    testFiles: ['tests/cjs.test.cjs'],
  });
  assert.equal(cjsCmd.runner, 'node-test');
  assert.equal(cjsCmd.command, process.execPath);
  assert.deepEqual(cjsCmd.args, ['--test', 'tests/cjs.test.cjs']);
  assert.equal(cjsCmd.shell, false);

  // 2. Comment-only node:test with no markers -> NO_TEST_RUNNER
  assert.throws(
    () =>
      resolveTestCommand({
        repoRoot: repo,
        headSha,
        testFiles: ['tests/comment-only.test.js'],
      }),
    (err) => err instanceof GuardError && err.code === 'NO_TEST_RUNNER',
  );

  // 3. Placeholder package.json falls through to pytest when pytest.ini present
  writeFiles(repo, {
    'package.json': JSON.stringify({
      scripts: { test: 'echo "Error: no test specified" && exit 1' },
    }),
    'pytest.ini': '[pytest]\n',
  });
  const pyCmd = resolveTestCommand({
    repoRoot: repo,
    headSha,
    testFiles: ['tests/test_app.py'],
  });
  assert.equal(pyCmd.runner, 'pytest');
  assert.equal(pyCmd.command, 'pytest');
  assert.deepEqual(pyCmd.args, ['tests/test_app.py']);
  assert.equal(pyCmd.shell, false);

  // 4. Non-placeholder package.json on POSIX and Windows (with and without npm_execpath)
  writeFiles(repo, {
    'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
  });
  const posixNpm = resolveTestCommand({
    repoRoot: repo,
    headSha,
    testFiles: ['tests/unit.test.ts'],
    platform: 'linux',
  });
  assert.equal(posixNpm.runner, 'npm');
  assert.equal(posixNpm.command, 'npm');
  assert.deepEqual(posixNpm.args, ['test']);
  assert.equal(posixNpm.shell, false);

  const winNpmExec = resolveTestCommand({
    repoRoot: repo,
    headSha,
    testFiles: ['tests/unit.test.ts'],
    platform: 'win32',
    execPath: 'C:\\node\\node.exe',
    env: { npm_execpath: 'C:\\node\\npm-cli.js' },
  });
  assert.equal(winNpmExec.runner, 'npm');
  assert.equal(winNpmExec.command, 'C:\\node\\node.exe');
  assert.deepEqual(winNpmExec.args, ['C:\\node\\npm-cli.js', 'test']);
  assert.equal(winNpmExec.shell, false);

  const winNpmCmd = resolveTestCommand({
    repoRoot: repo,
    headSha,
    testFiles: ['tests/unit.test.ts'],
    platform: 'win32',
    env: {},
  });
  assert.equal(winNpmCmd.runner, 'npm');
  assert.equal(winNpmCmd.command, 'npm.cmd test');
  assert.deepEqual(winNpmCmd.args, []);
  assert.equal(winNpmCmd.shell, true);

  // 5. Go unique package dirs (root '.' + './pkg/sub')
  fs.rmSync(path.join(repo, 'package.json'));
  fs.rmSync(path.join(repo, 'pytest.ini'));
  writeFiles(repo, { 'go.mod': 'module example.com/test\n' });
  const goCmd = resolveTestCommand({
    repoRoot: repo,
    headSha,
    testFiles: ['pkg/sub/sub_test.go', 'root_test.go', 'pkg/sub/other_test.go'],
  });
  assert.equal(goCmd.runner, 'go');
  assert.equal(goCmd.command, 'go');
  assert.deepEqual(goCmd.args, ['test', '.', './pkg/sub']);
  assert.equal(goCmd.shell, false);

  // 6. Rust Cargo.toml fallback
  fs.rmSync(path.join(repo, 'go.mod'));
  writeFiles(repo, { 'Cargo.toml': '[package]\nname = "demo"\n' });
  const rustCmd = resolveTestCommand({
    repoRoot: repo,
    headSha,
    testFiles: ['tests/bug_test.rs'],
  });
  assert.equal(rustCmd.runner, 'cargo');
  assert.equal(rustCmd.command, 'cargo');
  assert.deepEqual(rustCmd.args, ['test']);
  assert.equal(rustCmd.shell, false);
});

test('custom --test-cmd receives TEST_FILES and TEST_FILES_JSON without {files} interpolation', async (t) => {
  const { repo } = createPassingBugFixRepo(t);
  const captureDir = makeTempDir(t, 'kinasr-repro-env-');
  const captureScript = path.join(captureDir, 'runner.mjs');
  const logFile = path.join(captureDir, 'invocations.jsonl');

  fs.writeFileSync(
    captureScript,
    [
      "import fs from 'node:fs';",
      "import { spawnSync } from 'node:child_process';",
      "const logFile = process.argv[2];",
      "const literalArg = process.argv[3];",
      "fs.appendFileSync(logFile, JSON.stringify({",
      '  TEST_FILES: process.env.TEST_FILES,',
      '  TEST_FILES_JSON: process.env.TEST_FILES_JSON,',
      '  literalArg,',
      "}) + '\\n');",
      "const files = JSON.parse(process.env.TEST_FILES_JSON);",
      "const res = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });",
      'process.exit(res.status ?? 1);',
      '',
    ].join('\n'),
  );

  const customCmd = `"${process.execPath}" "${captureScript}" "${logFile}" "{files}"`;
  const { exitCode, payload } = await runCheck({
    base: 'main',
    cwd: repo,
    testCmd: customCmd,
  });
  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(payload.status, 'PASS');
  assert.equal(payload.command, customCmd);

  const entries = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    assert.equal(entry.TEST_FILES, 'tests/math.test.mjs');
    assert.deepEqual(JSON.parse(entry.TEST_FILES_JSON), ['tests/math.test.mjs']);
    assert.equal(entry.literalArg, '{files}');
  }

  // Empty --test-cmd rejected with exit 4
  const emptyCmd = await invokeCliInMemory(['--base', 'main', '--test-cmd', '', '--json']);
  assert.equal(emptyCmd.exitCode, EXIT_CODES.ERROR);
  assert.equal(JSON.parse(emptyCmd.stdout).error.code, 'INVALID_TEST_CMD');
});

test('--extra-path overlays binary fixture bytes verbatim onto base worktree', async (t) => {
  const repo = initRepo(t);
  const binaryFixture = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x80, 0x7f, 0x0d, 0x0a, 0x00, 0xfe]);

  writeFiles(repo, {
    'src/parser.mjs': 'export function validMagic(buf) { return false; }\n',
  });
  commitAll(repo, 'base buggy parser');

  git(repo, ['checkout', '-b', 'fix-parser']);
  writeFiles(repo, {
    'src/parser.mjs': [
      'export function validMagic(buf) {',
      '  return buf.length === 10 && buf[0] === 0x00 && buf[3] === 0xff && buf[9] === 0xfe;',
      '}',
      '',
    ].join('\n'),
    'fixtures/sample.bin': binaryFixture,
    'tests/parser.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "import test from 'node:test';",
      "import { validMagic } from '../src/parser.mjs';",
      "test('parses binary fixture', () => {",
      "  const data = fs.readFileSync('fixtures/sample.bin');",
      '  assert.equal(data.length, 10);',
      '  assert.equal(data[0], 0x00);',
      '  assert.equal(data[3], 0xff);',
      '  assert.equal(data[4], 0x80);',
      '  assert.equal(data[9], 0xfe);',
      '  assert.equal(validMagic(data), true);',
      '});',
      '',
    ].join('\n'),
  });
  commitAll(repo, 'fix parser with binary fixture');

  const { exitCode, payload } = await runCheck({
    base: 'main',
    cwd: repo,
    extraPaths: ['fixtures/sample.bin'],
  });
  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(payload.status, 'PASS');
  assert.deepEqual(payload.extraPaths, ['fixtures/sample.bin']);
  assert.ok(payload.baseLogTail.includes('validMagic') || payload.baseExitCode !== 0);
});

test('--extra-path rejects globs, directories, traversal, and missing files with exit 4', async (t) => {
  const { repo } = createPassingBugFixRepo(t);
  writeFiles(repo, { 'fixtures/a.txt': 'ok\n' });
  commitAll(repo, 'add fixtures dir');

  const badInputs = [
    'fixtures/*.txt',
    'fixtures/',
    '../outside.txt',
    'fixtures/missing.txt',
    'fixtures',
  ];
  for (const bad of badInputs) {
    const res = await invokeCliInMemory([
      '--base', 'main',
      '--cwd', repo,
      '--extra-path', bad,
      '--json',
    ]);
    assert.equal(res.exitCode, EXIT_CODES.ERROR, `expected exit 4 for --extra-path ${bad}`);
    assert.equal(JSON.parse(res.stdout).status, 'ERROR');
  }
});

test('symlink 120000 test file at HEAD is rejected with exit 4', async (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    'src/app.mjs': 'export const ok = true;\n',
    'real-test.txt': 'placeholder\n',
  });
  commitAll(repo, 'base');

  git(repo, ['checkout', '-b', 'sym-test']);
  const linkPath = path.join(repo, 'tests', 'link.test.mjs');
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    fs.symlinkSync('../real-test.txt', linkPath);
    git(repo, ['add', 'tests/link.test.mjs']);
  } catch (err) {
    if (!(err.code === 'EPERM' && process.platform === 'win32')) {
      throw err;
    }
  }
  if (!git(repo, ['ls-files', '--stage', 'tests/link.test.mjs']).startsWith('120000')) {
    const res = spawnSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: repo,
      input: '../real-test.txt',
      encoding: 'utf8',
    });
    assert.equal(res.status, 0);
    git(repo, ['update-index', '--add', '--cacheinfo', `120000,${res.stdout.trim()},tests/link.test.mjs`]);
  }
  git(repo, ['commit', '-m', 'add symlink test']);

  const res = await invokeCliInMemory(['--base', 'main', '--cwd', repo, '--json']);
  assert.equal(res.exitCode, EXIT_CODES.ERROR);
  assert.equal(JSON.parse(res.stdout).error.code, 'INVALID_TEST_FILE');
});

test('status T symlink destination and symlink parent at effectiveBase are refused without writing outside worktree', async (t) => {
  const outsideDir = makeTempDir(t, 'kinasr-repro-outside-');
  const outsideFile = path.join(outsideDir, 'target.txt');
  fs.writeFileSync(outsideFile, 'UNTOUCHED');

  // Case 1: destination file itself is a symlink (120000) at base, replaced by regular file at HEAD (status: T)
  const repo = initRepo(t);
  writeFiles(repo, { 'src/app.mjs': 'export const ok = true;\n' });
  const hashRes = spawnSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: repo,
    input: outsideFile,
    encoding: 'utf8',
  });
  assert.equal(hashRes.status, 0);
  const targetBlob = hashRes.stdout.trim();
  git(repo, ['add', 'src/app.mjs']);
  git(repo, ['update-index', '--add', '--cacheinfo', `120000,${targetBlob},tests/repro.test.mjs`]);
  git(repo, ['commit', '-m', 'base with symlink test path']);

  git(repo, ['checkout', '-b', 'replace-symlink']);
  git(repo, ['rm', '--cached', 'tests/repro.test.mjs']);
  const fullDest = path.join(repo, 'tests', 'repro.test.mjs');
  fs.rmSync(fullDest, { force: true });
  writeFiles(repo, {
    'tests/repro.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "test('ok', () => { assert.equal(1, 1); });",
      '',
    ].join('\n'),
  });
  commitAll(repo, 'replace symlink with regular test file');

  const res1 = await invokeCliInMemory(['--base', 'main', '--cwd', repo, '--json']);
  assert.equal(res1.exitCode, EXIT_CODES.ERROR);
  assert.equal(JSON.parse(res1.stdout).error.code, 'OVERLAY_SYMLINK_REFUSED');
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'UNTOUCHED');
  assert.equal(listWorktrees(repo).length, 1);

  // Case 2: parent directory is a symlink (120000) at base
  const repo2 = initRepo(t);
  writeFiles(repo2, { 'src/app.mjs': 'export const ok = true;\n' });
  const dirHashRes = spawnSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: repo2,
    input: outsideDir,
    encoding: 'utf8',
  });
  assert.equal(dirHashRes.status, 0);
  git(repo2, ['add', 'src/app.mjs']);
  git(repo2, ['update-index', '--add', '--cacheinfo', `120000,${dirHashRes.stdout.trim()},tests`]);
  git(repo2, ['commit', '-m', 'base with symlinked tests dir']);

  git(repo2, ['checkout', '-b', 'replace-symlink-dir']);
  git(repo2, ['rm', '--cached', 'tests']);
  fs.rmSync(path.join(repo2, 'tests'), { force: true });
  writeFiles(repo2, {
    'tests/repro.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "test('ok', () => { assert.equal(1, 1); });",
      '',
    ].join('\n'),
  });
  commitAll(repo2, 'replace symlinked dir with real test file');

  const res2 = await invokeCliInMemory(['--base', 'main', '--cwd', repo2, '--json']);
  assert.equal(res2.exitCode, EXIT_CODES.ERROR);
  assert.equal(JSON.parse(res2.stdout).error.code, 'OVERLAY_SYMLINK_REFUSED');
  assert.equal(fs.existsSync(path.join(outsideDir, 'repro.test.mjs')), false);
  assert.equal(listWorktrees(repo2).length, 1);
});

test('timeout returns exit 4 (TEST_TIMEOUT) in both Step A and Step B and cleans up worktrees', async (t) => {
  const { tmpDir, env } = withIsolatedTmp(t);

  // Step A timeout (HEAD hangs past timeoutMs), also testing config.reproTimeoutMs
  const repoA = initRepo(t);
  writeFiles(repoA, {
    'src/app.mjs': 'export const fixed = false;\n',
  });
  commitAll(repoA, 'base');
  git(repoA, ['checkout', '-b', 'timeout-head']);
  writeFiles(repoA, {
    'src/app.mjs': 'export const fixed = true;\n',
    'tests/slow.test.mjs': [
      "import test from 'node:test';",
      "test('sleeps forever', async () => {",
      '  await new Promise((resolve) => setTimeout(resolve, 60_000));',
      '});',
      '',
    ].join('\n'),
  });
  commitAll(repoA, 'add slow test');
  const cfgPath = path.join(makeTempDir(t, 'kinasr-repro-cfg-'), 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ reproTimeoutMs: 400 }));

  const resA = runScriptProcess(
    ['--base', 'main', '--cwd', repoA, '--config', cfgPath, '--json'],
    { env },
  );
  assert.equal(resA.exitCode, EXIT_CODES.ERROR);
  assert.equal(JSON.parse(resA.stdout).error.code, 'TEST_TIMEOUT');
  assert.equal(listWorktrees(repoA).length, 1);
  assert.deepEqual(listReproTmpEntries(tmpDir), []);

  // Step B timeout (HEAD passes quickly; base hangs past --timeout-ms overriding config)
  const repoB = initRepo(t);
  writeFiles(repoB, {
    'src/app.mjs': 'export const fixed = false;\n',
  });
  commitAll(repoB, 'base');
  git(repoB, ['checkout', '-b', 'timeout-base']);
  writeFiles(repoB, {
    'src/app.mjs': 'export const fixed = true;\n',
    'tests/base-slow.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { fixed } from '../src/app.mjs';",
      "test('fast when fixed, hangs on base', async () => {",
      '  if (!fixed) {',
      '    await new Promise((resolve) => setTimeout(resolve, 60_000));',
      '  }',
      '  assert.equal(fixed, true);',
      '});',
      '',
    ].join('\n'),
  });
  commitAll(repoB, 'fix and add base-slow test');
  const cfgLongPath = path.join(makeTempDir(t, 'kinasr-repro-cfg-long-'), 'config.json');
  fs.writeFileSync(cfgLongPath, JSON.stringify({ reproTimeoutMs: 30_000 }));

  const resB = runScriptProcess(
    ['--base', 'main', '--cwd', repoB, '--config', cfgLongPath, '--timeout-ms', '400', '--json'],
    { env },
  );
  assert.equal(resB.exitCode, EXIT_CODES.ERROR);
  assert.equal(JSON.parse(resB.stdout).error.code, 'TEST_TIMEOUT');
  assert.equal(listWorktrees(repoB).length, 1);
  assert.deepEqual(listReproTmpEntries(tmpDir), []);
});

test('missing runner errors classify as exit 4 symmetrically across Step A and Step B', async (t) => {
  // Direct unit checks for Windows/POSIX/timedOut classifications
  const customSpec = { runner: 'custom', displayCommand: 'missing-tool' };
  const pytestSpec = { runner: 'pytest', displayCommand: 'pytest tests/test_x.py' };

  assert.throws(
    () => classifyRunnerError({ timedOut: true, exitCode: null, signal: null, error: null, output: '' }, customSpec, 500, 'Step B'),
    (err) => err instanceof GuardError && err.code === 'TEST_TIMEOUT' && err.exitCode === EXIT_CODES.ERROR,
  );
  assert.throws(
    () => classifyRunnerError({ timedOut: false, exitCode: null, signal: null, error: { code: 'ENOENT', message: 'not found' }, output: '' }, customSpec, 500, 'Step A'),
    (err) => err instanceof GuardError && err.code === 'RUNNER_NOT_FOUND',
  );
  assert.throws(
    () => classifyRunnerError({ timedOut: false, exitCode: 127, signal: null, error: null, output: '' }, customSpec, 500, 'Step B'),
    (err) => err instanceof GuardError && err.code === 'RUNNER_NOT_FOUND',
  );
  assert.throws(
    () => classifyRunnerError({ timedOut: false, exitCode: 9009, signal: null, error: null, output: '' }, customSpec, 500, 'Step B'),
    (err) => err instanceof GuardError && err.code === 'RUNNER_NOT_FOUND',
  );
  assert.throws(
    () => classifyRunnerError({
      timedOut: false,
      exitCode: 1,
      signal: null,
      error: null,
      output: "'nope' is not recognized as an internal or external command",
    }, customSpec, 500, 'Step B'),
    (err) => err instanceof GuardError && err.code === 'RUNNER_NOT_FOUND',
  );
  // Exit 5 throws ONLY for pytest
  assert.throws(
    () => classifyRunnerError({ timedOut: false, exitCode: 5, signal: null, error: null, output: '' }, pytestSpec, 500, 'Step B'),
    (err) => err instanceof GuardError && err.code === 'NO_TESTS_COLLECTED',
  );
  assert.doesNotThrow(() =>
    classifyRunnerError({ timedOut: false, exitCode: 5, signal: null, error: null, output: '' }, customSpec, 500, 'Step B'),
  );

  // End-to-end missing custom command -> exit 4
  const { repo } = createPassingBugFixRepo(t);
  const res = await invokeCliInMemory([
    '--base', 'main',
    '--cwd', repo,
    '--test-cmd', 'kinasr-definitely-missing-runner-xyz-12345',
    '--json',
  ]);
  assert.equal(res.exitCode, EXIT_CODES.ERROR);
  assert.equal(JSON.parse(res.stdout).error.code, 'RUNNER_NOT_FOUND');
});

test('pytest-only exit 5 logic: auto-detected pytest exit 5 is ERROR (4), non-pytest exit 5 is valid repro FAIL (PASS exit 0)', async (t) => {
  // Non-pytest custom command exiting 5 on base and 0 on HEAD -> valid repro PASS (0)
  const repoCustom = initRepo(t);
  writeFiles(repoCustom, {
    'src/flag.txt': 'buggy\n',
  });
  commitAll(repoCustom, 'base');
  git(repoCustom, ['checkout', '-b', 'fix-exit-5']);
  writeFiles(repoCustom, {
    'src/flag.txt': 'fixed\n',
    'tests/flag.test.mjs': '// test file\n',
  });
  commitAll(repoCustom, 'fix');

  const exit5Cmd = `"${process.execPath}" -e "const fs = require('node:fs'); const txt = fs.readFileSync('src/flag.txt', 'utf8'); process.exit(txt.includes('fixed') ? 0 : 5);"`;
  const customRes = await runCheck({
    base: 'main',
    cwd: repoCustom,
    testCmd: exit5Cmd,
  });
  assert.equal(customRes.exitCode, EXIT_CODES.OK);
  assert.equal(customRes.payload.status, 'PASS');
  assert.equal(customRes.payload.baseExitCode, 5);

  // Auto-detected pytest exit 5 -> ERROR (4)
  const repoPy = initRepo(t);
  writeFiles(repoPy, {
    'pytest.ini': '[pytest]\n',
    'app.py': 'def f(): return 1\n',
  });
  commitAll(repoPy, 'base');
  git(repoPy, ['checkout', '-b', 'py-exit-5']);
  writeFiles(repoPy, {
    'app.py': 'def f(): return 2\n',
    'test_app.py': 'def test_f(): assert True\n',
  });
  const pyHeadSha = commitAll(repoPy, 'add py test');

  if (process.platform === 'win32') {
    // Node 20 spawn('pytest', ..., { shell: false }) cannot execute a .cmd shim on Windows.
    const pyCmd = resolveTestCommand({
      repoRoot: repoPy,
      headSha: pyHeadSha,
      testFiles: ['test_app.py'],
    });
    assert.equal(pyCmd.runner, 'pytest');
    assert.throws(
      () => classifyRunnerError(
        { exitCode: 5, signal: null, error: null, timedOut: false, output: '', sawWinCmdNotFound: false },
        pyCmd,
        300000,
        'HEAD',
      ),
      (err) => err instanceof GuardError && err.code === 'NO_TESTS_COLLECTED' && err.exitCode === EXIT_CODES.ERROR,
    );
  } else {
    const fakeBin = makeTempDir(t, 'kinasr-repro-fakebin-');
    const fakePytest = path.join(fakeBin, 'pytest');
    fs.writeFileSync(fakePytest, '#!/bin/sh\nexit 5\n');
    fs.chmodSync(fakePytest, 0o755);

    const envWithFakePytest = {
      ...process.env,
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`,
    };
    const pyRes = runScriptProcess(['--base', 'main', '--cwd', repoPy, '--json'], {
      env: envWithFakePytest,
    });
    assert.equal(pyRes.exitCode, EXIT_CODES.ERROR);
    assert.equal(JSON.parse(pyRes.stdout).error.code, 'NO_TESTS_COLLECTED');
  }
});

test('runner exiting 0 with grandchild holding stdout open resolves exit 0 instead of timing out', async (t) => {
  const repo = initRepo(t);
  writeFiles(repo, { 'src/val.txt': 'bug\n' });
  commitAll(repo, 'base');
  git(repo, ['checkout', '-b', 'fix-grandchild']);
  writeFiles(repo, {
    'src/val.txt': 'fixed\n',
    'tests/val.test.mjs': '// test placeholder\n',
  });
  commitAll(repo, 'fix');

  const runnerCmd = `"${process.execPath}" -e "const fs = require('node:fs'); const { spawn } = require('node:child_process'); const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'inherit' }); child.unref(); const ok = fs.readFileSync('src/val.txt', 'utf8').includes('fixed'); process.exit(ok ? 0 : 1);"`;
  const res = await runCheck({
    base: 'main',
    cwd: repo,
    testCmd: runnerCmd,
    timeoutMs: 3000,
  });
  assert.equal(res.exitCode, EXIT_CODES.OK);
  assert.equal(res.payload.status, 'PASS');
  assert.equal(res.payload.headExitCode, 0);
  assert.equal(res.payload.baseExitCode, 1);
});

test('Step A detached worktree and temp node_modules link work cleanly without stale leftovers', async (t) => {
  const { tmpDir, env } = withIsolatedTmp(t);
  const repo = initRepo(t);
  writeFiles(repo, {
    'src/use-dep.mjs': "import { val } from 'demo-esm-pkg';\nexport const out = val - 1;\n",
    '.gitignore': 'node_modules/\n',
  });
  commitAll(repo, 'base with bug');

  git(repo, ['checkout', '-b', 'fix-dep']);
  writeFiles(repo, {
    'src/use-dep.mjs': "import { val } from 'demo-esm-pkg';\nexport const out = val;\n",
    'tests/use-dep.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { out } from '../src/use-dep.mjs';",
      "test('reads esm dependency', () => { assert.equal(out, 42); });",
      '',
    ].join('\n'),
  });
  commitAll(repo, 'fix using esm dependency');

  // Create untracked local node_modules ESM package + make working tree dirty so Step A also uses a detached worktree
  writeFiles(repo, {
    'node_modules/demo-esm-pkg/package.json': JSON.stringify({
      name: 'demo-esm-pkg',
      type: 'module',
      exports: './index.js',
    }),
    'node_modules/demo-esm-pkg/index.js': 'export const val = 42;\n',
    'dirty-untracked.txt': 'forces detached HEAD worktree in Step A\n',
  });

  const res = runScriptProcess(['--base', 'main', '--cwd', repo, '--json'], { env });
  assert.equal(res.exitCode, EXIT_CODES.OK, res.stderr || res.stdout);
  const json = JSON.parse(res.stdout);
  assert.equal(json.status, 'PASS');
  assert.equal(json.headExitCode, 0);
  assert.notEqual(json.baseExitCode, 0);

  // Original repo node_modules remains intact; no leftover worktrees or temp dirs
  assert.equal(fs.existsSync(path.join(repo, 'node_modules/demo-esm-pkg/index.js')), true);
  assert.equal(listWorktrees(repo).length, 1);
  assert.deepEqual(listReproTmpEntries(tmpDir), []);
});

test('CLI flags validation: --help, -h, unknown flag, positional arg, bad --timeout-ms', async () => {
  const helpRes = await invokeCliInMemory(['--help']);
  assert.equal(helpRes.exitCode, EXIT_CODES.OK);
  assert.match(helpRes.stdout, /Usage:/);

  const shortHelp = await invokeCliInMemory(['-h']);
  assert.equal(shortHelp.exitCode, EXIT_CODES.OK);

  for (const badArgv of [
    ['--unknown-flag'],
    ['unexpected-positional'],
    ['--base', 'main', '--timeout-ms', '0', '--json'],
    ['--base', 'main', '--timeout-ms', '-5', '--json'],
    ['--base', 'main', '--timeout-ms', 'abc', '--json'],
  ]) {
    const res = await invokeCliInMemory([...badArgv, ...(badArgv.includes('--json') ? [] : ['--json'])]);
    assert.equal(res.exitCode, EXIT_CODES.ERROR, `expected exit 4 for ${badArgv.join(' ')}`);
    const json = JSON.parse(res.stdout);
    assert.equal(json.schema, 1);
    assert.equal(json.status, 'ERROR');
    assert.equal(res.stderr, '');
  }
});

test('importsNodeTest scans large whitespace linearly and ignores strings/comments', () => {
  const start = performance.now();
  assert.equal(importsNodeTest(`import${' '.repeat(10_000)}`), false);
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 100, `expected linear scan under 100ms, got ${elapsedMs.toFixed(2)}ms`);

  assert.equal(importsNodeTest('const s = "import test from \'node:test\'";\n'), false);
  assert.equal(importsNodeTest('const s = "require(\'node:test\')";\n'), false);
  assert.equal(importsNodeTest("// import 'node:test'\n/* import('node:test') */\n"), false);
  assert.equal(importsNodeTest("import 'other';\nconst x = 1;\n"), false);

  assert.equal(importsNodeTest("import 'node:test';\n"), true);
  assert.equal(importsNodeTest("import {\n  describe,\n  it,\n} from \"node:test\";\n"), true);
  assert.equal(importsNodeTest("import t, { test } from 'node:test';\n"), true);
  assert.equal(importsNodeTest("const t = require('node:test');\n"), true);
  assert.equal(importsNodeTest("const t = await import(/* c */ 'node:test');\n"), true);
});

test('resolveTestCommand prefixes leading-dash paths with ./ for node-test and pytest', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    '-flag.test.mjs': "import test from 'node:test';\ntest('ok', () => {});\n",
    '--import=x.test.mjs': "import test from 'node:test';\n",
    '--override-ini=x_test.py': 'def test_ok():\n    assert True\n',
    'pytest.ini': '[pytest]\n',
  });
  const headSha = commitAll(repo, 'seed leading-dash test files');

  const nodeCmd = resolveTestCommand({
    repoRoot: repo,
    headSha,
    testFiles: ['-flag.test.mjs', '--import=x.test.mjs'],
  });
  assert.equal(nodeCmd.runner, 'node-test');
  assert.deepEqual(nodeCmd.args, ['--test', './-flag.test.mjs', './--import=x.test.mjs']);

  const pyCmd = resolveTestCommand({
    repoRoot: repo,
    headSha,
    testFiles: ['--override-ini=x_test.py'],
  });
  assert.equal(pyCmd.runner, 'pytest');
  assert.deepEqual(pyCmd.args, ['./--override-ini=x_test.py']);
});

test('sanitizes GuardError stderr and log tails in formatHumanOutput against workflow commands', async (t) => {
  const payload = {
    status: 'FAIL',
    summary: 'Repro failed\n::error::sum',
    findings: [
      {
        code: 'HEAD_TESTS_FAILED',
        path: 'tests/a\n::error::path.test.js',
        message: 'bad\r\n::warning::msg',
      },
    ],
    totalFindings: 1,
    truncated: false,
    headLogTail: 'ok\n::error::from-head\n  ::set-output name=x::1',
    baseLogTail: 'ok\n::error::from-base',
  };
  const human = formatHumanOutput(payload);
  assert.equal(human.includes('\n::error::'), false, human);
  assert.equal(human.includes('\n  ::set-output'), false, human);
  assert.equal(human.includes('\\n::error::sum'), true, human);
  assert.equal(human.includes('tests/a\\n::error::path.test.js'), true, human);
  assert.equal(human.includes('| ::error::from-head'), true, human);
  assert.equal(human.includes('|   ::set-output name=x::1'), true, human);

  if (process.platform === 'win32') return;

  const repo = initRepo(t);
  writeFiles(repo, { 'README.md': 'init\n' });
  const base = commitAll(repo, 'init');
  const symTestPath = 'tests/sym\n::error::injected.test.mjs';
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  fs.symlinkSync('../README.md', path.join(repo, symTestPath));
  commitAll(repo, 'add symlink test');

  let stderrBuf = '';
  const exitCode = await runCli(
    ['--base', base, '--cwd', repo],
    {
      stdout: { write: () => {} },
      stderr: {
        write: (chunk) => {
          stderrBuf += chunk;
        },
      },
    },
  );
  assert.equal(exitCode, EXIT_CODES.ERROR);
  assert.equal(stderrBuf.includes('\n::error::injected'), false, stderrBuf);
  assert.equal(stderrBuf.includes('\\n::error::injected.test.mjs'), true, stderrBuf);
});

test('check-bug-repro.mjs and check-bug-repro.test.mjs contain zero PLANNER_TERMS', () => {
  for (const filePath of [SCRIPT_PATH, TEST_PATH]) {
    const lower = fs.readFileSync(filePath, 'utf8').toLowerCase();
    for (const term of PLANNER_TERMS) {
      assert.equal(
        lower.includes(term.toLowerCase()),
        false,
        `${path.basename(filePath)} must not contain "${term}"`,
      );
    }
  }
});

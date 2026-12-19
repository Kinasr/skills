import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLANNER_TERMS } from '../../scripts/validate-repo.mjs';
import { EXIT_CODES, MAX_FINDINGS, MAX_TEXT_BLOB_BYTES } from './test-guards-lib.mjs';
import {
  formatHumanOutput,
  parseUnifiedZeroHunks,
  runCheckSourceWithoutTests,
  runCli,
} from './check-source-without-tests.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(THIS_DIR, 'check-source-without-tests.mjs');
const TEST_PATH = fileURLToPath(import.meta.url);

function makeTempDir(t, prefix = 'kinasr-swt-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
  const dir = makeTempDir(t, 'kinasr-swt-repo-');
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

function runCheck(options) {
  let stderr = '';
  const result = runCheckSourceWithoutTests({
    ...options,
    stderrWrite: (msg) => {
      stderr += msg;
    },
  });
  return { ...result, stderr };
}

function invokeCliInMemory(argv) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    stdout: { write: (s) => { stdout += s; } },
    stderr: { write: (s) => { stderr += s; } },
  });
  return { exitCode, stdout, stderr };
}

test('parseUnifiedZeroHunks parses insertions, deletions, omitted counts, and ignores body lines', () => {
  const diff = [
    'diff --git a/src/lib.rs b/src/lib.rs',
    'index 1111111..2222222 100644',
    '--- a/src/lib.rs',
    '+++ b/src/lib.rs',
    '@@ -5,0 +6,3 @@ fn foo() {',
    '+@@ -99,9 +99,9 @@ not a header',
    '@@ -10,2 +13,0 @@',
    '@@ -20 +21 @@',
  ].join('\n');
  assert.deepEqual(parseUnifiedZeroHunks(diff), [
    { oldStart: 5, oldCount: 0, newStart: 6, newCount: 3 },
    { oldStart: 10, oldCount: 2, newStart: 13, newCount: 0 },
    { oldStart: 20, oldCount: 1, newStart: 21, newCount: 1 },
  ]);
  assert.deepEqual(parseUnifiedZeroHunks(''), []);
});

test('warns (exit 0) for JS/TS, Python, Go, and Rust source changes without test changes', (t) => {
  const cases = [
    { name: 'js', source: 'src/app.ts', test: 'src/app.test.ts', lang: 'js' },
    { name: 'python', source: 'pkg/mod.py', test: 'tests/test_mod.py', lang: 'python' },
    { name: 'go', source: 'pkg/mod.go', test: 'pkg/mod_test.go', lang: 'go' },
    { name: 'rust', source: 'src/lib.rs', test: 'tests/integration.rs', lang: 'rust' },
  ];

  for (const tc of cases) {
    const repo = initRepo(t);
    writeFiles(repo, { 'README.md': 'init\n' });
    const base = commitAll(repo, 'init');

    // Add source only -> WARN (exit 0)
    writeFiles(repo, { [tc.source]: 'code v1\n' });
    const warnHead = commitAll(repo, `add ${tc.name} source`);
    const warnRes = runCheck({ base, head: warnHead, cwd: repo });
    assert.equal(warnRes.exitCode, EXIT_CODES.OK, tc.name);
    assert.equal(warnRes.payload.status, 'WARN', tc.name);
    assert.equal(warnRes.payload.check, 'check-source-without-tests');
    assert.deepEqual(warnRes.payload.changedSourceFiles, [tc.source]);
    assert.deepEqual(warnRes.payload.changedTestFiles, []);
    assert.deepEqual(warnRes.payload.findings, [
      {
        code: 'SOURCE_WITHOUT_TESTS',
        path: tc.source,
        status: 'A',
        language: tc.lang,
        message: `Source file (A, ${tc.lang}) changed without any changed test files.`,
      },
    ]);

    // Modify source alongside test -> PASS (exit 0)
    writeFiles(repo, {
      [tc.source]: 'code v2\n',
      [tc.test]: 'test v1\n',
    });
    const passHead = commitAll(repo, `add ${tc.name} test`);
    const passRes = runCheck({ base: warnHead, head: passHead, cwd: repo });
    assert.equal(passRes.exitCode, EXIT_CODES.OK, tc.name);
    assert.equal(passRes.payload.status, 'PASS', tc.name);
    assert.deepEqual(passRes.payload.findings, []);
    assert.deepEqual(passRes.payload.changedSourceFiles, [tc.source]);
    assert.deepEqual(passRes.payload.changedTestFiles, [tc.test]);
    assert.equal(passRes.payload.totalFindings, 0);
    assert.equal(passRes.payload.truncated, false);
  }
});

test('passes when only ignored files, other files, or test files change', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    'README.md': 'init\n',
    'src/app.js': 'export const a = 1;\n',
  });
  const base = commitAll(repo, 'init');

  writeFiles(repo, {
    'docs/guide.md': 'doc\n',
    'package.json': '{}\n',
    'package-lock.json': '{}\n',
    'tests/conftest.py': 'import pytest\n',
    'pkg/__init__.py': '',
    'Makefile': 'all:\n',
  });
  const ignoredHead = commitAll(repo, 'ignored and other changes');
  const ignoredRes = runCheck({ base, head: ignoredHead, cwd: repo });
  assert.equal(ignoredRes.exitCode, EXIT_CODES.OK);
  assert.equal(ignoredRes.payload.status, 'PASS');
  assert.deepEqual(ignoredRes.payload.changedSourceFiles, []);
  assert.deepEqual(ignoredRes.payload.changedTestFiles, []);
  assert.deepEqual(ignoredRes.payload.findings, []);

  // Only test file changed
  writeFiles(repo, { 'tests/app.test.js': 'assert.equal(1, 1);\n' });
  const testOnlyHead = commitAll(repo, 'test only');
  const testOnlyRes = runCheck({ base: ignoredHead, head: testOnlyHead, cwd: repo });
  assert.equal(testOnlyRes.exitCode, EXIT_CODES.OK);
  assert.equal(testOnlyRes.payload.status, 'PASS');
  assert.deepEqual(testOnlyRes.payload.changedSourceFiles, []);
  assert.deepEqual(testOnlyRes.payload.changedTestFiles, ['tests/app.test.js']);
});

test('ignores pure deletions (D) for both source and test files', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    'src/old.js': 'export const x = 1;\n',
    'src/keep.js': 'export const y = 2;\n',
    'tests/old.test.js': 'assert.equal(1, 1);\n',
  });
  const base = commitAll(repo, 'init');

  // Deleting only a source file does not warn
  fs.rmSync(path.join(repo, 'src/old.js'));
  const delSrcHead = commitAll(repo, 'delete source');
  const delSrcRes = runCheck({ base, head: delSrcHead, cwd: repo });
  assert.equal(delSrcRes.exitCode, EXIT_CODES.OK);
  assert.equal(delSrcRes.payload.status, 'PASS');
  assert.deepEqual(delSrcRes.payload.changedSourceFiles, []);

  // Deleting a test file while modifying a source file still warns (D does not count as changed test)
  fs.rmSync(path.join(repo, 'tests/old.test.js'));
  writeFiles(repo, { 'src/keep.js': 'export const y = 3;\n' });
  const delTestHead = commitAll(repo, 'delete test and modify source');
  const delTestRes = runCheck({ base: delSrcHead, head: delTestHead, cwd: repo });
  assert.equal(delTestRes.exitCode, EXIT_CODES.OK);
  assert.equal(delTestRes.payload.status, 'WARN');
  assert.deepEqual(delTestRes.payload.changedSourceFiles, ['src/keep.js']);
  assert.deepEqual(delTestRes.payload.changedTestFiles, []);
  assert.equal(delTestRes.payload.findings[0].status, 'M');
});

test('handles inline Rust #[cfg(test)] on A, M (insert, delete, modify inside/outside), and out-of-line mod', (t) => {
  const repo = initRepo(t);
  const initialRs = [
    'pub fn add(a: i32, b: i32) -> i32 {', // line 1
    '    a + b',                            // line 2
    '}',                                    // line 3
    '',                                     // line 4
    '#[cfg(test)]',                         // line 5
    'mod tests {',                          // line 6
    '    use super::*;',                    // line 7
    '    #[test]',                          // line 8
    '    fn works() {',                     // line 9
    '        assert_eq!(add(1, 2), 3);',    // line 10
    '    }',                                // line 11
    '}',                                    // line 12
    '',                                     // line 13
    'pub fn tail() -> i32 {',               // line 14
    '    1',                                // line 15
    '}',                                    // line 16
    '',
  ].join('\n');

  writeFiles(repo, { 'src/lib.rs': initialRs });
  const base = commitAll(repo, 'init rust');

  // A: new .rs without #[cfg(test)] -> WARN
  writeFiles(repo, { 'src/no_tests.rs': 'pub fn f() -> i32 { 0 }\n' });
  const addNoTest = commitAll(repo, 'add rs without tests');
  const addNoTestRes = runCheck({ base, head: addNoTest, cwd: repo });
  assert.equal(addNoTestRes.payload.status, 'WARN');
  assert.deepEqual(addNoTestRes.payload.changedSourceFiles, ['src/no_tests.rs']);
  assert.deepEqual(addNoTestRes.payload.changedTestFiles, []);

  // A: new .rs with out-of-line #[cfg(test)] mod tests; -> WARN
  writeFiles(repo, {
    'src/out_of_line.rs': '#[cfg(test)]\nmod tests;\npub fn f() -> i32 { 0 }\n',
  });
  const addOutOfLine = commitAll(repo, 'add out-of-line cfg test');
  const addOutOfLineRes = runCheck({ base: addNoTest, head: addOutOfLine, cwd: repo });
  assert.equal(addOutOfLineRes.payload.status, 'WARN');
  assert.deepEqual(addOutOfLineRes.payload.changedTestFiles, []);

  // A: new .rs with inline #[cfg(test)] -> PASS
  writeFiles(repo, {
    'src/with_tests.rs': 'pub fn f() -> i32 { 1 }\n#[cfg(test)]\nmod tests { #[test] fn t() { assert_eq!(1, 1); } }\n',
  });
  const addWithTest = commitAll(repo, 'add rs with inline tests');
  const addWithTestRes = runCheck({ base: addOutOfLine, head: addWithTest, cwd: repo });
  assert.equal(addWithTestRes.payload.status, 'PASS');
  assert.deepEqual(addWithTestRes.payload.changedSourceFiles, ['src/with_tests.rs']);
  assert.deepEqual(addWithTestRes.payload.changedTestFiles, ['src/with_tests.rs']);

  // M: modify line outside #[cfg(test)] -> WARN
  const modOutside = initialRs.replace('a + b', 'a.wrapping_add(b)');
  writeFiles(repo, { 'src/lib.rs': modOutside });
  const modOutsideSha = commitAll(repo, 'modify production line');
  const modOutsideRes = runCheck({ base: addWithTest, head: modOutsideSha, cwd: repo });
  assert.equal(modOutsideRes.payload.status, 'WARN');
  assert.deepEqual(modOutsideRes.payload.changedTestFiles, []);

  // M: pure insertion immediately after closing brace of #[cfg(test)] -> WARN
  // (oldStart is line 12 inside base range, must check only headSha ranges on oldCount === 0!)
  const insertAfter = modOutside.replace('}\n\npub fn tail()', '}\n// comment right after\n\npub fn tail()');
  writeFiles(repo, { 'src/lib.rs': insertAfter });
  const insertAfterSha = commitAll(repo, 'insert right after test mod');
  const insertAfterRes = runCheck({ base: modOutsideSha, head: insertAfterSha, cwd: repo });
  assert.equal(insertAfterRes.payload.status, 'WARN');
  assert.deepEqual(insertAfterRes.payload.changedTestFiles, []);

  // M: pure insertion before #[cfg(test)] -> WARN
  const insertBefore = insertAfter.replace('pub fn add(', '// header\npub fn add(');
  writeFiles(repo, { 'src/lib.rs': insertBefore });
  const insertBeforeSha = commitAll(repo, 'insert before test mod');
  const insertBeforeRes = runCheck({ base: insertAfterSha, head: insertBeforeSha, cwd: repo });
  assert.equal(insertBeforeRes.payload.status, 'WARN');
  assert.deepEqual(insertBeforeRes.payload.changedTestFiles, []);

  // M: pure deletion of line immediately after #[cfg(test)] -> WARN
  // (newStart is line 12 inside head range, must check only effectiveBase ranges on newCount === 0!)
  const deleteAfter = insertBefore.replace('// comment right after\n', '');
  writeFiles(repo, { 'src/lib.rs': deleteAfter });
  const deleteAfterSha = commitAll(repo, 'delete right after test mod');
  const deleteAfterRes = runCheck({ base: insertBeforeSha, head: deleteAfterSha, cwd: repo });
  assert.equal(deleteAfterRes.payload.status, 'WARN');
  assert.deepEqual(deleteAfterRes.payload.changedTestFiles, []);

  // M: pure insertion inside #[cfg(test)] -> PASS
  const insertInside = deleteAfter.replace(
    '        assert_eq!(add(1, 2), 3);\n',
    '        assert_eq!(add(1, 2), 3);\n        assert_eq!(add(2, 2), 4);\n',
  );
  writeFiles(repo, { 'src/lib.rs': insertInside });
  const insertInsideSha = commitAll(repo, 'insert inside test mod');
  const insertInsideRes = runCheck({ base: deleteAfterSha, head: insertInsideSha, cwd: repo });
  assert.equal(insertInsideRes.payload.status, 'PASS');
  assert.deepEqual(insertInsideRes.payload.changedTestFiles, ['src/lib.rs']);

  // M: pure deletion inside #[cfg(test)] -> PASS
  const deleteInside = insertInside.replace('        assert_eq!(add(2, 2), 4);\n', '');
  writeFiles(repo, { 'src/lib.rs': deleteInside });
  const deleteInsideSha = commitAll(repo, 'delete inside test mod');
  const deleteInsideRes = runCheck({ base: insertInsideSha, head: deleteInsideSha, cwd: repo });
  assert.equal(deleteInsideRes.payload.status, 'PASS');
  assert.deepEqual(deleteInsideRes.payload.changedTestFiles, ['src/lib.rs']);

  // M: modify line inside #[cfg(test)] -> PASS
  const modifyInside = deleteInside.replace('add(1, 2), 3', 'add(2, 3), 5');
  writeFiles(repo, { 'src/lib.rs': modifyInside });
  const modifyInsideSha = commitAll(repo, 'modify inside test mod');
  const modifyInsideRes = runCheck({ base: deleteInsideSha, head: modifyInsideSha, cwd: repo });
  assert.equal(modifyInsideRes.payload.status, 'PASS');
  assert.deepEqual(modifyInsideRes.payload.changedTestFiles, ['src/lib.rs']);
});

test('handles Rust type changes (T) and skips binary/oversized blobs safely', (t) => {
  const repo = initRepo(t);
  let symlinkCreated = false;
  try {
    fs.symlinkSync('target.rs', path.join(repo, 'src/turned_regular.rs'));
    symlinkCreated = true;
  } catch {
    // Windows without symlink privilege
    writeFiles(repo, { 'src/dummy.txt': 'placeholder\n' });
  }
  writeFiles(repo, {
    'src/turned_symlink.rs': 'pub fn x() {}\n#[cfg(test)]\nmod t { #[test] fn ok() {} }\n',
    'src/bin.rs': Buffer.from([0x70, 0x75, 0x62, 0x00, 0x01]),
    'src/big.rs': `pub fn big() {}\n#[cfg(test)]\nmod t {}\n${'x'.repeat(MAX_TEXT_BLOB_BYTES + 64)}`,
  });
  const base = commitAll(repo, 'init');

  if (symlinkCreated) {
    fs.rmSync(path.join(repo, 'src/turned_regular.rs'));
    writeFiles(repo, {
      'src/turned_regular.rs': 'pub fn y() {}\n#[cfg(test)]\nmod t { #[test] fn ok() { assert_eq!(1, 1); } }\n',
    });
    const toRegularSha = commitAll(repo, 'symlink to regular rs with inline tests');
    const toRegularRes = runCheck({ base, head: toRegularSha, cwd: repo });
    assert.equal(toRegularRes.exitCode, EXIT_CODES.OK);
    assert.equal(toRegularRes.payload.status, 'PASS');
    assert.deepEqual(toRegularRes.payload.changedTestFiles, ['src/turned_regular.rs']);

    fs.rmSync(path.join(repo, 'src/turned_symlink.rs'));
    fs.symlinkSync('other.rs', path.join(repo, 'src/turned_symlink.rs'));
    const toSymlinkSha = commitAll(repo, 'regular rs to symlink');
    const toSymlinkRes = runCheck({ base: toRegularSha, head: toSymlinkSha, cwd: repo });
    assert.equal(toSymlinkRes.exitCode, EXIT_CODES.OK);
    assert.equal(toSymlinkRes.payload.status, 'WARN');
    assert.deepEqual(toSymlinkRes.payload.changedTestFiles, []);
    assert.match(toSymlinkRes.stderr, /git mode 120000/);
  }

  // Binary and oversized .rs modifications skip content scanning without crashing
  writeFiles(repo, {
    'src/bin.rs': Buffer.from([0x70, 0x75, 0x62, 0x00, 0x02]),
    'src/big.rs': `pub fn big() { /* v2 */ }\n#[cfg(test)]\nmod t {}\n${'y'.repeat(MAX_TEXT_BLOB_BYTES + 64)}`,
  });
  const specialModBase = git(repo, ['rev-parse', 'HEAD~0']);
  const specialModHead = commitAll(repo, 'modify binary and big rs');
  const specialRes = runCheck({ base: specialModBase, head: specialModHead, cwd: repo });
  assert.equal(specialRes.exitCode, EXIT_CODES.OK);
  assert.equal(specialRes.payload.status, 'WARN');
  assert.match(specialRes.stderr, /contains NUL bytes/);
  assert.match(specialRes.stderr, /exceeds/);
});

test('supports --config overrides and extendDefaults: false', (t) => {
  const repo = initRepo(t);
  const cfgDir = makeTempDir(t, 'kinasr-swt-cfg-');
  const cfgPath = path.join(cfgDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    extendDefaults: false,
    sourcePatterns: ['\\.srcx$'],
    testPatterns: ['\\.specx$'],
    ignorePatterns: ['^ignored/'],
  }));

  writeFiles(repo, { 'README.md': 'init\n' });
  const base = commitAll(repo, 'init');

  // Default .js is ignored (classified as other) under extendDefaults: false, while .srcx warns
  writeFiles(repo, {
    'src/plain.js': 'export const a = 1;\n',
    'ignored/a.srcx': 'ignored\n',
    'app/item.srcx': 'source\n',
  });
  const warnHead = commitAll(repo, 'add custom source');
  const warnRes = runCheck({ base, head: warnHead, cwd: repo, configPath: cfgPath });
  assert.equal(warnRes.exitCode, EXIT_CODES.OK);
  assert.equal(warnRes.payload.status, 'WARN');
  assert.deepEqual(warnRes.payload.changedSourceFiles, ['app/item.srcx']);
  assert.deepEqual(warnRes.payload.changedTestFiles, []);
  assert.equal(warnRes.payload.findings[0].language, 'other');

  writeFiles(repo, {
    'app/item.srcx': 'source v2\n',
    'app/item.specx': 'spec\n',
  });
  const passHead = commitAll(repo, 'add custom test');
  const passRes = runCheck({ base: warnHead, head: passHead, cwd: repo, configPath: cfgPath });
  assert.equal(passRes.exitCode, EXIT_CODES.OK);
  assert.equal(passRes.payload.status, 'PASS');
  assert.deepEqual(passRes.payload.changedTestFiles, ['app/item.specx']);
});

test('uses merge-base by default, honors --exact-base, and errors with NO_MERGE_BASE on unrelated histories', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, { 'README.md': 'init\n' });
  commitAll(repo, 'init');

  git(repo, ['checkout', '-b', 'feature']);
  writeFiles(repo, { 'docs/feature.md': 'feature doc only\n' });
  const featSha = commitAll(repo, 'feature doc');

  git(repo, ['checkout', 'main']);
  writeFiles(repo, { 'src/upstream.js': 'export const u = 1;\n' });
  const mainSha = commitAll(repo, 'upstream source');

  const mbRes = runCheck({ base: mainSha, head: featSha, cwd: repo });
  assert.equal(mbRes.exitCode, EXIT_CODES.OK);
  assert.equal(mbRes.payload.status, 'PASS');
  assert.deepEqual(mbRes.payload.findings, []);

  // With --exact-base, upstream source shows up as D (ignored), so let's also confirm upstream commit SHA is used
  const exactRes = runCheck({ base: mainSha, head: featSha, exactBase: true, cwd: repo });
  assert.equal(exactRes.exitCode, EXIT_CODES.OK);
  assert.equal(exactRes.payload.base, mainSha);
  assert.notEqual(exactRes.payload.base, mbRes.payload.base);

  // When main changes src/upstream.js on feature relative to mainSha, exact-base sees M on feature
  git(repo, ['checkout', 'feature']);
  writeFiles(repo, { 'src/upstream.js': 'export const u = 2;\n' });
  const featEditSha = commitAll(repo, 'edit upstream file');
  const exactWarn = runCheck({ base: mainSha, head: featEditSha, exactBase: true, cwd: repo });
  assert.equal(exactWarn.payload.status, 'WARN');
  assert.deepEqual(exactWarn.payload.changedSourceFiles, ['src/upstream.js']);
  assert.equal(exactWarn.payload.findings[0].status, 'M');

  // Unrelated orphan branch
  git(repo, ['checkout', '--orphan', 'orphan']);
  git(repo, ['rm', '-rf', '.']);
  writeFiles(repo, { 'src/orphan.js': 'export const o = 1;\n' });
  const orphanSha = commitAll(repo, 'orphan');

  const cliErr = invokeCliInMemory(['--base', mainSha, '--head', orphanSha, '--cwd', repo, '--json']);
  assert.equal(cliErr.exitCode, EXIT_CODES.ERROR);
  assert.equal(cliErr.stderr, '');
  const envErr = JSON.parse(cliErr.stdout);
  assert.equal(envErr.schema, 1);
  assert.equal(envErr.check, 'check-source-without-tests');
  assert.equal(envErr.status, 'ERROR');
  assert.equal(envErr.error.code, 'NO_MERGE_BASE');
  assert.deepEqual(envErr.findings, []);
  assert.equal(envErr.totalFindings, 0);
  assert.equal(envErr.truncated, false);
});

test('caps findings at MAX_FINDINGS (50), sorts by path, and reports truncation', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, { 'README.md': 'init\n' });
  const base = commitAll(repo, 'init');

  const files = {};
  for (let i = MAX_FINDINGS; i >= 0; i -= 1) {
    files[`src/f_${String(i).padStart(2, '0')}.js`] = `export const n = ${i};\n`;
  }
  writeFiles(repo, files);
  commitAll(repo, 'add 51 source files');

  const res = runCheck({ base, cwd: repo });
  assert.equal(res.exitCode, EXIT_CODES.OK);
  assert.equal(res.payload.status, 'WARN');
  assert.equal(res.payload.findings.length, MAX_FINDINGS);
  assert.equal(res.payload.totalFindings, MAX_FINDINGS + 1);
  assert.equal(res.payload.truncated, true);
  assert.equal(res.payload.findings[0].path, 'src/f_00.js');
  assert.equal(res.payload.findings[49].path, 'src/f_49.js');
  assert.equal(res.payload.changedSourceFiles.length, MAX_FINDINGS + 1);
});

test('CLI subprocess supports --help, --json WARN envelope, human output, and exit 4 errors', (t) => {
  const help = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);

  const missingBase = spawnSync(process.execPath, [SCRIPT_PATH, '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(missingBase.status, 4);
  assert.equal(missingBase.stderr, '');
  const missingJson = JSON.parse(missingBase.stdout);
  assert.equal(missingJson.schema, 1);
  assert.equal(missingJson.check, 'check-source-without-tests');
  assert.equal(missingJson.status, 'ERROR');
  assert.equal(missingJson.error.code, 'MISSING_BASE');

  const badFlag = spawnSync(process.execPath, [SCRIPT_PATH, '--bogus', '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(badFlag.status, 4);
  assert.equal(badFlag.stderr, '');
  assert.equal(JSON.parse(badFlag.stdout).error.code, 'INVALID_ARGS');

  const badConfig = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--base', 'HEAD', '--config', 'does-not-exist.json', '--json'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(badConfig.status, 4);
  assert.equal(badConfig.stderr, '');
  assert.equal(JSON.parse(badConfig.stdout).error.code, 'INVALID_CONFIG');

  const repo = initRepo(t);
  writeFiles(repo, { 'README.md': 'init\n' });
  const base = commitAll(repo, 'init');
  writeFiles(repo, { 'src/app.js': 'export const ok = true;\n' });
  commitAll(repo, 'add source');

  const warn = spawnSync(process.execPath, [SCRIPT_PATH, '--base', base, '--cwd', repo, '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(warn.status, 0);
  const warnJson = JSON.parse(warn.stdout);
  assert.equal(warnJson.schema, 1);
  assert.equal(warnJson.check, 'check-source-without-tests');
  assert.equal(warnJson.status, 'WARN');
  assert.equal(warnJson.totalFindings, 1);
  assert.equal(warnJson.findings[0].path, 'src/app.js');

  const human = spawnSync(process.execPath, [SCRIPT_PATH, '--base', base, '--cwd', repo], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(human.status, 0);
  assert.match(human.stdout, /^WARN: /);
  assert.match(human.stdout, /SOURCE_WITHOUT_TESTS/);
});

test('escapes workflow commands and control chars in stderrWrite and formatHumanOutput', (t) => {
  const payload = {
    status: 'WARN',
    summary: 'line1\n::error::sum',
    findings: [
      {
        code: 'SOURCE_WITHOUT_TESTS',
        path: 'src/a\n::error::path.rs',
        status: 'A',
        language: 'rust',
        message: 'msg\r\n::warning::msg',
      },
    ],
    totalFindings: 1,
    truncated: false,
  };
  const human = formatHumanOutput(payload);
  assert.equal(human.includes('\n::error::'), false, human);
  assert.equal(human.includes('\n::warning::'), false, human);
  assert.equal(human.includes('\\n::error::sum'), true, human);
  assert.equal(human.includes('src/a\\n::error::path.rs'), true, human);
  assert.equal(human.includes('msg\\r\\n::warning::msg'), true, human);

  if (process.platform === 'win32') return;

  const repo = initRepo(t);
  writeFiles(repo, { 'README.md': 'init\n' });
  const base = commitAll(repo, 'init');
  const binRustPath = 'src/bin\n::error::rs.rs';
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, binRustPath), Buffer.from([0x2f, 0x2f, 0x00, 0x0a]));
  commitAll(repo, 'add binary rust');

  let stderrBuf = '';
  const res = runCheckSourceWithoutTests({
    base,
    head: 'HEAD',
    cwd: repo,
    stderrWrite: (chunk) => {
      stderrBuf += chunk;
    },
  });
  assert.equal(res.exitCode, EXIT_CODES.OK);
  assert.equal(stderrBuf.includes('\n::error::rs'), false, stderrBuf);
  assert.equal(stderrBuf.includes('\\n::error::rs.rs'), true, stderrBuf);
});

test('treats Rust src/**/tests.rs edits as test changes (no false WARN)', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    'src/foo/mod.rs': 'pub fn val() -> u8 { 1 }\n#[cfg(test)]\nmod tests;\n',
    'src/foo/tests.rs': '#[test]\nfn ok() { assert_eq!(1, 1); }\n',
  });
  const base = commitAll(repo, 'init rust');
  writeFiles(repo, {
    'src/foo/mod.rs': 'pub fn val() -> u8 { 2 }\n#[cfg(test)]\nmod tests;\n',
    'src/foo/tests.rs': '#[test]\nfn ok() { assert_eq!(2, 2); }\n',
  });
  commitAll(repo, 'update mod and tests.rs');

  const res = runCheckSourceWithoutTests({ base, head: 'HEAD', cwd: repo, stderrWrite: () => {} });
  assert.equal(res.exitCode, EXIT_CODES.OK);
  assert.equal(res.payload.status, 'PASS');
  assert.deepEqual(res.payload.changedTestFiles, ['src/foo/tests.rs']);
});

test('Slice 2 files contain zero forbidden planner terms', () => {
  for (const filePath of [SCRIPT_PATH, TEST_PATH]) {
    const lower = fs.readFileSync(filePath, 'utf8').toLowerCase();
    for (const term of PLANNER_TERMS) {
      assert.equal(
        lower.includes(term.toLowerCase()),
        false,
        `Found forbidden term "${term}" in ${path.basename(filePath)}`,
      );
    }
  }
});

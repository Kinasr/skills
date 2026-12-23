import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLANNER_TERMS } from '../../scripts/validate-repo.mjs';
import {
  EXIT_CODES,
  GIT_DIFF_SUFFIX,
  GIT_GLOBAL_PREFIX,
  MAX_FINDINGS,
  MAX_TEXT_BLOB_BYTES,
  SCHEMA_VERSION,
  checkGitVersion,
  classifyFile,
  countAssertions,
  detectLanguage,
  findRustTestRanges,
  getFileModesAtRef,
  isVersionedCachePath,
  loadConfig,
  normalizeRepoPath,
  parseArgs,
  resolveRepoContext,
  stripCommentsAndStrings,
  truncateLogTail,
} from './test-guards-lib.mjs';
import {
  countSkipDirectives,
  extractJustificationsFromText,
  formatHumanOutput,
  runCheckTestRemoval,
  runCli,
} from './check-test-removal.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(THIS_DIR, 'check-test-removal.mjs');
const LIB_PATH = path.join(THIS_DIR, 'test-guards-lib.mjs');
const TEST_PATH = fileURLToPath(import.meta.url);

function makeTempDir(t, prefix = 'kinasr-tr-test-') {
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
  const dir = makeTempDir(t, 'kinasr-tr-repo-');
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
  const result = runCheckTestRemoval({
    ...options,
    env: options.env ?? {},
    stderrWrite: (msg) => {
      stderr += msg;
    },
  });
  return { ...result, stderr };
}

function invokeCliInMemory(argv, env = {}) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    env,
    stdout: { write: (s) => { stdout += s; } },
    stderr: { write: (s) => { stderr += s; } },
  });
  return { exitCode, stdout, stderr };
}

test('constants and git hardening flags match spec', () => {
  assert.deepEqual(EXIT_CODES, { OK: 0, FAIL: 1, ERROR: 4 });
  assert.equal(SCHEMA_VERSION, 1);
  assert.equal(MAX_FINDINGS, 50);
  assert.ok(GIT_GLOBAL_PREFIX.includes('--literal-pathspecs'));
  assert.ok(GIT_GLOBAL_PREFIX.includes('core.bigFileThreshold=512m'));
  assert.ok(GIT_DIFF_SUFFIX.includes('--no-ext-diff'));
  assert.ok(GIT_DIFF_SUFFIX.includes('--no-textconv'));
  assert.ok(GIT_DIFF_SUFFIX.includes('--src-prefix=a/'));
  assert.ok(GIT_DIFF_SUFFIX.includes('--dst-prefix=b/'));
  const ver = checkGitVersion();
  assert.ok(ver.major > 2 || (ver.major === 2 && ver.minor >= 31));
});

test('normalizeRepoPath normalizes slashes and rejects unsafe paths', () => {
  assert.equal(normalizeRepoPath('./src\\app.test.js'), 'src/app.test.js');
  assert.equal(normalizeRepoPath('app/[id]/page.test.ts'), 'app/[id]/page.test.ts');
  assert.throws(() => normalizeRepoPath(''), /non-empty/);
  assert.throws(() => normalizeRepoPath('.'), /relative/);
  assert.throws(() => normalizeRepoPath('a\0b'), /NUL/);
  assert.throws(() => normalizeRepoPath('/abs/path.js'), /Absolute/);
  assert.throws(() => normalizeRepoPath('C:\\win\\path.js'), /Absolute/);
  assert.throws(() => normalizeRepoPath('../escape.js'), /traversal/);
  assert.throws(() => normalizeRepoPath('a/../../b.js'), /traversal/);
});

test('truncateLogTail strips ANSI, caps lines and UTF-8 bytes cleanly', () => {
  const colored = '\x1b[31merror line\x1b[0m\n';
  assert.equal(truncateLogTail(colored), 'error line');

  const manyLines = Array.from({ length: 60 }, (_, i) => `line-${i + 1}`).join('\n');
  const cappedLines = truncateLogTail(manyLines);
  assert.ok(cappedLines.startsWith('[...truncated]\n'));
  const kept = cappedLines.split('\n').slice(1);
  assert.equal(kept.length, 40);
  assert.equal(kept[0], 'line-21');
  assert.equal(kept[39], 'line-60');

  const multiByte = 'é'.repeat(8000); // 16000 UTF-8 bytes
  const cappedBytes = truncateLogTail(multiByte);
  assert.ok(cappedBytes.startsWith('[...truncated]\n'));
  const tailBody = cappedBytes.slice('[...truncated]\n'.length);
  assert.ok(Buffer.byteLength(tailBody, 'utf8') <= 12288);
  assert.equal(tailBody.includes('\uFFFD'), false);
});

test('isVersionedCachePath detects plugin cache directories', () => {
  assert.equal(isVersionedCachePath('/home/u/.claude/plugins/cache/kinasr/1.2.3/gate-hook.mjs'), true);
  assert.equal(isVersionedCachePath('C:\\Users\\u\\.gemini\\config\\plugins\\foo\\script.mjs'), true);
  assert.equal(isVersionedCachePath('/opt/tools/2.0.1-rc.1/script.mjs'), true);
  assert.equal(isVersionedCachePath('/home/u/projects/skills/shared/scripts/gate-hook.mjs'), false);
});

test('parseArgs handles flags, aliases, inline values, and rejects invalid forms', () => {
  const parsed = parseArgs(['--base', 'main', '--head=HEAD~1', '-h', '--extra-path', 'a', '--extra-path=b'], {
    booleanFlags: ['help'],
    valueFlags: ['base', 'head'],
    repeatableFlags: ['extra-path'],
    aliases: { '-h': '--help' },
    allowPositionals: false,
  });
  assert.equal(parsed.flags.base, 'main');
  assert.equal(parsed.flags.head, 'HEAD~1');
  assert.equal(parsed.flags.help, true);
  assert.deepEqual(parsed.flags['extra-path'], ['a', 'b']);

  assert.throws(() => parseArgs(['--unknown'], {}), /Unknown flag/);
  assert.throws(() => parseArgs(['--base'], { valueFlags: ['base'] }), /Missing value/);
  assert.throws(() => parseArgs(['--json=true'], { booleanFlags: ['json'] }), /does not accept/);
  assert.throws(() => parseArgs(['extra'], { allowPositionals: false }), /Unexpected positional/);
});

test('loadConfig validates schema and honors extendDefaults', (t) => {
  const dir = makeTempDir(t);
  const validPath = path.join(dir, 'ok.json');
  fs.writeFileSync(validPath, JSON.stringify({
    extendDefaults: false,
    testPatterns: ['\\.specx$'],
    sourcePatterns: ['\\.srcx$'],
    ignorePatterns: ['^vendor/'],
    assertionPatterns: { custom: ['\\bverify\\s*\\('] },
    gateCmd: 'npm run check',
    testCmd: 'npm test',
    reproTimeoutMs: 5000,
  }));
  const cfg = loadConfig(validPath);
  assert.equal(cfg.extendDefaults, false);
  assert.equal(classifyFile('vendor/a.specx', cfg), 'ignore');
  assert.equal(classifyFile('app/a.specx', cfg), 'test');
  assert.equal(classifyFile('app/a.test.js', cfg), 'other');
  assert.equal(classifyFile('app/a.srcx', cfg), 'source');
  assert.equal(countAssertions('verify(1); verify(2);', 'other', cfg), 2);

  const badCases = [
    ['[]', /plain JSON object/],
    ['{"nope": true}', /Unknown config key/],
    ['{"extendDefaults": "yes"}', /boolean/],
    ['{"testPatterns": ["("]}', /not a valid regex/],
    ['{"assertionPatterns": {"ruby": ["a"]}}', /Unknown assertionPatterns key/],
    ['{"gateCmd": "   "}', /non-empty string/],
    ['{"reproTimeoutMs": 0}', /positive integer/],
    ['{not json', /not valid JSON/],
  ];
  for (let i = 0; i < badCases.length; i += 1) {
    const [content, expected] = badCases[i];
    const p = path.join(dir, `bad-${i}.json`);
    fs.writeFileSync(p, content);
    assert.throws(() => loadConfig(p), expected);
  }
});

test('classifyFile enforces strict ignorePatterns > testPatterns > sourcePatterns > other precedence', (t) => {
  const dir = makeTempDir(t);
  const cfgPath = path.join(dir, 'precedence.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    testPatterns: ['^docs/fake\\.test\\.js$', '\\.yml$'],
  }));
  const cfg = loadConfig(cfgPath);
  assert.equal(classifyFile('docs/fake.test.js', cfg), 'ignore');
  assert.equal(classifyFile('tests/cases.yml', cfg), 'ignore');
  assert.equal(classifyFile('tests/conftest.py', cfg), 'ignore');
  assert.equal(classifyFile('src/__init__.py', cfg), 'ignore');
  assert.equal(classifyFile('src/app.test.js', cfg), 'test');
  assert.equal(classifyFile('src/app.ts', cfg), 'source');
  assert.equal(classifyFile('bin/tool', cfg), 'other');
});

test('stripCommentsAndStrings and countAssertions handle JS/TS, Python, Go, and Rust idioms', () => {
  const jsCode = [
    'import assert from "node:assert/strict";',
    'const url = "https://example.com"; expect(1);',
    '/* expect(99); assert.strict.equal(1, 2); */',
    '// should.equal(1, 2);',
    'assert.strict.equal(url, "https://example.com");',
    'const msg = `hi ${fn({ a: `inner ${expect(2)}` })} \\${expect(3)}`;',
    'assert(true);',
  ].join('\n');
  assert.equal(detectLanguage('a.test.ts'), 'js');
  assert.equal(countAssertions(jsCode, 'js'), 4);

  const pyCode = [
    'import pytest',
    'from foo import bar',
    '"""',
    'assert False',
    '"""',
    "'''assert False'''",
    '# assert False',
    'def test_it():',
    '    assert 1 == 1',
    '    self.assertEqual(1, 1)',
    '    with pytest.raises(ValueError):',
    '        pass',
  ].join('\n');
  assert.equal(detectLanguage('test_a.py'), 'python');
  assert.equal(countAssertions(pyCode, 'python'), 3);

  const goCode = [
    'import "testing"',
    'func TestA(t *testing.T) {',
    '  raw := `t.Errorf("nope"); require.NoError(t, err)`',
    '  // t.Fatal("nope")',
    '  /* assert.Equal(t, 1, 2) */',
    '  t.Errorf("real: %s", raw)',
    '  require.NoError(t, nil)',
    '}',
  ].join('\n');
  assert.equal(detectLanguage('a_test.go'), 'go');
  assert.equal(countAssertions(goCode, 'go'), 2);

  const rustCode = [
    'use std::fmt;',
    "pub fn borrow<'a>(s: &'a str, _: &'static str) -> &'a str { s }",
    'const RAW: &str = r#"assert_eq!(1, 2); /* { }"#;',
    'const BRAW: &[u8] = br#"assert!(false);"#;',
    'const CRAW: &std::ffi::CStr = cr#"assert_ne!(1, 1);"#;',
    '/* outer /* inner assert!(false); */ still commented assert_eq!(1, 1); */',
    "const CH1: char = '}';",
    "const CH2: char = '\"';",
    "const CH3: char = '\\'';",
    "const CH4: char = '\\x41';",
    "const CH5: char = '\\u{1F600}';",
    "const BYTE: u8 = b'x';",
    '#[cfg(test)]',
    'mod tests;',
    'fn prod() {',
    '    assert!(true);',
    '    debug_assert_eq!(1, 1);',
    '}',
    '#[cfg(test)]',
    'mod inline_tests {',
    '    #[test]',
    '    #[should_panic]',
    '    fn works() {',
    "        assert_eq!('}', '}');",
    '    }',
    '}',
  ].join('\n');
  const strippedRust = stripCommentsAndStrings(rustCode, 'rust');
  assert.equal(strippedRust.split('\n').length, rustCode.split('\n').length);
  const ranges = findRustTestRanges(rustCode);
  assert.equal(ranges.length, 1);
  assert.deepEqual(ranges[0], [19, 26]);
  assert.equal(countAssertions(rustCode, 'rust', null, { restrictToRustTestRanges: true }), 3);
  assert.equal(countAssertions(rustCode, 'rust'), 5);
});

test('resolveRepoContext rejects bare repos and non-repos; getFileModesAtRef short-circuits empty', (t) => {
  const plainDir = makeTempDir(t);
  assert.throws(() => resolveRepoContext(plainDir), (err) => err.code === 'NOT_A_GIT_REPO');

  const bareDir = makeTempDir(t, 'kinasr-bare-');
  git(bareDir, ['init', '--bare']);
  assert.throws(() => resolveRepoContext(bareDir), (err) => err.code === 'BARE_REPO_UNSUPPORTED');

  const repo = initRepo(t);
  writeFiles(repo, { 'a.txt': 'hello\n' });
  const sha = commitAll(repo, 'init');
  const ctx = resolveRepoContext(repo);
  assert.ok(ctx.repoRoot);
  assert.equal(ctx.configuredHooksPath, null);
  assert.equal(getFileModesAtRef(ctx.repoRoot, sha, []).size, 0);
});

test('extractJustificationsFromText strips fences, HTML comments, indented lines, and placeholders', () => {
  const text = [
    '<!--',
    'Test-Removal: hidden multiline',
    '```',
    '-->',
    '<!-- inline -->',
    '    Test-Removal: four spaces',
    '\tTest-Removal: tab indented',
    '```md',
    '<!--',
    '```',
    '~~~~',
    'Test-Removal: inside tilde',
    '~~~~',
    '````md',
    '```',
    'Test-Removal: inside four backticks',
    '```',
    '````',
    'Test-Removal: -',
    'Test-Removal: n/a',
    'Test-Removal: N/A',
    'Test-Removal: none',
    'Test-Removal: tbd',
    'Test-Removal: TODO',
    'Test-Removal: <reason>',
    'Test-Removal:    ',
    `Test-Removal: ${'a'.repeat(250)}`,
  ].join('\n');

  const found = extractJustificationsFromText(text, 'pr-body');
  assert.equal(found.length, 1);
  assert.equal(found[0].source, 'pr-body');
  assert.equal(found[0].reason.length, 200);

  const realAfterFence = [
    '```',
    '<!--',
    '```',
    'Test-Removal: Replaced by integration test covering none of the legacy flags',
    '-->',
  ].join('\n');
  const found2 = extractJustificationsFromText(realAfterFence, 'pr-body');
  assert.equal(found2.length, 1);
  assert.equal(found2[0].reason, 'Replaced by integration test covering none of the legacy flags');
});

test('check-test-removal catches JS/TS removals, block comments, renames, cross-category renames, and literal [id] paths', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    'tests/a.test.js': [
      'import assert from "node:assert/strict";',
      'const u = "https://example.com";',
      'assert.strict.equal(u, "https://example.com");',
      'assert.equal(1, 1);',
    ].join('\n'),
    'tests/b.test.js': 'import assert from "node:assert/strict";\nassert.equal(1, 1);\nassert.equal(2, 2);\n',
    'tests/c.test.js': 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n',
    'src/[id]/page.test.js': 'import assert from "node:assert/strict";\nassert.equal(1, 1);\nassert.equal(2, 2);\n',
  });
  const base = commitAll(repo, 'base');

  // Remove/comment assertions, delete c.test.js, add unrelated new test file, rename b.test.js -> fixtures/b.js, modify [id] test
  writeFiles(repo, {
    'tests/a.test.js': [
      'import assert from "node:assert/strict";',
      'const u = "https://example.com";',
      '/* assert.strict.equal(u, "https://example.com"); */',
      'assert.equal(1, 1);',
    ].join('\n'),
    'src/[id]/page.test.js': 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n',
    'tests/unrelated.test.js': 'import assert from "node:assert/strict";\nassert.equal(1, 1);\nassert.equal(2, 2);\nassert.equal(3, 3);\n',
  });
  fs.rmSync(path.join(repo, 'tests/c.test.js'));
  fs.mkdirSync(path.join(repo, 'fixtures'), { recursive: true });
  fs.renameSync(path.join(repo, 'tests/b.test.js'), path.join(repo, 'fixtures/b.js'));
  commitAll(repo, 'remove tests');

  const res = runCheck({ base, cwd: repo });
  assert.equal(res.exitCode, EXIT_CODES.FAIL);
  assert.equal(res.payload.status, 'FAIL');
  assert.equal(res.payload.justified, false);
  assert.equal(res.payload.unscopedWaiver, false);

  const byPath = new Map(res.payload.findings.map((f) => [f.path, f]));
  assert.equal(byPath.get('fixtures/b.js')?.code, 'DELETED_TEST_FILE');
  assert.equal(byPath.get('fixtures/b.js')?.oldPath, 'tests/b.test.js');
  assert.equal(byPath.get('fixtures/b.js')?.baseAssertions, 2);
  assert.equal(byPath.get('tests/c.test.js')?.code, 'DELETED_TEST_FILE');
  assert.equal(byPath.get('tests/a.test.js')?.code, 'NET_ASSERTIONS_REMOVED');
  assert.equal(byPath.get('tests/a.test.js')?.netDelta, -1);
  assert.equal(byPath.get('src/[id]/page.test.js')?.code, 'NET_ASSERTIONS_REMOVED');
  assert.equal(byPath.get('src/[id]/page.test.js')?.netDelta, -1);

  // Justify via PR body file -> PASS, findings retained, unscopedWaiver true
  const prFile = path.join(makeTempDir(t), 'pr.md');
  fs.writeFileSync(prFile, 'Test-Removal: Consolidated legacy suites\n');
  const justified = runCheck({ base, cwd: repo, prBodyFile: prFile });
  assert.equal(justified.exitCode, EXIT_CODES.OK);
  assert.equal(justified.payload.status, 'PASS');
  assert.equal(justified.payload.justified, true);
  assert.equal(justified.payload.unscopedWaiver, true);
  assert.equal(justified.payload.findings.length, 4);
  assert.deepEqual(justified.payload.justifications, [
    { source: 'pr-body', reason: 'Consolidated legacy suites' },
  ]);
});

test('check-test-removal handles R90..R100 test-to-test renames', (t) => {
  const repo = initRepo(t);
  const filler = Array.from({ length: 30 }, (_, i) => `const line${i} = ${i};`).join('\n');
  writeFiles(repo, {
    'tests/old.test.js': `${filler}\nassert.equal(1, 1);\nassert.equal(2, 2);\n`,
  });
  const base = commitAll(repo, 'base');

  fs.renameSync(path.join(repo, 'tests/old.test.js'), path.join(repo, 'tests/new.test.js'));
  commitAll(repo, 'pure rename');
  const pureRename = runCheck({ base, cwd: repo });
  assert.equal(pureRename.exitCode, EXIT_CODES.OK);
  assert.equal(pureRename.payload.findings.length, 0);

  writeFiles(repo, {
    'tests/new.test.js': `${filler}\nassert.equal(1, 1);\n`,
  });
  commitAll(repo, 'drop one assertion after rename');
  const dropRename = runCheck({ base, cwd: repo });
  assert.equal(dropRename.exitCode, EXIT_CODES.FAIL);
  assert.equal(dropRename.payload.findings.length, 1);
  assert.equal(dropRename.payload.findings[0].code, 'NET_ASSERTIONS_REMOVED');
  assert.equal(dropRename.payload.findings[0].oldPath, 'tests/old.test.js');
  assert.equal(dropRename.payload.findings[0].path, 'tests/new.test.js');
});

test('check-test-removal supports Python, Go, and inline Rust #[cfg(test)] accurately', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    'tests/conftest.py': 'assert True\n',
    'tests/test_app.py': 'def test_x():\n    assert 1 == 1\n    assert 2 == 2\n',
    'pkg/app_test.go': 'package pkg\nimport "testing"\nfunc TestX(t *testing.T) {\n  t.Errorf("a")\n  require.NoError(t, nil)\n}\n',
    'src/lib.rs': [
      'pub fn run() {',
      '    assert!(true);',
      '    assert!(true);',
      '}',
      '#[cfg(test)]',
      'mod tests;',
      'fn after_mod() {',
      '    assert!(true);',
      '}',
      '#[cfg(test)]',
      'mod inline {',
      '    #[test]',
      '    fn t1() {',
      '        assert_eq!(1, 1);',
      '    }',
      '}',
    ].join('\n'),
  });
  const base = commitAll(repo, 'base');

  // Delete conftest.py and drop production assert! outside #[cfg(test)] -> PASS
  fs.rmSync(path.join(repo, 'tests/conftest.py'));
  writeFiles(repo, {
    'src/lib.rs': [
      'pub fn run() {',
      '}',
      '#[cfg(test)]',
      'mod tests;',
      'fn after_mod() {',
      '}',
      '#[cfg(test)]',
      'mod inline {',
      '    #[test]',
      '    fn t1() {',
      '        assert_eq!(1, 1);',
      '    }',
      '}',
    ].join('\n'),
  });
  const prodOnly = commitAll(repo, 'drop prod assert and conftest');
  assert.equal(runCheck({ base, head: prodOnly, cwd: repo }).exitCode, EXIT_CODES.OK);

  // Now drop Python, Go, and inline Rust test assertions -> FAIL all three
  writeFiles(repo, {
    'tests/test_app.py': 'def test_x():\n    """assert 1 == 1"""\n    assert 2 == 2\n',
    'pkg/app_test.go': 'package pkg\nimport "testing"\nfunc TestX(t *testing.T) {\n  _ = `t.Errorf("a")`\n  require.NoError(t, nil)\n}\n',
    'src/lib.rs': [
      'pub fn run() {}',
      '#[cfg(test)]',
      'mod tests;',
      'fn after_mod() {}',
      '#[cfg(test)]',
      'mod inline {',
      '    #[test]',
      '    fn t1() {}',
      '}',
    ].join('\n'),
  });
  commitAll(repo, 'drop multi-lang assertions');
  const res = runCheck({ base, cwd: repo });
  assert.equal(res.exitCode, EXIT_CODES.FAIL);
  assert.deepEqual(res.payload.findings.map((f) => f.language).sort(), ['go', 'python', 'rust']);

  // Deleting a Rust file containing inline #[cfg(test)] triggers DELETED_TEST_FILE
  fs.rmSync(path.join(repo, 'src/lib.rs'));
  commitAll(repo, 'delete rust file');
  const delRes = runCheck({ base, cwd: repo });
  const rustFinding = delRes.payload.findings.find((f) => f.path === 'src/lib.rs');
  assert.equal(rustFinding?.code, 'DELETED_TEST_FILE');
  assert.equal(rustFinding?.baseAssertions, 2);
});

test('check-test-removal supports PR_BODY env, --pr-body-file precedence, commit trailer, and rejects --pr-body flag', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, { 'tests/x.test.js': 'assert.equal(1, 1);\n' });
  const base = commitAll(repo, 'base');
  fs.rmSync(path.join(repo, 'tests/x.test.js'));
  const head = commitAll(repo, 'remove test');

  const envOk = runCheck({ base, head, cwd: repo, env: { PR_BODY: 'Test-Removal: Obsolete' } });
  assert.equal(envOk.exitCode, EXIT_CODES.OK);
  assert.equal(envOk.payload.justified, true);
  assert.equal(envOk.payload.unscopedWaiver, false);

  const emptyFile = path.join(makeTempDir(t), 'empty.md');
  fs.writeFileSync(emptyFile, '');
  const fileOverridesEnv = runCheck({
    base,
    head,
    cwd: repo,
    prBodyFile: emptyFile,
    env: { PR_BODY: 'Test-Removal: Should not be used' },
  });
  assert.equal(fileOverridesEnv.exitCode, EXIT_CODES.FAIL);

  // Commit trailer
  git(repo, ['commit', '--amend', '-m', 'remove test\n\nTest-Removal: Replaced in e2e suite']);
  const trailerRes = runCheck({ base, cwd: repo });
  assert.equal(trailerRes.exitCode, EXIT_CODES.OK);
  assert.equal(trailerRes.payload.justified, true);
  assert.match(trailerRes.payload.justifications[0].source, /^commit:[0-9a-f]{7}$/);

  // Reject inline --pr-body flag with exit 4
  const badFlag = invokeCliInMemory(['--base', base, '--pr-body', 'Test-Removal: no', '--json']);
  assert.equal(badFlag.exitCode, EXIT_CODES.ERROR);
  const parsed = JSON.parse(badFlag.stdout);
  assert.equal(parsed.status, 'ERROR');
  assert.equal(parsed.error.code, 'INVALID_ARGS');
  assert.equal(badFlag.stderr, '');
});

test('check-test-removal respects --config overrides and custom assertion patterns', (t) => {
  const repo = initRepo(t);
  const cfgPath = path.join(makeTempDir(t), 'cfg.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    extendDefaults: false,
    testPatterns: ['\\.check$'],
    assertionPatterns: { custom: ['\\bverify\\s*\\('] },
  }));
  writeFiles(repo, {
    'tests/a.check': 'verify(1)\nverify(2)\n',
    'tests/default.test.js': 'assert.equal(1, 1);\n',
  });
  const base = commitAll(repo, 'base');

  writeFiles(repo, { 'tests/a.check': 'verify(1)\n' });
  fs.rmSync(path.join(repo, 'tests/default.test.js'));
  commitAll(repo, 'drop custom verify and default js test');

  const res = runCheck({ base, cwd: repo, configPath: cfgPath });
  assert.equal(res.exitCode, EXIT_CODES.FAIL);
  assert.equal(res.payload.findings.length, 1);
  assert.equal(res.payload.findings[0].path, 'tests/a.check');
  assert.equal(res.payload.findings[0].netDelta, -1);
});

test('check-test-removal uses merge-base by default, --exact-base when requested, and exits 4 on NO_MERGE_BASE', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, { 'tests/init.test.js': 'assert.equal(1, 1);\n' });
  commitAll(repo, 'root');
  git(repo, ['checkout', '-b', 'feature']);
  writeFiles(repo, { 'tests/feat.test.js': 'assert.equal(2, 2);\n' });
  const featSha = commitAll(repo, 'feature commit');

  git(repo, ['checkout', 'main']);
  writeFiles(repo, { 'tests/upstream.test.js': 'assert.equal(3, 3);\n' });
  const mainSha = commitAll(repo, 'upstream advance');

  const mbRes = runCheck({ base: mainSha, head: featSha, cwd: repo });
  assert.equal(mbRes.exitCode, EXIT_CODES.OK);
  assert.equal(mbRes.payload.findings.length, 0);

  const exactRes = runCheck({ base: mainSha, head: featSha, exactBase: true, cwd: repo });
  assert.equal(exactRes.exitCode, EXIT_CODES.FAIL);
  assert.equal(exactRes.payload.findings[0].path, 'tests/upstream.test.js');

  // Unrelated orphan branch
  git(repo, ['checkout', '--orphan', 'orphan']);
  git(repo, ['rm', '-rf', '.']);
  writeFiles(repo, { 'tests/orphan.test.js': 'assert.equal(4, 4);\n' });
  const orphanSha = commitAll(repo, 'orphan');

  const cliErr = invokeCliInMemory(['--base', mainSha, '--head', orphanSha, '--cwd', repo, '--json']);
  assert.equal(cliErr.exitCode, EXIT_CODES.ERROR);
  assert.equal(cliErr.stderr, '');
  const envErr = JSON.parse(cliErr.stdout);
  assert.equal(envErr.schema, 1);
  assert.equal(envErr.status, 'ERROR');
  assert.equal(envErr.error.code, 'NO_MERGE_BASE');
  assert.match(envErr.error.message, /--exact-base/);
  assert.deepEqual(envErr.findings, []);
  assert.equal(envErr.totalFindings, 0);
  assert.equal(envErr.truncated, false);
});

test('check-test-removal skips symlink, binary, and oversized blob scans safely', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    'tests/bin.test.js': Buffer.from([0x61, 0x73, 0x73, 0x00, 0x01]),
    'tests/big.test.js': `assert.equal(1, 1);\n${'x'.repeat(MAX_TEXT_BLOB_BYTES + 64)}`,
  });
  let symlinkCreated = false;
  try {
    fs.symlinkSync('bin.test.js', path.join(repo, 'tests/link.test.js'));
    symlinkCreated = true;
  } catch {
    // Windows without symlink privilege
  }
  const base = commitAll(repo, 'base');

  fs.rmSync(path.join(repo, 'tests/bin.test.js'));
  fs.rmSync(path.join(repo, 'tests/big.test.js'));
  if (symlinkCreated) fs.rmSync(path.join(repo, 'tests/link.test.js'));
  commitAll(repo, 'delete special test files');

  const res = runCheck({ base, cwd: repo });
  assert.equal(res.exitCode, EXIT_CODES.FAIL);
  const paths = res.payload.findings.map((f) => f.path).sort();
  assert.deepEqual(paths, ['tests/big.test.js', 'tests/bin.test.js']);
  assert.match(res.stderr, /contains NUL bytes/);
  assert.match(res.stderr, /exceeds/);
  if (symlinkCreated) {
    assert.match(res.stderr, /git mode 120000/);
  }
});

test('check-test-removal flags status T replacing regular test files or inline Rust tests with symlinks', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, {
    'tests/sym.test.js': 'assert.equal(1, 1);\nassert.equal(2, 2);\n',
    'src/lib.rs': '#[cfg(test)]\nmod tests {\n    #[test]\n    fn ok() { assert_eq!(1, 1); }\n}\n',
  });
  const base = commitAll(repo, 'base regular test files');

  const blobRes = spawnSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: repo,
    input: '/dev/null',
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(blobRes.status, 0);
  const targetBlob = blobRes.stdout.trim();
  git(repo, ['update-index', '--cacheinfo', `120000,${targetBlob},tests/sym.test.js`]);
  git(repo, ['update-index', '--cacheinfo', `120000,${targetBlob},src/lib.rs`]);
  const head = git(repo, ['commit-tree', git(repo, ['write-tree']), '-p', base, '-m', 'replace with symlinks']);

  const failRes = runCheck({ base, head, cwd: repo });
  assert.equal(failRes.exitCode, EXIT_CODES.FAIL);
  assert.equal(failRes.payload.status, 'FAIL');
  const byPath = new Map(failRes.payload.findings.map((f) => [f.path, f]));
  assert.equal(byPath.get('tests/sym.test.js')?.code, 'DELETED_TEST_FILE');
  assert.equal(byPath.get('tests/sym.test.js')?.baseAssertions, 2);
  assert.equal(byPath.get('tests/sym.test.js')?.headAssertions, 0);
  assert.equal(byPath.get('tests/sym.test.js')?.netDelta, -2);
  assert.equal(byPath.get('src/lib.rs')?.code, 'DELETED_TEST_FILE');
  assert.equal(byPath.get('src/lib.rs')?.baseAssertions, 2);
  assert.equal(byPath.get('src/lib.rs')?.headAssertions, 0);
  assert.equal(byPath.get('src/lib.rs')?.netDelta, -2);

  const okRes = runCheck({
    base,
    head,
    cwd: repo,
    env: { PR_BODY: 'Test-Removal: Replaced legacy fixture tests with symlink stubs' },
  });
  assert.equal(okRes.exitCode, EXIT_CODES.OK);
  assert.equal(okRes.payload.status, 'PASS');
  assert.equal(okRes.payload.justified, true);
});

test('check-test-removal flags M and R replacing scannable tests or inline Rust tests with binary or oversized blobs', (t) => {
  const repo = initRepo(t);
  const pad = `const pad = "${'a'.repeat(MAX_TEXT_BLOB_BYTES - 1024)}";\n`;
  const bigBase = `${pad}assert.equal(1, 1);\nassert.equal(2, 2);\n`;
  const rustBase = [
    'pub fn prod() {}',
    '#[cfg(test)]',
    'mod tests {',
    '    #[test]',
    '    fn ok() { assert_eq!(1, 1); }',
    '}',
    '',
  ].join('\n');
  const rustBigBase = `const PAD: &str = "${'a'.repeat(MAX_TEXT_BLOB_BYTES - 1024)}";\n${rustBase}`;
  const rustPlain = 'pub fn plain() { assert!(true); }\n';
  const jsBase = 'import assert from "node:assert/strict";\nassert.equal(1, 1);\nassert.equal(2, 2);\n';
  const preExistingBin = Buffer.from([0x61, 0x73, 0x73, 0x00, 0x01]);
  const preExistingBig = `${'x'.repeat(MAX_TEXT_BLOB_BYTES + 32)}\n`;

  writeFiles(repo, {
    'tests/m-bin.test.js': jsBase,
    'tests/m-big.test.js': jsBase,
    'tests/r-bin.test.js': jsBase,
    'tests/r-big.test.js': bigBase,
    'src/m_bin.rs': rustBase,
    'src/m_big.rs': rustBase,
    'src/r_bin.rs': rustBase,
    'src/r_big.rs': rustBigBase,
    'src/plain.rs': rustPlain,
    'tests/already-bin.test.js': preExistingBin,
    'tests/already-big.test.js': preExistingBig,
  });
  const base = commitAll(repo, 'base scannable and preexisting unscannable files');

  const oversizedTail = `${'b'.repeat(2048)}\n`;
  writeFiles(repo, {
    'tests/m-bin.test.js': Buffer.concat([Buffer.from(jsBase), Buffer.from([0x00, 0x02])]),
    'tests/m-big.test.js': `${jsBase}${'z'.repeat(MAX_TEXT_BLOB_BYTES + 64)}`,
    'src/m_bin.rs': Buffer.concat([Buffer.from(rustBase), Buffer.from([0x00, 0x03])]),
    'src/m_big.rs': `${rustBase}${'z'.repeat(MAX_TEXT_BLOB_BYTES + 64)}`,
    'src/plain.rs': Buffer.concat([Buffer.from(rustPlain), Buffer.from([0x00, 0x04])]),
    'tests/already-bin.test.js': Buffer.from([0x61, 0x73, 0x73, 0x00, 0x09]),
    'tests/already-big.test.js': `${'y'.repeat(MAX_TEXT_BLOB_BYTES + 64)}\n`,
  });
  fs.rmSync(path.join(repo, 'tests/r-bin.test.js'));
  writeFiles(repo, {
    'tests/r-bin-new.test.js': Buffer.concat([Buffer.from(jsBase), Buffer.from([0x00, 0x05])]),
  });
  fs.rmSync(path.join(repo, 'tests/r-big.test.js'));
  writeFiles(repo, {
    'tests/r-big-new.test.js': `${bigBase}${oversizedTail}`,
  });
  fs.rmSync(path.join(repo, 'src/r_bin.rs'));
  writeFiles(repo, {
    'src/r_bin_new.rs': Buffer.concat([Buffer.from(rustBase), Buffer.from([0x00, 0x06])]),
  });
  fs.rmSync(path.join(repo, 'src/r_big.rs'));
  writeFiles(repo, {
    'src/r_big_new.rs': `${rustBigBase}${oversizedTail}`,
  });
  const head = commitAll(repo, 'replace scannable tests with binary and oversized blobs');

  const diffStatus = git(repo, ['diff', '--name-status', '-M90%', base, head]);
  assert.match(diffStatus, /^R\d+\ttests\/r-bin\.test\.js\ttests\/r-bin-new\.test\.js$/m);
  assert.match(diffStatus, /^R\d+\ttests\/r-big\.test\.js\ttests\/r-big-new\.test\.js$/m);
  assert.match(diffStatus, /^R\d+\tsrc\/r_bin\.rs\tsrc\/r_bin_new\.rs$/m);
  assert.match(diffStatus, /^R\d+\tsrc\/r_big\.rs\tsrc\/r_big_new\.rs$/m);

  const failRes = runCheck({ base, head, cwd: repo });
  assert.equal(failRes.exitCode, EXIT_CODES.FAIL);
  assert.equal(failRes.payload.status, 'FAIL');
  const byPath = new Map(failRes.payload.findings.map((f) => [f.path, f]));
  assert.equal(byPath.size, 8);

  for (const [p, oldP, expectedAssertions, expectedReason] of [
    ['tests/m-bin.test.js', null, 2, /binary/i],
    ['tests/m-big.test.js', null, 2, /oversized|size/i],
    ['tests/r-bin-new.test.js', 'tests/r-bin.test.js', 2, /binary/i],
    ['tests/r-big-new.test.js', 'tests/r-big.test.js', 2, /oversized|size/i],
    ['src/m_bin.rs', null, 2, /binary/i],
    ['src/m_big.rs', null, 2, /oversized|size/i],
    ['src/r_bin_new.rs', 'src/r_bin.rs', 2, /binary/i],
    ['src/r_big_new.rs', 'src/r_big.rs', 2, /oversized|size/i],
  ]) {
    const finding = byPath.get(p);
    assert.ok(finding, `Missing finding for ${p}`);
    assert.equal(finding.code, 'DELETED_TEST_FILE');
    assert.equal(finding.oldPath, oldP);
    assert.equal(finding.baseAssertions, expectedAssertions);
    assert.equal(finding.headAssertions, 0);
    assert.equal(finding.netDelta, -expectedAssertions);
    assert.match(finding.message, expectedReason);
  }
  assert.equal(byPath.has('src/plain.rs'), false);
  assert.equal(byPath.has('tests/already-bin.test.js'), false);
  assert.equal(byPath.has('tests/already-big.test.js'), false);
  assert.match(failRes.stderr, /already-bin\.test\.js.*contains NUL bytes/);
  assert.match(failRes.stderr, /already-big\.test\.js.*exceeds/);

  const okRes = runCheck({
    base,
    head,
    cwd: repo,
    env: { PR_BODY: 'Test-Removal: Replaced legacy fixture tests with binary snapshots' },
  });
  assert.equal(okRes.exitCode, EXIT_CODES.OK);
  assert.equal(okRes.payload.status, 'PASS');
  assert.equal(okRes.payload.justified, true);
});

test('check-test-removal flags moving regular test files or inline Rust tests to symlinks', (t) => {
  const repo = initRepo(t);
  const jsContent = 'assert.equal(1, 1);\nassert.equal(2, 2);\n';
  const rustContent = '#[cfg(test)]\nmod tests {\n    #[test]\n    fn ok() { assert_eq!(1, 1); }\n}\n';
  writeFiles(repo, {
    'tests/old-sym.test.js': jsContent,
    'src/old_sym.rs': rustContent,
  });
  const base = commitAll(repo, 'base regular test files for rename to symlink');

  const jsBlob = git(repo, ['rev-parse', `${base}:tests/old-sym.test.js`]);
  const rustBlob = git(repo, ['rev-parse', `${base}:src/old_sym.rs`]);
  git(repo, ['update-index', '--force-remove', 'tests/old-sym.test.js', 'src/old_sym.rs']);
  git(repo, ['update-index', '--add', '--cacheinfo', `120000,${jsBlob},tests/new-sym.test.js`]);
  git(repo, ['update-index', '--add', '--cacheinfo', `120000,${rustBlob},src/new_sym.rs`]);
  const head = git(repo, ['commit-tree', git(repo, ['write-tree']), '-p', base, '-m', 'rename to symlinks']);

  // Git diffcore-rename reports cross-type moves (100644 -> 120000) as D+A rather than R;
  // check-test-removal handles both D+A and symmetric R with regular->special modes.
  const diffStatus = git(repo, ['diff', '--name-status', '-M90%', base, head]);
  assert.match(diffStatus, /^D\ttests\/old-sym\.test\.js$/m);
  assert.match(diffStatus, /^D\tsrc\/old_sym\.rs$/m);

  const failRes = runCheck({ base, head, cwd: repo });
  assert.equal(failRes.exitCode, EXIT_CODES.FAIL);
  assert.equal(failRes.payload.status, 'FAIL');
  const byPath = new Map(failRes.payload.findings.map((f) => [f.path, f]));
  assert.equal(byPath.get('tests/old-sym.test.js')?.code, 'DELETED_TEST_FILE');
  assert.equal(byPath.get('tests/old-sym.test.js')?.baseAssertions, 2);
  assert.equal(byPath.get('tests/old-sym.test.js')?.headAssertions, 0);
  assert.equal(byPath.get('tests/old-sym.test.js')?.netDelta, -2);
  assert.equal(byPath.get('src/old_sym.rs')?.code, 'DELETED_TEST_FILE');
  assert.equal(byPath.get('src/old_sym.rs')?.baseAssertions, 2);
  assert.equal(byPath.get('src/old_sym.rs')?.headAssertions, 0);
  assert.equal(byPath.get('src/old_sym.rs')?.netDelta, -2);

  const okRes = runCheck({
    base,
    head,
    cwd: repo,
    env: { PR_BODY: 'Test-Removal: Moved test files to external symlink target' },
  });
  assert.equal(okRes.exitCode, EXIT_CODES.OK);
  assert.equal(okRes.payload.status, 'PASS');
  assert.equal(okRes.payload.justified, true);
});

test('formatHumanOutput escapes workflow commands and control characters into single-line safe output', (t) => {
  const rendered = formatHumanOutput({
    summary: 'Summary\n::error::sum\r\t\x1b[31m\x00\x7f',
    findings: [
      {
        code: 'DELETED_TEST_FILE',
        oldPath: 'tests/old\n::error::old.test.js',
        path: 'tests/new\n::error::injected\r\x1b[31m.test.js',
        message: 'Removed\n::set-output name=x::1\x7f',
      },
    ],
    truncated: false,
    totalFindings: 1,
    justified: true,
    unscopedWaiver: false,
    justifications: [
      {
        source: 'pr-body\n::warning::src',
        reason: 'Valid reason\n::error::reason\t\x00',
      },
    ],
  });

  const lines = rendered.split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines.some((line) => line.startsWith('::')), false);
  assert.match(rendered, /\\n::error::sum\\r\\t\\x1b\[31m\\x00\\x7f/);
  assert.match(rendered, /tests\/old\\n::error::old\.test\.js -> tests\/new\\n::error::injected\\r\\x1b\[31m\.test\.js/);
  assert.match(rendered, /Removed\\n::set-output name=x::1\\x7f/);
  assert.match(rendered, /Justification \(pr-body\\n::warning::src\): Valid reason\\n::error::reason\\t\\x00/);

  if (process.platform !== 'win32') {
    const repo = initRepo(t);
    const evilName = 'tests/a\n::error::injected.test.js';
    writeFiles(repo, { [evilName]: 'assert.equal(1, 1);\n' });
    const base = commitAll(repo, 'base evil filename');
    fs.rmSync(path.join(repo, evilName));
    const head = commitAll(repo, 'delete evil filename');
    const cliRes = invokeCliInMemory(['--base', base, '--head', head, '--cwd', repo]);
    assert.equal(cliRes.exitCode, EXIT_CODES.FAIL);
    assert.equal(cliRes.stdout.split('\n').some((line) => line.startsWith('::')), false);
    assert.match(cliRes.stdout, /tests\/a\\n::error::injected\.test\.js/);
  }
});

test('check-test-removal caps findings at MAX_FINDINGS (50) and reports truncation', (t) => {
  const repo = initRepo(t);
  const files = {};
  for (let i = 0; i < MAX_FINDINGS + 1; i += 1) {
    files[`tests/t_${String(i).padStart(2, '0')}.test.js`] = 'assert.equal(1, 1);\n';
  }
  writeFiles(repo, files);
  const base = commitAll(repo, 'add 51 tests');

  fs.rmSync(path.join(repo, 'tests'), { recursive: true, force: true });
  commitAll(repo, 'delete all 51 tests');

  const res = runCheck({ base, cwd: repo });
  assert.equal(res.exitCode, EXIT_CODES.FAIL);
  assert.equal(res.payload.findings.length, MAX_FINDINGS);
  assert.equal(res.payload.totalFindings, MAX_FINDINGS + 1);
  assert.equal(res.payload.truncated, true);
  assert.equal(res.payload.findings[0].path, 'tests/t_00.test.js');
});

test('CLI subprocess supports --help, --json output, and missing --base error envelope', (t) => {
  const help = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);

  const missingBase = spawnSync(process.execPath, [SCRIPT_PATH, '--json'], { encoding: 'utf8', windowsHide: true });
  assert.equal(missingBase.status, 4);
  assert.equal(missingBase.stderr, '');
  const parsed = JSON.parse(missingBase.stdout);
  assert.equal(parsed.status, 'ERROR');
  assert.equal(parsed.error.code, 'MISSING_BASE');

  const repo = initRepo(t);
  writeFiles(repo, { 'tests/ok.test.js': 'assert.equal(1, 1);\n' });
  const base = commitAll(repo, 'init');
  const pass = spawnSync(process.execPath, [SCRIPT_PATH, '--base', base, '--cwd', repo, '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(pass.status, 0);
  const passJson = JSON.parse(pass.stdout);
  assert.equal(passJson.schema, 1);
  assert.equal(passJson.check, 'check-test-removal');
  assert.equal(passJson.status, 'PASS');
});

test('stderrWrite escapes workflow commands on binary/symlink paths and netDelta avoids -0', (t) => {
  const repo = initRepo(t);
  writeFiles(repo, { 'README.md': 'init\n' });
  commitAll(repo, 'init');

  // Empty test file deleted -> baseAssertions === 0, netDelta must be +0 (not -0)
  writeFiles(repo, { 'tests/empty.test.js': '' });
  const baseWithEmpty = commitAll(repo, 'add empty test');
  fs.unlinkSync(path.join(repo, 'tests/empty.test.js'));
  const headAfterDelete = commitAll(repo, 'delete empty test');

  const delRes = runCheckTestRemoval({
    base: baseWithEmpty,
    head: headAfterDelete,
    cwd: repo,
    stderrWrite: () => {},
  });
  assert.equal(delRes.exitCode, EXIT_CODES.FAIL);
  assert.equal(Object.is(delRes.payload.findings[0].netDelta, 0), true);

  if (process.platform === 'win32') return;

  // Binary test file with newline + GitHub workflow command in path
  const badPath = 'tests/bad\n::error::injected.test.js';
  const badAbs = path.join(repo, badPath);
  fs.mkdirSync(path.dirname(badAbs), { recursive: true });
  fs.writeFileSync(badAbs, Buffer.from([0x61, 0x00, 0x62]));
  const binBase = commitAll(repo, 'add binary injected path');
  fs.writeFileSync(badAbs, Buffer.from([0x61, 0x00, 0x63]));
  commitAll(repo, 'modify binary injected path');

  let stderrBuf = '';
  runCheckTestRemoval({
    base: binBase,
    head: 'HEAD',
    cwd: repo,
    stderrWrite: (chunk) => {
      stderrBuf += chunk;
    },
  });
  assert.equal(stderrBuf.includes('\n::error::injected'), false, `raw workflow cmd in stderr: ${stderrBuf}`);
  assert.equal(stderrBuf.includes('\\n::error::injected'), true, `expected escaped path in stderr: ${stderrBuf}`);

  // Symlink test file with newline + workflow command in path
  const symRepo = initRepo(t);
  writeFiles(symRepo, { 'README.md': 'init\n' });
  const symBase = commitAll(symRepo, 'init');
  const symPath = 'tests/sym\n::error::sym.test.js';
  fs.mkdirSync(path.join(symRepo, 'tests'), { recursive: true });
  fs.symlinkSync('README.md', path.join(symRepo, symPath));
  const symBase2 = commitAll(symRepo, 'add symlink');
  fs.unlinkSync(path.join(symRepo, symPath));
  commitAll(symRepo, 'delete symlink');

  let symStderr = '';
  runCheckTestRemoval({
    base: symBase2,
    head: 'HEAD',
    cwd: symRepo,
    stderrWrite: (chunk) => {
      symStderr += chunk;
    },
  });
  assert.equal(symStderr.includes('\n::error::sym'), false, `raw workflow cmd in stderr: ${symStderr}`);
  assert.equal(symStderr.includes('\\n::error::sym'), true, `expected escaped path in stderr: ${symStderr}`);
  assert.ok(symBase);
});

test('check-test-removal catches Rust out-of-line tests.rs, #![cfg(test)], #[cfg(all(test, ...))], [u8; 4], and punctuated placeholders', (t) => {
  // Trailing punctuation on placeholder reasons must still be rejected.
  for (const text of ['Test-Removal: N/A.', 'Test-Removal: TBD!', 'Test-Removal: none,']) {
    assert.deepEqual(extractJustificationsFromText(text, 'pr-body'), [], text);
  }

  // Classifier recognizes src/**/tests.rs as test
  assert.equal(classifyFile('src/foo/tests.rs'), 'test');

  // findRustTestRanges recognizes #![cfg(test)], #[cfg(all(test, ...))], and [u8; 4] return types
  const crateTest = '#![cfg(test)]\n#[test]\nfn ok() { assert_eq!(1, 1); }\n';
  assert.deepEqual(findRustTestRanges(crateTest), [[1, 4]]);
  const allCfg = '#[cfg(all(test, feature = "x"))]\nfn f() -> [u8; 4] {\n  assert_eq!(1, 1);\n  [0; 4]\n}\n';
  assert.deepEqual(findRustTestRanges(allCfg), [[1, 5]]);

  const repo = initRepo(t);
  writeFiles(repo, {
    'src/foo/tests.rs': '#[test]\nfn a() {\n  assert_eq!(1, 1);\n  assert_eq!(2, 2);\n}\n',
    'src/bar/tests.rs': '#[test]\nfn b() {\n  assert_eq!(3, 3);\n}\n',
  });
  const base = commitAll(repo, 'add rust tests.rs');

  writeFiles(repo, {
    'src/foo/tests.rs': '#[test]\nfn a() {\n  assert_eq!(1, 1);\n}\n',
  });
  fs.unlinkSync(path.join(repo, 'src/bar/tests.rs'));
  commitAll(repo, 'remove assertions and delete tests.rs');

  const res = runCheckTestRemoval({ base, head: 'HEAD', cwd: repo, stderrWrite: () => {} });
  assert.equal(res.exitCode, EXIT_CODES.FAIL);
  const codes = res.payload.findings.map((f) => `${f.code}:${f.path}`).sort();
  assert.deepEqual(codes, ['DELETED_TEST_FILE:src/bar/tests.rs', 'NET_ASSERTIONS_REMOVED:src/foo/tests.rs']);
});

test('countSkipDirectives detects JS/TS, Python, Go, and Rust skip markers while ignoring comments and strings', () => {
  const jsCode = [
    '// it.skip("nope", () => {}); xit("nope", () => {});',
    '/* describe.skip("nope", () => {}); xtest("nope", () => {}); */',
    'const s = "test.skip() xit() xtest()";',
    'const t = `it.skip() ${fn("xtest()")}`;',
    'const xit = 1;',
    'process.exit(0);',
    'const obj = { skipped: true };',
    'it.skip("a", () => {});',
    'test.skip("b", () => {});',
    'describe.skip.each([1])("c", () => {});',
    'xit("d", () => {});',
    'xtest.each([1])("e", () => {});',
  ].join('\n');
  assert.equal(countSkipDirectives(jsCode, 'js'), 5);

  const pyCode = [
    'from pytest import skip',
    '# @pytest.mark.skip',
    '"""',
    'pytest.skip("docstring")',
    '"""',
    'my_pytest.skip("not pytest")',
    '@pytest.mark.skip',
    '@pytest.mark.skipif(True, reason="why")',
    'def test_it():',
    '    pytest.skip("runtime")',
  ].join('\n');
  assert.equal(countSkipDirectives(pyCode, 'python'), 3);

  const goCode = [
    '// t.Skip("nope")',
    'raw := `t.Skipf("nope"); t.SkipNow()`',
    'if t.Skipped() { return }',
    't.Skip("a")',
    't.Skipf("b %d", 1)',
    't.SkipNow()',
  ].join('\n');
  assert.equal(countSkipDirectives(goCode, 'go'), 3);

  const rustCode = [
    '// #[ignore]',
    'const S: &str = r#"#[ignore = "raw"]"#;',
    '#[ignored]',
    '#[ignore]',
    'fn prod_fn() {}',
    '#[cfg(test)]',
    'mod tests {',
    '    #[test]',
    '    #[ignore]',
    '    fn t1() {}',
    '    #[test]',
    '    #[ignore = "flaky"]',
    '    fn t2() {}',
    '    #[test]',
    '    #[ ignore ("reason") ]',
    '    fn t3() {}',
    '}',
  ].join('\n');
  assert.equal(countSkipDirectives(rustCode, 'rust', { restrictToRustTestRanges: true }), 3);
  assert.equal(countSkipDirectives(rustCode, 'rust'), 4);
});

test('check-test-removal flags net-added skip directives across modified, renamed, and added files without comment/string false positives', (t) => {
  const repo = initRepo(t);
  const filler = Array.from({ length: 30 }, (_, i) => `const line${i} = ${i};`).join('\n');
  writeFiles(repo, {
    'tests/mod.test.js': 'import assert from "node:assert/strict";\nit("a", () => { assert.equal(1, 1); });\n',
    'tests/unchanged-skip.test.js': 'import assert from "node:assert/strict";\nit.skip("a", () => { assert.equal(1, 1); });\n',
    'tests/test_py.py': 'def test_a():\n    assert 1 == 1\n',
    'pkg/go_test.go': 'package pkg\nimport "testing"\nfunc TestA(t *testing.T) { t.Errorf("a") }\n',
    'src/inline.rs': 'pub fn run() {}\n',
    'tests/rename-old.test.js': `${filler}\nit("r", () => { assert.equal(1, 1); });\n`,
    'helpers/promoted.js': `${filler}\nexport const helper = 1;\n`,
  });
  const base = commitAll(repo, 'base skip tests');

  // Comments/strings only and net-zero swap (it.skip -> xit) must PASS.
  writeFiles(repo, {
    'tests/mod.test.js': 'import assert from "node:assert/strict";\n// it.skip("nope")\nconst s = "xtest()";\nit("a", () => { assert.equal(1, 1); });\n',
    'tests/unchanged-skip.test.js': 'import assert from "node:assert/strict";\nxit("a", () => { assert.equal(1, 1); });\n',
    'tests/added-clean.test.js': 'import assert from "node:assert/strict";\nit("clean", () => { assert.equal(1, 1); });\n',
  });
  const cleanHead = commitAll(repo, 'comments and net-zero skip swap');
  const cleanRes = runCheck({ base, head: cleanHead, cwd: repo });
  assert.equal(cleanRes.exitCode, EXIT_CODES.OK, JSON.stringify(cleanRes.payload.findings));
  assert.equal(cleanRes.payload.findings.length, 0);

  // Add skip directives across M (JS, Python, Go, newly added inline Rust block), R (test->test and non-test->test), and A (test + inline Rust).
  writeFiles(repo, {
    'tests/mod.test.js': 'import assert from "node:assert/strict";\nit.skip("a", () => { assert.equal(1, 1); });\nxtest("b", () => {});\n',
    'tests/test_py.py': '@pytest.mark.skip(reason="tmp")\ndef test_a():\n    assert 1 == 1\n    pytest.skip("skip")\n',
    'pkg/go_test.go': 'package pkg\nimport "testing"\nfunc TestA(t *testing.T) { t.Skipf("later"); t.Errorf("a") }\n',
    'src/inline.rs': 'pub fn run() {}\n#[cfg(test)]\nmod tests {\n    #[test]\n    #[ignore]\n    fn t1() { assert_eq!(1, 1); }\n}\n',
    'tests/added-skip.test.js': 'import assert from "node:assert/strict";\nxit("new", () => { assert.equal(1, 1); });\n',
    'src/added_inline.rs': 'pub fn ok() {}\n#[cfg(test)]\nmod tests {\n    #[test]\n    #[ignore = "slow"]\n    fn t1() { assert_eq!(1, 1); }\n}\n',
  });
  fs.renameSync(path.join(repo, 'tests/rename-old.test.js'), path.join(repo, 'tests/rename-new.test.js'));
  writeFiles(repo, {
    'tests/rename-new.test.js': `${filler}\nit.skip("r", () => { assert.equal(1, 1); });\n`,
  });
  fs.renameSync(path.join(repo, 'helpers/promoted.js'), path.join(repo, 'tests/promoted.test.js'));
  writeFiles(repo, {
    'tests/promoted.test.js': `${filler}\nit.skip("p", () => { assert.equal(1, 1); });\n`,
  });
  const head = commitAll(repo, 'add skip directives everywhere');

  const failRes = runCheck({ base, head, cwd: repo });
  assert.equal(failRes.exitCode, EXIT_CODES.FAIL);
  assert.equal(failRes.payload.status, 'FAIL');
  const byPath = new Map(failRes.payload.findings.map((f) => [f.path, f]));
  assert.equal(byPath.size, 8, JSON.stringify(failRes.payload.findings, null, 2));

  for (const [p, oldP, lang, baseSkips, headSkips] of [
    ['tests/mod.test.js', null, 'js', 0, 2],
    ['tests/test_py.py', null, 'python', 0, 2],
    ['pkg/go_test.go', null, 'go', 0, 1],
    ['src/inline.rs', null, 'rust', 0, 1],
    ['tests/added-skip.test.js', null, 'js', 0, 1],
    ['src/added_inline.rs', null, 'rust', 0, 1],
    ['tests/rename-new.test.js', 'tests/rename-old.test.js', 'js', 0, 1],
    ['tests/promoted.test.js', 'helpers/promoted.js', 'js', 0, 1],
  ]) {
    const f = byPath.get(p);
    assert.ok(f, `missing finding for ${p}`);
    assert.equal(f.code, 'NET_SKIP_DIRECTIVES_ADDED');
    assert.equal(f.oldPath, oldP);
    assert.equal(f.language, lang);
    assert.equal(f.baseSkips, baseSkips);
    assert.equal(f.headSkips, headSkips);
    assert.equal(f.netSkipDelta, headSkips - baseSkips);
  }

  // Test-Removal justification waives NET_SKIP_DIRECTIVES_ADDED while keeping findings.
  const prFile = path.join(makeTempDir(t), 'pr.md');
  fs.writeFileSync(prFile, 'Test-Removal: Quarantined flaky tests pending #999\n');
  const justified = runCheck({ base, head, cwd: repo, prBodyFile: prFile });
  assert.equal(justified.exitCode, EXIT_CODES.OK);
  assert.equal(justified.payload.status, 'PASS');
  assert.equal(justified.payload.justified, true);
  assert.equal(justified.payload.unscopedWaiver, true);
  assert.equal(justified.payload.findings.length, 8);
});

test('Slice 1 files contain zero forbidden planner terms', () => {
  for (const filePath of [LIB_PATH, SCRIPT_PATH, TEST_PATH]) {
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

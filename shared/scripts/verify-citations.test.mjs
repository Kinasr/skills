import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MAX_INPUT_BYTES,
  MAX_QUOTE_LENGTH,
  MAX_ROUND2_CLAIMS,
  clusterFindings,
  extractJsonEnvelope,
  reconcileRound2,
  runCli,
  verifyCitation,
  verifyRound1Output,
  verifyRound2Output,
} from './verify-citations.mjs';
import { EXIT_CODES, MAX_TEXT_BLOB_BYTES, SCHEMA_VERSION } from './test-guards-lib.mjs';

const CLI_PATH = fileURLToPath(new URL('./verify-citations.mjs', import.meta.url));
const tempDirs = [];

function makeTempDir(prefix = 'kinasr-verify-citations-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function writeFile(dir, relPath, content) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function makeMemoryStream() {
  let buf = '';
  return {
    write(chunk) {
      buf += String(chunk);
    },
    toString() {
      return buf;
    },
  };
}

function runInProcess(argv) {
  const stdout = makeMemoryStream();
  const stderr = makeMemoryStream();
  const exitCode = runCli(argv, { stdout, stderr });
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

function runSubprocess(argv) {
  return spawnSync(process.execPath, [CLI_PATH, ...argv], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function makeFinding(overrides = {}) {
  return {
    severity: 'P1',
    category: 'bug',
    title: 'Sample bug finding',
    explanation: 'Concrete explanation of the defect.',
    citation: {
      path: 'src/app.mjs',
      startLine: 1,
      endLine: 1,
      quote: 'export function sum(...args) {',
    },
    ...overrides,
  };
}

describe('extractJsonEnvelope', () => {
  it('parses raw JSON envelope with optional leading BOM', () => {
    const dir = makeTempDir();
    const file = writeFile(
      dir,
      'raw.txt',
      `\uFEFF${JSON.stringify({ schema: SCHEMA_VERSION, findings: [] })}\n`,
    );
    const parsed = extractJsonEnvelope(file);
    assert.equal(parsed.schema, 1);
    assert.deepEqual(parsed.findings, []);
  });

  it('parses a single top-level ```json fenced block with prose and inline backticks', () => {
    const dir = makeTempDir();
    const payload = {
      schema: 1,
      findings: [
        {
          severity: 'P2',
          category: 'bug',
          title: 'Uses ```inline``` ticks',
          explanation: 'Check fence parsing when ```js``` appears inside a JSON string.',
          citation: { path: 'src/a.mjs', startLine: 1, endLine: 1, quote: 'const x = 1;' },
        },
      ],
    };
    const content = [
      'Here is my review:',
      '```js',
      'const example = 1;',
      '```',
      '```json',
      JSON.stringify(payload, null, 2),
      '```',
      'Done.',
    ].join('\n');
    const file = writeFile(dir, 'fenced.txt', content);
    const parsed = extractJsonEnvelope(file);
    assert.deepEqual(parsed, payload);
  });

  it('parses CRLF fenced ```json blocks', () => {
    const dir = makeTempDir();
    const file = writeFile(
      dir,
      'crlf.txt',
      'Intro\r\n```json\r\n{"schema":1,"findings":[]}\r\n```\r\n',
    );
    const parsed = extractJsonEnvelope(file);
    assert.deepEqual(parsed, { schema: 1, findings: [] });
  });

  it('rejects zero fences, multiple fences, unclosed fences, invalid JSON, and arrays with exit 1', () => {
    const dir = makeTempDir();
    const cases = [
      ['plain.txt', 'No JSON here at all.'],
      [
        'multi.txt',
        '```json\n{"schema":1,"findings":[]}\n```\n```json\n{"schema":1,"findings":[]}\n```\n',
      ],
      ['unclosed.txt', '```json\n{"schema":1,"findings":[]}'],
      [
        'trailing-open.txt',
        '```json\n{"schema":1,"findings":[]}\n```\n```json',
      ],
      ['bad-json.txt', '```json\n{not valid json}\n```'],
      ['array.txt', '[{"schema":1}]'],
      ['wrong-schema.txt', JSON.stringify({ schema: 2, findings: [] })],
      ['missing-schema.txt', JSON.stringify({ findings: [] })],
    ];
    for (const [name, content] of cases) {
      const file = writeFile(dir, name, content);
      assert.throws(
        () => extractJsonEnvelope(file),
        (err) => err.code === 'MALFORMED_OUTPUT' && err.exitCode === EXIT_CODES.FAIL,
        `Expected MALFORMED_OUTPUT (exit 1) for ${name}`,
      );
    }
  });

  it('enforces exact 256 KiB cap including UTF-8 multi-byte boundary', () => {
    const dir = makeTempDir();

    // Exact 256 KiB valid JSON succeeds.
    const prefix = '{"schema":1,"findings":[],"pad":"';
    const suffix = '"}';
    const exactPadLen = DEFAULT_MAX_INPUT_BYTES - Buffer.byteLength(prefix + suffix, 'utf8');
    const exactFile = writeFile(dir, 'exact.json', `${prefix}${'a'.repeat(exactPadLen)}${suffix}`);
    assert.equal(fs.statSync(exactFile).size, DEFAULT_MAX_INPUT_BYTES);
    assert.equal(extractJsonEnvelope(exactFile).schema, 1);

    // 1 byte over 256 KiB fails with exit 1.
    const overFile = writeFile(dir, 'over.json', `${prefix}${'a'.repeat(exactPadLen + 1)}${suffix}`);
    assert.throws(
      () => extractJsonEnvelope(overFile),
      (err) => err.code === 'MALFORMED_OUTPUT' && err.exitCode === EXIT_CODES.FAIL,
    );

    // Fewer than 262144 JS UTF-16 code units, but > 262144 UTF-8 bytes (3-byte CJK chars).
    const cjkCount = 100000; // 100000 JS chars < 262144, 300000 UTF-8 bytes > 262144.
    const multibyteText = `${prefix}${'\u4e2d'.repeat(cjkCount)}${suffix}`;
    assert.ok(multibyteText.length < DEFAULT_MAX_INPUT_BYTES);
    assert.ok(Buffer.byteLength(multibyteText, 'utf8') > DEFAULT_MAX_INPUT_BYTES);
    const mbFile = writeFile(dir, 'multibyte.json', multibyteText);
    assert.throws(
      () => extractJsonEnvelope(mbFile),
      (err) => err.code === 'MALFORMED_OUTPUT' && err.exitCode === EXIT_CODES.FAIL,
    );
  });
});

describe('verifyCitation — line matching and normalization', () => {
  it('matches 1-3 line spans, trims outer whitespace, and allows literal ...args', () => {
    const dir = makeTempDir();
    writeFile(
      dir,
      'src/app.mjs',
      [
        'export function sum(...args) {',
        '  return args.reduce((a, b) => a + b, 0);',
        '}',
        '',
      ].join('\n'),
    );

    const one = verifyCitation(
      { path: 'src/app.mjs', startLine: 1, endLine: 1, quote: '  export function sum(...args) {  ' },
      dir,
    );
    assert.equal(one.ok, true);
    assert.equal(one.lineCount, 1);

    const three = verifyCitation(
      {
        path: 'src/app.mjs',
        startLine: 1,
        endLine: 3,
        quote: 'export function sum(...args) {\nreturn args.reduce((a, b) => a + b, 0);\n}\n',
      },
      dir,
    );
    assert.equal(three.ok, true);
    assert.equal(three.lineCount, 3);
  });

  it('allows interior blank lines in 2-3 line quotes and rejects blank-only quotes', () => {
    const dir = makeTempDir();
    writeFile(dir, 'src/blank.mjs', 'const a = 1;\n\nconst b = 2;\n');

    const ok = verifyCitation(
      { path: 'src/blank.mjs', startLine: 1, endLine: 3, quote: 'const a = 1;\n\nconst b = 2;' },
      dir,
    );
    assert.equal(ok.ok, true);

    const onlyBlank = verifyCitation(
      { path: 'src/blank.mjs', startLine: 2, endLine: 2, quote: '   ' },
      dir,
    );
    assert.equal(onlyBlank.ok, false);
    assert.equal(onlyBlank.reasonCode, 'QUOTE_MISMATCH');
  });

  it('rejects fabricated ... elisions and line-count mismatches', () => {
    const dir = makeTempDir();
    writeFile(dir, 'src/elide.mjs', 'function f() {\n  const x = 1;\n  return x;\n}\n');

    const elided = verifyCitation(
      { path: 'src/elide.mjs', startLine: 1, endLine: 3, quote: 'function f() {\n  ...\n  return x;' },
      dir,
    );
    assert.equal(elided.ok, false);
    assert.equal(elided.reasonCode, 'QUOTE_MISMATCH');

    const wrongCount = verifyCitation(
      { path: 'src/elide.mjs', startLine: 1, endLine: 3, quote: 'function f() {\n  return x;' },
      dir,
    );
    assert.equal(wrongCount.ok, false);
    assert.equal(wrongCount.reasonCode, 'QUOTE_MISMATCH');
  });

  it('normalizes BOM, CRLF, lone CR, and single EOF newline in both file and quote', () => {
    const dir = makeTempDir();
    writeFile(dir, 'src/bom.mjs', '\uFEFFconst a = 1;\rconst b = 2;\r\nconst c = 3;\r');

    const res = verifyCitation(
      { path: 'src/bom.mjs', startLine: 1, endLine: 3, quote: 'const a = 1;\r\nconst b = 2;\rconst c = 3;\n' },
      dir,
    );
    assert.equal(res.ok, true);

    // No EOF newline file still matches.
    writeFile(dir, 'src/noeof.mjs', 'const z = 9;');
    const noeof = verifyCitation(
      { path: 'src/noeof.mjs', startLine: 1, endLine: 1, quote: 'const z = 9;' },
      dir,
    );
    assert.equal(noeof.ok, true);
  });

  it('rejects L<n> | diff prefixes, SPAN_TOO_LONG, QUOTE_TOO_LONG, and LINE_OUT_OF_BOUNDS', () => {
    const dir = makeTempDir();
    const longLine = `const s = "${'x'.repeat(MAX_QUOTE_LENGTH)}";`;
    writeFile(
      dir,
      'src/limits.mjs',
      ['line 1', 'line 2', 'line 3', 'line 4', 'L5 | literal diff lookalike', longLine, ''].join(
        '\n',
      ),
    );

    const diffPrefix = verifyCitation(
      { path: 'src/limits.mjs', startLine: 5, endLine: 5, quote: 'L5 | literal diff lookalike' },
      dir,
    );
    assert.equal(diffPrefix.ok, false);
    assert.equal(diffPrefix.reasonCode, 'QUOTE_MISMATCH');

    const indentedPrefix = verifyCitation(
      { path: 'src/limits.mjs', startLine: 5, endLine: 5, quote: '  L5 | literal diff lookalike' },
      dir,
    );
    assert.equal(indentedPrefix.ok, false);
    assert.equal(indentedPrefix.reasonCode, 'QUOTE_MISMATCH');

    const tooLongSpan = verifyCitation(
      { path: 'src/limits.mjs', startLine: 1, endLine: 4, quote: 'line 1\nline 2\nline 3\nline 4' },
      dir,
    );
    assert.equal(tooLongSpan.ok, false);
    assert.equal(tooLongSpan.reasonCode, 'SPAN_TOO_LONG');

    const tooLongQuote = verifyCitation(
      { path: 'src/limits.mjs', startLine: 6, endLine: 6, quote: longLine },
      dir,
    );
    assert.equal(tooLongQuote.ok, false);
    assert.equal(tooLongQuote.reasonCode, 'QUOTE_TOO_LONG');

    assert.equal(MAX_QUOTE_LENGTH, 4096);

    const over1000 = 'm'.repeat(1955);
    writeFile(dir, 'src/over1000.txt', `${over1000}\n`);
    const over1000Res = verifyCitation(
      { path: 'src/over1000.txt', startLine: 1, endLine: 1, quote: over1000 },
      dir,
    );
    assert.equal(over1000Res.ok, true);

    const exactMax = 'y'.repeat(MAX_QUOTE_LENGTH);
    writeFile(dir, 'src/exact-max.txt', `${exactMax}\n`);
    assert.equal(
      verifyCitation({ path: 'src/exact-max.txt', startLine: 1, endLine: 1, quote: exactMax }, dir).ok,
      true,
    );

    const overMax = `${exactMax}z`;
    writeFile(dir, 'src/over-max.txt', `${overMax}\n`);
    const overMaxRes = verifyCitation(
      { path: 'src/over-max.txt', startLine: 1, endLine: 1, quote: overMax },
      dir,
    );
    assert.equal(overMaxRes.ok, false);
    assert.equal(overMaxRes.reasonCode, 'QUOTE_TOO_LONG');

    writeFile(dir, 'src/empty.txt', '');
    for (const bad of [
      { path: 'src/empty.txt', startLine: 1, endLine: 1, quote: 'x' },
      { path: 'src/limits.mjs', startLine: 0, endLine: 1, quote: 'line 1' },
      { path: 'src/limits.mjs', startLine: 3, endLine: 2, quote: 'line 2' },
      { path: 'src/limits.mjs', startLine: 1, endLine: 99, quote: 'line 1' },
      { path: 'src/limits.mjs', startLine: 1.5, endLine: 2, quote: 'line 1' },
      { path: 'src/limits.mjs', startLine: '1', endLine: 1, quote: 'line 1' },
    ]) {
      const r = verifyCitation(bad, dir);
      assert.equal(r.ok, false);
      assert.equal(r.reasonCode, 'LINE_OUT_OF_BOUNDS');
    }
  });
});

describe('verifyCitation — path containment, symlinks, binary, size', () => {
  it('rejects empty, non-string, dot-segment, double-slash, trailing-slash, .., abs, drive, and NUL paths', () => {
    const dir = makeTempDir();
    writeFile(dir, 'src/a/b.mjs', 'const ok = true;\n');

    const badPaths = [
      '',
      123,
      null,
      'src/a/./b.mjs',
      './src/a/b.mjs',
      'src/a/.',
      'src//a/b.mjs',
      'src/a/',
      '../outside.mjs',
      'src/../../outside.mjs',
      '/etc/passwd',
      'C:\\Windows\\win.ini',
      'C:relative.txt',
      'src/a\0b.mjs',
      'src\\a\\..\\b.mjs',
    ];
    for (const badPath of badPaths) {
      const res = verifyCitation({ path: badPath, startLine: 1, endLine: 1, quote: 'const ok = true;' }, dir);
      assert.equal(res.ok, false, `Expected failure for path ${JSON.stringify(badPath)}`);
      assert.equal(res.reasonCode, 'PATH_OUTSIDE_ROOT', `Wrong code for path ${JSON.stringify(badPath)}`);
    }

    // Dot-prefixed directory names are valid.
    writeFile(dir, '.github/sample.yml', 'name: test\n');
    const dotDir = verifyCitation(
      { path: '.github/sample.yml', startLine: 1, endLine: 1, quote: 'name: test' },
      dir,
    );
    assert.equal(dotDir.ok, true);
  });

  it('rejects ENOTDIR, missing files, directories, binary NUL bytes, and files > MAX_TEXT_BLOB_BYTES', () => {
    const dir = makeTempDir();
    writeFile(dir, 'src/file.mjs', 'const x = 1;\n');
    fs.mkdirSync(path.join(dir, 'src/subdir'), { recursive: true });

    const enotdir = verifyCitation(
      { path: 'src/file.mjs/child.mjs', startLine: 1, endLine: 1, quote: 'const x = 1;' },
      dir,
    );
    assert.equal(enotdir.ok, false);
    assert.equal(enotdir.reasonCode, 'FILE_NOT_FOUND');

    const missing = verifyCitation(
      { path: 'src/missing.mjs', startLine: 1, endLine: 1, quote: 'x' },
      dir,
    );
    assert.equal(missing.ok, false);
    assert.equal(missing.reasonCode, 'FILE_NOT_FOUND');

    const directory = verifyCitation(
      { path: 'src/subdir', startLine: 1, endLine: 1, quote: 'x' },
      dir,
    );
    assert.equal(directory.ok, false);
    assert.equal(directory.reasonCode, 'FILE_NOT_FOUND');

    // NUL byte within first 8 KiB -> BINARY_OR_UNREADABLE.
    const binBuf = Buffer.alloc(100, 0x61);
    binBuf[50] = 0;
    writeFile(dir, 'src/bin.dat', binBuf);
    const binRes = verifyCitation({ path: 'src/bin.dat', startLine: 1, endLine: 1, quote: 'a' }, dir);
    assert.equal(binRes.ok, false);
    assert.equal(binRes.reasonCode, 'BINARY_OR_UNREADABLE');

    // NUL byte after first 8 KiB is outside sniff window.
    const lateNul = Buffer.concat([Buffer.from('first line\n'), Buffer.alloc(8200, 0x62), Buffer.from([0])]);
    writeFile(dir, 'src/late-nul.txt', lateNul);
    const lateRes = verifyCitation(
      { path: 'src/late-nul.txt', startLine: 1, endLine: 1, quote: 'first line' },
      dir,
    );
    assert.equal(lateRes.ok, true);

    // File exceeding 2 MiB -> FILE_TOO_LARGE.
    writeFile(dir, 'src/huge.txt', Buffer.alloc(MAX_TEXT_BLOB_BYTES + 1, 0x61));
    const hugeRes = verifyCitation({ path: 'src/huge.txt', startLine: 1, endLine: 1, quote: 'a' }, dir);
    assert.equal(hugeRes.ok, false);
    assert.equal(hugeRes.reasonCode, 'FILE_TOO_LARGE');
  });

  it('rejects symlinks below realRoot while allowing symlinked ancestor of rootDir', (t) => {
    const parent = makeTempDir();
    const realRoot = path.join(parent, 'real-repo');
    const outside = path.join(parent, 'outside.txt');
    const rootLink = path.join(parent, 'link-to-repo');
    fs.mkdirSync(path.join(realRoot, 'src'), { recursive: true });
    writeFile(realRoot, 'src/ok.mjs', 'const ok = 1;\n');
    fs.writeFileSync(outside, 'secret = true;\n');

    try {
      fs.symlinkSync(outside, path.join(realRoot, 'src/escape.txt'));
      fs.symlinkSync(parent, path.join(realRoot, 'linked-dir'));
      fs.symlinkSync(realRoot, rootLink);
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        t.skip(`Symlinks unavailable on this OS: ${err.code}`);
        return;
      }
      throw err;
    }

    const fileSym = verifyCitation(
      { path: 'src/escape.txt', startLine: 1, endLine: 1, quote: 'secret = true;' },
      realRoot,
    );
    assert.equal(fileSym.ok, false);
    assert.equal(fileSym.reasonCode, 'SYMLINK_REJECTED');

    const dirSym = verifyCitation(
      { path: 'linked-dir/outside.txt', startLine: 1, endLine: 1, quote: 'secret = true;' },
      realRoot,
    );
    assert.equal(dirSym.ok, false);
    assert.equal(dirSym.reasonCode, 'SYMLINK_REJECTED');

    const viaParentLink = verifyCitation(
      { path: 'src/ok.mjs', startLine: 1, endLine: 1, quote: 'const ok = 1;' },
      rootLink,
    );
    assert.equal(viaParentLink.ok, true);
  });
});

describe('verifyRound1Output', () => {
  it('enforces Cap -> Schema -> Citation evaluation order', () => {
    const dir = makeTempDir();
    writeFile(dir, 'src/app.mjs', 'export function sum(...args) {\n  return args.length;\n}\n');

    const res = verifyRound1Output(
      {
        schema: 1,
        findings: [
          // Index 0: bad severity AND bad path -> SCHEMA_INVALID (Schema before Citation).
          makeFinding({
            severity: 'P9',
            citation: { path: '../nope', startLine: 1, endLine: 1, quote: 'x' },
          }),
          // Index 1: valid schema, missing file -> FILE_NOT_FOUND.
          makeFinding({
            citation: { path: 'src/missing.mjs', startLine: 1, endLine: 1, quote: 'x' },
          }),
          // Index 2: >= maxFindings (2) AND invalid schema -> FINDING_CAP_EXCEEDED (Cap before Schema).
          { bogus: true },
        ],
      },
      dir,
      { maxFindings: 2, seatId: 'seat-1' },
    );

    assert.equal(res.counts.totalInput, 3);
    assert.equal(res.counts.verified, 0);
    assert.equal(res.counts.unverified, 1);
    assert.equal(res.counts.quarantined, 2);
    assert.equal(res.quarantined[0].reasonCode, 'SCHEMA_INVALID');
    assert.equal(res.unverified[0].reasonCode, 'FILE_NOT_FOUND');
    assert.equal(res.quarantined[1].reasonCode, 'FINDING_CAP_EXCEEDED');
    assert.deepEqual(res.reasonCounts, {
      SCHEMA_INVALID: 1,
      FILE_NOT_FOUND: 1,
      FINDING_CAP_EXCEEDED: 1,
    });
  });

  it('routes non-string/empty path and non-integer line numbers to citation reason codes', () => {
    const dir = makeTempDir();
    writeFile(dir, 'src/app.mjs', 'const a = 1;\n');
    const res = verifyRound1Output(
      {
        schema: 1,
        findings: [
          makeFinding({ citation: { path: '', startLine: 1, endLine: 1, quote: 'const a = 1;' } }),
          makeFinding({ citation: { path: 'src/app.mjs', startLine: '1', endLine: 1, quote: 'const a = 1;' } }),
        ],
      },
      dir,
    );
    assert.equal(res.counts.unverified, 2);
    assert.equal(res.counts.quarantined, 0);
    assert.equal(res.unverified[0].reasonCode, 'PATH_OUTSIDE_ROOT');
    assert.equal(res.unverified[1].reasonCode, 'LINE_OUT_OF_BOUNDS');
  });

  it('returns > 50 verified findings untruncated via extra while keeping top-level findings empty', () => {
    const dir = makeTempDir();
    const lines = Array.from({ length: 65 }, (_, i) => `export const v${i} = ${i};`);
    writeFile(dir, 'src/many.mjs', `${lines.join('\n')}\n`);
    const findings = Array.from({ length: 60 }, (_, i) =>
      makeFinding({
        title: `Finding ${i}`,
        citation: { path: 'src/many.mjs', startLine: i + 1, endLine: i + 1, quote: lines[i] },
      }),
    );
    const input = writeFile(dir, 'r1.json', JSON.stringify({ schema: 1, findings }));
    const { exitCode, stdout, stderr } = runInProcess([
      '--mode', 'round1',
      '--root', dir,
      '--input', input,
      '--max-findings', '60',
      '--json',
    ]);
    assert.equal(exitCode, EXIT_CODES.OK);
    assert.equal(stderr, '');
    const env = JSON.parse(stdout);
    assert.equal(env.schema, 1);
    assert.equal(env.status, 'VERIFIED');
    assert.deepEqual(env.findings, []);
    assert.equal(env.totalFindings, 0);
    assert.equal(env.truncated, false);
    assert.equal(env.verified.length, 60);
    assert.equal(env.counts.verified, 60);
  });

  it('distinguishes CLEAN from SURVIVED_ZERO_VERIFIED and sanitizes non-json output', () => {
    const dir = makeTempDir();
    writeFile(dir, 'src/app.mjs', 'const a = 1;\n');

    const emptyInput = writeFile(dir, 'empty.json', JSON.stringify({ schema: 1, findings: [] }));
    const clean = runInProcess(['--mode', 'round1', '--root', dir, '--input', emptyInput, '--json']);
    assert.equal(clean.exitCode, EXIT_CODES.OK);
    assert.equal(JSON.parse(clean.stdout).status, 'CLEAN');

    const badTitleInput = writeFile(
      dir,
      'dropped.json',
      JSON.stringify({
        schema: 1,
        findings: [
          makeFinding({
            title: 'evil\nline\x1b[31m',
            citation: { path: 'src/nope.mjs', startLine: 1, endLine: 1, quote: 'x' },
          }),
        ],
      }),
    );
    const droppedJson = runInProcess([
      '--mode', 'round1',
      '--root', dir,
      '--input', badTitleInput,
      '--json',
    ]);
    assert.equal(droppedJson.exitCode, EXIT_CODES.OK);
    assert.equal(JSON.parse(droppedJson.stdout).status, 'SURVIVED_ZERO_VERIFIED');

    const droppedText = runInProcess(['--mode', 'round1', '--root', dir, '--input', badTitleInput]);
    assert.equal(droppedText.exitCode, EXIT_CODES.OK);
    assert.match(droppedText.stdout, /^STATUS: verify-citations — round1 SURVIVED_ZERO_VERIFIED/);
    assert.ok(droppedText.stdout.includes('unknown | src/nope.mjs:1 | FILE_NOT_FOUND | evil\\nline\\x1b[31m'));
  });
});

describe('verifyRound2Output', () => {
  it('validates AGREE, DOWNGRADE, FALSE_POSITIVE, MISSING_CITATION, UNVERIFIED_REBUTTAL, unknown claimId, and self-review', () => {
    const dir = makeTempDir();
    writeFile(dir, 'src/guard.mjs', 'if (!valid) return null;\nconst x = 1;\nconst y = 2;\n');

    const claims = [
      { id: 'Jseat-2-R1-1', seatId: 'seat-2', severity: 'P1' },
      { id: 'Jseat-2-R1-2', seatId: 'seat-2', severity: 'P1' },
      { id: 'Jseat-2-R1-3', seatId: 'seat-2', severity: 'P1' },
      { id: 'Jseat-2-R1-4', seatId: 'seat-2', severity: 'P2' },
      { id: 'Jseat-2-R1-5', seatId: 'seat-2', severity: 'P1' },
      { id: 'Jseat-2-R1-6', seatId: 'seat-2', severity: 'P1' },
      { id: 'Jseat-2-R1-7', seatId: 'seat-2', severity: 'P1' },
      { id: 'Jseat-1-R1-1', seatId: 'seat-1', severity: 'P1' },
    ];

    const res = verifyRound2Output(
      {
        schema: 1,
        evaluations: [
          // AGREE with no citation.
          { claimId: 'Jseat-2-R1-1', verdict: 'AGREE', rationale: 'Confirmed bug.' },
          // AGREE with bogus optional citation -> ignored.
          {
            claimId: 'Jseat-2-R1-2',
            verdict: 'AGREE',
            rationale: 'Confirmed too.',
            citation: { path: '../ignored', startLine: 1, endLine: 1, quote: 'nope' },
          },
          // Valid DOWNGRADE P1 -> P2 + verified citation.
          {
            claimId: 'Jseat-2-R1-3',
            verdict: 'DOWNGRADE',
            proposedSeverity: 'P2',
            rationale: 'Guarded by null return.',
            citation: { path: 'src/guard.mjs', startLine: 1, endLine: 1, quote: 'if (!valid) return null;' },
          },
          // Invalid DOWNGRADE equal/higher severity (P2 -> P1) -> SCHEMA_INVALID.
          {
            claimId: 'Jseat-2-R1-4',
            verdict: 'DOWNGRADE',
            proposedSeverity: 'P1',
            rationale: 'Invalid upgrade.',
            citation: { path: 'src/guard.mjs', startLine: 1, endLine: 1, quote: 'if (!valid) return null;' },
          },
          // Valid FALSE_POSITIVE + verified citation.
          {
            claimId: 'Jseat-2-R1-5',
            verdict: 'FALSE_POSITIVE',
            rationale: 'Already guarded.',
            citation: { path: 'src/guard.mjs', startLine: 1, endLine: 1, quote: 'if (!valid) return null;' },
          },
          // DOWNGRADE missing citation -> unverifiedRebuttals / MISSING_CITATION.
          {
            claimId: 'Jseat-2-R1-6',
            verdict: 'DOWNGRADE',
            proposedSeverity: 'P3',
            rationale: 'No proof given.',
          },
          // FALSE_POSITIVE bad quote -> unverifiedRebuttals / QUOTE_MISMATCH.
          {
            claimId: 'Jseat-2-R1-7',
            verdict: 'FALSE_POSITIVE',
            rationale: 'Wrong quote.',
            citation: { path: 'src/guard.mjs', startLine: 1, endLine: 1, quote: 'fabricated line' },
          },
          // Self-review -> SCHEMA_INVALID.
          { claimId: 'Jseat-1-R1-1', verdict: 'AGREE', rationale: 'Self.' },
        ],
      },
      dir,
      claims,
      { seatId: 'seat-1' },
    );

    assert.equal(res.counts.totalInput, 8);
    assert.equal(res.counts.agreed, 2);
    assert.equal(res.counts.verifiedRebuttals, 2);
    assert.equal(res.counts.unverifiedRebuttals, 2);
    assert.equal(res.counts.quarantined, 2);

    assert.equal(res.unverifiedRebuttals[0].tag, 'UNVERIFIED_REBUTTAL');
    assert.equal(res.unverifiedRebuttals[0].reasonCode, 'MISSING_CITATION');
    assert.equal(res.unverifiedRebuttals[1].tag, 'UNVERIFIED_REBUTTAL');
    assert.equal(res.unverifiedRebuttals[1].reasonCode, 'QUOTE_MISMATCH');

    assert.equal(res.quarantined[0].reasonCode, 'SCHEMA_INVALID');
    assert.equal(res.quarantined[1].reasonCode, 'SCHEMA_INVALID');
    assert.equal(res.quarantined[1].claimId, 'Jseat-1-R1-1');

    // Unknown claimId -> SCHEMA_INVALID.
    const unknown = verifyRound2Output(
      {
        schema: 1,
        evaluations: [{ claimId: 'Jseat-9-R1-99', verdict: 'AGREE', rationale: 'Unknown.' }],
      },
      dir,
      [{ id: 'Jseat-2-R1-1', seatId: 'seat-2', severity: 'P1' }],
      { seatId: 'seat-1' },
    );
    assert.equal(unknown.quarantined.length, 1);
    assert.equal(unknown.quarantined[0].reasonCode, 'SCHEMA_INVALID');
  });

  it('rejects .jury-diff.patch and quarantines stray proposedSeverity and duplicate claimId', () => {
    const dir = makeTempDir();
    writeFile(dir, '.jury-diff.patch', '[DEL] | -old line\n');
    writeFile(dir, 'src/guard.mjs', 'if (!valid) return null;\n');

    const diffCit = verifyCitation(
      { path: '.jury-diff.patch', startLine: 1, endLine: 1, quote: '[DEL] | -old line' },
      dir,
    );
    assert.equal(diffCit.ok, false);
    assert.equal(diffCit.reasonCode, 'PATH_OUTSIDE_ROOT');

    const claims = [
      { id: 'Jseat-2-R1-1', seatId: 'seat-2', severity: 'P1' },
      { id: 'Jseat-2-R1-2', seatId: 'seat-2', severity: 'P1' },
    ];
    const r2 = verifyRound2Output(
      {
        schema: 1,
        evaluations: [
          {
            claimId: 'Jseat-2-R1-1',
            verdict: 'AGREE',
            proposedSeverity: 'P2',
            rationale: 'Stray severity on AGREE.',
          },
          {
            claimId: 'Jseat-2-R1-2',
            verdict: 'FALSE_POSITIVE',
            proposedSeverity: 'P3',
            rationale: 'Stray severity on FALSE_POSITIVE.',
            citation: { path: 'src/guard.mjs', startLine: 1, endLine: 1, quote: 'if (!valid) return null;' },
          },
          {
            claimId: 'Jseat-2-R1-1',
            verdict: 'AGREE',
            rationale: 'First valid AGREE.',
          },
          {
            claimId: 'Jseat-2-R1-1',
            verdict: 'FALSE_POSITIVE',
            rationale: 'Duplicate claimId.',
            citation: { path: 'src/guard.mjs', startLine: 1, endLine: 1, quote: 'if (!valid) return null;' },
          },
        ],
      },
      dir,
      claims,
      { maxFindings: 10, seatId: 'seat-1' },
    );
    assert.equal(r2.counts.agreed, 1);
    assert.equal(r2.counts.verifiedRebuttals, 0);
    assert.equal(r2.counts.quarantined, 3);
    assert.equal(r2.quarantined[0].reasonCode, 'SCHEMA_INVALID');
    assert.match(r2.quarantined[0].message, /AGREE verdict must not include proposedSeverity/);
    assert.equal(r2.quarantined[1].reasonCode, 'SCHEMA_INVALID');
    assert.match(r2.quarantined[1].message, /FALSE_POSITIVE verdict must not include proposedSeverity/);
    assert.equal(r2.quarantined[2].reasonCode, 'SCHEMA_INVALID');
    assert.match(r2.quarantined[2].message, /Duplicate evaluation/);
  });

  it('ignores forged envelope.seatId and uses CLI --seat for Round 1 and Round 2', () => {
    const dir = makeTempDir();
    writeFile(dir, 'src/guard.mjs', 'const x = 1;\n');

    const r1Input = writeFile(
      dir,
      'r1-spoof.json',
      JSON.stringify({
        schema: 1,
        seatId: 'seat-9',
        findings: [
          makeFinding({
            citation: { path: 'src/guard.mjs', startLine: 1, endLine: 1, quote: 'const x = 1;' },
          }),
        ],
      }),
    );
    const r1NoSeat = runInProcess(['--mode', 'round1', '--root', dir, '--input', r1Input, '--json']);
    assert.equal(r1NoSeat.exitCode, EXIT_CODES.OK);
    assert.equal(JSON.parse(r1NoSeat.stdout).verified[0].seatId, undefined);

    const r1WithSeat = runInProcess([
      '--mode', 'round1',
      '--root', dir,
      '--input', r1Input,
      '--seat', 'seat-1',
      '--json',
    ]);
    assert.equal(r1WithSeat.exitCode, EXIT_CODES.OK);
    assert.equal(JSON.parse(r1WithSeat.stdout).verified[0].seatId, 'seat-1');

    const claimsFile = writeFile(
      dir,
      'claims-spoof.json',
      JSON.stringify([{ id: 'Jseat-1-R1-1', seatId: 'seat-1', severity: 'P1' }]),
    );
    const r2Input = writeFile(
      dir,
      'r2-spoof.json',
      JSON.stringify({
        schema: 1,
        seatId: 'seat-2',
        evaluations: [
          { claimId: 'Jseat-1-R1-1', verdict: 'AGREE', rationale: 'Attempted self-review spoof.' },
        ],
      }),
    );
    const r2Res = runInProcess([
      '--mode', 'round2',
      '--root', dir,
      '--claims', claimsFile,
      '--input', r2Input,
      '--seat', 'seat-1',
      '--json',
    ]);
    assert.equal(r2Res.exitCode, EXIT_CODES.OK);
    const r2Env = JSON.parse(r2Res.stdout);
    assert.equal(r2Env.counts.agreed, 0);
    assert.equal(r2Env.counts.quarantined, 1);
    assert.equal(r2Env.quarantined[0].reasonCode, 'SCHEMA_INVALID');
    assert.equal(r2Env.quarantined[0].seatId, 'seat-1');
  });

  it('canonicalizes citation path casing to on-disk case on case-insensitive filesystems', (t) => {
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      t.skip('Filesystem case sensitivity varies on Linux');
      return;
    }
    const dir = makeTempDir();
    writeFile(dir, 'src/CaseFile.mjs', 'export const ok = true;\n');
    const probe = verifyCitation(
      { path: 'SRC/casefile.mjs', startLine: 1, endLine: 1, quote: 'export const ok = true;' },
      dir,
    );
    if (!probe.ok) {
      t.skip('Filesystem appears case-sensitive');
      return;
    }
    assert.equal(probe.normalizedPath, 'src/CaseFile.mjs');
  });

  it('caps Round 2 at 30 / claims.length instead of Round 1 default 20', () => {
    const dir = makeTempDir();
    writeFile(dir, 'src/a.mjs', 'const a = 1;\n');
    const claims = Array.from({ length: MAX_ROUND2_CLAIMS }, (_, i) => ({
      id: `Jseat-2-R1-${i + 1}`,
      seatId: 'seat-2',
      severity: 'P1',
    }));
    const evaluations = Array.from({ length: MAX_ROUND2_CLAIMS + 1 }, (_, i) => ({
      claimId: `Jseat-2-R1-${(i % MAX_ROUND2_CLAIMS) + 1}`,
      verdict: 'AGREE',
      rationale: `Check ${i}`,
    }));
    const res = verifyRound2Output({ schema: 1, evaluations }, dir, claims, { seatId: 'seat-1' });
    assert.equal(res.counts.agreed, MAX_ROUND2_CLAIMS);
    assert.equal(res.counts.quarantined, 1);
    assert.equal(res.quarantined[0].reasonCode, 'FINDING_CAP_EXCEEDED');

    // CLI --mode round2 uses claims length without needing --max-findings.
    const claimsFile = writeFile(dir, 'claims.json', JSON.stringify(claims));
    const inputFile = writeFile(dir, 'r2.json', JSON.stringify({ schema: 1, evaluations }));
    const cliRes = runInProcess([
      '--mode', 'round2',
      '--root', dir,
      '--claims', claimsFile,
      '--input', inputFile,
      '--json',
    ]);
    assert.equal(cliRes.exitCode, EXIT_CODES.OK);
    const env = JSON.parse(cliRes.stdout);
    assert.equal(env.counts.agreed, MAX_ROUND2_CLAIMS);
    assert.equal(env.counts.quarantined, 1);
    assert.equal(env.quarantined[0].reasonCode, 'FINDING_CAP_EXCEEDED');
  });
});

describe('clusterFindings', () => {
  it('merges transitively overlapping ranges with zero tolerance and keeps adjacent lines separate', () => {
    const findings = [
      { id: 'Jseat-1-R1-1', seatId: 'seat-1', severity: 'P2', citation: { path: 'a.mjs', startLine: 1, endLine: 2 } },
      { id: 'Jseat-2-R1-1', seatId: 'seat-2', severity: 'P1', citation: { path: 'a.mjs', startLine: 2, endLine: 4 } },
      { id: 'Jseat-3-R1-1', seatId: 'seat-3', severity: 'P1', citation: { path: 'a.mjs', startLine: 4, endLine: 5 } },
      { id: 'Jseat-1-R1-2', seatId: 'seat-1', severity: 'P3', citation: { path: 'a.mjs', startLine: 6, endLine: 7 } },
      { id: 'Jseat-2-R1-2', seatId: 'seat-2', severity: 'P1', citation: { path: 'b.mjs', startLine: 1, endLine: 2 } },
    ];
    const res = clusterFindings(findings, { survivingJudges: 3 });
    assert.equal(res.accountedFor, 5);
    assert.equal(res.totalVerified, 5);
    assert.equal(res.clusters.length, 3);

    const merged = res.clusters[0];
    assert.equal(merged.path, 'a.mjs');
    assert.equal(merged.startLine, 1);
    assert.equal(merged.endLine, 5);
    assert.equal(merged.agreementCount, 3);
    assert.equal(merged.tier, 'Consensus');
    assert.equal(merged.highestSeverity, 'P1');
    assert.equal(merged.contested, true); // P1 and P2 differ.
  });

  it('assigns exact tier labels for N = 2..5 and tracks contested flag', () => {
    const mk = (k, n, severities = ['P1']) => {
      const findings = Array.from({ length: k }, (_, i) => ({
        id: `Jseat-${i + 1}-R1-1`,
        seatId: `seat-${i + 1}`,
        severity: severities[i % severities.length],
        citation: { path: 'x.mjs', startLine: 1, endLine: 1 },
      }));
      return clusterFindings(findings, { survivingJudges: n }).clusters[0];
    };

    assert.equal(mk(2, 2).tier, 'Consensus');
    assert.equal(mk(2, 2).contested, false);
    assert.equal(mk(1, 2).tier, 'Single-Judge');
    assert.equal(mk(1, 2).contested, true);

    assert.equal(mk(3, 3).tier, 'Consensus');
    assert.equal(mk(2, 3).tier, 'Majority');
    assert.equal(mk(1, 3).tier, 'Single-Judge');

    assert.equal(mk(4, 4).tier, 'Consensus');
    assert.equal(mk(3, 4).tier, 'Majority');
    assert.equal(mk(2, 4).tier, 'Split');
    assert.equal(mk(1, 4).tier, 'Single-Judge');

    assert.equal(mk(5, 5).tier, 'Consensus');
    assert.equal(mk(4, 5).tier, 'Majority');
    assert.equal(mk(3, 5).tier, 'Majority');
    assert.equal(mk(2, 5).tier, 'Split');
    assert.equal(mk(1, 5).tier, 'Single-Judge');

    assert.equal(mk(3, 3, ['P0', 'P2', 'P0']).contested, true);
  });

  it('sorts deterministically across agreementCount DESC, highestSeverity, path, startLine, clusterId', () => {
    const findings = [
      { id: 'J1-a', seatId: 'seat-1', severity: 'P1', citation: { path: 'b.mjs', startLine: 10, endLine: 10 } },
      { id: 'J1-b', seatId: 'seat-1', severity: 'P1', citation: { path: 'a.mjs', startLine: 20, endLine: 20 } },
      { id: 'J1-c', seatId: 'seat-1', severity: 'P1', citation: { path: 'a.mjs', startLine: 5, endLine: 5 } },
      { id: 'J1-d', seatId: 'seat-1', severity: 'P0', citation: { path: 'z.mjs', startLine: 99, endLine: 99 } },
      { id: 'J1-e', seatId: 'seat-1', severity: 'P3', citation: { path: 'c.mjs', startLine: 1, endLine: 1 } },
      { id: 'J2-e', seatId: 'seat-2', severity: 'P3', citation: { path: 'c.mjs', startLine: 1, endLine: 1 } },
      { id: 'J1-f', seatId: 'seat-1', severity: 'P2', citation: { path: 'c.mjs', startLine: 2, endLine: 2 } },
    ];
    const forward = clusterFindings(findings, { survivingJudges: 2 });
    const reversed = clusterFindings([...findings].reverse(), { survivingJudges: 2 });

    assert.deepEqual(
      forward.clusters.map((c) => `${c.agreementCount}:${c.highestSeverity}:${c.path}:${c.startLine}`),
      [
        '2:P3:c.mjs:1',
        '1:P0:z.mjs:99',
        '1:P1:a.mjs:5',
        '1:P1:a.mjs:20',
        '1:P1:b.mjs:10',
        '1:P2:c.mjs:2',
      ],
    );
    assert.deepEqual(
      reversed.clusters.map((c) => c.clusterId),
      forward.clusters.map((c) => c.clusterId),
    );
    assert.equal(forward.accountedFor, forward.totalVerified);
  });

  it('handles empty input and same-seat overlapping findings', () => {
    const empty = clusterFindings([], { survivingJudges: 3 });
    assert.deepEqual(empty, {
      mode: 'cluster',
      clusters: [],
      survivingJudges: 3,
      accountedFor: 0,
      totalVerified: 0,
    });

    const dupSeat = clusterFindings([
      { id: 'J1-1', seatId: 'seat-1', severity: 'P1', citation: { path: 'a.mjs', startLine: 1, endLine: 2 } },
      { id: 'J1-2', seatId: 'seat-1', severity: 'P2', citation: { path: 'a.mjs', startLine: 2, endLine: 3 } },
    ]);
    assert.equal(dupSeat.clusters.length, 1);
    assert.equal(dupSeat.clusters[0].agreementCount, 1);
    assert.equal(dupSeat.accountedFor, 2);
    assert.equal(dupSeat.totalVerified, 2);
  });
});

describe('CLI contract and exit codes', () => {
  it('handles --help and -h before allowPositionals validation', () => {
    for (const argv of [['--help'], ['-h'], ['unexpected-pos', '--help'], ['--mode', 'bad', '-h']]) {
      const res = runInProcess(argv);
      assert.equal(res.exitCode, EXIT_CODES.OK);
      assert.match(res.stdout, /Usage: node verify-citations\.mjs/);
      assert.equal(res.stderr, '');
    }
  });

  it('returns exit 4 on CLI/runtime errors and never exit 2', () => {
    const dir = makeTempDir();
    const goodInput = writeFile(dir, 'in.json', JSON.stringify({ schema: 1, findings: [] }));
    const badClaims = writeFile(dir, 'bad-claims.json', '{oops');

    const cases = [
      [],
      ['--mode', 'bogus', '--input', goodInput],
      ['--mode', 'round1', '--root', dir],
      ['--mode', 'round1', '--input', goodInput],
      ['--mode', 'round2', '--root', dir, '--input', goodInput],
      ['--mode', 'round2', '--root', dir, '--input', goodInput, '--claims', badClaims],
      ['--mode', 'round1', '--root', dir, '--input', goodInput, '--max-findings', '0'],
      ['--mode', 'round1', '--root', dir, '--input', goodInput, '--max-findings', '20abc'],
      ['--mode', 'round1', '--root', path.join(dir, 'missing-root'), '--input', goodInput],
      ['--mode', 'round1', '--root', dir, '--input', path.join(dir, 'missing.json')],
      ['--mode', 'round1', '--root', dir, '--input', goodInput, 'extra-positional'],
      ['--mode', 'cluster', '--input', goodInput],
      ['--mode', 'cluster', '--input', goodInput, '--surviving-judges', '0'],
      ['--unknown-flag'],
    ];
    for (const argv of cases) {
      const res = runInProcess([...argv, '--json']);
      assert.equal(res.exitCode, EXIT_CODES.ERROR, `Expected exit 4 for ${argv.join(' ')}`);
      const env = JSON.parse(res.stdout);
      assert.equal(env.schema, 1);
      assert.equal(env.status, 'ERROR');
    }
  });

  it('runs end-to-end via subprocess with exact exit codes 0, 1, and 4', () => {
    const dir = makeTempDir();
    writeFile(dir, 'src/a.mjs', 'const x = 1;\n');
    const okInput = writeFile(dir, 'ok.json', JSON.stringify({ schema: 1, findings: [] }));
    const badInput = writeFile(dir, 'bad.json', 'not json');
    const clusterInput = writeFile(
      dir,
      'cluster.json',
      JSON.stringify([
        { id: 'J1-1', seatId: 'seat-1', severity: 'P1', citation: { path: 'src/a.mjs', startLine: 1, endLine: 1 } },
        { id: 'J2-1', seatId: 'seat-2', severity: 'P1', citation: { path: 'src/a.mjs', startLine: 1, endLine: 1 } },
      ]),
    );

    const ok = runSubprocess(['--mode', 'round1', '--root', dir, '--input', okInput, '--json']);
    assert.equal(ok.status, EXIT_CODES.OK);
    assert.equal(JSON.parse(ok.stdout).status, 'CLEAN');

    const malformed = runSubprocess(['--mode', 'round1', '--root', dir, '--input', badInput, '--json']);
    assert.equal(malformed.status, EXIT_CODES.FAIL);
    const malEnv = JSON.parse(malformed.stdout);
    assert.equal(malEnv.status, 'MALFORMED_OUTPUT');
    assert.equal(malEnv.error.code, 'MALFORMED_OUTPUT');

    const badCluster = runSubprocess([
      '--mode', 'cluster',
      '--input', badInput,
      '--surviving-judges', '2',
      '--json',
    ]);
    assert.equal(badCluster.status, EXIT_CODES.FAIL);

    const clustered = runSubprocess([
      '--mode', 'cluster',
      '--input', clusterInput,
      '--surviving-judges', '3',
      '--json',
    ]);
    assert.equal(clustered.status, EXIT_CODES.OK);
    const clEnv = JSON.parse(clustered.stdout);
    assert.equal(clEnv.clusters.length, 1);
    assert.equal(clEnv.survivingJudges, 3);
    assert.equal(clEnv.clusters[0].tier, 'Majority');
    assert.equal(clEnv.clusters[0].contested, true);
    assert.equal(clEnv.accountedFor, 2);
    assert.equal(clEnv.totalVerified, 2);

    const oneSeatFile = writeFile(
      dir,
      'cluster-one.json',
      JSON.stringify([
        { id: 'J1-1', seatId: 'seat-1', severity: 'P1', citation: { path: 'src/a.mjs', startLine: 1, endLine: 1 } },
      ]),
    );
    const oneSeatRes = runSubprocess([
      '--mode', 'cluster',
      '--input', oneSeatFile,
      '--surviving-judges', '3',
      '--json',
    ]);
    assert.equal(oneSeatRes.status, EXIT_CODES.OK);
    const oneEnv = JSON.parse(oneSeatRes.stdout);
    assert.equal(oneEnv.survivingJudges, 3);
    assert.equal(oneEnv.clusters[0].tier, 'Single-Judge');
    assert.equal(oneEnv.clusters[0].contested, true);

    const cliErr = runSubprocess(['--mode', 'invalid']);
    assert.equal(cliErr.status, EXIT_CODES.ERROR);
  });
});

describe('reconcileRound2 & --mode cluster --round2', () => {
  function makeR2Envelope(evaluations, unverifiedRebuttals = []) {
    return {
      schema: 1,
      check: 'verify-citations',
      mode: 'round2',
      evaluations,
      unverifiedRebuttals,
    };
  }

  function makeCit(path = 'src/file.mjs', line = 1) {
    return { path, startLine: line, endLine: line, quote: 'const x = 1;' };
  }

  it('handles CONFIRMED, DOWNGRADED, MIXED_SEVERITY, LIKELY_FALSE_POSITIVE, and DISPUTED single-judge claims', () => {
    const findings = [
      { id: 'Jseat-4-R1-1', seatId: 'seat-4', severity: 'P1', citation: { path: 'a.mjs', startLine: 1, endLine: 1 } },
      { id: 'Jseat-2-R1-1', seatId: 'seat-2', severity: 'P1', citation: { path: 'b.mjs', startLine: 1, endLine: 1 } },
      { id: 'Jseat-2-R1-2', seatId: 'seat-2', severity: 'P1', citation: { path: 'c.mjs', startLine: 1, endLine: 1 } },
      { id: 'Jseat-2-R1-3', seatId: 'seat-2', severity: 'P2', citation: { path: 'd.mjs', startLine: 1, endLine: 1 } },
      { id: 'Jseat-2-R1-4', seatId: 'seat-2', severity: 'P2', citation: { path: 'e.mjs', startLine: 1, endLine: 1 } },
    ];
    const clustered = clusterFindings(findings, { survivingJudges: 3 });
    const round2Payloads = [
      makeR2Envelope([
        { seatId: 'seat-2', claimId: 'Jseat-4-R1-1', verdict: 'AGREE', rationale: 'Real bug.' },
        { seatId: 'seat-3', claimId: 'Jseat-4-R1-1', verdict: 'AGREE', rationale: 'Confirmed.' },
      ]),
      makeR2Envelope([
        { seatId: 'seat-3', claimId: 'Jseat-2-R1-1', verdict: 'DOWNGRADE', proposedSeverity: 'P2', citation: makeCit('b.mjs'), rationale: 'Moderate.' },
        { seatId: 'seat-4', claimId: 'Jseat-2-R1-1', verdict: 'DOWNGRADE', proposedSeverity: 'P2', citation: makeCit('b.mjs'), rationale: 'Moderate.' },
        { seatId: 'seat-3', claimId: 'Jseat-2-R1-2', verdict: 'AGREE', rationale: 'Still P1.' },
        { seatId: 'seat-4', claimId: 'Jseat-2-R1-2', verdict: 'DOWNGRADE', proposedSeverity: 'P2', citation: makeCit('c.mjs'), rationale: 'Lower.' },
        { seatId: 'seat-3', claimId: 'Jseat-2-R1-3', verdict: 'FALSE_POSITIVE', citation: makeCit('d.mjs'), rationale: 'Not reachable.' },
        { seatId: 'seat-4', claimId: 'Jseat-2-R1-3', verdict: 'FALSE_POSITIVE', citation: makeCit('d.mjs'), rationale: 'Guarded elsewhere.' },
        { seatId: 'seat-3', claimId: 'Jseat-2-R1-4', verdict: 'DOWNGRADE', proposedSeverity: 'P3', citation: makeCit('e.mjs'), rationale: 'Minor.' },
        { seatId: 'seat-4', claimId: 'Jseat-2-R1-4', verdict: 'FALSE_POSITIVE', citation: makeCit('e.mjs'), rationale: 'Disputed.' },
      ]),
    ];

    const res = reconcileRound2(clustered, round2Payloads);
    assert.equal(res.round2Reconciled, true);
    const byPath = new Map(res.clusters.map((c) => [c.path, c]));

    // 1. Single-Judge P1 with 2/2 AGREE -> CONFIRMED, postR2Contested false, R1 contested stays true.
    assert.equal(byPath.get('a.mjs').effectiveSeverity, 'P1');
    assert.equal(byPath.get('a.mjs').postR2Status, 'CONFIRMED');
    assert.equal(byPath.get('a.mjs').postR2Contested, false);
    assert.equal(byPath.get('a.mjs').contested, true);
    assert.equal(byPath.get('a.mjs').round2.summary, '2/2 peers agree');

    // 2. Single-Judge P1 with 2/2 DOWNGRADE -> P2 -> DOWNGRADED.
    assert.equal(byPath.get('b.mjs').effectiveSeverity, 'P2');
    assert.equal(byPath.get('b.mjs').postR2Status, 'DOWNGRADED');
    assert.equal(byPath.get('b.mjs').postR2Contested, true);
    assert.equal(byPath.get('b.mjs').round2.summary, '2/2 peers -> P2');

    // 3. Single-Judge P1 with 1 AGREE + 1 DOWNGRADE (to P2) -> effective P1, MIXED_SEVERITY.
    assert.equal(byPath.get('c.mjs').effectiveSeverity, 'P1');
    assert.equal(byPath.get('c.mjs').postR2Status, 'MIXED_SEVERITY');
    assert.equal(byPath.get('c.mjs').postR2Contested, true);
    assert.equal(byPath.get('c.mjs').round2.summary, '1 agree, 1 -> P2');

    // 4. Single-Judge P2 with 2/2 FALSE_POSITIVE -> LIKELY_FALSE_POSITIVE sorted last.
    assert.equal(byPath.get('d.mjs').effectiveSeverity, 'FALSE_POSITIVE');
    assert.equal(byPath.get('d.mjs').postR2Status, 'LIKELY_FALSE_POSITIVE');
    assert.equal(byPath.get('d.mjs').postR2Contested, true);
    assert.equal(byPath.get('d.mjs').round2.summary, '2/2 peers false positive');
    assert.equal(res.clusters[res.clusters.length - 1].path, 'd.mjs');

    // 5. Single-Judge P2 with 1 DOWNGRADE -> P3 + 1 FALSE_POSITIVE -> upper-median P2, DISPUTED.
    assert.equal(byPath.get('e.mjs').effectiveSeverity, 'P2');
    assert.equal(byPath.get('e.mjs').postR2Status, 'DISPUTED');
    assert.equal(byPath.get('e.mjs').postR2Contested, true);
    assert.equal(byPath.get('e.mjs').round2.summary, '1 -> P3, 1 false positive');

    // Verify deterministic sort: P1 confirmed/mixed before P2 downgraded/disputed before FP.
    assert.deepEqual(
      res.clusters.map((c) => c.path),
      ['a.mjs', 'c.mjs', 'b.mjs', 'e.mjs', 'd.mjs'],
    );
  });

  it('handles cross-author mutual FALSE_POSITIVE and unanimous cross-author DOWNGRADE', () => {
    const findings = [
      { id: 'Jseat-1-R1-1', seatId: 'seat-1', severity: 'P1', citation: { path: 'fp.mjs', startLine: 1, endLine: 1 } },
      { id: 'Jseat-2-R1-1', seatId: 'seat-2', severity: 'P1', citation: { path: 'fp.mjs', startLine: 1, endLine: 1 } },
      { id: 'Jseat-1-R1-2', seatId: 'seat-1', severity: 'P1', citation: { path: 'dg.mjs', startLine: 5, endLine: 5 } },
      { id: 'Jseat-2-R1-2', seatId: 'seat-2', severity: 'P1', citation: { path: 'dg.mjs', startLine: 5, endLine: 5 } },
    ];
    const clustered = clusterFindings(findings, { survivingJudges: 2 });
    const res = reconcileRound2(clustered, [
      makeR2Envelope([
        { seatId: 'seat-1', claimId: 'Jseat-2-R1-1', verdict: 'FALSE_POSITIVE', citation: makeCit('fp.mjs'), rationale: 'Refuted.' },
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-1', verdict: 'FALSE_POSITIVE', citation: makeCit('fp.mjs'), rationale: 'Refuted.' },
        { seatId: 'seat-1', claimId: 'Jseat-2-R1-2', verdict: 'DOWNGRADE', proposedSeverity: 'P2', citation: makeCit('dg.mjs', 5), rationale: 'Moderate.' },
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-2', verdict: 'DOWNGRADE', proposedSeverity: 'P2', citation: makeCit('dg.mjs', 5), rationale: 'Moderate.' },
      ]),
    ]);
    const byPath = new Map(res.clusters.map((c) => [c.path, c]));

    assert.equal(byPath.get('fp.mjs').postR2Status, 'DISPUTED');
    assert.equal(byPath.get('fp.mjs').postR2Contested, true);
    assert.equal(byPath.get('fp.mjs').round2.summary, 'cross-author: 2/2 false positive');

    assert.equal(byPath.get('dg.mjs').effectiveSeverity, 'P2');
    assert.equal(byPath.get('dg.mjs').postR2Status, 'DOWNGRADED');
    assert.equal(byPath.get('dg.mjs').postR2Contested, true);
    assert.equal(byPath.get('dg.mjs').round2.summary, 'cross-author: 2/2 -> P2');
  });

  it('preserves higher-severity author position on lesser cross-author DOWNGRADE, raises on cross-author AGREE, and treats uncovered FP as DISPUTED', () => {
    const findings = [
      // seat-1 P0 + seat-2 overlapping P2; seat-2 AGREEs P0, seat-1 DOWNGRADEs only P2->P3.
      { id: 'Jseat-1-R1-1', seatId: 'seat-1', severity: 'P0', citation: { path: 'ca-dg.mjs', startLine: 1, endLine: 2 } },
      { id: 'Jseat-2-R1-1', seatId: 'seat-2', severity: 'P2', citation: { path: 'ca-dg.mjs', startLine: 2, endLine: 2 } },
      // seat-1 P0 + seat-2/seat-3 overlapping P2; all cross-author verdicts AGREE.
      { id: 'Jseat-1-R1-2', seatId: 'seat-1', severity: 'P0', citation: { path: 'ca-ag.mjs', startLine: 1, endLine: 2 } },
      { id: 'Jseat-2-R1-2', seatId: 'seat-2', severity: 'P2', citation: { path: 'ca-ag.mjs', startLine: 2, endLine: 2 } },
      { id: 'Jseat-3-R1-2', seatId: 'seat-3', severity: 'P2', citation: { path: 'ca-ag.mjs', startLine: 1, endLine: 1 } },
      // seat-1 overlapping P0 and P3; peer seat-2 submits FALSE_POSITIVE on P3 ONLY (no eval of P0).
      { id: 'Jseat-1-R1-3', seatId: 'seat-1', severity: 'P0', citation: { path: 'partial-fp.mjs', startLine: 10, endLine: 12 } },
      { id: 'Jseat-1-R1-4', seatId: 'seat-1', severity: 'P3', citation: { path: 'partial-fp.mjs', startLine: 11, endLine: 12 } },
    ];
    const clustered = clusterFindings(findings, { survivingJudges: 3 });
    const res = reconcileRound2(clustered, [
      makeR2Envelope([
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-1', verdict: 'AGREE', rationale: 'P0 confirmed.' },
        { seatId: 'seat-1', claimId: 'Jseat-2-R1-1', verdict: 'DOWNGRADE', proposedSeverity: 'P3', citation: makeCit('ca-dg.mjs', 2), rationale: 'P2 is minor.' },
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-2', verdict: 'AGREE', rationale: 'P0 confirmed.' },
        { seatId: 'seat-3', claimId: 'Jseat-1-R1-2', verdict: 'AGREE', rationale: 'P0 confirmed.' },
        { seatId: 'seat-1', claimId: 'Jseat-2-R1-2', verdict: 'AGREE', rationale: 'Agree.' },
        { seatId: 'seat-1', claimId: 'Jseat-3-R1-2', verdict: 'AGREE', rationale: 'Agree.' },
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-4', verdict: 'FALSE_POSITIVE', citation: makeCit('partial-fp.mjs', 11), rationale: 'P3 refuted only.' },
      ]),
    ]);
    const byPath = new Map(res.clusters.map((c) => [c.path, c]));

    assert.equal(byPath.get('ca-dg.mjs').effectiveSeverity, 'P0');
    assert.equal(byPath.get('ca-dg.mjs').postR2Status, 'MIXED_SEVERITY');
    assert.equal(byPath.get('ca-dg.mjs').postR2Contested, true);

    assert.equal(byPath.get('ca-ag.mjs').effectiveSeverity, 'P0');
    assert.equal(byPath.get('ca-ag.mjs').postR2Status, 'CONFIRMED');
    assert.equal(byPath.get('ca-ag.mjs').postR2Contested, false);

    assert.equal(byPath.get('partial-fp.mjs').effectiveSeverity, 'P0');
    assert.equal(byPath.get('partial-fp.mjs').postR2Status, 'DISPUTED');
    assert.equal(byPath.get('partial-fp.mjs').postR2Contested, true);
    assert.equal(byPath.get('partial-fp.mjs').round2.peerVerdicts[0].isPartialFalsePositive, true);
    assert.match(byPath.get('partial-fp.mjs').round2.summary, /partial false positive/);
  });

  it('counts cross-author DOWNGRADE above r1Sev and requires coverage for peer AGREE/DOWNGRADE and full-cluster FP', () => {
    const findings = [
      // seat-1 P0 + seat-2/seat-3 overlapping P2; seats 2 & 3 DOWNGRADE P0->P1 (still > P2).
      { id: 'Jseat-1-R1-10', seatId: 'seat-1', severity: 'P0', citation: { path: 'ca-dg-up.mjs', startLine: 1, endLine: 2 } },
      { id: 'Jseat-2-R1-10', seatId: 'seat-2', severity: 'P2', citation: { path: 'ca-dg-up.mjs', startLine: 2, endLine: 2 } },
      { id: 'Jseat-3-R1-10', seatId: 'seat-3', severity: 'P2', citation: { path: 'ca-dg-up.mjs', startLine: 1, endLine: 1 } },
      // seat-1 overlapping P0 and P2; seats 2 & 3 AGREE with P2 ONLY (P0 omitted).
      { id: 'Jseat-1-R1-11', seatId: 'seat-1', severity: 'P0', citation: { path: 'partial-agree.mjs', startLine: 10, endLine: 12 } },
      { id: 'Jseat-1-R1-12', seatId: 'seat-1', severity: 'P2', citation: { path: 'partial-agree.mjs', startLine: 11, endLine: 12 } },
      // seat-1 overlapping P0 and P1; peer seat-2 refutes P0 ONLY (P1 unrefuted).
      { id: 'Jseat-1-R1-13', seatId: 'seat-1', severity: 'P0', citation: { path: 'fp-misses-p1.mjs', startLine: 20, endLine: 22 } },
      { id: 'Jseat-1-R1-14', seatId: 'seat-1', severity: 'P1', citation: { path: 'fp-misses-p1.mjs', startLine: 21, endLine: 22 } },
    ];
    const clustered = clusterFindings(findings, { survivingJudges: 3 });
    const res = reconcileRound2(clustered, [
      makeR2Envelope([
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-10', verdict: 'DOWNGRADE', proposedSeverity: 'P1', citation: makeCit('ca-dg-up.mjs', 1), rationale: 'P1.' },
        { seatId: 'seat-3', claimId: 'Jseat-1-R1-10', verdict: 'DOWNGRADE', proposedSeverity: 'P1', citation: makeCit('ca-dg-up.mjs', 1), rationale: 'P1.' },
        { seatId: 'seat-1', claimId: 'Jseat-2-R1-10', verdict: 'AGREE', rationale: 'Agree.' },
        { seatId: 'seat-1', claimId: 'Jseat-3-R1-10', verdict: 'AGREE', rationale: 'Agree.' },
        { seatId: 'seat-2', claimId: 'Jseat-3-R1-10', verdict: 'AGREE', rationale: 'Agree.' },
        { seatId: 'seat-3', claimId: 'Jseat-2-R1-10', verdict: 'AGREE', rationale: 'Agree.' },
        // Partial AGREE on P2 only (P0 omitted).
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-12', verdict: 'AGREE', rationale: 'P2 ok.' },
        { seatId: 'seat-3', claimId: 'Jseat-1-R1-12', verdict: 'AGREE', rationale: 'P2 ok.' },
        // Peer FP covers P0 but misses overlapping P1.
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-13', verdict: 'FALSE_POSITIVE', citation: makeCit('fp-misses-p1.mjs', 20), rationale: 'P0 refuted.' },
      ]),
    ]);
    const byPath = new Map(res.clusters.map((c) => [c.path, c]));

    assert.equal(byPath.get('ca-dg-up.mjs').effectiveSeverity, 'P1');
    assert.equal(byPath.get('ca-dg-up.mjs').postR2Status, 'DOWNGRADED');
    assert.equal(byPath.get('ca-dg-up.mjs').postR2Contested, true);

    assert.equal(byPath.get('partial-agree.mjs').effectiveSeverity, 'P0');
    assert.equal(byPath.get('partial-agree.mjs').postR2Status, 'NOT_CROSS_EXAMINED');
    assert.equal(byPath.get('partial-agree.mjs').postR2Contested, true);
    assert.equal(byPath.get('partial-agree.mjs').round2.peerVerdicts[0].isPartialVote, true);
    assert.match(byPath.get('partial-agree.mjs').round2.summary, /partial coverage/);

    assert.notEqual(byPath.get('fp-misses-p1.mjs').effectiveSeverity, 'FALSE_POSITIVE');
    assert.equal(byPath.get('fp-misses-p1.mjs').postR2Status, 'DISPUTED');
    assert.equal(byPath.get('fp-misses-p1.mjs').postR2Contested, true);
    assert.equal(byPath.get('fp-misses-p1.mjs').round2.peerVerdicts[0].isPartialFalsePositive, true);
    assert.match(byPath.get('fp-misses-p1.mjs').round2.summary, /partial false positive/);
  });

  it('counts partial peer support against LIKELY_FALSE_POSITIVE and requires DOWNGRADE to cover every more severe claim', () => {
    const findings = [
      // seat-1 overlapping P0 & P1; seat-2 refutes both; seat-3 AGREEs with P1 only.
      { id: 'Jseat-1-R1-20', seatId: 'seat-1', severity: 'P0', citation: { path: 'partial-sup-fp.mjs', startLine: 1, endLine: 2 } },
      { id: 'Jseat-1-R1-21', seatId: 'seat-1', severity: 'P1', citation: { path: 'partial-sup-fp.mjs', startLine: 2, endLine: 2 } },
      // seat-1 overlapping P0 & P1; seat-2 & seat-3 DOWNGRADE P0->P3 only (P1 omitted).
      { id: 'Jseat-1-R1-22', seatId: 'seat-1', severity: 'P0', citation: { path: 'dg-misses-p1.mjs', startLine: 10, endLine: 12 } },
      { id: 'Jseat-1-R1-23', seatId: 'seat-1', severity: 'P1', citation: { path: 'dg-misses-p1.mjs', startLine: 11, endLine: 12 } },
    ];
    const clustered = clusterFindings(findings, { survivingJudges: 3 });
    const res = reconcileRound2(clustered, [
      makeR2Envelope([
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-20', verdict: 'FALSE_POSITIVE', citation: makeCit('partial-sup-fp.mjs', 1), rationale: 'FP P0.' },
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-21', verdict: 'FALSE_POSITIVE', citation: makeCit('partial-sup-fp.mjs', 2), rationale: 'FP P1.' },
        { seatId: 'seat-3', claimId: 'Jseat-1-R1-21', verdict: 'AGREE', rationale: 'P1 is real.' },
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-22', verdict: 'DOWNGRADE', proposedSeverity: 'P3', citation: makeCit('dg-misses-p1.mjs', 10), rationale: 'P0->P3.' },
        { seatId: 'seat-3', claimId: 'Jseat-1-R1-22', verdict: 'DOWNGRADE', proposedSeverity: 'P3', citation: makeCit('dg-misses-p1.mjs', 10), rationale: 'P0->P3.' },
      ]),
    ]);
    const byPath = new Map(res.clusters.map((c) => [c.path, c]));

    assert.equal(byPath.get('partial-sup-fp.mjs').effectiveSeverity, 'P0');
    assert.equal(byPath.get('partial-sup-fp.mjs').postR2Status, 'DISPUTED');
    assert.equal(byPath.get('partial-sup-fp.mjs').postR2Contested, true);

    assert.equal(byPath.get('dg-misses-p1.mjs').effectiveSeverity, 'P0');
    assert.equal(byPath.get('dg-misses-p1.mjs').postR2Status, 'NOT_CROSS_EXAMINED');
    assert.equal(byPath.get('dg-misses-p1.mjs').postR2Contested, true);
    assert.equal(byPath.get('dg-misses-p1.mjs').round2.peerVerdicts[0].isPartialVote, true);
    assert.match(byPath.get('dg-misses-p1.mjs').round2.summary, /partial coverage/);
  });

  it('requires coverage on cross-author DOWNGRADE and floors position at author own severity', () => {
    const findings = [
      // seat-1 reports P0+P1, seat-2 & seat-3 report P2 and downgrade ONLY P0->P3 (omitting P1).
      { id: 'Jseat-1-R1-30', seatId: 'seat-1', severity: 'P0', citation: { path: 'ca-dg-partial.mjs', startLine: 1, endLine: 2 } },
      { id: 'Jseat-1-R1-31', seatId: 'seat-1', severity: 'P1', citation: { path: 'ca-dg-partial.mjs', startLine: 2, endLine: 2 } },
      { id: 'Jseat-2-R1-30', seatId: 'seat-2', severity: 'P2', citation: { path: 'ca-dg-partial.mjs', startLine: 1, endLine: 1 } },
      { id: 'Jseat-3-R1-30', seatId: 'seat-3', severity: 'P2', citation: { path: 'ca-dg-partial.mjs', startLine: 2, endLine: 2 } },
      // seat-1 reports P1, seat-2 reports P2 and downgrades P1->P3, non-author seat-3 downgrades both to P3.
      { id: 'Jseat-1-R1-32', seatId: 'seat-1', severity: 'P1', citation: { path: 'ca-dg-floor.mjs', startLine: 10, endLine: 12 } },
      { id: 'Jseat-2-R1-32', seatId: 'seat-2', severity: 'P2', citation: { path: 'ca-dg-floor.mjs', startLine: 11, endLine: 12 } },
    ];
    const clustered = clusterFindings(findings, { survivingJudges: 3 });
    const res = reconcileRound2(clustered, [
      makeR2Envelope([
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-30', verdict: 'DOWNGRADE', proposedSeverity: 'P3', citation: makeCit('ca-dg-partial.mjs', 1), rationale: 'P0->P3.' },
        { seatId: 'seat-3', claimId: 'Jseat-1-R1-30', verdict: 'DOWNGRADE', proposedSeverity: 'P3', citation: makeCit('ca-dg-partial.mjs', 1), rationale: 'P0->P3.' },
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-32', verdict: 'DOWNGRADE', proposedSeverity: 'P3', citation: makeCit('ca-dg-floor.mjs', 10), rationale: 'P1->P3.' },
        { seatId: 'seat-3', claimId: 'Jseat-1-R1-32', verdict: 'DOWNGRADE', proposedSeverity: 'P3', citation: makeCit('ca-dg-floor.mjs', 10), rationale: 'P1->P3.' },
        { seatId: 'seat-3', claimId: 'Jseat-2-R1-32', verdict: 'DOWNGRADE', proposedSeverity: 'P3', citation: makeCit('ca-dg-floor.mjs', 11), rationale: 'P2->P3.' },
      ]),
    ]);
    const byPath = new Map(res.clusters.map((c) => [c.path, c]));

    const partial = byPath.get('ca-dg-partial.mjs');
    assert.equal(partial.effectiveSeverity, 'P2');
    assert.equal(partial.postR2Status, 'NOT_CROSS_EXAMINED');
    assert.equal(partial.round2.crossAuthorVerdicts[0].isPartialVote, true);
    assert.equal(partial.round2.crossAuthorVerdicts[1].isPartialVote, true);
    assert.match(partial.round2.summary, /partial coverage/);

    const floored = byPath.get('ca-dg-floor.mjs');
    assert.equal(floored.effectiveSeverity, 'P2');
    assert.equal(floored.postR2Status, 'DOWNGRADED');
    assert.equal(floored.postR2Contested, true);
    assert.equal(floored.round2.crossAuthorVerdicts[0].isPartialVote, false);
  });

  it('deduplicates multi-claim consensus cross-author verdicts and preserves highest confirmed claim severity', () => {
    const findings = [
      // Consensus cluster (all 3 seats authored a claim).
      { id: 'Jseat-2-R1-8', seatId: 'seat-2', severity: 'P2', citation: { path: 'pw.mjs', startLine: 419, endLine: 422 } },
      { id: 'Jseat-3-R1-8', seatId: 'seat-3', severity: 'P1', citation: { path: 'pw.mjs', startLine: 420, endLine: 422 } },
      { id: 'Jseat-4-R1-8', seatId: 'seat-4', severity: 'P2', citation: { path: 'pw.mjs', startLine: 419, endLine: 420 } },
      // Multi-claim cluster: author holds P0 and overlapping P3.
      { id: 'Jseat-3-R1-1', seatId: 'seat-3', severity: 'P0', citation: { path: 'mix-fp.mjs', startLine: 10, endLine: 12 } },
      { id: 'Jseat-3-R1-2', seatId: 'seat-3', severity: 'P3', citation: { path: 'mix-fp.mjs', startLine: 11, endLine: 12 } },
      // Multi-claim cluster: author holds P0 and overlapping P2.
      { id: 'Jseat-3-R1-3', seatId: 'seat-3', severity: 'P0', citation: { path: 'mix-dg.mjs', startLine: 10, endLine: 12 } },
      { id: 'Jseat-3-R1-4', seatId: 'seat-3', severity: 'P2', citation: { path: 'mix-dg.mjs', startLine: 11, endLine: 12 } },
    ];
    const clustered = clusterFindings(findings, { survivingJudges: 3 });
    const payload = makeR2Envelope([
      { seatId: 'seat-2', claimId: 'Jseat-3-R1-8', verdict: 'DOWNGRADE', proposedSeverity: 'P2', citation: makeCit('pw.mjs', 420), rationale: 'P2.' },
      { seatId: 'seat-2', claimId: 'Jseat-4-R1-8', verdict: 'AGREE', rationale: 'Agree P2.' },
      { seatId: 'seat-3', claimId: 'Jseat-2-R1-8', verdict: 'AGREE', rationale: 'Agree.' },
      { seatId: 'seat-3', claimId: 'Jseat-4-R1-8', verdict: 'AGREE', rationale: 'Agree.' },
      { seatId: 'seat-4', claimId: 'Jseat-2-R1-8', verdict: 'AGREE', rationale: 'Agree.' },
      { seatId: 'seat-4', claimId: 'Jseat-3-R1-8', verdict: 'DOWNGRADE', proposedSeverity: 'P2', citation: makeCit('pw.mjs', 420), rationale: 'P2.' },
      // Peer confirms P0, rejects overlapping P3.
      { seatId: 'seat-2', claimId: 'Jseat-3-R1-1', verdict: 'AGREE', rationale: 'Real P0.' },
      { seatId: 'seat-2', claimId: 'Jseat-3-R1-2', verdict: 'FALSE_POSITIVE', citation: makeCit('mix-fp.mjs', 11), rationale: 'Nit is wrong.' },
      // Peer confirms P0, downgrades overlapping P2 -> P3.
      { seatId: 'seat-2', claimId: 'Jseat-3-R1-3', verdict: 'AGREE', rationale: 'Real P0.' },
      { seatId: 'seat-2', claimId: 'Jseat-3-R1-4', verdict: 'DOWNGRADE', proposedSeverity: 'P3', citation: makeCit('mix-dg.mjs', 11), rationale: 'Minor.' },
    ]);
    // Duplicate payload entry should not double-count.
    const res = reconcileRound2(clustered, [payload, payload]);
    const byPath = new Map(res.clusters.map((c) => [c.path, c]));

    const pw = byPath.get('pw.mjs');
    assert.equal(pw.effectiveSeverity, 'P2');
    assert.equal(pw.postR2Status, 'DOWNGRADED');
    assert.equal(pw.round2.peerVerdicts.length, 0);
    assert.equal(pw.round2.crossAuthorVerdicts.length, 3);
    assert.equal(pw.round2.summary, 'cross-author: 1 agree, 2 -> P2');

    const mixFp = byPath.get('mix-fp.mjs');
    assert.equal(mixFp.effectiveSeverity, 'P0');
    assert.equal(mixFp.postR2Status, 'DISPUTED');
    assert.equal(mixFp.postR2Contested, true);
    assert.equal(mixFp.round2.peerVerdicts[0].verdict, 'AGREE');
    assert.equal(mixFp.round2.peerVerdicts[0].hasFalsePositive, true);
    assert.equal(mixFp.round2.summary, '1/1 peers agree (partial false positive)');

    const mixDg = byPath.get('mix-dg.mjs');
    assert.equal(mixDg.effectiveSeverity, 'P0');
    assert.equal(mixDg.postR2Status, 'CONFIRMED');
    assert.equal(mixDg.round2.peerVerdicts[0].verdict, 'AGREE');
    assert.equal(mixDg.round2.peerVerdicts[0].agreedSeverity, 'P0');
    assert.equal(mixDg.round2.summary, '1/1 peers agree');
  });

  it('uses upper-median tie-breaking on even severity vote counts', () => {
    const findings = [
      { id: 'Jseat-1-R1-1', seatId: 'seat-1', severity: 'P0', citation: { path: 'tie.mjs', startLine: 1, endLine: 1 } },
    ];
    const clustered = clusterFindings(findings, { survivingJudges: 2 });
    const res = reconcileRound2(clustered, [
      makeR2Envelope([
        { seatId: 'seat-2', claimId: 'Jseat-1-R1-1', verdict: 'DOWNGRADE', proposedSeverity: 'P3', citation: makeCit('tie.mjs'), rationale: 'Dissenter.' },
      ]),
    ]);
    assert.equal(res.clusters[0].effectiveSeverity, 'P0');
    assert.equal(res.clusters[0].postR2Status, 'MIXED_SEVERITY');
    assert.equal(res.clusters[0].postR2Contested, true);
  });

  it('handles NOT_CROSS_EXAMINED clusters and keeps unverifiedRebuttals-only clusters NOT_CROSS_EXAMINED', () => {
    const findings = [
      { id: 'Jseat-3-R1-18', seatId: 'seat-3', severity: 'P3', citation: { path: 'AGENTS.md', startLine: 4, endLine: 4 } },
      { id: 'Jseat-2-R1-9', seatId: 'seat-2', severity: 'P1', citation: { path: 'guard.mjs', startLine: 10, endLine: 10 } },
    ];
    const clustered = clusterFindings(findings, { survivingJudges: 3 });
    const res = reconcileRound2(clustered, [
      makeR2Envelope(
        [],
        [
          {
            seatId: 'seat-3',
            claimId: 'Jseat-2-R1-9',
            verdict: 'FALSE_POSITIVE',
            proposedSeverity: null,
            reasonCode: 'QUOTE_MISMATCH',
          },
        ],
      ),
    ]);
    const byPath = new Map(res.clusters.map((c) => [c.path, c]));

    const agents = byPath.get('AGENTS.md');
    assert.equal(agents.location, 'AGENTS.md:4');
    assert.equal(agents.effectiveSeverity, 'P3');
    assert.equal(agents.postR2Status, 'NOT_CROSS_EXAMINED');
    assert.equal(agents.postR2Contested, false);
    assert.equal(agents.round2.summary, 'not cross-examined');

    const guard = byPath.get('guard.mjs');
    assert.equal(guard.effectiveSeverity, 'P1');
    assert.equal(guard.postR2Status, 'NOT_CROSS_EXAMINED');
    assert.equal(guard.postR2Contested, false);
    assert.equal(guard.round2.unverifiedRebuttals.length, 1);
    assert.equal(guard.round2.unverifiedRebuttals[0].reasonCode, 'QUOTE_MISMATCH');
    assert.equal(guard.round2.counts.unverifiedRebuttals, 1);
    assert.equal(guard.round2.summary, 'not cross-examined, 1 unverified rebuttal(s)');
  });

  it('rejects unverified, malformed, missing-seatId, unknown-claim, uncited, non-strict downgrade, and oversized --round2 inputs with exit 4', () => {
    const dir = makeTempDir();
    const findings = [
      { id: 'Jseat-1-R1-1', seatId: 'seat-1', severity: 'P2', citation: { path: 'src/a.mjs', startLine: 1, endLine: 1 } },
    ];
    const clustered = clusterFindings(findings, { survivingJudges: 2 });

    const invalidPayloads = [
      ['bare array', []],
      ['raw judge output missing check/mode', { schema: 1, evaluations: [] }],
      ['missing seatId', makeR2Envelope([{ claimId: 'Jseat-1-R1-1', verdict: 'AGREE', rationale: 'ok' }])],
      ['unknown claimId', makeR2Envelope([{ seatId: 'seat-2', claimId: 'Jseat-9-R1-9', verdict: 'AGREE', rationale: 'ok' }])],
      ['self-review', makeR2Envelope([{ seatId: 'seat-1', claimId: 'Jseat-1-R1-1', verdict: 'AGREE', rationale: 'self' }])],
      ['uncited FALSE_POSITIVE', makeR2Envelope([{ seatId: 'seat-2', claimId: 'Jseat-1-R1-1', verdict: 'FALSE_POSITIVE', rationale: 'no cite' }])],
      ['uncited DOWNGRADE', makeR2Envelope([{ seatId: 'seat-2', claimId: 'Jseat-1-R1-1', verdict: 'DOWNGRADE', proposedSeverity: 'P3', rationale: 'no cite' }])],
      ['non-strict DOWNGRADE equal', makeR2Envelope([{ seatId: 'seat-2', claimId: 'Jseat-1-R1-1', verdict: 'DOWNGRADE', proposedSeverity: 'P2', citation: makeCit('src/a.mjs'), rationale: 'equal' }])],
      ['non-strict DOWNGRADE upgrade', makeR2Envelope([{ seatId: 'seat-2', claimId: 'Jseat-1-R1-1', verdict: 'DOWNGRADE', proposedSeverity: 'P1', citation: makeCit('src/a.mjs'), rationale: 'upgrade' }])],
      ['unknown unverifiedRebuttal claimId', makeR2Envelope([], [{ seatId: 'seat-2', claimId: 'Jseat-9-R1-9', reasonCode: 'QUOTE_MISMATCH' }])],
      ['unverifiedRebuttal missing seatId', makeR2Envelope([], [{ claimId: 'Jseat-1-R1-1', reasonCode: 'QUOTE_MISMATCH' }])],
      ['unverifiedRebuttal self-review', makeR2Envelope([], [{ seatId: 'seat-1', claimId: 'Jseat-1-R1-1', reasonCode: 'QUOTE_MISMATCH' }])],
    ];
    for (const [label, payload] of invalidPayloads) {
      assert.throws(
        () => reconcileRound2(clustered, [payload]),
        (err) => err.code === 'INVALID_ROUND2' && err.exitCode === EXIT_CODES.ERROR,
        `Expected INVALID_ROUND2 (exit 4) for ${label}`,
      );
    }

    // Distinct seats submitting the same claimId+reasonCode unverified rebuttal are both kept.
    const twoUnverified = reconcileRound2(
      clusterFindings(
        [{ id: 'Jseat-1-R1-1', seatId: 'seat-1', severity: 'P2', citation: { path: 'src/a.mjs', startLine: 1, endLine: 1 } }],
        { survivingJudges: 3 },
      ),
      [
        makeR2Envelope([], [
          { seatId: 'seat-2', claimId: 'Jseat-1-R1-1', reasonCode: 'QUOTE_MISMATCH' },
          { seatId: 'seat-3', claimId: 'Jseat-1-R1-1', reasonCode: 'QUOTE_MISMATCH' },
        ]),
      ],
    );
    assert.equal(twoUnverified.clusters[0].round2.unverifiedRebuttals.length, 2);

    // Duplicate finding id across cluster input rejected with INVALID_ROUND2.
    const dupIdClustered = clusterFindings(
      [
        { id: 'Jseat-1-R1-1', seatId: 'seat-1', severity: 'P1', citation: { path: 'src/a.mjs', startLine: 1, endLine: 1 } },
        { id: 'Jseat-1-R1-1', seatId: 'seat-2', severity: 'P2', citation: { path: 'src/b.mjs', startLine: 1, endLine: 1 } },
      ],
      { survivingJudges: 2 },
    );
    assert.throws(
      () => reconcileRound2(dupIdClustered, [makeR2Envelope([])]),
      (err) => err.code === 'INVALID_ROUND2' && err.exitCode === EXIT_CODES.ERROR,
    );

    // Finding missing id rejected when Round 2 payloads are supplied.
    const noIdClustered = clusterFindings(
      [{ seatId: 'seat-1', severity: 'P1', citation: { path: 'src/a.mjs', startLine: 1, endLine: 1 } }],
      { survivingJudges: 2 },
    );
    assert.throws(
      () => reconcileRound2(noIdClustered, [makeR2Envelope([])]),
      (err) => err.code === 'INVALID_ROUND2' && err.exitCode === EXIT_CODES.ERROR,
    );

    // Oversized --round2 file (> MAX_TEXT_BLOB_BYTES) fails with exit 4 INVALID_ROUND2 (never exit 1).
    const clusterFile = writeFile(dir, 'verified.json', JSON.stringify(findings));
    const hugeR2 = writeFile(dir, 'huge-r2.json', Buffer.alloc(MAX_TEXT_BLOB_BYTES + 1, 0x20));
    const hugeRes = runInProcess([
      '--mode', 'cluster',
      '--input', clusterFile,
      '--surviving-judges', '2',
      '--round2', hugeR2,
      '--json',
    ]);
    assert.equal(hugeRes.exitCode, EXIT_CODES.ERROR);
    assert.equal(JSON.parse(hugeRes.stdout).error.code, 'INVALID_ROUND2');
  });

  it('supports repeatable --round2 on CLI --mode cluster and rejects invalid usages with exit 4', () => {
    const dir = makeTempDir();
    const clusterFile = writeFile(
      dir,
      'verified.json',
      JSON.stringify([
        { id: 'Jseat-1-R1-1', seatId: 'seat-1', severity: 'P1', citation: { path: 'src/a.mjs', startLine: 1, endLine: 2 } },
        { id: 'Jseat-2-R1-1', seatId: 'seat-2', severity: 'P2', citation: { path: 'src/b.mjs', startLine: 3, endLine: 3 } },
      ]),
    );
    const r2Seat1 = writeFile(
      dir,
      'r2-seat1.json',
      JSON.stringify(
        makeR2Envelope([
          { seatId: 'seat-1', claimId: 'Jseat-2-R1-1', verdict: 'FALSE_POSITIVE', citation: makeCit('src/b.mjs', 3), rationale: 'Bad claim.' },
        ]),
      ),
    );
    const r2Seat2 = writeFile(
      dir,
      'r2-seat2.json',
      JSON.stringify(
        makeR2Envelope([
          { seatId: 'seat-2', claimId: 'Jseat-1-R1-1', verdict: 'AGREE', rationale: 'Confirmed.' },
        ]),
      ),
    );
    const badR2 = writeFile(dir, 'bad-r2.json', '{not json');

    // Without --round2: backward-compatible output without round2Reconciled.
    const plainRes = runInProcess([
      '--mode', 'cluster',
      '--input', clusterFile,
      '--surviving-judges', '2',
      '--json',
    ]);
    assert.equal(plainRes.exitCode, EXIT_CODES.OK);
    const plainEnv = JSON.parse(plainRes.stdout);
    assert.equal(plainEnv.round2Reconciled, undefined);
    assert.equal(plainEnv.clusters[0].effectiveSeverity, undefined);

    // With repeatable --round2: exit 0 and reconciled fields present.
    const recRes = runSubprocess([
      '--mode', 'cluster',
      '--input', clusterFile,
      '--surviving-judges', '2',
      '--round2', r2Seat1,
      '--round2', r2Seat2,
      '--json',
    ]);
    assert.equal(recRes.status, EXIT_CODES.OK);
    const recEnv = JSON.parse(recRes.stdout);
    assert.equal(recEnv.round2Reconciled, true);
    assert.match(recEnv.summary, /round2 reconciled/);
    assert.equal(recEnv.clusters[0].path, 'src/a.mjs');
    assert.equal(recEnv.clusters[0].postR2Status, 'CONFIRMED');
    assert.equal(recEnv.clusters[1].path, 'src/b.mjs');
    assert.equal(recEnv.clusters[1].postR2Status, 'LIKELY_FALSE_POSITIVE');

    // Malformed --round2 JSON -> exit 4 INVALID_ROUND2.
    const badJsonRes = runInProcess([
      '--mode', 'cluster',
      '--input', clusterFile,
      '--surviving-judges', '2',
      '--round2', badR2,
      '--json',
    ]);
    assert.equal(badJsonRes.exitCode, EXIT_CODES.ERROR);
    assert.equal(JSON.parse(badJsonRes.stdout).error.code, 'INVALID_ROUND2');

    // --round2 with --mode round1 or --mode round2 -> exit 4 INVALID_ARGS.
    writeFile(dir, 'src/a.mjs', 'const x = 1;\n');
    const r1In = writeFile(dir, 'r1.json', JSON.stringify({ schema: 1, findings: [] }));
    const claimsIn = writeFile(dir, 'claims.json', JSON.stringify([]));
    for (const args of [
      ['--mode', 'round1', '--root', dir, '--input', r1In, '--round2', r2Seat1, '--json'],
      ['--mode', 'round2', '--root', dir, '--input', r1In, '--claims', claimsIn, '--round2', r2Seat1, '--json'],
    ]) {
      const errRes = runInProcess(args);
      assert.equal(errRes.exitCode, EXIT_CODES.ERROR);
      assert.equal(JSON.parse(errRes.stdout).error.code, 'INVALID_ARGS');
    }
  });
});

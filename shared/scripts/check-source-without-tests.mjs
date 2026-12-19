import {
  EXIT_CODES,
  GIT_DIFF_SUFFIX,
  GuardError,
  MAX_TEXT_BLOB_BYTES,
  buildJsonEnvelope,
  classifyFile,
  cmpStr,
  detectLanguage,
  emitErrorResult,
  emitResult,
  findRustTestRanges,
  getFileBufferAtRef,
  getFileModesAtRef,
  isMainModule,
  listChangedFiles,
  loadConfig,
  parseArgs,
  resolveBaseHead,
  resolveRepoContext,
  runGit,
  sanitizeSingleLine,
} from './test-guards-lib.mjs';

const CHECK_NAME = 'check-source-without-tests';
const HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const USAGE = `Usage: node shared/scripts/check-source-without-tests.mjs --base <ref> [options]

Warns (non-blocking exit 0, status "WARN") when source files are added,
modified, or type-changed without any test file changing.

Options:
  --base <ref>       Base git ref to compare against (required)
  --head <ref>       Head git ref to compare (default: HEAD)
  --exact-base       Compare directly against --base instead of merge-base
  --cwd <dir>        Working directory inside repository (default: cwd)
  --config <path>    Path to JSON config file (optional)
  --json             Emit schema: 1 JSON output to stdout
  --help, -h         Show this help text
`;

function isSpecialMode(mode) {
  return mode === '120000' || mode === '160000';
}

function readTextBlob(repoRoot, ref, filePath, mode, stderrWrite) {
  const shortRef = ref.slice(0, 7);
  const safePath = sanitizeSingleLine(filePath);
  if (isSpecialMode(mode)) {
    stderrWrite(`${CHECK_NAME}: skipping ${safePath} at ${shortRef} (git mode ${mode}).\n`);
    return { skipped: true, reason: 'mode', text: null };
  }
  if (!mode) {
    stderrWrite(`${CHECK_NAME}: skipping ${safePath} at ${shortRef} (missing blob mode).\n`);
    return { skipped: true, reason: 'missing', text: null };
  }
  const buf = getFileBufferAtRef(repoRoot, ref, filePath);
  if (buf.length > MAX_TEXT_BLOB_BYTES) {
    stderrWrite(
      `${CHECK_NAME}: skipping content scan for ${safePath} at ${shortRef} (exceeds ${MAX_TEXT_BLOB_BYTES} bytes).\n`,
    );
    return { skipped: true, reason: 'size', text: null };
  }
  if (buf.includes(0)) {
    stderrWrite(
      `${CHECK_NAME}: skipping content scan for ${safePath} at ${shortRef} (contains NUL bytes).\n`,
    );
    return { skipped: true, reason: 'binary', text: null };
  }
  return { skipped: false, reason: null, text: buf.toString('utf8') };
}

export function parseUnifiedZeroHunks(diffText) {
  if (!diffText) return [];
  const hunks = [];
  const lines = String(diffText).replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    if (!line.startsWith('@@ ')) continue;
    const match = HUNK_HEADER_REGEX.exec(line);
    if (!match) continue;
    hunks.push({
      oldStart: Number(match[1]),
      oldCount: match[2] === undefined ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newCount: match[4] === undefined ? 1 : Number(match[4]),
    });
  }
  return hunks;
}

function doesSpanOverlapRanges(startLine, endLine, ranges) {
  if (endLine < startLine || ranges.length === 0) return false;
  for (const [rStart, rEnd] of ranges) {
    if (startLine <= rEnd && rStart <= endLine) return true;
  }
  return false;
}

function didModifyRustTestRange(repoRoot, baseSha, headSha, filePath, baseRanges, headRanges) {
  if (baseRanges.length === 0 && headRanges.length === 0) return false;
  const diffRes = runGit(
    [
      'diff',
      '--unified=0',
      ...GIT_DIFF_SUFFIX,
      '--no-renames',
      '--end-of-options',
      baseSha,
      headSha,
      '--',
      filePath,
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  const hunks = parseUnifiedZeroHunks(diffRes.stdout);
  for (const { oldStart, oldCount, newStart, newCount } of hunks) {
    if (oldCount === 0) {
      if (newCount > 0 && doesSpanOverlapRanges(newStart, newStart + newCount - 1, headRanges)) {
        return true;
      }
    } else if (newCount === 0) {
      if (oldCount > 0 && doesSpanOverlapRanges(oldStart, oldStart + oldCount - 1, baseRanges)) {
        return true;
      }
    } else if (
      doesSpanOverlapRanges(oldStart, oldStart + oldCount - 1, baseRanges) ||
      doesSpanOverlapRanges(newStart, newStart + newCount - 1, headRanges)
    ) {
      return true;
    }
  }
  return false;
}

export function formatHumanOutput(payload) {
  const lines = [`${payload.status}: ${sanitizeSingleLine(payload.summary)}`];
  for (const finding of payload.findings) {
    lines.push(
      `  [${finding.code}] ${sanitizeSingleLine(finding.path)} (${finding.status}, ${finding.language}): ${sanitizeSingleLine(finding.message)}`,
    );
  }
  if (payload.truncated) {
    lines.push(`  ... (${payload.totalFindings - payload.findings.length} more findings omitted)`);
  }
  return lines.join('\n');
}

export function runCheckSourceWithoutTests({
  base,
  head = 'HEAD',
  exactBase = false,
  cwd = process.cwd(),
  configPath = null,
  stderrWrite = (msg) => process.stderr.write(msg),
} = {}) {
  const invocationCwd = process.cwd();
  const config = loadConfig(configPath, invocationCwd);
  const ctx = resolveRepoContext(cwd);
  const refs = resolveBaseHead(ctx.repoRoot, { base, head, exactBase });
  const changes = listChangedFiles(ctx.repoRoot, refs.effectiveBase, refs.headSha, {
    detectRenames: false,
  });

  const sourceEntries = [];
  const changedTestFiles = [];
  const rustCandidates = [];

  for (const entry of changes) {
    if (entry.status !== 'A' && entry.status !== 'M' && entry.status !== 'T') continue;
    const cls = classifyFile(entry.path, config);
    if (cls === 'test') {
      changedTestFiles.push(entry.path);
    } else if (cls === 'source') {
      const language = detectLanguage(entry.path);
      sourceEntries.push({
        path: entry.path,
        status: entry.status,
        language,
      });
      if (language === 'rust') {
        rustCandidates.push(entry);
      }
    }
  }

  if (rustCandidates.length > 0) {
    const basePaths = [];
    const headPaths = [];
    for (const entry of rustCandidates) {
      if (entry.status === 'M') {
        basePaths.push(entry.path);
      }
      headPaths.push(entry.path);
    }
    const baseModes = getFileModesAtRef(ctx.repoRoot, refs.effectiveBase, basePaths);
    const headModes = getFileModesAtRef(ctx.repoRoot, refs.headSha, headPaths);

    for (const entry of rustCandidates) {
      const headMode = headModes.get(entry.path);
      if (entry.status === 'A' || entry.status === 'T') {
        const headBlob = readTextBlob(ctx.repoRoot, refs.headSha, entry.path, headMode, stderrWrite);
        if (headBlob.skipped) continue;
        if (findRustTestRanges(headBlob.text).length > 0) {
          changedTestFiles.push(entry.path);
        }
        continue;
      }

      // entry.status === 'M'
      const baseMode = baseModes.get(entry.path);
      if (isSpecialMode(baseMode) || isSpecialMode(headMode)) {
        stderrWrite(`${CHECK_NAME}: skipping ${sanitizeSingleLine(entry.path)} (symlink/gitlink mode).\n`);
        continue;
      }
      const baseBlob = readTextBlob(ctx.repoRoot, refs.effectiveBase, entry.path, baseMode, stderrWrite);
      if (baseBlob.skipped) continue;
      const headBlob = readTextBlob(ctx.repoRoot, refs.headSha, entry.path, headMode, stderrWrite);
      if (headBlob.skipped) continue;

      const baseRanges = findRustTestRanges(baseBlob.text);
      const headRanges = findRustTestRanges(headBlob.text);
      if (
        didModifyRustTestRange(
          ctx.repoRoot,
          refs.effectiveBase,
          refs.headSha,
          entry.path,
          baseRanges,
          headRanges,
        )
      ) {
        changedTestFiles.push(entry.path);
      }
    }
  }

  sourceEntries.sort((a, b) => cmpStr(a.path, b.path));
  changedTestFiles.sort(cmpStr);
  const changedSourceFiles = sourceEntries.map((entry) => entry.path);

  const shouldWarn = changedSourceFiles.length > 0 && changedTestFiles.length === 0;
  const status = shouldWarn ? 'WARN' : 'PASS';
  const findings = shouldWarn
    ? sourceEntries.map((entry) => ({
        code: 'SOURCE_WITHOUT_TESTS',
        path: entry.path,
        status: entry.status,
        language: entry.language,
        message: `Source file (${entry.status}, ${entry.language}) changed without any changed test files.`,
      }))
    : [];

  let summary;
  if (shouldWarn) {
    summary = `${changedSourceFiles.length} source file(s) changed without any changed test files.`;
  } else if (changedSourceFiles.length === 0) {
    summary = 'No source files changed.';
  } else {
    summary = `${changedSourceFiles.length} source file(s) changed alongside ${changedTestFiles.length} test file(s).`;
  }

  const payload = buildJsonEnvelope({
    check: CHECK_NAME,
    status,
    summary,
    base: refs.effectiveBase,
    head: refs.headSha,
    findings,
    error: null,
    extra: {
      changedSourceFiles,
      changedTestFiles,
    },
  });

  return { exitCode: EXIT_CODES.OK, payload };
}

export function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr } = {},
) {
  const wantsJson = argv.includes('--json');
  try {
    const { flags } = parseArgs(argv, {
      booleanFlags: ['exact-base', 'json', 'help'],
      valueFlags: ['base', 'head', 'cwd', 'config'],
      aliases: { '-h': '--help' },
      allowPositionals: false,
    });

    if (flags.help) {
      stdout.write(USAGE);
      return EXIT_CODES.OK;
    }

    if (flags.base === undefined) {
      throw new GuardError('MISSING_BASE', 'Required flag --base <ref> is missing.');
    }

    const { exitCode, payload } = runCheckSourceWithoutTests({
      base: flags.base,
      head: flags.head ?? 'HEAD',
      exactBase: flags['exact-base'],
      cwd: flags.cwd ?? process.cwd(),
      configPath: flags.config ?? null,
      stderrWrite: (msg) => stderr.write(msg),
    });

    emitResult(payload, {
      json: flags.json,
      humanText: formatHumanOutput(payload),
      stdout,
      stderr,
    });
    return exitCode;
  } catch (err) {
    return emitErrorResult(CHECK_NAME, err, {
      json: wantsJson,
      stdout,
      stderr,
    });
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2));
}

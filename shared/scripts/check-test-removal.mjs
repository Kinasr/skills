import fs from 'node:fs';
import path from 'node:path';
import {
  EXIT_CODES,
  GuardError,
  MAX_TEXT_BLOB_BYTES,
  buildJsonEnvelope,
  classifyFile,
  cmpStr,
  countAssertions,
  detectLanguage,
  emitErrorResult,
  emitResult,
  findRustTestRanges,
  getCommitMessages,
  getFileBufferAtRef,
  getFileModesAtRef,
  isMainModule,
  listChangedFiles,
  loadConfig,
  parseArgs,
  resolveBaseHead,
  resolveRepoContext,
  sanitizeSingleLine,
} from './test-guards-lib.mjs';

const CHECK_NAME = 'check-test-removal';
const PLACEHOLDER_REASONS = new Set(['-', 'n/a', 'none', 'tbd', 'todo', '<reason>']);
const JUSTIFICATION_LINE_REGEX = /^[ \t]{0,3}Test-Removal:[ \t]*(.+)$/i;
const MAX_REASON_LENGTH = 200;

const USAGE = `Usage: node shared/scripts/check-test-removal.mjs --base <ref> [options]

Checks for deleted test files or net-removed assertions without a valid
"Test-Removal: <reason>" justification in the PR body or a commit message.

Options:
  --base <ref>           Base git ref to compare against (required)
  --head <ref>           Head git ref to compare (default: HEAD)
  --exact-base           Compare directly against --base instead of merge-base
  --cwd <dir>            Working directory inside repository (default: cwd)
  --config <path>        Path to JSON config file (optional)
  --pr-body-file <path>  File containing PR body text (falls back to PR_BODY env)
  --json                 Emit schema: 1 JSON output to stdout
  --help, -h             Show this help text
`;

function isSpecialMode(mode) {
  return mode === '120000' || mode === '160000';
}

function isRegularMode(mode) {
  return mode === '100644' || mode === '100755';
}

function stripMarkdownNonProse(rawText) {
  const normalized = String(rawText).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const outputLines = [];
  let inFence = null;
  let inHtmlComment = false;

  for (const line of lines) {
    if (inFence) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeMatch &&
        closeMatch[1][0] === inFence.char &&
        closeMatch[1].length >= inFence.len
      ) {
        inFence = null;
      }
      continue;
    }

    if (!inHtmlComment) {
      if (/^(?: {4}|\t)/.test(line)) {
        continue;
      }
      const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const fenceChar = openMatch[1][0];
        const info = openMatch[2];
        if (fenceChar === '~' || !info.includes('`')) {
          inFence = { char: fenceChar, len: openMatch[1].length };
          continue;
        }
      }
    }

    let cleaned = '';
    let i = 0;
    while (i < line.length) {
      if (inHtmlComment) {
        const endIdx = line.indexOf('-->', i);
        if (endIdx === -1) {
          i = line.length;
        } else {
          inHtmlComment = false;
          i = endIdx + 3;
        }
      } else {
        const startIdx = line.indexOf('<!--', i);
        if (startIdx === -1) {
          cleaned += line.slice(i);
          i = line.length;
        } else {
          cleaned += line.slice(i, startIdx);
          inHtmlComment = true;
          i = startIdx + 4;
        }
      }
    }

    if (cleaned.length > 0) {
      outputLines.push(cleaned);
    }
  }

  return outputLines;
}

export function extractJustificationsFromText(rawText, source) {
  if (!rawText) return [];
  const proseLines = stripMarkdownNonProse(rawText);
  const results = [];
  for (const line of proseLines) {
    const match = JUSTIFICATION_LINE_REGEX.exec(line);
    if (!match) continue;
    const trimmed = match[1].trim();
    const normalizedReason = trimmed.replace(/[.!,;:]+$/, '').trim().toLowerCase();
    if (!normalizedReason || PLACEHOLDER_REASONS.has(normalizedReason)) continue;
    results.push({
      source,
      reason: trimmed.slice(0, MAX_REASON_LENGTH),
    });
  }
  return results;
}

function readPrBody({ prBodyFile, env = process.env, cwd = process.cwd() }) {
  if (prBodyFile !== undefined) {
    if (typeof prBodyFile !== 'string' || prBodyFile.trim().length === 0) {
      throw new GuardError('INVALID_ARGS', 'Flag --pr-body-file requires a non-empty path.');
    }
    const absPath = path.resolve(cwd, prBodyFile);
    try {
      return fs.readFileSync(absPath, 'utf8');
    } catch (err) {
      throw new GuardError(
        'PR_BODY_FILE_ERROR',
        `Failed to read PR body file "${absPath}": ${err.message}`,
      );
    }
  }
  if (typeof env.PR_BODY === 'string') {
    return env.PR_BODY;
  }
  return '';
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

function describeSkippedBlob(reason) {
  if (reason === 'binary') return 'binary blob (NUL bytes)';
  if (reason === 'size') return `oversized blob (size exceeds ${MAX_TEXT_BLOB_BYTES} bytes)`;
  return `blob (${reason})`;
}

export function formatHumanOutput(payload) {
  const lines = [sanitizeSingleLine(payload.summary)];
  for (const finding of payload.findings) {
    const loc = finding.oldPath
      ? `${sanitizeSingleLine(finding.oldPath)} -> ${sanitizeSingleLine(finding.path)}`
      : sanitizeSingleLine(finding.path);
    lines.push(`  [${finding.code}] ${loc}: ${sanitizeSingleLine(finding.message)}`);
  }
  if (payload.truncated) {
    lines.push(`  ... (${payload.totalFindings - payload.findings.length} more findings omitted)`);
  }
  if (payload.justified && payload.justifications.length > 0) {
    for (const j of payload.justifications) {
      lines.push(`  Justification (${sanitizeSingleLine(j.source)}): ${sanitizeSingleLine(j.reason)}`);
    }
    if (payload.unscopedWaiver) {
      lines.push('  Note: unscoped waiver covers multiple findings; verify each removal above.');
    }
  }
  return lines.join('\n');
}

export function runCheckTestRemoval({
  base,
  head = 'HEAD',
  exactBase = false,
  cwd = process.cwd(),
  configPath = null,
  prBodyFile = undefined,
  env = process.env,
  stderrWrite = (msg) => process.stderr.write(msg),
} = {}) {
  const invocationCwd = process.cwd();
  const config = loadConfig(configPath, invocationCwd);
  const prBodyText = readPrBody({ prBodyFile, env, cwd: invocationCwd });
  const ctx = resolveRepoContext(cwd);
  const refs = resolveBaseHead(ctx.repoRoot, { base, head, exactBase });
  const changes = listChangedFiles(ctx.repoRoot, refs.effectiveBase, refs.headSha, {
    detectRenames: true,
  });

  const basePaths = [];
  const headPaths = [];
  for (const entry of changes) {
    if (entry.status === 'D') {
      basePaths.push(entry.path);
    } else if (entry.status === 'R') {
      basePaths.push(entry.oldPath);
      headPaths.push(entry.path);
    } else if (entry.status === 'M' || entry.status === 'T') {
      basePaths.push(entry.path);
      headPaths.push(entry.path);
    }
  }

  const baseModes = getFileModesAtRef(ctx.repoRoot, refs.effectiveBase, basePaths);
  const headModes = getFileModesAtRef(ctx.repoRoot, refs.headSha, headPaths);

  const findings = [];

  for (const entry of changes) {
    if (entry.status === 'D') {
      const cls = classifyFile(entry.path, config);
      const lang = detectLanguage(entry.path);
      if (cls !== 'test' && (cls === 'ignore' || lang !== 'rust')) continue;

      const mode = baseModes.get(entry.path);
      if (isSpecialMode(mode)) {
        stderrWrite(
          `${CHECK_NAME}: skipping deleted ${sanitizeSingleLine(entry.path)} (git mode ${mode}).\n`,
        );
        continue;
      }

      const blob = readTextBlob(ctx.repoRoot, refs.effectiveBase, entry.path, mode, stderrWrite);
      if (cls === 'test') {
        const baseAssertions = blob.skipped ? 0 : countAssertions(blob.text, lang, config);
        const scanNote = blob.skipped ? ' (content scan skipped)' : '';
        findings.push({
          code: 'DELETED_TEST_FILE',
          path: entry.path,
          oldPath: null,
          language: lang,
          baseAssertions,
          headAssertions: 0,
          netDelta: baseAssertions ? -baseAssertions : 0,
          message: `Test file deleted with ${baseAssertions} assertion(s)${scanNote}.`,
        });
      } else if (!blob.skipped) {
        const baseRanges = findRustTestRanges(blob.text);
        if (baseRanges.length > 0) {
          const baseAssertions = countAssertions(blob.text, 'rust', config, {
            restrictToRustTestRanges: true,
            rustTestRanges: baseRanges,
          });
          findings.push({
            code: 'DELETED_TEST_FILE',
            path: entry.path,
            oldPath: null,
            language: 'rust',
            baseAssertions,
            headAssertions: 0,
            netDelta: baseAssertions ? -baseAssertions : 0,
            message: `Rust file containing inline #[cfg(test)] block deleted with ${baseAssertions} test assertion(s).`,
          });
        }
      }
      continue;
    }

    if (entry.status === 'R') {
      const oldCls = classifyFile(entry.oldPath, config);
      const newCls = classifyFile(entry.path, config);
      const oldLang = detectLanguage(entry.oldPath);
      const newLang = detectLanguage(entry.path);
      const oldMode = baseModes.get(entry.oldPath);
      const newMode = headModes.get(entry.path);

      if (oldCls === 'test' && newCls !== 'test') {
        if (isSpecialMode(oldMode)) {
          stderrWrite(
            `${CHECK_NAME}: skipping renamed ${sanitizeSingleLine(entry.oldPath)} -> ${sanitizeSingleLine(entry.path)} (git mode ${oldMode}).\n`,
          );
          continue;
        }
        const blob = readTextBlob(ctx.repoRoot, refs.effectiveBase, entry.oldPath, oldMode, stderrWrite);
        const baseAssertions = blob.skipped ? 0 : countAssertions(blob.text, oldLang, config);
        const scanNote = blob.skipped ? ' (content scan skipped)' : '';
        findings.push({
          code: 'DELETED_TEST_FILE',
          path: entry.path,
          oldPath: entry.oldPath,
          language: oldLang,
          baseAssertions,
          headAssertions: 0,
          netDelta: baseAssertions ? -baseAssertions : 0,
          message: `Test file renamed to non-test path with ${baseAssertions} assertion(s)${scanNote}.`,
        });
        continue;
      }

      if (oldCls === 'test' && newCls === 'test') {
        if (isRegularMode(oldMode) && isSpecialMode(newMode)) {
          const baseBlob = readTextBlob(ctx.repoRoot, refs.effectiveBase, entry.oldPath, oldMode, stderrWrite);
          const baseAssertions = baseBlob.skipped ? 0 : countAssertions(baseBlob.text, oldLang, config);
          const scanNote = baseBlob.skipped ? ' (content scan skipped)' : '';
          findings.push({
            code: 'DELETED_TEST_FILE',
            path: entry.path,
            oldPath: entry.oldPath,
            language: oldLang,
            baseAssertions,
            headAssertions: 0,
            netDelta: baseAssertions ? -baseAssertions : 0,
            message: `Test file renamed and replaced by git mode ${newMode} with ${baseAssertions} assertion(s)${scanNote}.`,
          });
          continue;
        }
        if (isSpecialMode(oldMode) || isSpecialMode(newMode)) {
          stderrWrite(
            `${CHECK_NAME}: skipping renamed ${sanitizeSingleLine(entry.oldPath)} -> ${sanitizeSingleLine(entry.path)} (symlink/gitlink mode).\n`,
          );
          continue;
        }
        const baseBlob = readTextBlob(ctx.repoRoot, refs.effectiveBase, entry.oldPath, oldMode, stderrWrite);
        if (baseBlob.skipped) continue;
        const baseAssertions = countAssertions(baseBlob.text, oldLang, config);
        const headBlob = readTextBlob(ctx.repoRoot, refs.headSha, entry.path, newMode, stderrWrite);
        if (headBlob.skipped) {
          findings.push({
            code: 'DELETED_TEST_FILE',
            path: entry.path,
            oldPath: entry.oldPath,
            language: oldLang,
            baseAssertions,
            headAssertions: 0,
            netDelta: baseAssertions ? -baseAssertions : 0,
            message: `Test file renamed and replaced by non-scannable ${describeSkippedBlob(headBlob.reason)} with ${baseAssertions} assertion(s).`,
          });
          continue;
        }
        const headAssertions = countAssertions(headBlob.text, newLang, config);
        if (headAssertions < baseAssertions) {
          const delta = headAssertions - baseAssertions;
          findings.push({
            code: 'NET_ASSERTIONS_REMOVED',
            path: entry.path,
            oldPath: entry.oldPath,
            language: newLang !== 'other' ? newLang : oldLang,
            baseAssertions,
            headAssertions,
            netDelta: delta,
            message: `Assertions dropped from ${baseAssertions} to ${headAssertions} (${delta}).`,
          });
        }
        continue;
      }

      if (oldCls !== 'ignore' && oldLang === 'rust') {
        if (isRegularMode(oldMode) && isSpecialMode(newMode)) {
          const baseBlob = readTextBlob(ctx.repoRoot, refs.effectiveBase, entry.oldPath, oldMode, stderrWrite);
          if (!baseBlob.skipped) {
            const baseRanges = findRustTestRanges(baseBlob.text);
            if (baseRanges.length > 0) {
              const baseAssertions = countAssertions(baseBlob.text, 'rust', config, {
                restrictToRustTestRanges: true,
                rustTestRanges: baseRanges,
              });
              findings.push({
                code: 'DELETED_TEST_FILE',
                path: entry.path,
                oldPath: entry.oldPath,
                language: 'rust',
                baseAssertions,
                headAssertions: 0,
                netDelta: baseAssertions ? -baseAssertions : 0,
                message: `Rust file containing inline #[cfg(test)] block renamed and replaced by git mode ${newMode} with ${baseAssertions} test assertion(s).`,
              });
            }
          }
          continue;
        }
        if (isSpecialMode(oldMode) || isSpecialMode(newMode)) {
          stderrWrite(
            `${CHECK_NAME}: skipping renamed ${sanitizeSingleLine(entry.oldPath)} -> ${sanitizeSingleLine(entry.path)} (symlink/gitlink mode).\n`,
          );
          continue;
        }
        const baseBlob = readTextBlob(ctx.repoRoot, refs.effectiveBase, entry.oldPath, oldMode, stderrWrite);
        if (baseBlob.skipped) continue;
        const baseRanges = findRustTestRanges(baseBlob.text);
        if (baseRanges.length === 0) continue;
        const baseAssertions = countAssertions(baseBlob.text, 'rust', config, {
          restrictToRustTestRanges: true,
          rustTestRanges: baseRanges,
        });
        const headBlob = readTextBlob(ctx.repoRoot, refs.headSha, entry.path, newMode, stderrWrite);
        if (headBlob.skipped) {
          findings.push({
            code: 'DELETED_TEST_FILE',
            path: entry.path,
            oldPath: entry.oldPath,
            language: 'rust',
            baseAssertions,
            headAssertions: 0,
            netDelta: baseAssertions ? -baseAssertions : 0,
            message: `Rust file containing inline #[cfg(test)] block renamed and replaced by non-scannable ${describeSkippedBlob(headBlob.reason)} with ${baseAssertions} test assertion(s).`,
          });
          continue;
        }
        let headAssertions = 0;
        if (newCls === 'test') {
          headAssertions = countAssertions(headBlob.text, newLang, config);
        } else if (newCls !== 'ignore' && newLang === 'rust') {
          headAssertions = countAssertions(headBlob.text, 'rust', config, {
            restrictToRustTestRanges: true,
          });
        }
        if (headAssertions < baseAssertions) {
          const delta = headAssertions - baseAssertions;
          findings.push({
            code: 'NET_ASSERTIONS_REMOVED',
            path: entry.path,
            oldPath: entry.oldPath,
            language: newLang !== 'other' ? newLang : 'rust',
            baseAssertions,
            headAssertions,
            netDelta: delta,
            message: `Inline Rust test assertions dropped from ${baseAssertions} to ${headAssertions} (${delta}).`,
          });
        }
      }
      continue;
    }

    if (entry.status === 'M' || entry.status === 'T') {
      const cls = classifyFile(entry.path, config);
      const lang = detectLanguage(entry.path);
      if (cls !== 'test' && (cls === 'ignore' || lang !== 'rust')) continue;

      const baseMode = baseModes.get(entry.path);
      const headMode = headModes.get(entry.path);

      if (entry.status === 'T' && isRegularMode(baseMode) && isSpecialMode(headMode)) {
        const blob = readTextBlob(ctx.repoRoot, refs.effectiveBase, entry.path, baseMode, stderrWrite);
        if (cls === 'test') {
          const baseAssertions = blob.skipped ? 0 : countAssertions(blob.text, lang, config);
          const scanNote = blob.skipped ? ' (content scan skipped)' : '';
          findings.push({
            code: 'DELETED_TEST_FILE',
            path: entry.path,
            oldPath: null,
            language: lang,
            baseAssertions,
            headAssertions: 0,
            netDelta: baseAssertions ? -baseAssertions : 0,
            message: `Test file replaced by git mode ${headMode} with ${baseAssertions} assertion(s)${scanNote}.`,
          });
        } else if (!blob.skipped) {
          const baseRanges = findRustTestRanges(blob.text);
          if (baseRanges.length > 0) {
            const baseAssertions = countAssertions(blob.text, 'rust', config, {
              restrictToRustTestRanges: true,
              rustTestRanges: baseRanges,
            });
            findings.push({
              code: 'DELETED_TEST_FILE',
              path: entry.path,
              oldPath: null,
              language: 'rust',
              baseAssertions,
              headAssertions: 0,
              netDelta: baseAssertions ? -baseAssertions : 0,
              message: `Rust file containing inline #[cfg(test)] block replaced by git mode ${headMode} with ${baseAssertions} test assertion(s).`,
            });
          }
        }
        continue;
      }

      if (isSpecialMode(baseMode) || isSpecialMode(headMode)) {
        stderrWrite(
          `${CHECK_NAME}: skipping ${sanitizeSingleLine(entry.path)} (symlink/gitlink mode).\n`,
        );
        continue;
      }

      const baseBlob = readTextBlob(ctx.repoRoot, refs.effectiveBase, entry.path, baseMode, stderrWrite);
      if (baseBlob.skipped) continue;

      if (cls === 'test') {
        const baseAssertions = countAssertions(baseBlob.text, lang, config);
        const headBlob = readTextBlob(ctx.repoRoot, refs.headSha, entry.path, headMode, stderrWrite);
        if (headBlob.skipped) {
          findings.push({
            code: 'DELETED_TEST_FILE',
            path: entry.path,
            oldPath: null,
            language: lang,
            baseAssertions,
            headAssertions: 0,
            netDelta: baseAssertions ? -baseAssertions : 0,
            message: `Test file replaced by non-scannable ${describeSkippedBlob(headBlob.reason)} with ${baseAssertions} assertion(s).`,
          });
          continue;
        }
        const headAssertions = countAssertions(headBlob.text, lang, config);
        if (headAssertions < baseAssertions) {
          const delta = headAssertions - baseAssertions;
          findings.push({
            code: 'NET_ASSERTIONS_REMOVED',
            path: entry.path,
            oldPath: null,
            language: lang,
            baseAssertions,
            headAssertions,
            netDelta: delta,
            message: `Assertions dropped from ${baseAssertions} to ${headAssertions} (${delta}).`,
          });
        }
      } else {
        const baseRanges = findRustTestRanges(baseBlob.text);
        if (baseRanges.length === 0) continue;
        const baseAssertions = countAssertions(baseBlob.text, 'rust', config, {
          restrictToRustTestRanges: true,
          rustTestRanges: baseRanges,
        });
        const headBlob = readTextBlob(ctx.repoRoot, refs.headSha, entry.path, headMode, stderrWrite);
        if (headBlob.skipped) {
          findings.push({
            code: 'DELETED_TEST_FILE',
            path: entry.path,
            oldPath: null,
            language: 'rust',
            baseAssertions,
            headAssertions: 0,
            netDelta: baseAssertions ? -baseAssertions : 0,
            message: `Rust file containing inline #[cfg(test)] block replaced by non-scannable ${describeSkippedBlob(headBlob.reason)} with ${baseAssertions} test assertion(s).`,
          });
          continue;
        }
        const headAssertions = countAssertions(headBlob.text, 'rust', config, {
          restrictToRustTestRanges: true,
        });
        if (headAssertions < baseAssertions) {
          const delta = headAssertions - baseAssertions;
          findings.push({
            code: 'NET_ASSERTIONS_REMOVED',
            path: entry.path,
            oldPath: null,
            language: 'rust',
            baseAssertions,
            headAssertions,
            netDelta: delta,
            message: `Inline Rust test assertions dropped from ${baseAssertions} to ${headAssertions} (${delta}).`,
          });
        }
      }
    }
  }

  findings.sort((a, b) => cmpStr(a.code, b.code) || cmpStr(a.path, b.path));

  const justifications = [];
  if (findings.length > 0) {
    justifications.push(...extractJustificationsFromText(prBodyText, 'pr-body'));
    const commits = getCommitMessages(ctx.repoRoot, refs.effectiveBase, refs.headSha);
    for (const commit of commits) {
      justifications.push(
        ...extractJustificationsFromText(commit.message, `commit:${commit.shortSha}`),
      );
    }
  }

  const justified = findings.length > 0 && justifications.length > 0;
  const unscopedWaiver = justified && findings.length > 1;
  const status = findings.length === 0 || justified ? 'PASS' : 'FAIL';
  const exitCode = status === 'PASS' ? EXIT_CODES.OK : EXIT_CODES.FAIL;

  let summary;
  if (findings.length === 0) {
    summary = 'No deleted test files or net assertion removals detected.';
  } else if (justified) {
    summary = `Detected ${findings.length} test removal finding(s), justified by Test-Removal trailer/line.`;
  } else {
    summary = `Detected ${findings.length} unjustified test removal finding(s); add a "Test-Removal: <reason>" line.`;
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
      justified,
      justifications,
      unscopedWaiver,
    },
  });

  return { exitCode, payload };
}

export function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const wantsJson = argv.includes('--json');
  try {
    const { flags } = parseArgs(argv, {
      booleanFlags: ['exact-base', 'json', 'help'],
      valueFlags: ['base', 'head', 'cwd', 'config', 'pr-body-file'],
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

    const { exitCode, payload } = runCheckTestRemoval({
      base: flags.base,
      head: flags.head ?? 'HEAD',
      exactBase: flags['exact-base'],
      cwd: flags.cwd ?? process.cwd(),
      configPath: flags.config ?? null,
      prBodyFile: flags['pr-body-file'],
      env,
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

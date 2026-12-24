import fs from 'node:fs';
import path from 'node:path';

import {
  EXIT_CODES,
  GuardError,
  MAX_TEXT_BLOB_BYTES,
  SCHEMA_VERSION,
  buildJsonEnvelope,
  cmpStr,
  emitErrorResult,
  emitResult,
  isMainModule,
  normalizeRepoPath,
  parseArgs,
  sanitizeSingleLine,
  stripTrailingLineEnd,
} from './test-guards-lib.mjs';

export const CHECK_NAME = 'verify-citations';
export const DEFAULT_MAX_INPUT_BYTES = 262144;
export const DEFAULT_MAX_FINDINGS = 20;
export const MAX_ROUND2_CLAIMS = 30;
export const MAX_SPAN_LINES = 3;
export const MAX_QUOTE_LENGTH = 4096;
const BINARY_SNIFF_BYTES = 8192;
const MAX_CLUSTER_INPUT_BYTES = MAX_TEXT_BLOB_BYTES;

const SEVERITIES = Object.freeze(['P0', 'P1', 'P2', 'P3']);
const SEVERITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2, P3: 3 });
const CATEGORIES = new Set([
  'bug',
  'security',
  'architecture',
  'performance',
  'maintainability',
  'test',
]);
const ROUND2_VERDICTS = new Set(['AGREE', 'DOWNGRADE', 'FALSE_POSITIVE']);
const VALID_MODES = new Set(['round1', 'round2', 'cluster']);

const JSON_FENCE_OPEN_REGEX = /^```json[ \t]*$/gm;
const JSON_FENCE_BLOCK_REGEX = /^```json[ \t]*\n([\s\S]*?)\n```[ \t]*$/gm;
const DIFF_LINE_PREFIX_REGEX = /^\s*L\d+ \| /;

function foldCase(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function realpathNative(targetPath) {
  return typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native(targetPath)
    : fs.realpathSync(targetPath);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeLineEndings(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function stripLeadingBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function incrementReason(reasonCounts, code) {
  reasonCounts[code] = (reasonCounts[code] ?? 0) + 1;
}

function malformedError(message) {
  return new GuardError('MALFORMED_OUTPUT', message, EXIT_CODES.FAIL);
}

function readUtf8WithCap(filePath, maxBytes, label) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    throw new GuardError(
      'INPUT_READ_ERROR',
      `Failed to stat ${label} "${filePath}": ${err?.code ?? err?.message}`,
      EXIT_CODES.ERROR,
    );
  }
  if (!stat.isFile()) {
    throw new GuardError(
      'INPUT_READ_ERROR',
      `${label} is not a regular file: "${filePath}"`,
      EXIT_CODES.ERROR,
    );
  }
  if (stat.size > maxBytes) {
    throw malformedError(`${label} exceeds maximum allowed size of ${maxBytes} bytes.`);
  }

  let fd;
  let chunks = [];
  let total = 0;
  try {
    fd = fs.openSync(filePath, 'r');
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new GuardError(
        'INPUT_READ_ERROR',
        `${label} is not a regular file: "${filePath}"`,
        EXIT_CODES.ERROR,
      );
    }
    if (fdStat.size > maxBytes) {
      throw malformedError(`${label} exceeds maximum allowed size of ${maxBytes} bytes.`);
    }
    const buf = Buffer.allocUnsafe(Math.min(Math.max(fdStat.size, 1), 65536));
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw malformedError(`${label} exceeds maximum allowed size of ${maxBytes} bytes.`);
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
  } catch (err) {
    if (err instanceof GuardError) throw err;
    throw new GuardError(
      'INPUT_READ_ERROR',
      `Failed to read ${label} "${filePath}": ${err?.code ?? err?.message}`,
      EXIT_CODES.ERROR,
    );
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors after read completion/failure.
      }
    }
  }

  const rawText = Buffer.concat(chunks, total).toString('utf8');
  if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
    throw malformedError(`${label} exceeds maximum allowed UTF-8 size of ${maxBytes} bytes.`);
  }
  return rawText;
}

export function extractJsonEnvelope(inputPath, maxInputBytes = DEFAULT_MAX_INPUT_BYTES) {
  if (!isNonEmptyString(inputPath)) {
    throw new GuardError('INVALID_ARGS', 'Input path must be a non-empty string.', EXIT_CODES.ERROR);
  }
  if (!Number.isInteger(maxInputBytes) || maxInputBytes < 1) {
    throw new GuardError(
      'INVALID_ARGS',
      'maxInputBytes must be a positive integer.',
      EXIT_CODES.ERROR,
    );
  }

  const rawText = readUtf8WithCap(inputPath, maxInputBytes, 'Input file');
  const trimmed = stripLeadingBom(rawText).trim();

  let parsed;
  let rawParsed = false;
  try {
    parsed = JSON.parse(trimmed);
    rawParsed = true;
  } catch {
    rawParsed = false;
  }

  if (!rawParsed) {
    const normalized = normalizeLineEndings(stripLeadingBom(rawText));
    const openMatches = [...normalized.matchAll(JSON_FENCE_OPEN_REGEX)];
    const blockMatches = [...normalized.matchAll(JSON_FENCE_BLOCK_REGEX)];
    if (openMatches.length !== 1 || blockMatches.length !== 1) {
      throw malformedError(
        openMatches.length === 0
          ? 'Expected raw JSON or a single top-level ```json fenced block.'
          : 'Expected a single top-level ```json fenced block, found multiple or unclosed fences.',
      );
    }
    try {
      parsed = JSON.parse(blockMatches[0][1].trim());
    } catch (err) {
      throw malformedError(`Invalid JSON inside fenced block: ${err.message}`);
    }
  }

  if (!isPlainObject(parsed)) {
    throw malformedError('JSON envelope must be a plain object.');
  }
  if (parsed.schema !== SCHEMA_VERSION) {
    throw malformedError(
      `Unsupported or missing schema version: expected ${SCHEMA_VERSION}, got ${JSON.stringify(parsed.schema)}.`,
    );
  }
  return parsed;
}

function resolveRealRoot(rootDir) {
  if (!isNonEmptyString(rootDir)) {
    throw new GuardError('INVALID_ROOT', 'Root directory must be a non-empty string.', EXIT_CODES.ERROR);
  }
  let stat;
  try {
    stat = fs.statSync(rootDir);
  } catch (err) {
    throw new GuardError(
      'INVALID_ROOT',
      `Root directory does not exist or cannot be accessed: "${rootDir}" (${err?.code ?? err?.message})`,
      EXIT_CODES.ERROR,
    );
  }
  if (!stat.isDirectory()) {
    throw new GuardError('INVALID_ROOT', `Root path is not a directory: "${rootDir}"`, EXIT_CODES.ERROR);
  }
  return realpathNative(rootDir);
}

function failCitation(reasonCode, message) {
  return { ok: false, reasonCode, message };
}

function readRegularTextFile(fullPath, relPath) {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(fullPath, openFlags);
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return failCitation('SYMLINK_REJECTED', `Symlink rejected in citation path: ${relPath}`);
    }
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return failCitation('FILE_NOT_FOUND', `File not found: ${relPath}`);
    }
    return failCitation('BINARY_OR_UNREADABLE', `Cannot open file "${relPath}": ${err?.code ?? err?.message}`);
  }

  let rawBuf;
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      return failCitation('FILE_NOT_FOUND', `Path is not a regular file: ${relPath}`);
    }
    if (fdStat.size > MAX_TEXT_BLOB_BYTES) {
      return failCitation(
        'FILE_TOO_LARGE',
        `File "${relPath}" exceeds ${MAX_TEXT_BLOB_BYTES} bytes.`,
      );
    }
    const chunks = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(Math.max(fdStat.size, 1), 65536));
    while (true) {
      const bytesRead = fs.readSync(fd, scratch, 0, scratch.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_TEXT_BLOB_BYTES) {
        return failCitation(
          'FILE_TOO_LARGE',
          `File "${relPath}" exceeds ${MAX_TEXT_BLOB_BYTES} bytes.`,
        );
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    rawBuf = Buffer.concat(chunks, total);
  } catch (err) {
    return failCitation(
      'BINARY_OR_UNREADABLE',
      `Failed reading file "${relPath}": ${err?.code ?? err?.message}`,
    );
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  }

  const sniffLen = Math.min(rawBuf.length, BINARY_SNIFF_BYTES);
  if (rawBuf.subarray(0, sniffLen).includes(0)) {
    return failCitation('BINARY_OR_UNREADABLE', `File "${relPath}" contains NUL bytes.`);
  }
  return { ok: true, text: rawBuf.toString('utf8') };
}

export function verifyCitation(citation, rootDir) {
  const realRoot = resolveRealRoot(rootDir);

  if (!isPlainObject(citation)) {
    return failCitation('PATH_OUTSIDE_ROOT', 'Citation must be an object with a valid relative path.');
  }

  const rawPath = citation.path;
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return failCitation('PATH_OUTSIDE_ROOT', 'Citation path must be a non-empty string.');
  }

  const slashPath = rawPath.replace(/\\/g, '/');
  if (
    slashPath.endsWith('/') ||
    slashPath.includes('//') ||
    slashPath.split('/').includes('.')
  ) {
    return failCitation(
      'PATH_OUTSIDE_ROOT',
      `Citation path must not contain ".", empty segments, or a trailing slash: "${rawPath}".`,
    );
  }

  let relPath;
  try {
    relPath = normalizeRepoPath(rawPath);
  } catch (err) {
    return failCitation('PATH_OUTSIDE_ROOT', err.message);
  }

  if (relPath.toLowerCase() === '.jury-diff.patch') {
    return failCitation(
      'PATH_OUTSIDE_ROOT',
      'Staged diff file ".jury-diff.patch" is not a citable repository source file.',
    );
  }

  const segments = relPath.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) {
    return failCitation('PATH_OUTSIDE_ROOT', `Invalid citation path segments: "${rawPath}".`);
  }

  let current = realRoot;
  let finalStat = null;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return failCitation('FILE_NOT_FOUND', `File not found: ${relPath}`);
      }
      return failCitation(
        'BINARY_OR_UNREADABLE',
        `Cannot stat path "${relPath}": ${err?.code ?? err?.message}`,
      );
    }
    if (stat.isSymbolicLink()) {
      return failCitation('SYMLINK_REJECTED', `Symlink rejected in citation path: ${relPath}`);
    }
    if (i < segments.length - 1) {
      if (!stat.isDirectory()) {
        return failCitation('FILE_NOT_FOUND', `Parent path segment is not a directory: ${relPath}`);
      }
    } else {
      finalStat = stat;
    }
  }

  if (!finalStat || !finalStat.isFile()) {
    return failCitation('FILE_NOT_FOUND', `Path is not a regular file: ${relPath}`);
  }

  let realFull;
  try {
    realFull = realpathNative(current);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return failCitation('FILE_NOT_FOUND', `File not found: ${relPath}`);
    }
    return failCitation(
      'BINARY_OR_UNREADABLE',
      `Failed to resolve path "${relPath}": ${err?.code ?? err?.message}`,
    );
  }

  const rootFold = foldCase(realRoot);
  const rootPrefix = rootFold.endsWith(path.sep) ? rootFold : `${rootFold}${path.sep}`;
  if (!foldCase(realFull).startsWith(rootPrefix)) {
    return failCitation('PATH_OUTSIDE_ROOT', `Citation path escapes root directory: ${relPath}`);
  }

  if (finalStat.size > MAX_TEXT_BLOB_BYTES) {
    return failCitation('FILE_TOO_LARGE', `File "${relPath}" exceeds ${MAX_TEXT_BLOB_BYTES} bytes.`);
  }

  const fileRes = readRegularTextFile(realFull, relPath);
  if (!fileRes.ok) return fileRes;

  const normalizedFile = stripTrailingLineEnd(normalizeLineEndings(stripLeadingBom(fileRes.text)));
  const fileLines = normalizedFile.length === 0 ? [] : normalizedFile.split('\n');

  const { startLine, endLine, quote } = citation;
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine > fileLines.length
  ) {
    return failCitation(
      'LINE_OUT_OF_BOUNDS',
      `Line range ${String(startLine)}-${String(endLine)} is out of bounds for ${relPath} (1..${fileLines.length}).`,
    );
  }

  const lineCount = endLine - startLine + 1;
  if (lineCount < 1 || lineCount > MAX_SPAN_LINES) {
    return failCitation(
      'SPAN_TOO_LONG',
      `Citation span ${startLine}-${endLine} (${lineCount} lines) exceeds max ${MAX_SPAN_LINES} lines.`,
    );
  }

  if (typeof quote !== 'string') {
    return failCitation('QUOTE_MISMATCH', 'Citation quote must be a string.');
  }
  if (quote.length > MAX_QUOTE_LENGTH) {
    return failCitation(
      'QUOTE_TOO_LONG',
      `Citation quote length ${quote.length} exceeds max ${MAX_QUOTE_LENGTH} characters.`,
    );
  }

  const normalizedQuote = stripTrailingLineEnd(normalizeLineEndings(quote));
  const quoteLines = normalizedQuote.split('\n');

  if (quoteLines.some((line) => DIFF_LINE_PREFIX_REGEX.test(line))) {
    return failCitation('QUOTE_MISMATCH', 'Citation quote must not contain "L<n> | " diff prefixes.');
  }
  if (quoteLines.length !== lineCount) {
    return failCitation(
      'QUOTE_MISMATCH',
      `Quote has ${quoteLines.length} line(s), expected ${lineCount} for ${startLine}-${endLine}.`,
    );
  }
  if (!quoteLines.some((line) => line.trim().length > 0)) {
    return failCitation('QUOTE_MISMATCH', 'Citation quote must contain at least one non-blank line.');
  }

  for (let i = 0; i < lineCount; i += 1) {
    if (quoteLines[i].trim() !== fileLines[startLine - 1 + i].trim()) {
      return failCitation(
        'QUOTE_MISMATCH',
        `Quote line ${i + 1} does not match ${relPath}:${startLine + i}.`,
      );
    }
  }

  const canonicalPath = path.relative(realRoot, realFull).split(path.sep).join('/');
  return {
    ok: true,
    normalizedPath: canonicalPath || relPath,
    startLine,
    endLine,
    lineCount,
    quote: normalizedQuote,
  };
}

function validateRound1Schema(item) {
  if (!isPlainObject(item)) return 'Finding must be an object.';
  if (!SEVERITIES.includes(item.severity)) {
    return `Invalid severity: ${JSON.stringify(item.severity)}.`;
  }
  if (!CATEGORIES.has(item.category)) {
    return `Invalid category: ${JSON.stringify(item.category)}.`;
  }
  if (!isNonEmptyString(item.title)) return 'Finding title must be a non-empty string.';
  if (!isNonEmptyString(item.explanation)) {
    return 'Finding explanation must be a non-empty string.';
  }
  if (!isPlainObject(item.citation)) return 'Finding citation must be an object.';
  if (typeof item.citation.quote !== 'string') {
    return 'Finding citation.quote must be a string.';
  }
  return null;
}

function citationPreview(citation) {
  if (!isPlainObject(citation)) return null;
  return {
    path: citation.path ?? null,
    startLine: citation.startLine ?? null,
    endLine: citation.endLine ?? null,
  };
}

export function verifyRound1Output(
  envelope,
  rootDir,
  { maxFindings = DEFAULT_MAX_FINDINGS, seatId = null } = {},
) {
  const realRoot = resolveRealRoot(rootDir);
  if (!Number.isInteger(maxFindings) || maxFindings < 1) {
    throw new GuardError(
      'INVALID_ARGS',
      'maxFindings must be a positive integer.',
      EXIT_CODES.ERROR,
    );
  }
  if (!isPlainObject(envelope)) {
    throw malformedError('Round 1 output must be a plain JSON object.');
  }
  if (envelope.schema !== SCHEMA_VERSION) {
    throw malformedError(
      `Unsupported or missing schema version: expected ${SCHEMA_VERSION}, got ${JSON.stringify(envelope.schema)}.`,
    );
  }
  if (!Array.isArray(envelope.findings)) {
    throw malformedError('Round 1 output must include a "findings" array.');
  }

  const verified = [];
  const unverified = [];
  const quarantined = [];
  const reasonCounts = {};
  const totalInput = envelope.findings.length;
  const resolvedSeatId = isNonEmptyString(seatId) ? seatId.trim() : null;

  for (let index = 0; index < totalInput; index += 1) {
    const item = envelope.findings[index];

    // Step A: Cap
    if (index >= maxFindings) {
      incrementReason(reasonCounts, 'FINDING_CAP_EXCEEDED');
      quarantined.push({
        index,
        ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
        reasonCode: 'FINDING_CAP_EXCEEDED',
        message: `Finding index ${index} exceeds maxFindings (${maxFindings}).`,
        title: isPlainObject(item) && typeof item.title === 'string' ? item.title : null,
        citation: isPlainObject(item) ? citationPreview(item.citation) : null,
      });
      continue;
    }

    // Step B: Schema
    const schemaErr = validateRound1Schema(item);
    if (schemaErr) {
      incrementReason(reasonCounts, 'SCHEMA_INVALID');
      quarantined.push({
        index,
        ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
        reasonCode: 'SCHEMA_INVALID',
        message: schemaErr,
        title: isPlainObject(item) && typeof item.title === 'string' ? item.title : null,
        citation: isPlainObject(item) ? citationPreview(item.citation) : null,
      });
      continue;
    }

    // Step C: Citation
    const check = verifyCitation(item.citation, realRoot);
    if (!check.ok) {
      incrementReason(reasonCounts, check.reasonCode);
      unverified.push({
        index,
        ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
        severity: item.severity,
        category: item.category,
        title: item.title,
        explanation: item.explanation,
        citation: {
          path: item.citation.path,
          startLine: item.citation.startLine,
          endLine: item.citation.endLine,
          quote: item.citation.quote,
        },
        reasonCode: check.reasonCode,
        message: check.message,
      });
      continue;
    }

    verified.push({
      index,
      ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
      severity: item.severity,
      category: item.category,
      title: item.title,
      explanation: item.explanation,
      citation: {
        path: check.normalizedPath,
        startLine: check.startLine,
        endLine: check.endLine,
        quote: check.quote,
      },
    });
  }

  return {
    mode: 'round1',
    verified,
    unverified,
    quarantined,
    counts: {
      verified: verified.length,
      unverified: unverified.length,
      quarantined: quarantined.length,
      totalInput,
    },
    reasonCounts,
  };
}

function buildClaimsMap(claims) {
  if (!Array.isArray(claims)) {
    throw new GuardError('INVALID_CLAIMS', 'Claims must be a JSON array.', EXIT_CODES.ERROR);
  }
  const map = new Map();
  for (let i = 0; i < claims.length; i += 1) {
    const claim = claims[i];
    if (!isPlainObject(claim)) {
      throw new GuardError(
        'INVALID_CLAIMS',
        `Claim at index ${i} must be a plain object.`,
        EXIT_CODES.ERROR,
      );
    }
    const id = isNonEmptyString(claim.id)
      ? claim.id
      : isNonEmptyString(claim.claimId)
        ? claim.claimId
        : null;
    if (!id) {
      throw new GuardError(
        'INVALID_CLAIMS',
        `Claim at index ${i} must include a non-empty "id" string.`,
        EXIT_CODES.ERROR,
      );
    }
    if (!SEVERITIES.includes(claim.severity)) {
      throw new GuardError(
        'INVALID_CLAIMS',
        `Claim "${id}" has invalid severity: ${JSON.stringify(claim.severity)}.`,
        EXIT_CODES.ERROR,
      );
    }
    map.set(id, {
      id,
      severity: claim.severity,
      seatId: isNonEmptyString(claim.seatId) ? claim.seatId.trim() : null,
    });
  }
  return map;
}

export function verifyRound2Output(
  envelope,
  rootDir,
  claims,
  { maxFindings, seatId = null } = {},
) {
  const realRoot = resolveRealRoot(rootDir);
  const claimsMap = buildClaimsMap(claims);
  const effectiveMax =
    maxFindings !== undefined
      ? maxFindings
      : claims.length > 0
        ? Math.min(claims.length, MAX_ROUND2_CLAIMS)
        : MAX_ROUND2_CLAIMS;

  if (!Number.isInteger(effectiveMax) || effectiveMax < 1) {
    throw new GuardError(
      'INVALID_ARGS',
      'maxFindings must be a positive integer.',
      EXIT_CODES.ERROR,
    );
  }
  if (!isPlainObject(envelope)) {
    throw malformedError('Round 2 output must be a plain JSON object.');
  }
  if (envelope.schema !== SCHEMA_VERSION) {
    throw malformedError(
      `Unsupported or missing schema version: expected ${SCHEMA_VERSION}, got ${JSON.stringify(envelope.schema)}.`,
    );
  }
  if (!Array.isArray(envelope.evaluations)) {
    throw malformedError('Round 2 output must include an "evaluations" array.');
  }

  const evaluations = [];
  const unverifiedRebuttals = [];
  const quarantined = [];
  const reasonCounts = {};
  let verifiedRebuttals = 0;
  let agreed = 0;
  const totalInput = envelope.evaluations.length;
  const reviewerSeat = isNonEmptyString(seatId) ? seatId.trim() : null;
  const seenClaimIds = new Set();

  for (let index = 0; index < totalInput; index += 1) {
    const item = envelope.evaluations[index];

    // Step A: Cap
    if (index >= effectiveMax) {
      incrementReason(reasonCounts, 'FINDING_CAP_EXCEEDED');
      quarantined.push({
        index,
        ...(reviewerSeat ? { seatId: reviewerSeat } : {}),
        reasonCode: 'FINDING_CAP_EXCEEDED',
        message: `Evaluation index ${index} exceeds maxFindings (${effectiveMax}).`,
        claimId: isPlainObject(item) && typeof item.claimId === 'string' ? item.claimId : null,
        citation: isPlainObject(item) ? citationPreview(item.citation) : null,
      });
      continue;
    }

    // Step B: Schema
    const quarantineInvalid = (message) => {
      incrementReason(reasonCounts, 'SCHEMA_INVALID');
      quarantined.push({
        index,
        ...(reviewerSeat ? { seatId: reviewerSeat } : {}),
        reasonCode: 'SCHEMA_INVALID',
        message,
        claimId: isPlainObject(item) && typeof item.claimId === 'string' ? item.claimId : null,
        citation: isPlainObject(item) ? citationPreview(item.citation) : null,
      });
    };

    if (!isPlainObject(item)) {
      quarantineInvalid('Evaluation must be an object.');
      continue;
    }
    if (!isNonEmptyString(item.claimId) || !claimsMap.has(item.claimId)) {
      quarantineInvalid(`Unknown or missing claimId: ${JSON.stringify(item.claimId)}.`);
      continue;
    }
    const claim = claimsMap.get(item.claimId);
    if (
      reviewerSeat !== null &&
      ((claim.seatId !== null && claim.seatId === reviewerSeat) ||
        item.claimId.startsWith(`J${reviewerSeat}-R1-`))
    ) {
      quarantineInvalid(`Self-review is not allowed for claimId "${item.claimId}".`);
      continue;
    }
    if (seenClaimIds.has(item.claimId)) {
      quarantineInvalid(`Duplicate evaluation for claimId "${item.claimId}".`);
      continue;
    }
    if (!ROUND2_VERDICTS.has(item.verdict)) {
      quarantineInvalid(`Invalid verdict: ${JSON.stringify(item.verdict)}.`);
      continue;
    }
    if (!isNonEmptyString(item.rationale)) {
      quarantineInvalid('Evaluation rationale must be a non-empty string.');
      continue;
    }

    if (item.verdict === 'AGREE') {
      if (item.proposedSeverity !== undefined && item.proposedSeverity !== null) {
        quarantineInvalid('AGREE verdict must not include proposedSeverity.');
        continue;
      }
      seenClaimIds.add(item.claimId);
      agreed += 1;
      evaluations.push({
        index,
        ...(reviewerSeat ? { seatId: reviewerSeat } : {}),
        claimId: item.claimId,
        verdict: 'AGREE',
        proposedSeverity: null,
        rationale: item.rationale,
        citation: null,
      });
      continue;
    }

    if (item.verdict === 'FALSE_POSITIVE') {
      if (item.proposedSeverity !== undefined && item.proposedSeverity !== null) {
        quarantineInvalid('FALSE_POSITIVE verdict must not include proposedSeverity.');
        continue;
      }
    }

    if (item.verdict === 'DOWNGRADE') {
      if (!SEVERITIES.includes(item.proposedSeverity)) {
        quarantineInvalid(
          `DOWNGRADE requires a valid proposedSeverity, got ${JSON.stringify(item.proposedSeverity)}.`,
        );
        continue;
      }
      if (SEVERITY_RANK[item.proposedSeverity] <= SEVERITY_RANK[claim.severity]) {
        quarantineInvalid(
          `DOWNGRADE proposedSeverity "${item.proposedSeverity}" must be strictly lower than claim severity "${claim.severity}".`,
        );
        continue;
      }
    }

    const hasCitation = item.citation !== undefined && item.citation !== null;
    if (hasCitation && (!isPlainObject(item.citation) || typeof item.citation.quote !== 'string')) {
      quarantineInvalid('Evaluation citation must be an object with a string quote.');
      continue;
    }

    // Step C: Citation
    if (!hasCitation) {
      seenClaimIds.add(item.claimId);
      incrementReason(reasonCounts, 'MISSING_CITATION');
      unverifiedRebuttals.push({
        index,
        ...(reviewerSeat ? { seatId: reviewerSeat } : {}),
        claimId: item.claimId,
        verdict: item.verdict,
        proposedSeverity: item.verdict === 'DOWNGRADE' ? item.proposedSeverity : null,
        rationale: item.rationale,
        citation: null,
        tag: 'UNVERIFIED_REBUTTAL',
        reasonCode: 'MISSING_CITATION',
        message: `${item.verdict} verdict requires a verified citation.`,
      });
      continue;
    }

    const check = verifyCitation(item.citation, realRoot);
    if (!check.ok) {
      seenClaimIds.add(item.claimId);
      incrementReason(reasonCounts, check.reasonCode);
      unverifiedRebuttals.push({
        index,
        ...(reviewerSeat ? { seatId: reviewerSeat } : {}),
        claimId: item.claimId,
        verdict: item.verdict,
        proposedSeverity: item.verdict === 'DOWNGRADE' ? item.proposedSeverity : null,
        rationale: item.rationale,
        citation: {
          path: item.citation.path,
          startLine: item.citation.startLine,
          endLine: item.citation.endLine,
          quote: item.citation.quote,
        },
        tag: 'UNVERIFIED_REBUTTAL',
        reasonCode: check.reasonCode,
        message: check.message,
      });
      continue;
    }

    seenClaimIds.add(item.claimId);
    verifiedRebuttals += 1;
    evaluations.push({
      index,
      ...(reviewerSeat ? { seatId: reviewerSeat } : {}),
      claimId: item.claimId,
      verdict: item.verdict,
      proposedSeverity: item.verdict === 'DOWNGRADE' ? item.proposedSeverity : null,
      rationale: item.rationale,
      citation: {
        path: check.normalizedPath,
        startLine: check.startLine,
        endLine: check.endLine,
        quote: check.quote,
      },
    });
  }

  return {
    mode: 'round2',
    evaluations,
    unverifiedRebuttals,
    quarantined,
    counts: {
      verifiedRebuttals,
      agreed,
      unverifiedRebuttals: unverifiedRebuttals.length,
      quarantined: quarantined.length,
      totalInput,
    },
    reasonCounts,
  };
}

function tierLabel(agreementCount, survivingJudges) {
  if (survivingJudges <= 1 || agreementCount <= 1) return 'Single-Judge';
  if (agreementCount === survivingJudges) return 'Consensus';
  if (survivingJudges === 3 && agreementCount === 2) return 'Majority';
  if (survivingJudges === 4) return agreementCount === 3 ? 'Majority' : 'Split';
  if (survivingJudges === 5) return agreementCount >= 3 ? 'Majority' : 'Split';
  return agreementCount > survivingJudges / 2 ? 'Majority' : 'Split';
}

export function clusterFindings(findings, { survivingJudges } = {}) {
  if (!Array.isArray(findings)) {
    throw malformedError('Cluster input must be a JSON array of verified Round 1 findings.');
  }

  const distinctSeats = new Set();
  for (let i = 0; i < findings.length; i += 1) {
    const f = findings[i];
    if (
      !isPlainObject(f) ||
      !isNonEmptyString(f.seatId) ||
      !SEVERITIES.includes(f.severity) ||
      !isPlainObject(f.citation) ||
      !isNonEmptyString(f.citation.path) ||
      !Number.isInteger(f.citation.startLine) ||
      !Number.isInteger(f.citation.endLine) ||
      f.citation.startLine < 1 ||
      f.citation.endLine < f.citation.startLine
    ) {
      throw malformedError(`Invalid verified finding at index ${i} in cluster input.`);
    }
    distinctSeats.add(f.seatId);
  }

  const n = survivingJudges !== undefined ? survivingJudges : distinctSeats.size;
  if (survivingJudges !== undefined) {
    if (!Number.isInteger(n) || n < 1) {
      throw new GuardError(
        'INVALID_ARGS',
        'survivingJudges must be a positive integer.',
        EXIT_CODES.ERROR,
      );
    }
    if (distinctSeats.size > n) {
      throw new GuardError(
        'INVALID_ARGS',
        `Distinct seats in findings (${distinctSeats.size}) exceed survivingJudges (${n}).`,
        EXIT_CODES.ERROR,
      );
    }
  }

  const parent = findings.map((_, idx) => idx);
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < findings.length; i += 1) {
    const a = findings[i].citation;
    for (let j = i + 1; j < findings.length; j += 1) {
      const b = findings[j].citation;
      if (a.path === b.path && a.startLine <= b.endLine && b.startLine <= a.endLine) {
        union(i, j);
      }
    }
  }

  const groups = new Map();
  for (let i = 0; i < findings.length; i += 1) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(findings[i]);
  }

  const clusters = [];
  for (const members of groups.values()) {
    const sortedMembers = [...members].sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        cmpStr(a.seatId, b.seatId) ||
        cmpStr(a.id ?? '', b.id ?? ''),
    );
    const clusterPath = sortedMembers[0].citation.path;
    const startLine = Math.min(...sortedMembers.map((f) => f.citation.startLine));
    const endLine = Math.max(...sortedMembers.map((f) => f.citation.endLine));
    const seatIds = [...new Set(sortedMembers.map((f) => f.seatId))].sort(cmpStr);
    const agreementCount = seatIds.length;
    const severities = [...new Set(sortedMembers.map((f) => f.severity))].sort(
      (a, b) => SEVERITY_RANK[a] - SEVERITY_RANK[b],
    );
    const memberIds = sortedMembers
      .map((f) => (isNonEmptyString(f.id) ? f.id : `${f.seatId}@${f.citation.startLine}`))
      .sort(cmpStr);
    const clusterId = `${clusterPath}:${startLine}-${endLine}:${memberIds[0]}`;
    clusters.push({
      clusterId,
      path: clusterPath,
      startLine,
      endLine,
      agreementCount,
      survivingJudges: n,
      tier: tierLabel(agreementCount, n),
      highestSeverity: severities[0],
      lowestSeverity: severities[severities.length - 1],
      severities,
      contested: agreementCount < n || severities.length > 1,
      seatIds,
      findings: sortedMembers,
    });
  }

  clusters.sort(
    (a, b) =>
      b.agreementCount - a.agreementCount ||
      SEVERITY_RANK[a.highestSeverity] - SEVERITY_RANK[b.highestSeverity] ||
      cmpStr(a.path, b.path) ||
      a.startLine - b.startLine ||
      cmpStr(a.clusterId, b.clusterId),
  );

  const accountedFor = clusters.reduce((sum, cluster) => sum + cluster.findings.length, 0);
  if (accountedFor !== findings.length) {
    throw new GuardError(
      'CLUSTER_INVARIANT_FAILED',
      `Clustered ${accountedFor} of ${findings.length} verified findings.`,
      EXIT_CODES.ERROR,
    );
  }

  return {
    mode: 'cluster',
    clusters,
    survivingJudges: n,
    accountedFor,
    totalVerified: findings.length,
  };
}

const RECONCILED_SEVERITY_RANK = Object.freeze({
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
  FALSE_POSITIVE: 4,
});

function collapseSeatVerdicts(seatMap) {
  const seatIds = [...seatMap.keys()].sort(cmpStr);
  return seatIds.map((seatId) => {
    const evals = seatMap.get(seatId);
    const claimIds = [...new Set(evals.map((e) => e.claimId))].sort(cmpStr);
    const hasFalsePositive = evals.some((e) => e.verdict === 'FALSE_POSITIVE');
    let maxEvaluatedClaimSeverity = evals[0].claimSeverity;
    for (const e of evals) {
      if (SEVERITY_RANK[e.claimSeverity] < SEVERITY_RANK[maxEvaluatedClaimSeverity]) {
        maxEvaluatedClaimSeverity = e.claimSeverity;
      }
    }
    const nonFp = evals.filter((e) => e.verdict !== 'FALSE_POSITIVE');
    if (nonFp.length === 0) {
      return {
        seatId,
        verdict: 'FALSE_POSITIVE',
        proposedSeverity: null,
        maxEvaluatedClaimSeverity,
        hasFalsePositive: true,
        claimIds,
      };
    }
    let bestSeverity = null;
    for (const e of nonFp) {
      const sev = e.verdict === 'DOWNGRADE' ? e.proposedSeverity : e.claimSeverity;
      if (bestSeverity === null || SEVERITY_RANK[sev] < SEVERITY_RANK[bestSeverity]) {
        bestSeverity = sev;
      }
    }
    if (
      evals.some((e) => e.verdict === 'DOWNGRADE') &&
      SEVERITY_RANK[bestSeverity] > SEVERITY_RANK[maxEvaluatedClaimSeverity]
    ) {
      return {
        seatId,
        verdict: 'DOWNGRADE',
        proposedSeverity: bestSeverity,
        maxEvaluatedClaimSeverity,
        hasFalsePositive,
        claimIds,
      };
    }
    return {
      seatId,
      verdict: 'AGREE',
      proposedSeverity: null,
      agreedSeverity: bestSeverity,
      maxEvaluatedClaimSeverity,
      hasFalsePositive,
      claimIds,
    };
  });
}

function hasValidRebuttalCitation(cit) {
  return (
    isPlainObject(cit) &&
    isNonEmptyString(cit.path) &&
    Number.isInteger(cit.startLine) &&
    Number.isInteger(cit.endLine) &&
    cit.startLine >= 1 &&
    cit.endLine >= cit.startLine &&
    typeof cit.quote === 'string' &&
    cit.quote.trim().length > 0
  );
}

function summarizeVerdictList(verdicts, { crossAuthor = false } = {}) {
  const n = verdicts.length;
  const prefix = crossAuthor ? 'cross-author: ' : '';
  const unit = crossAuthor ? '' : 'peers ';
  if (verdicts.every((v) => v.verdict === 'AGREE')) {
    return `${prefix}${n}/${n} ${unit}agree`;
  }
  if (verdicts.every((v) => v.verdict === 'FALSE_POSITIVE')) {
    return `${prefix}${n}/${n} ${unit}false positive`;
  }
  const downgradeTargets = new Set(
    verdicts.filter((v) => v.verdict === 'DOWNGRADE').map((v) => v.proposedSeverity),
  );
  if (verdicts.every((v) => v.verdict === 'DOWNGRADE') && downgradeTargets.size === 1) {
    const [target] = downgradeTargets;
    return `${prefix}${n}/${n} ${unit}-> ${target}`;
  }
  const parts = [];
  const agreeCount = verdicts.filter((v) => v.verdict === 'AGREE').length;
  if (agreeCount > 0) parts.push(`${agreeCount} agree`);
  const downgradeCounts = new Map();
  for (const v of verdicts) {
    if (v.verdict === 'DOWNGRADE') {
      downgradeCounts.set(
        v.proposedSeverity,
        (downgradeCounts.get(v.proposedSeverity) ?? 0) + 1,
      );
    }
  }
  for (const sev of SEVERITIES) {
    const count = downgradeCounts.get(sev) ?? 0;
    if (count > 0) parts.push(`${count} -> ${sev}`);
  }
  const fpCount = verdicts.filter((v) => v.verdict === 'FALSE_POSITIVE').length;
  if (fpCount > 0) parts.push(`${fpCount} false positive`);
  return `${prefix}${parts.join(', ')}`;
}

export function reconcileRound2(clusterResult, round2Payloads) {
  if (!isPlainObject(clusterResult) || !Array.isArray(clusterResult.clusters)) {
    throw new GuardError(
      'INVALID_ROUND2',
      'clusterResult must be an object with a "clusters" array.',
      EXIT_CODES.ERROR,
    );
  }
  if (!Array.isArray(round2Payloads)) {
    throw new GuardError(
      'INVALID_ROUND2',
      'round2Payloads must be an array.',
      EXIT_CODES.ERROR,
    );
  }

  const normalizedPayloads = round2Payloads.map((payload, idx) => {
    if (
      !isPlainObject(payload) ||
      payload.schema !== SCHEMA_VERSION ||
      payload.check !== CHECK_NAME ||
      payload.mode !== 'round2' ||
      !Array.isArray(payload.evaluations)
    ) {
      throw new GuardError(
        'INVALID_ROUND2',
        `Round 2 payload at index ${idx} must be a verify-citations --mode round2 --json envelope (schema: 1, check: "${CHECK_NAME}", mode: "round2", evaluations[]).`,
        EXIT_CODES.ERROR,
      );
    }
    if (
      payload.unverifiedRebuttals !== undefined &&
      !Array.isArray(payload.unverifiedRebuttals)
    ) {
      throw new GuardError(
        'INVALID_ROUND2',
        `Round 2 payload at index ${idx} has non-array "unverifiedRebuttals".`,
        EXIT_CODES.ERROR,
      );
    }
    return {
      evaluations: payload.evaluations,
      unverifiedRebuttals: payload.unverifiedRebuttals ?? [],
    };
  });

  const claimToEntry = new Map();
  const buckets = clusterResult.clusters.map((cluster) => {
    const authorSeatSet = new Set(cluster.seatIds ?? []);
    return {
      authorSeatSet,
      peerEvalBySeat: new Map(),
      crossAuthorBySeat: new Map(),
      unverifiedRebuttals: [],
    };
  });

  for (let clusterIdx = 0; clusterIdx < clusterResult.clusters.length; clusterIdx += 1) {
    const cluster = clusterResult.clusters[clusterIdx];
    for (const finding of cluster.findings ?? []) {
      if (round2Payloads.length > 0 && (!isPlainObject(finding) || !isNonEmptyString(finding.id))) {
        throw new GuardError(
          'INVALID_ROUND2',
          `Cluster "${cluster.clusterId ?? clusterIdx}" contains a finding without a non-empty "id".`,
          EXIT_CODES.ERROR,
        );
      }
      if (isPlainObject(finding) && isNonEmptyString(finding.id)) {
        if (claimToEntry.has(finding.id)) {
          throw new GuardError(
            'INVALID_ROUND2',
            `Duplicate finding id "${finding.id}" in cluster input.`,
            EXIT_CODES.ERROR,
          );
        }
        claimToEntry.set(finding.id, { clusterIdx, finding });
      }
    }
  }

  const seenEvalKeys = new Set();
  const seenUnverifiedKeys = new Set();

  for (const { evaluations, unverifiedRebuttals } of normalizedPayloads) {
    for (let evIdx = 0; evIdx < evaluations.length; evIdx += 1) {
      const ev = evaluations[evIdx];
      if (!isPlainObject(ev)) {
        throw new GuardError(
          'INVALID_ROUND2',
          `Round 2 evaluation at index ${evIdx} must be an object.`,
          EXIT_CODES.ERROR,
        );
      }
      if (!isNonEmptyString(ev.claimId)) {
        throw new GuardError(
          'INVALID_ROUND2',
          `Round 2 evaluation at index ${evIdx} is missing a non-empty "claimId".`,
          EXIT_CODES.ERROR,
        );
      }
      if (!ROUND2_VERDICTS.has(ev.verdict)) {
        throw new GuardError(
          'INVALID_ROUND2',
          `Round 2 evaluation for "${ev.claimId}" has invalid verdict: ${JSON.stringify(ev.verdict)}.`,
          EXIT_CODES.ERROR,
        );
      }
      if (!isNonEmptyString(ev.seatId)) {
        throw new GuardError(
          'INVALID_ROUND2',
          `Round 2 evaluation for "${ev.claimId}" is missing "seatId" (run --mode round2 with --seat <seatId>).`,
          EXIT_CODES.ERROR,
        );
      }
      const entry = claimToEntry.get(ev.claimId);
      if (!entry) {
        throw new GuardError(
          'INVALID_ROUND2',
          `Round 2 evaluation references unknown claimId "${ev.claimId}".`,
          EXIT_CODES.ERROR,
        );
      }
      if (ev.seatId === entry.finding.seatId) {
        throw new GuardError(
          'INVALID_ROUND2',
          `Round 2 evaluation for "${ev.claimId}" is a self-review by "${ev.seatId}".`,
          EXIT_CODES.ERROR,
        );
      }
      if (ev.verdict === 'AGREE' && ev.proposedSeverity !== undefined && ev.proposedSeverity !== null) {
        throw new GuardError(
          'INVALID_ROUND2',
          `Round 2 AGREE evaluation for "${ev.claimId}" must not include proposedSeverity.`,
          EXIT_CODES.ERROR,
        );
      }
      if (ev.verdict === 'FALSE_POSITIVE') {
        if (ev.proposedSeverity !== undefined && ev.proposedSeverity !== null) {
          throw new GuardError(
            'INVALID_ROUND2',
            `Round 2 FALSE_POSITIVE evaluation for "${ev.claimId}" must not include proposedSeverity.`,
            EXIT_CODES.ERROR,
          );
        }
        if (!hasValidRebuttalCitation(ev.citation)) {
          throw new GuardError(
            'INVALID_ROUND2',
            `Round 2 FALSE_POSITIVE evaluation for "${ev.claimId}" is missing a valid citation.`,
            EXIT_CODES.ERROR,
          );
        }
      }
      if (ev.verdict === 'DOWNGRADE') {
        if (!SEVERITIES.includes(ev.proposedSeverity)) {
          throw new GuardError(
            'INVALID_ROUND2',
            `Round 2 DOWNGRADE evaluation for "${ev.claimId}" has invalid proposedSeverity: ${JSON.stringify(ev.proposedSeverity)}.`,
            EXIT_CODES.ERROR,
          );
        }
        if (SEVERITY_RANK[ev.proposedSeverity] <= SEVERITY_RANK[entry.finding.severity]) {
          throw new GuardError(
            'INVALID_ROUND2',
            `Round 2 DOWNGRADE proposedSeverity "${ev.proposedSeverity}" for "${ev.claimId}" must be strictly lower than claim severity "${entry.finding.severity}".`,
            EXIT_CODES.ERROR,
          );
        }
        if (!hasValidRebuttalCitation(ev.citation)) {
          throw new GuardError(
            'INVALID_ROUND2',
            `Round 2 DOWNGRADE evaluation for "${ev.claimId}" is missing a valid citation.`,
            EXIT_CODES.ERROR,
          );
        }
      }
      const dedupeKey = `${ev.seatId}\0${ev.claimId}`;
      if (seenEvalKeys.has(dedupeKey)) continue;
      seenEvalKeys.add(dedupeKey);

      const bucket = buckets[entry.clusterIdx];
      const targetMap = bucket.authorSeatSet.has(ev.seatId)
        ? bucket.crossAuthorBySeat
        : bucket.peerEvalBySeat;
      if (!targetMap.has(ev.seatId)) targetMap.set(ev.seatId, []);
      targetMap.get(ev.seatId).push({
        claimId: ev.claimId,
        verdict: ev.verdict,
        proposedSeverity: ev.verdict === 'DOWNGRADE' ? ev.proposedSeverity : null,
        claimSeverity: entry.finding.severity,
      });
    }

    for (let uIdx = 0; uIdx < unverifiedRebuttals.length; uIdx += 1) {
      const item = unverifiedRebuttals[uIdx];
      if (!isPlainObject(item) || !isNonEmptyString(item.claimId)) {
        throw new GuardError(
          'INVALID_ROUND2',
          `Round 2 unverifiedRebuttal at index ${uIdx} must be an object with a non-empty "claimId".`,
          EXIT_CODES.ERROR,
        );
      }
      if (!isNonEmptyString(item.seatId)) {
        throw new GuardError(
          'INVALID_ROUND2',
          `Round 2 unverifiedRebuttal for "${item.claimId}" is missing "seatId" (run --mode round2 with --seat <seatId>).`,
          EXIT_CODES.ERROR,
        );
      }
      const entry = claimToEntry.get(item.claimId);
      if (!entry) {
        throw new GuardError(
          'INVALID_ROUND2',
          `Round 2 unverifiedRebuttal references unknown claimId "${item.claimId}".`,
          EXIT_CODES.ERROR,
        );
      }
      if (item.seatId === entry.finding.seatId) {
        throw new GuardError(
          'INVALID_ROUND2',
          `Round 2 unverifiedRebuttal for "${item.claimId}" is a self-review by "${item.seatId}".`,
          EXIT_CODES.ERROR,
        );
      }
      const reasonCode = isNonEmptyString(item.reasonCode)
        ? item.reasonCode
        : 'UNVERIFIED_REBUTTAL';
      const seatId = item.seatId;
      const dedupeKey = `${seatId}\0${item.claimId}\0${reasonCode}`;
      if (seenUnverifiedKeys.has(dedupeKey)) continue;
      seenUnverifiedKeys.add(dedupeKey);

      buckets[entry.clusterIdx].unverifiedRebuttals.push({
        seatId,
        claimId: item.claimId,
        verdict: isNonEmptyString(item.verdict) ? item.verdict : null,
        proposedSeverity: isNonEmptyString(item.proposedSeverity) ? item.proposedSeverity : null,
        reasonCode,
      });
    }
  }

  const reconciledClusters = clusterResult.clusters.map((cluster, clusterIdx) => {
    const bucket = buckets[clusterIdx];
    const highestClaimIds = (cluster.findings ?? [])
      .filter((f) => f.severity === cluster.highestSeverity && isNonEmptyString(f.id))
      .map((f) => f.id);
    const allClaimIds = (cluster.findings ?? [])
      .filter((f) => isNonEmptyString(f.id))
      .map((f) => f.id);
    const peerVerdicts = collapseSeatVerdicts(bucket.peerEvalBySeat).map((v) => {
      if (v.verdict === 'FALSE_POSITIVE') {
        const coversAll =
          allClaimIds.length > 0 &&
          allClaimIds.every((id) => v.claimIds.includes(id));
        return { ...v, isPartialFalsePositive: !coversAll, isPartialVote: !coversAll };
      }
      if (v.verdict === 'DOWNGRADE') {
        const requiredIds = (cluster.findings ?? [])
          .filter(
            (f) =>
              isNonEmptyString(f.id) &&
              (f.severity === cluster.highestSeverity ||
                SEVERITY_RANK[f.severity] < SEVERITY_RANK[v.proposedSeverity]),
          )
          .map((f) => f.id);
        const coversRequired =
          requiredIds.length > 0 &&
          requiredIds.every((id) => v.claimIds.includes(id));
        return { ...v, isPartialFalsePositive: false, isPartialVote: !coversRequired };
      }
      const coversHighest =
        highestClaimIds.length > 0 &&
        highestClaimIds.every((id) => v.claimIds.includes(id));
      return { ...v, isPartialFalsePositive: false, isPartialVote: !coversHighest };
    });
    const crossAuthorVerdicts = collapseSeatVerdicts(bucket.crossAuthorBySeat).map((v) => {
      if (v.verdict === 'DOWNGRADE') {
        const otherFindings = (cluster.findings ?? []).filter(
          (f) => f.seatId !== v.seatId && isNonEmptyString(f.id),
        );
        const requiredOtherIds = otherFindings
          .filter(
            (f) =>
              f.severity === cluster.highestSeverity ||
              SEVERITY_RANK[f.severity] < SEVERITY_RANK[v.proposedSeverity],
          )
          .map((f) => f.id);
        const coversRequiredOther =
          requiredOtherIds.length > 0 &&
          requiredOtherIds.every((id) => v.claimIds.includes(id));
        return { ...v, isPartialVote: !coversRequiredOther };
      }
      return { ...v, isPartialVote: false };
    });
    const crossAuthorBySeatId = new Map(crossAuthorVerdicts.map((v) => [v.seatId, v]));
    const unverifiedRebuttals = bucket.unverifiedRebuttals;

    const authorPositions = [];
    for (const seatId of cluster.seatIds) {
      const seatFindings = (cluster.findings ?? []).filter((f) => f.seatId === seatId);
      if (seatFindings.length === 0) continue;
      let r1Sev = seatFindings[0].severity;
      for (const f of seatFindings) {
        if (SEVERITY_RANK[f.severity] < SEVERITY_RANK[r1Sev]) r1Sev = f.severity;
      }
      const cross = crossAuthorBySeatId.get(seatId);
      if (cross && cross.verdict === 'DOWNGRADE' && !cross.isPartialVote) {
        if (SEVERITY_RANK[cross.maxEvaluatedClaimSeverity] < SEVERITY_RANK[r1Sev]) {
          authorPositions.push(
            SEVERITY_RANK[cross.proposedSeverity] < SEVERITY_RANK[r1Sev]
              ? cross.proposedSeverity
              : r1Sev,
          );
        } else if (SEVERITY_RANK[cross.maxEvaluatedClaimSeverity] === SEVERITY_RANK[r1Sev]) {
          authorPositions.push(cross.proposedSeverity);
        } else {
          authorPositions.push(r1Sev);
        }
      } else if (
        cross &&
        cross.verdict === 'AGREE' &&
        SEVERITY_RANK[cross.agreedSeverity] < SEVERITY_RANK[r1Sev]
      ) {
        authorPositions.push(cross.agreedSeverity);
      } else {
        authorPositions.push(r1Sev);
      }
    }

    const fullPeerVerdicts = peerVerdicts.filter((v) => !v.isPartialVote);
    const fullCrossAuthorVerdicts = crossAuthorVerdicts.filter((v) => !v.isPartialVote);
    const positions = [
      ...authorPositions,
      ...fullPeerVerdicts.map((v) =>
        v.verdict === 'FALSE_POSITIVE'
          ? 'FALSE_POSITIVE'
          : v.verdict === 'DOWNGRADE'
            ? v.proposedSeverity
            : v.agreedSeverity,
      ),
    ];

    const fullPeerFpCount = fullPeerVerdicts.filter((v) => v.verdict === 'FALSE_POSITIVE').length;
    const partialSupportingPeerCount = peerVerdicts.filter(
      (v) => v.verdict !== 'FALSE_POSITIVE' && v.isPartialVote,
    ).length;
    const anyVerifiedFalsePositive =
      peerVerdicts.some((v) => v.hasFalsePositive) ||
      crossAuthorVerdicts.some((v) => v.hasFalsePositive);
    const severityVotes = positions
      .filter((p) => p !== 'FALSE_POSITIVE')
      .sort((a, b) => SEVERITY_RANK[a] - SEVERITY_RANK[b]);
    const medianSeverity =
      severityVotes.length > 0
        ? severityVotes[Math.floor((severityVotes.length - 1) / 2)]
        : cluster.highestSeverity;

    const evaluatedByR2 =
      fullPeerVerdicts.length > 0 || fullCrossAuthorVerdicts.length > 0 || anyVerifiedFalsePositive;

    let effectiveSeverity;
    let postR2Status;
    let postR2Contested;
    if (!evaluatedByR2) {
      effectiveSeverity =
        (cluster.severities?.length ?? 0) > 1 ? medianSeverity : cluster.highestSeverity;
      postR2Status = 'NOT_CROSS_EXAMINED';
      postR2Contested = (cluster.severities?.length ?? 0) > 1;
    } else if (
      fullPeerFpCount > 0 &&
      fullPeerFpCount >= (positions.length + partialSupportingPeerCount) / 2
    ) {
      effectiveSeverity = 'FALSE_POSITIVE';
      postR2Status = 'LIKELY_FALSE_POSITIVE';
      postR2Contested = true;
    } else if (anyVerifiedFalsePositive) {
      effectiveSeverity = medianSeverity;
      postR2Status = 'DISPUTED';
      postR2Contested = true;
    } else {
      effectiveSeverity = medianSeverity;
      if (
        new Set(severityVotes).size === 1 &&
        !fullCrossAuthorVerdicts.some((v) => v.verdict === 'DOWNGRADE')
      ) {
        postR2Status = 'CONFIRMED';
        postR2Contested = false;
      } else if (SEVERITY_RANK[effectiveSeverity] > SEVERITY_RANK[cluster.highestSeverity]) {
        postR2Status = 'DOWNGRADED';
        postR2Contested = true;
      } else {
        postR2Status = 'MIXED_SEVERITY';
        postR2Contested = true;
      }
    }

    let summary;
    if (peerVerdicts.length > 0) {
      summary = summarizeVerdictList(peerVerdicts);
      if (
        peerVerdicts.some(
          (v) => v.isPartialFalsePositive || (v.verdict !== 'FALSE_POSITIVE' && v.hasFalsePositive),
        ) ||
        crossAuthorVerdicts.some((v) => v.hasFalsePositive)
      ) {
        summary += ' (partial false positive)';
      } else if (
        peerVerdicts.some((v) => v.isPartialVote) ||
        crossAuthorVerdicts.some((v) => v.isPartialVote)
      ) {
        summary += ' (partial coverage)';
      }
    } else if (crossAuthorVerdicts.length > 0) {
      summary = summarizeVerdictList(crossAuthorVerdicts, { crossAuthor: true });
      if (crossAuthorVerdicts.some((v) => v.verdict !== 'FALSE_POSITIVE' && v.hasFalsePositive)) {
        summary += ' (partial false positive)';
      } else if (crossAuthorVerdicts.some((v) => v.isPartialVote)) {
        summary += ' (partial coverage)';
      }
    } else {
      summary = 'not cross-examined';
    }
    if (unverifiedRebuttals.length > 0) {
      summary += `, ${unverifiedRebuttals.length} unverified rebuttal(s)`;
    }

    const agreedPeers = peerVerdicts.filter((v) => v.verdict === 'AGREE').length;
    const downgradedPeers = peerVerdicts.filter((v) => v.verdict === 'DOWNGRADE').length;
    const falsePositivePeers = peerVerdicts.filter((v) => v.verdict === 'FALSE_POSITIVE').length;

    return {
      ...cluster,
      location:
        cluster.startLine === cluster.endLine
          ? `${cluster.path}:${cluster.startLine}`
          : `${cluster.path}:${cluster.startLine}-${cluster.endLine}`,
      effectiveSeverity,
      postR2Status,
      postR2Contested,
      round2: {
        peerVerdicts,
        crossAuthorVerdicts,
        unverifiedRebuttals,
        counts: {
          agreedPeers,
          downgradedPeers,
          falsePositivePeers,
          unverifiedRebuttals: unverifiedRebuttals.length,
        },
        summary,
      },
    };
  });

  reconciledClusters.sort(
    (a, b) =>
      (a.postR2Status === 'LIKELY_FALSE_POSITIVE' ? 1 : 0) -
        (b.postR2Status === 'LIKELY_FALSE_POSITIVE' ? 1 : 0) ||
      RECONCILED_SEVERITY_RANK[a.effectiveSeverity] -
        RECONCILED_SEVERITY_RANK[b.effectiveSeverity] ||
      b.agreementCount +
        b.round2.counts.agreedPeers -
        (a.agreementCount + a.round2.counts.agreedPeers) ||
      b.agreementCount - a.agreementCount ||
      cmpStr(a.path, b.path) ||
      a.startLine - b.startLine ||
      cmpStr(a.clusterId, b.clusterId),
  );

  return {
    ...clusterResult,
    clusters: reconciledClusters,
    round2Reconciled: true,
  };
}

function formatLocation(citation) {
  if (!isPlainObject(citation) || !isNonEmptyString(citation.path)) return 'unknown';
  const start = citation.startLine ?? '?';
  const end = citation.endLine ?? start;
  return start === end ? `${citation.path}:${start}` : `${citation.path}:${start}-${end}`;
}

function formatHelp() {
  return [
    'Usage: node verify-citations.mjs --mode round1|round2|cluster [--root <dir>] --input <file> [--claims <json>] [--round2 <json>...] [--max-findings <n>] [--json]',
    '',
    'Options:',
    '  --mode <mode>          Verification mode: round1, round2, or cluster (required)',
    '  --root <dir>           Root directory of standalone clone (required for round1, round2)',
    '  --input <file>         Input JSON or single ```json fenced output file (required)',
    '  --claims <json>          JSON file of peer Round 1 claims (required for round2)',
    '  --round2 <json>          Round 2 verify-citations --mode round2 --json output (repeatable; cluster only)',
    '  --seat <seatId>          Authoritative reviewer seat ID (round1, round2)',
    '  --surviving-judges <n>   Total clean surviving judges (required for cluster)',
    '  --max-findings <n>       Positive integer item cap (default: 20 for round1; claims length/30 for round2)',
    '  --json                 Emit schema: 1 JSON envelope to stdout',
    '  --help, -h             Show this help message and exit 0',
    '',
    'Exit codes:',
    '  0  Processed successfully',
    '  1  MALFORMED_OUTPUT (invalid JSON, bad fences, wrong schema, oversized input)',
    '  4  CLI or runtime error',
  ].join('\n');
}

function hasHelpFlag(argv) {
  for (const token of argv) {
    if (token === '--') break;
    if (token === '--help' || token === '-h') return true;
  }
  return false;
}

function parsePositiveIntFlag(raw, name) {
  if (!/^\d+$/.test(raw)) {
    throw new GuardError(
      'INVALID_ARGS',
      `Flag --${name} must be a positive integer, got "${raw}".`,
      EXIT_CODES.ERROR,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new GuardError(
      'INVALID_ARGS',
      `Flag --${name} must be a positive integer, got "${raw}".`,
      EXIT_CODES.ERROR,
    );
  }
  return value;
}

function formatHumanReport(summary, droppedItems, labelKey) {
  const lines = [`STATUS: ${CHECK_NAME} — ${sanitizeSingleLine(summary)}`];
  for (const item of droppedItems) {
    const seat = sanitizeSingleLine(item.seatId ?? 'unknown');
    const loc = sanitizeSingleLine(formatLocation(item.citation));
    const code = sanitizeSingleLine(item.reasonCode);
    const label = sanitizeSingleLine(item[labelKey] ?? `(no ${labelKey})`);
    lines.push(`${seat} | ${loc} | ${code} | ${label}`);
  }
  return lines.join('\n');
}

function emitMalformedError(err, { json, stdout, stderr }) {
  const payload = buildJsonEnvelope({
    check: CHECK_NAME,
    status: 'MALFORMED_OUTPUT',
    summary: `${err.code}: ${err.message}`,
    base: null,
    head: null,
    findings: [],
    error: { code: err.code, message: err.message },
  });
  if (json) {
    emitResult(payload, { json: true, stdout, stderr });
  } else {
    stderr.write(`${sanitizeSingleLine(err.code)}: ${sanitizeSingleLine(err.message)}\n`);
  }
  return EXIT_CODES.FAIL;
}

export function runCli(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  if (hasHelpFlag(argv)) {
    stdout.write(`${formatHelp()}\n`);
    return EXIT_CODES.OK;
  }

  let json = argv.includes('--json');
  try {
    const { flags } = parseArgs(argv, {
      booleanFlags: ['json', 'help'],
      valueFlags: ['mode', 'root', 'input', 'claims', 'seat', 'surviving-judges', 'max-findings'],
      repeatableFlags: ['round2'],
      aliases: { '-h': '--help' },
      allowPositionals: false,
    });
    json = Boolean(flags.json);

    if (!flags.mode || !VALID_MODES.has(flags.mode)) {
      throw new GuardError(
        'INVALID_ARGS',
        `Flag --mode is required and must be one of round1, round2, cluster.`,
        EXIT_CODES.ERROR,
      );
    }
    if (flags.round2.length > 0 && flags.mode !== 'cluster') {
      throw new GuardError(
        'INVALID_ARGS',
        'Flag --round2 is only valid with --mode cluster.',
        EXIT_CODES.ERROR,
      );
    }
    if (!isNonEmptyString(flags.input)) {
      throw new GuardError('INVALID_ARGS', 'Flag --input is required.', EXIT_CODES.ERROR);
    }

    const maxFindings =
      flags['max-findings'] !== undefined
        ? parsePositiveIntFlag(flags['max-findings'], 'max-findings')
        : undefined;

    if (flags.mode === 'round1') {
      if (!isNonEmptyString(flags.root)) {
        throw new GuardError(
          'INVALID_ARGS',
          'Flag --root is required for --mode round1.',
          EXIT_CODES.ERROR,
        );
      }
      const envelope = extractJsonEnvelope(flags.input);
      const extra = verifyRound1Output(envelope, flags.root, {
        maxFindings: maxFindings ?? DEFAULT_MAX_FINDINGS,
        seatId: flags.seat ?? null,
      });
      const status =
        extra.counts.verified > 0
          ? 'VERIFIED'
          : extra.counts.unverified + extra.counts.quarantined > 0
            ? 'SURVIVED_ZERO_VERIFIED'
            : 'CLEAN';
      const summary = `round1 ${status} (${extra.counts.verified} verified, ${extra.counts.unverified} unverified, ${extra.counts.quarantined} quarantined)`;
      const payload = buildJsonEnvelope({
        check: CHECK_NAME,
        status,
        summary,
        findings: [],
        extra,
      });
      const humanText = formatHumanReport(
        summary,
        [...extra.unverified, ...extra.quarantined],
        'title',
      );
      emitResult(payload, { json, humanText, stdout, stderr });
      return EXIT_CODES.OK;
    }

    if (flags.mode === 'round2') {
      if (!isNonEmptyString(flags.root)) {
        throw new GuardError(
          'INVALID_ARGS',
          'Flag --root is required for --mode round2.',
          EXIT_CODES.ERROR,
        );
      }
      if (!isNonEmptyString(flags.claims)) {
        throw new GuardError(
          'INVALID_ARGS',
          'Flag --claims is required for --mode round2.',
          EXIT_CODES.ERROR,
        );
      }
      const rawClaims = readUtf8WithCap(flags.claims, MAX_CLUSTER_INPUT_BYTES, 'Claims file');
      let claims;
      try {
        claims = JSON.parse(stripLeadingBom(rawClaims));
      } catch (err) {
        throw new GuardError(
          'INVALID_CLAIMS',
          `Claims file is not valid JSON: ${err.message}`,
          EXIT_CODES.ERROR,
        );
      }
      const envelope = extractJsonEnvelope(flags.input);
      const extra = verifyRound2Output(envelope, flags.root, claims, {
        maxFindings,
        seatId: flags.seat ?? null,
      });
      const status =
        extra.counts.totalInput === 0
          ? 'CLEAN'
          : extra.counts.agreed + extra.counts.verifiedRebuttals > 0
            ? 'VERIFIED'
            : 'SURVIVED_ZERO_VERIFIED';
      const summary = `round2 ${status} (${extra.counts.agreed} agreed, ${extra.counts.verifiedRebuttals} verified rebuttals, ${extra.counts.unverifiedRebuttals} unverified rebuttals, ${extra.counts.quarantined} quarantined)`;
      const payload = buildJsonEnvelope({
        check: CHECK_NAME,
        status,
        summary,
        findings: [],
        extra,
      });
      const humanText = formatHumanReport(
        summary,
        [...extra.unverifiedRebuttals, ...extra.quarantined],
        'claimId',
      );
      emitResult(payload, { json, humanText, stdout, stderr });
      return EXIT_CODES.OK;
    }

    // flags.mode === 'cluster'
    if (flags['surviving-judges'] === undefined) {
      throw new GuardError(
        'INVALID_ARGS',
        'Flag --surviving-judges is required for --mode cluster.',
        EXIT_CODES.ERROR,
      );
    }
    const survivingJudges = parsePositiveIntFlag(flags['surviving-judges'], 'surviving-judges');
    const rawCluster = readUtf8WithCap(flags.input, MAX_CLUSTER_INPUT_BYTES, 'Cluster input file');
    let parsedFindings;
    try {
      parsedFindings = JSON.parse(stripLeadingBom(rawCluster));
    } catch (err) {
      throw malformedError(`Cluster input is not valid JSON: ${err.message}`);
    }
    let extra = clusterFindings(parsedFindings, { survivingJudges });
    if (flags.round2.length > 0) {
      const round2Payloads = flags.round2.map((round2Path) => {
        let rawRound2;
        try {
          rawRound2 = readUtf8WithCap(round2Path, MAX_CLUSTER_INPUT_BYTES, 'Round 2 file');
        } catch (err) {
          if (err instanceof GuardError && err.code === 'MALFORMED_OUTPUT') {
            throw new GuardError('INVALID_ROUND2', err.message, EXIT_CODES.ERROR);
          }
          throw err;
        }
        try {
          return JSON.parse(stripLeadingBom(rawRound2));
        } catch (err) {
          throw new GuardError(
            'INVALID_ROUND2',
            `Round 2 file "${round2Path}" is not valid JSON: ${err.message}`,
            EXIT_CODES.ERROR,
          );
        }
      });
      extra = reconcileRound2(extra, round2Payloads);
    }
    const status = 'CLUSTERED';
    const summary = `cluster ${status} (${extra.clusters.length} clusters, ${extra.accountedFor}/${extra.totalVerified} verified findings, ${extra.survivingJudges} surviving judges${extra.round2Reconciled ? ', round2 reconciled' : ''})`;
    const payload = buildJsonEnvelope({
      check: CHECK_NAME,
      status,
      summary,
      findings: [],
      extra,
    });
    const humanText = formatHumanReport(summary, [], 'title');
    emitResult(payload, { json, humanText, stdout, stderr });
    return EXIT_CODES.OK;
  } catch (err) {
    if (err instanceof GuardError && err.code === 'MALFORMED_OUTPUT') {
      return emitMalformedError(err, { json, stdout, stderr });
    }
    const exitCode = emitErrorResult(CHECK_NAME, err, { json, stdout, stderr });
    return exitCode === EXIT_CODES.OK || exitCode === EXIT_CODES.FAIL
      ? exitCode
      : EXIT_CODES.ERROR;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = runCli(process.argv.slice(2));
}

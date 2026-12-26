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
export const MIN_CRITERIA = 1;
export const MAX_CRITERIA = 6;
export const MAX_RECOMMENDATIONS = 3;
export const RESERVED_CRITERION = 'other';
export const GENERAL_RECOMMENDATION_CRITERION = 'general';
export const ARTIFACT_DEFAULT_CRITERIA = Object.freeze([
  'Correctness',
  'Security',
  'Architecture',
  'Maintainability',
]);
export const PROPOSAL_DEFAULT_CRITERIA = Object.freeze([
  'Feasibility',
  'Risks',
  'Hidden Assumptions',
  'Simplicity',
]);
export const COMMON_EXTRA_CRITERIA = Object.freeze([
  'Usability',
  'Accessibility',
  'Performance',
  'Scalability',
]);
export const PROPOSAL_CRITIQUE_BUCKETS = Object.freeze([
  'flaws',
  'hiddenAssumptions',
  'risks',
  'simplerAlternatives',
]);
const BINARY_SNIFF_BYTES = 8192;
const MAX_CLUSTER_INPUT_BYTES = MAX_TEXT_BLOB_BYTES;

const SEVERITIES = Object.freeze(['P0', 'P1', 'P2', 'P3']);
const SEVERITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2, P3: 3 });
const ROUND2_VERDICTS = new Set(['AGREE', 'DOWNGRADE', 'FALSE_POSITIVE']);
const VALID_MODES = new Set([
  'round1',
  'round2',
  'proposal-round1',
  'proposal-round2',
  'cluster',
  'aggregate',
]);
const SURVIVING_SEAT_STATES = new Set([
  'VERIFIED',
  'CLEAN',
  'SURVIVED_ZERO_VERIFIED',
  'VALIDATED',
]);
const VALID_AGGREGATE_MODES = new Set(['git', 'nongit', 'proposal']);
const VALID_ROUND2_STATUSES = new Set(['skipped', 'completed', 'ROUND_2_FAILED']);
const ALLOWED_AGGREGATE_TOP_KEYS = new Set([
  'schema',
  'mode',
  'criteria',
  'round2Status',
  'round1Claims',
  'seats',
]);
const ALLOWED_AGGREGATE_SEAT_KEYS = new Set([
  'seatId',
  'family',
  'terminalState',
  'scores',
  'quarantinedScores',
  'scoresByCriterion',
  'verifiedFindings',
  'recommendations',
  'round2TerminalState',
  'round2RevisedScores',
  'round2Evaluations',
  'round2AgreedP0Criteria',
  'round2RecommendationScores',
]);
const ROUND2_SEAT_DATA_KEYS = Object.freeze([
  'round2RevisedScores',
  'round2Evaluations',
  'round2RecommendationScores',
  'round2AgreedP0Criteria',
]);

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

function collapseWhitespace(value) {
  return value.trim().replace(/\s+/g, ' ');
}

export function normalizeCriteria(rawCriteria) {
  if (!Array.isArray(rawCriteria)) {
    throw new GuardError(
      'INVALID_CRITERIA',
      'Criteria must be an array of 1 to 6 non-empty strings.',
      EXIT_CODES.ERROR,
    );
  }
  if (rawCriteria.length < MIN_CRITERIA || rawCriteria.length > MAX_CRITERIA) {
    throw new GuardError(
      'INVALID_CRITERIA',
      `Expected ${MIN_CRITERIA}..${MAX_CRITERIA} criteria, got ${rawCriteria.length}.`,
      EXIT_CODES.ERROR,
    );
  }
  const criteria = [];
  const lookup = new Map();
  for (let i = 0; i < rawCriteria.length; i += 1) {
    const raw = rawCriteria[i];
    if (typeof raw !== 'string') {
      throw new GuardError(
        'INVALID_CRITERIA',
        `Criterion at index ${i} must be a non-empty string.`,
        EXIT_CODES.ERROR,
      );
    }
    const cleaned = collapseWhitespace(raw);
    if (!cleaned) {
      throw new GuardError(
        'INVALID_CRITERIA',
        `Criterion at index ${i} must not be empty.`,
        EXIT_CODES.ERROR,
      );
    }
    const key = cleaned.toLowerCase();
    if (key === RESERVED_CRITERION) {
      throw new GuardError(
        'INVALID_CRITERIA',
        `Criterion "${RESERVED_CRITERION}" is reserved and cannot be selected.`,
        EXIT_CODES.ERROR,
      );
    }
    if (lookup.has(key)) {
      throw new GuardError(
        'INVALID_CRITERIA',
        `Duplicate criterion "${cleaned}" (conflicts with "${lookup.get(key)}").`,
        EXIT_CODES.ERROR,
      );
    }
    lookup.set(key, cleaned);
    criteria.push(cleaned);
  }
  return { criteria, lookup };
}

function resolveCriterion(rawValue, criteriaLookup, { allowOther = false, allowGeneral = false } = {}) {
  if (typeof rawValue !== 'string') return null;
  const cleaned = collapseWhitespace(rawValue);
  if (!cleaned) return null;
  const key = cleaned.toLowerCase();
  if (criteriaLookup.has(key)) {
    return criteriaLookup.get(key);
  }
  if (allowOther && key === RESERVED_CRITERION) {
    return RESERVED_CRITERION;
  }
  if (allowGeneral && key === GENERAL_RECOMMENDATION_CRITERION) {
    return GENERAL_RECOMMENDATION_CRITERION;
  }
  return null;
}

function validateScoreEntries(
  rawScores,
  criteriaLookup,
  { seatId = null, markMissing = true, canonicalCriteria = [] } = {},
) {
  const resolvedSeatId = isNonEmptyString(seatId) ? seatId.trim() : null;
  const scores = [];
  const quarantinedScores = [];
  const reasonCounts = {};
  const seenCriteria = new Set();
  const scoresByCriterion = {};

  for (let index = 0; index < rawScores.length; index += 1) {
    const entry = rawScores[index];
    const quarantine = (reasonCode, message, criterion = null) => {
      incrementReason(reasonCounts, reasonCode);
      quarantinedScores.push({
        index,
        ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
        reasonCode,
        criterion,
        message,
      });
    };

    if (!isPlainObject(entry)) {
      quarantine('INVALID_SCORE_VALUE', 'Score entry must be an object.');
      continue;
    }

    const canonical = resolveCriterion(entry.criterion, criteriaLookup, {
      allowOther: false,
      allowGeneral: false,
    });
    if (!canonical) {
      quarantine(
        'UNKNOWN_CRITERION',
        `Unknown criterion in score entry: ${JSON.stringify(entry.criterion)}.`,
        typeof entry.criterion === 'string' ? entry.criterion : null,
      );
      continue;
    }

    if (seenCriteria.has(canonical)) {
      quarantine(
        'DUPLICATE_CRITERION',
        `Duplicate score entry for criterion "${canonical}".`,
        canonical,
      );
      continue;
    }
    seenCriteria.add(canonical);

    let normalizedScore = null;
    if (Number.isInteger(entry.score) && entry.score >= 1 && entry.score <= 5) {
      normalizedScore = entry.score;
    } else if (typeof entry.score === 'string' && entry.score.trim().toUpperCase() === 'N/A') {
      normalizedScore = 'N/A';
    } else {
      quarantine(
        'INVALID_SCORE_VALUE',
        `Invalid score value for "${canonical}": expected integer 1..5 or "N/A", got ${JSON.stringify(entry.score)}.`,
        canonical,
      );
      if (markMissing) {
        scoresByCriterion[canonical] = {
          criterion: canonical,
          status: 'QUARANTINED',
          score: null,
          rationale: null,
        };
      }
      continue;
    }

    if (!isNonEmptyString(entry.rationale)) {
      quarantine(
        'INVALID_SCORE_VALUE',
        `Score entry for "${canonical}" must include a non-empty rationale.`,
        canonical,
      );
      if (markMissing) {
        scoresByCriterion[canonical] = {
          criterion: canonical,
          status: 'QUARANTINED',
          score: null,
          rationale: null,
        };
      }
      continue;
    }

    const rationale = entry.rationale.trim();
    scores.push({
      ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
      criterion: canonical,
      score: normalizedScore,
      rationale,
    });
    if (markMissing) {
      scoresByCriterion[canonical] = {
        criterion: canonical,
        status: normalizedScore === 'N/A' ? 'NA' : 'SCORED',
        score: normalizedScore,
        rationale,
      };
    }
  }

  const missingCriteria = [];
  if (markMissing) {
    for (const criterion of canonicalCriteria) {
      if (!Object.hasOwn(scoresByCriterion, criterion)) {
        missingCriteria.push(criterion);
        scoresByCriterion[criterion] = {
          criterion,
          status: 'MISSING',
          score: null,
          rationale: null,
        };
      }
    }
  }

  return { scores, quarantinedScores, missingCriteria, scoresByCriterion, reasonCounts };
}

function validateRecommendations(
  rawRecs,
  criteriaLookup,
  { seatId = null, maxRecommendations = MAX_RECOMMENDATIONS } = {},
) {
  const resolvedSeatId = isNonEmptyString(seatId) ? seatId.trim() : null;
  const recommendations = [];
  const quarantinedRecommendations = [];
  const reasonCounts = {};

  if (rawRecs === undefined) {
    return { recommendations, quarantinedRecommendations, reasonCounts };
  }
  if (!Array.isArray(rawRecs)) {
    incrementReason(reasonCounts, 'SCHEMA_INVALID');
    quarantinedRecommendations.push({
      index: 0,
      ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
      reasonCode: 'SCHEMA_INVALID',
      title: null,
      message: 'recommendations field must be an array.',
    });
    return { recommendations, quarantinedRecommendations, reasonCounts };
  }

  let nextNum = 1;
  for (let index = 0; index < rawRecs.length; index += 1) {
    const item = rawRecs[index];
    const titlePreview = isPlainObject(item) && typeof item.title === 'string' ? item.title : null;
    if (index >= maxRecommendations) {
      incrementReason(reasonCounts, 'RECOMMENDATION_CAP_EXCEEDED');
      quarantinedRecommendations.push({
        index,
        ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
        reasonCode: 'RECOMMENDATION_CAP_EXCEEDED',
        title: titlePreview,
        message: `Recommendation index ${index} exceeds maxRecommendations (${maxRecommendations}).`,
      });
      continue;
    }

    const quarantine = (message) => {
      incrementReason(reasonCounts, 'SCHEMA_INVALID');
      quarantinedRecommendations.push({
        index,
        ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
        reasonCode: 'SCHEMA_INVALID',
        title: titlePreview,
        message,
      });
    };

    if (!isPlainObject(item)) {
      quarantine('Recommendation must be an object.');
      continue;
    }
    if (!isNonEmptyString(item.title)) {
      quarantine('Recommendation title must be a non-empty string.');
      continue;
    }
    const criterion = resolveCriterion(item.criterion, criteriaLookup, {
      allowOther: false,
      allowGeneral: true,
    });
    if (!criterion) {
      quarantine(
        `Recommendation criterion must match a selected criterion or "${GENERAL_RECOMMENDATION_CRITERION}", got ${JSON.stringify(item.criterion)}.`,
      );
      continue;
    }
    if (!isNonEmptyString(item.suggestion)) {
      quarantine('Recommendation suggestion must be a non-empty string.');
      continue;
    }
    if (!isNonEmptyString(item.rationale)) {
      quarantine('Recommendation rationale must be a non-empty string.');
      continue;
    }

    const id = resolvedSeatId ? `J${resolvedSeatId}-REC-${nextNum}` : `REC-${nextNum}`;
    nextNum += 1;
    recommendations.push({
      id,
      index,
      ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
      title: item.title.trim(),
      criterion,
      suggestion: item.suggestion.trim(),
      rationale: item.rationale.trim(),
    });
  }

  return { recommendations, quarantinedRecommendations, reasonCounts };
}

function buildPeerRecommendationsMap(peerRecommendations) {
  if (peerRecommendations === undefined || peerRecommendations === null) {
    return new Map();
  }
  if (!Array.isArray(peerRecommendations)) {
    throw new GuardError(
      'INVALID_RECOMMENDATIONS',
      'Peer recommendations must be a JSON array.',
      EXIT_CODES.ERROR,
    );
  }
  const map = new Map();
  for (let i = 0; i < peerRecommendations.length; i += 1) {
    const rec = peerRecommendations[i];
    if (!isPlainObject(rec)) {
      throw new GuardError(
        'INVALID_RECOMMENDATIONS',
        `Peer recommendation at index ${i} must be a plain object.`,
        EXIT_CODES.ERROR,
      );
    }
    const id = isNonEmptyString(rec.id)
      ? rec.id.trim()
      : isNonEmptyString(rec.recId)
        ? rec.recId.trim()
        : null;
    if (!id) {
      throw new GuardError(
        'INVALID_RECOMMENDATIONS',
        `Peer recommendation at index ${i} must include a non-empty "id" string.`,
        EXIT_CODES.ERROR,
      );
    }
    map.set(id, {
      id,
      seatId: isNonEmptyString(rec.seatId) ? rec.seatId.trim() : null,
    });
  }
  return map;
}

function validateRecommendationScores(
  rawRecScores,
  peerRecsMap,
  ownRecommendationIds,
  { seatId = null } = {},
) {
  const resolvedSeatId = isNonEmptyString(seatId) ? seatId.trim() : null;
  const recommendationScores = [];
  const quarantinedRecommendationScores = [];
  const reasonCounts = {};

  if (rawRecScores === undefined) {
    return { recommendationScores, quarantinedRecommendationScores, reasonCounts };
  }

  const ownRecIdsProvided = ownRecommendationIds !== undefined && ownRecommendationIds !== null;
  let ownRecIdsSet = new Set();
  if (ownRecommendationIds instanceof Set || Array.isArray(ownRecommendationIds)) {
    const items = ownRecommendationIds instanceof Set ? [...ownRecommendationIds] : ownRecommendationIds;
    for (let i = 0; i < items.length; i += 1) {
      if (!isNonEmptyString(items[i])) {
        throw new GuardError(
          'INVALID_RECOMMENDATIONS',
          `ownRecommendationIds entry at index ${i} must be a non-empty string ID, got ${JSON.stringify(items[i])}.`,
          EXIT_CODES.ERROR,
        );
      }
      ownRecIdsSet.add(items[i].trim());
    }
  } else if (ownRecIdsProvided) {
    throw new GuardError(
      'INVALID_RECOMMENDATIONS',
      'ownRecommendationIds must be an array or Set of strings.',
      EXIT_CODES.ERROR,
    );
  }

  const seenRecIds = new Set();
  for (let index = 0; index < rawRecScores.length; index += 1) {
    const entry = rawRecScores[index];
    const quarantine = (reasonCode, message, recId = null) => {
      incrementReason(reasonCounts, reasonCode);
      quarantinedRecommendationScores.push({
        index,
        ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
        reasonCode,
        recId,
        message,
      });
    };

    if (!isPlainObject(entry)) {
      quarantine('SCHEMA_INVALID', 'Recommendation score entry must be an object.');
      continue;
    }

    const recId = isNonEmptyString(entry.recId) ? entry.recId.trim() : null;
    if (!recId) {
      quarantine(
        'UNKNOWN_RECOMMENDATION',
        `Missing or invalid recId: ${JSON.stringify(entry.recId)}.`,
        typeof entry.recId === 'string' ? entry.recId : null,
      );
      continue;
    }

    const peerRec = peerRecsMap.get(recId) ?? null;
    if (
      ownRecIdsSet.has(recId) ||
      (resolvedSeatId !== null &&
        ((peerRec !== null && peerRec.seatId !== null && peerRec.seatId === resolvedSeatId) ||
          recId.startsWith(`J${resolvedSeatId}-REC-`)))
    ) {
      quarantine(
        'SELF_SCORING_REJECTED',
        `Self-scoring is not allowed for recommendation "${recId}".`,
        recId,
      );
      continue;
    }

    if (!peerRec) {
      quarantine(
        'UNKNOWN_RECOMMENDATION',
        `Unknown peer recommendation ID "${recId}".`,
        recId,
      );
      continue;
    }

    if (seenRecIds.has(recId)) {
      quarantine(
        'DUPLICATE_RECOMMENDATION',
        `Duplicate score for recommendation "${recId}".`,
        recId,
      );
      continue;
    }
    seenRecIds.add(recId);

    if (!Number.isInteger(entry.score) || entry.score < 1 || entry.score > 5) {
      quarantine(
        'INVALID_SCORE_VALUE',
        `Invalid recommendation score for "${recId}": expected integer 1..5, got ${JSON.stringify(entry.score)}.`,
        recId,
      );
      continue;
    }

    if (!isNonEmptyString(entry.rationale)) {
      quarantine(
        'SCHEMA_INVALID',
        `Recommendation score for "${recId}" must include a non-empty rationale.`,
        recId,
      );
      continue;
    }

    let overlapsWith = null;
    if (entry.overlapsWith !== undefined && entry.overlapsWith !== null) {
      if (!isNonEmptyString(entry.overlapsWith)) {
        quarantine(
          'INVALID_OVERLAP_ID',
          `overlapsWith for "${recId}" must be a non-empty recommendation ID string.`,
          recId,
        );
        continue;
      }
      const candidate = entry.overlapsWith.trim();
      const validOwn = ownRecIdsProvided
        ? ownRecIdsSet.has(candidate)
        : resolvedSeatId !== null &&
          candidate.startsWith(`J${resolvedSeatId}-REC-`) &&
          !peerRecsMap.has(candidate);
      if (!validOwn) {
        quarantine(
          'INVALID_OVERLAP_ID',
          `overlapsWith "${candidate}" must reference one of this seat's own Round 1 recommendation IDs.`,
          recId,
        );
        continue;
      }
      overlapsWith = candidate;
    }

    recommendationScores.push({
      index,
      ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
      recId,
      score: entry.score,
      rationale: entry.rationale.trim(),
      overlapsWith,
    });
  }

  return { recommendationScores, quarantinedRecommendationScores, reasonCounts };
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

function validateRound1Schema(item, criteriaLookup) {
  if (!isPlainObject(item)) return { error: 'Finding must be an object.', criterion: null };
  if (!SEVERITIES.includes(item.severity)) {
    return { error: `Invalid severity: ${JSON.stringify(item.severity)}.`, criterion: null };
  }
  const canonicalCriterion = resolveCriterion(item.criterion, criteriaLookup, {
    allowOther: true,
    allowGeneral: false,
  });
  if (!canonicalCriterion) {
    return {
      error: `Invalid criterion: ${JSON.stringify(item.criterion)}.`,
      criterion: null,
    };
  }
  if (!isNonEmptyString(item.title)) {
    return { error: 'Finding title must be a non-empty string.', criterion: null };
  }
  if (!isNonEmptyString(item.explanation)) {
    return { error: 'Finding explanation must be a non-empty string.', criterion: null };
  }
  if (!isPlainObject(item.citation)) {
    return { error: 'Finding citation must be an object.', criterion: null };
  }
  if (typeof item.citation.quote !== 'string') {
    return { error: 'Finding citation.quote must be a string.', criterion: null };
  }
  return { error: null, criterion: canonicalCriterion };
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
  {
    maxFindings = DEFAULT_MAX_FINDINGS,
    seatId = null,
    criteria = ARTIFACT_DEFAULT_CRITERIA,
    maxRecommendations = MAX_RECOMMENDATIONS,
  } = {},
) {
  const realRoot = resolveRealRoot(rootDir);
  const normalizedCriteria = normalizeCriteria(criteria);
  if (!Number.isInteger(maxFindings) || maxFindings < 1) {
    throw new GuardError(
      'INVALID_ARGS',
      'maxFindings must be a positive integer.',
      EXIT_CODES.ERROR,
    );
  }
  if (!Number.isInteger(maxRecommendations) || maxRecommendations < 1) {
    throw new GuardError(
      'INVALID_ARGS',
      'maxRecommendations must be a positive integer.',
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
  if (!Array.isArray(envelope.scores)) {
    throw malformedError('Round 1 output must include a "scores" array.');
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
    const schemaCheck = validateRound1Schema(item, normalizedCriteria.lookup);
    if (schemaCheck.error) {
      incrementReason(reasonCounts, 'SCHEMA_INVALID');
      quarantined.push({
        index,
        ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
        reasonCode: 'SCHEMA_INVALID',
        message: schemaCheck.error,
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
        criterion: schemaCheck.criterion,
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
      criterion: schemaCheck.criterion,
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

  const scoreRes = validateScoreEntries(envelope.scores, normalizedCriteria.lookup, {
    seatId: resolvedSeatId,
    markMissing: true,
    canonicalCriteria: normalizedCriteria.criteria,
  });
  const recRes = validateRecommendations(envelope.recommendations, normalizedCriteria.lookup, {
    seatId: resolvedSeatId,
    maxRecommendations,
  });

  return {
    mode: 'round1',
    criteria: normalizedCriteria.criteria,
    verified,
    unverified,
    quarantined,
    scores: scoreRes.scores,
    quarantinedScores: scoreRes.quarantinedScores,
    missingCriteria: scoreRes.missingCriteria,
    scoresByCriterion: scoreRes.scoresByCriterion,
    scoreReasonCounts: scoreRes.reasonCounts,
    recommendations: recRes.recommendations,
    quarantinedRecommendations: recRes.quarantinedRecommendations,
    recommendationReasonCounts: recRes.reasonCounts,
    counts: {
      verified: verified.length,
      unverified: unverified.length,
      quarantined: quarantined.length,
      totalInput,
      scores: scoreRes.scores.length,
      quarantinedScores: scoreRes.quarantinedScores.length,
      missingCriteria: scoreRes.missingCriteria.length,
      recommendations: recRes.recommendations.length,
      quarantinedRecommendations: recRes.quarantinedRecommendations.length,
    },
    reasonCounts,
  };
}

export function verifyProposalRound1Output(
  envelope,
  {
    maxFindings = DEFAULT_MAX_FINDINGS,
    seatId = null,
    criteria = PROPOSAL_DEFAULT_CRITERIA,
    maxRecommendations = MAX_RECOMMENDATIONS,
  } = {},
) {
  const normalizedCriteria = normalizeCriteria(criteria);
  if (!Number.isInteger(maxFindings) || maxFindings < 1) {
    throw new GuardError(
      'INVALID_ARGS',
      'maxFindings must be a positive integer.',
      EXIT_CODES.ERROR,
    );
  }
  if (!Number.isInteger(maxRecommendations) || maxRecommendations < 1) {
    throw new GuardError(
      'INVALID_ARGS',
      'maxRecommendations must be a positive integer.',
      EXIT_CODES.ERROR,
    );
  }
  if (!isPlainObject(envelope)) {
    throw malformedError('Proposal Round 1 output must be a plain JSON object.');
  }
  if (envelope.schema !== SCHEMA_VERSION) {
    throw malformedError(
      `Unsupported or missing schema version: expected ${SCHEMA_VERSION}, got ${JSON.stringify(envelope.schema)}.`,
    );
  }
  if (!isPlainObject(envelope.critiques)) {
    throw malformedError('Proposal Round 1 output must include a "critiques" object.');
  }
  for (const bucket of PROPOSAL_CRITIQUE_BUCKETS) {
    if (!Array.isArray(envelope.critiques[bucket])) {
      throw malformedError(`Proposal Round 1 critiques.${bucket} must be an array.`);
    }
  }
  if (!Array.isArray(envelope.scores)) {
    throw malformedError('Proposal Round 1 output must include a "scores" array.');
  }

  const resolvedSeatId = isNonEmptyString(seatId) ? seatId.trim() : null;
  const critiques = {
    flaws: [],
    hiddenAssumptions: [],
    risks: [],
    simplerAlternatives: [],
  };
  const quarantinedCritiques = [];
  const reasonCounts = {};
  let totalInputCritiques = 0;
  let validCritiques = 0;

  for (const bucket of PROPOSAL_CRITIQUE_BUCKETS) {
    const bucketItems = envelope.critiques[bucket];
    for (let index = 0; index < bucketItems.length; index += 1) {
      const item = bucketItems[index];
      const globalIndex = totalInputCritiques;
      totalInputCritiques += 1;
      const titlePreview = isPlainObject(item) && typeof item.title === 'string' ? item.title : null;

      if (globalIndex >= maxFindings) {
        incrementReason(reasonCounts, 'FINDING_CAP_EXCEEDED');
        quarantinedCritiques.push({
          bucket,
          index,
          ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
          reasonCode: 'FINDING_CAP_EXCEEDED',
          title: titlePreview,
          message: `Critique index ${globalIndex} exceeds maxFindings (${maxFindings}).`,
        });
        continue;
      }

      const quarantine = (message) => {
        incrementReason(reasonCounts, 'SCHEMA_INVALID');
        quarantinedCritiques.push({
          bucket,
          index,
          ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
          reasonCode: 'SCHEMA_INVALID',
          title: titlePreview,
          message,
        });
      };

      if (!isPlainObject(item)) {
        quarantine('Critique item must be an object.');
        continue;
      }
      const canonicalCriterion = resolveCriterion(item.criterion, normalizedCriteria.lookup, {
        allowOther: true,
        allowGeneral: false,
      });
      if (!canonicalCriterion) {
        quarantine(`Invalid critique criterion: ${JSON.stringify(item.criterion)}.`);
        continue;
      }
      if (!isNonEmptyString(item.title)) {
        quarantine('Critique title must be a non-empty string.');
        continue;
      }
      if (!isNonEmptyString(item.detail)) {
        quarantine('Critique detail must be a non-empty string.');
        continue;
      }

      validCritiques += 1;
      critiques[bucket].push({
        ...(resolvedSeatId ? { seatId: resolvedSeatId } : {}),
        bucket,
        criterion: canonicalCriterion,
        title: item.title.trim(),
        detail: item.detail.trim(),
      });
    }
  }

  const scoreRes = validateScoreEntries(envelope.scores, normalizedCriteria.lookup, {
    seatId: resolvedSeatId,
    markMissing: true,
    canonicalCriteria: normalizedCriteria.criteria,
  });
  const recRes = validateRecommendations(envelope.recommendations, normalizedCriteria.lookup, {
    seatId: resolvedSeatId,
    maxRecommendations,
  });

  return {
    mode: 'proposal-round1',
    criteria: normalizedCriteria.criteria,
    critiques,
    quarantinedCritiques,
    scores: scoreRes.scores,
    quarantinedScores: scoreRes.quarantinedScores,
    missingCriteria: scoreRes.missingCriteria,
    scoresByCriterion: scoreRes.scoresByCriterion,
    scoreReasonCounts: scoreRes.reasonCounts,
    recommendations: recRes.recommendations,
    quarantinedRecommendations: recRes.quarantinedRecommendations,
    recommendationReasonCounts: recRes.reasonCounts,
    counts: {
      critiques: validCritiques,
      quarantinedCritiques: quarantinedCritiques.length,
      totalInputCritiques,
      scores: scoreRes.scores.length,
      quarantinedScores: scoreRes.quarantinedScores.length,
      missingCriteria: scoreRes.missingCriteria.length,
      recommendations: recRes.recommendations.length,
      quarantinedRecommendations: recRes.quarantinedRecommendations.length,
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
  {
    maxFindings,
    seatId = null,
    criteria = ARTIFACT_DEFAULT_CRITERIA,
    peerRecommendations = [],
    ownRecommendationIds,
  } = {},
) {
  const realRoot = resolveRealRoot(rootDir);
  const normalizedCriteria = normalizeCriteria(criteria);
  const claimsMap = buildClaimsMap(claims);
  const peerRecsMap = buildPeerRecommendationsMap(peerRecommendations);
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
  let rawEvaluations = [];
  if (claims.length > 0) {
    if (!Array.isArray(envelope.evaluations)) {
      throw malformedError('Round 2 output must include an "evaluations" array.');
    }
    rawEvaluations = envelope.evaluations;
  } else if (envelope.evaluations !== undefined) {
    if (!Array.isArray(envelope.evaluations)) {
      throw malformedError('Round 2 "evaluations" field must be an array when provided.');
    }
    rawEvaluations = envelope.evaluations;
  }
  if (envelope.revisedScores !== undefined && !Array.isArray(envelope.revisedScores)) {
    throw malformedError('Round 2 "revisedScores" field must be an array when provided.');
  }
  if (envelope.recommendationScores !== undefined && !Array.isArray(envelope.recommendationScores)) {
    throw malformedError('Round 2 "recommendationScores" field must be an array when provided.');
  }

  const evaluations = [];
  const unverifiedRebuttals = [];
  const quarantined = [];
  const reasonCounts = {};
  let verifiedRebuttals = 0;
  let agreed = 0;
  const totalInput = rawEvaluations.length;
  const reviewerSeat = isNonEmptyString(seatId) ? seatId.trim() : null;
  const seenClaimIds = new Set();

  for (let index = 0; index < totalInput; index += 1) {
    const item = rawEvaluations[index];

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

  const revisedRes = envelope.revisedScores !== undefined
    ? validateScoreEntries(envelope.revisedScores, normalizedCriteria.lookup, {
        seatId: reviewerSeat,
        markMissing: false,
        canonicalCriteria: normalizedCriteria.criteria,
      })
    : { scores: [], quarantinedScores: [], reasonCounts: {} };
  const recScoreRes = validateRecommendationScores(
    envelope.recommendationScores,
    peerRecsMap,
    ownRecommendationIds,
    { seatId: reviewerSeat },
  );

  return {
    mode: 'round2',
    criteria: normalizedCriteria.criteria,
    evaluations,
    unverifiedRebuttals,
    quarantined,
    revisedScores: revisedRes.scores,
    quarantinedRevisedScores: revisedRes.quarantinedScores,
    revisedScoreReasonCounts: revisedRes.reasonCounts,
    recommendationScores: recScoreRes.recommendationScores,
    quarantinedRecommendationScores: recScoreRes.quarantinedRecommendationScores,
    recommendationScoreReasonCounts: recScoreRes.reasonCounts,
    counts: {
      verifiedRebuttals,
      agreed,
      unverifiedRebuttals: unverifiedRebuttals.length,
      quarantined: quarantined.length,
      totalInput,
      revisedScores: revisedRes.scores.length,
      quarantinedRevisedScores: revisedRes.quarantinedScores.length,
      recommendationScores: recScoreRes.recommendationScores.length,
      quarantinedRecommendationScores: recScoreRes.quarantinedRecommendationScores.length,
    },
    reasonCounts,
  };
}

export function verifyProposalRound2Output(
  envelope,
  {
    seatId = null,
    criteria = PROPOSAL_DEFAULT_CRITERIA,
    peerRecommendations = [],
    ownRecommendationIds,
  } = {},
) {
  const normalizedCriteria = normalizeCriteria(criteria);
  const peerRecsMap = buildPeerRecommendationsMap(peerRecommendations);
  if (!isPlainObject(envelope)) {
    throw malformedError('Proposal Round 2 output must be a plain JSON object.');
  }
  if (envelope.schema !== SCHEMA_VERSION) {
    throw malformedError(
      `Unsupported or missing schema version: expected ${SCHEMA_VERSION}, got ${JSON.stringify(envelope.schema)}.`,
    );
  }
  if (envelope.revisedScores !== undefined && !Array.isArray(envelope.revisedScores)) {
    throw malformedError('Proposal Round 2 "revisedScores" field must be an array when provided.');
  }
  if (envelope.recommendationScores !== undefined && !Array.isArray(envelope.recommendationScores)) {
    throw malformedError('Proposal Round 2 "recommendationScores" field must be an array when provided.');
  }

  const reviewerSeat = isNonEmptyString(seatId) ? seatId.trim() : null;
  const revisedRes = envelope.revisedScores !== undefined
    ? validateScoreEntries(envelope.revisedScores, normalizedCriteria.lookup, {
        seatId: reviewerSeat,
        markMissing: false,
        canonicalCriteria: normalizedCriteria.criteria,
      })
    : { scores: [], quarantinedScores: [], reasonCounts: {} };
  const recScoreRes = validateRecommendationScores(
    envelope.recommendationScores,
    peerRecsMap,
    ownRecommendationIds,
    { seatId: reviewerSeat },
  );

  return {
    mode: 'proposal-round2',
    criteria: normalizedCriteria.criteria,
    revisedScores: revisedRes.scores,
    quarantinedRevisedScores: revisedRes.quarantinedScores,
    revisedScoreReasonCounts: revisedRes.reasonCounts,
    recommendationScores: recScoreRes.recommendationScores,
    quarantinedRecommendationScores: recScoreRes.quarantinedRecommendationScores,
    recommendationScoreReasonCounts: recScoreRes.reasonCounts,
    counts: {
      revisedScores: revisedRes.scores.length,
      quarantinedRevisedScores: revisedRes.quarantinedScores.length,
      recommendationScores: recScoreRes.recommendationScores.length,
      quarantinedRecommendationScores: recScoreRes.quarantinedRecommendationScores.length,
    },
  };
}

function formatScoreNumber(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function formatScoreToken(score, status) {
  if (status === 'SCORED' && typeof score === 'number') return String(score);
  if (status === 'NA' || score === 'N/A') return 'N/A';
  if (status === 'QUARANTINED') return 'QUARANTINED';
  return 'MISSING';
}

export function aggregatePanel(input) {
  if (!isPlainObject(input)) {
    throw malformedError('Aggregate input must be a plain JSON object.');
  }
  if (input.schema !== SCHEMA_VERSION) {
    throw malformedError(
      `Unsupported or missing schema version: expected ${SCHEMA_VERSION}, got ${JSON.stringify(input.schema)}.`,
    );
  }
  if (!VALID_AGGREGATE_MODES.has(input.mode)) {
    throw new GuardError(
      'INVALID_ARGS',
      `Aggregate mode must be one of git, nongit, proposal; got ${JSON.stringify(input.mode)}.`,
      EXIT_CODES.ERROR,
    );
  }
  const round2Status = input.round2Status ?? 'skipped';
  if (!VALID_ROUND2_STATUSES.has(round2Status)) {
    throw new GuardError(
      'INVALID_ARGS',
      `Aggregate round2Status must be one of skipped, completed, ROUND_2_FAILED; got ${JSON.stringify(round2Status)}.`,
      EXIT_CODES.ERROR,
    );
  }
  if (!Array.isArray(input.seats)) {
    throw malformedError('Aggregate input must include a "seats" array.');
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_AGGREGATE_TOP_KEYS.has(key)) {
      throw new GuardError(
        'INVALID_ARGS',
        `Unrecognized top-level field "${sanitizeSingleLine(key)}" in aggregate input. Allowed: ${[...ALLOWED_AGGREGATE_TOP_KEYS].join(', ')}.`,
        EXIT_CODES.ERROR,
      );
    }
  }

  const normalizedCriteria = normalizeCriteria(input.criteria);
  const { criteria, lookup } = normalizedCriteria;
  const isArtifactMode = input.mode !== 'proposal';

  const survivingSeats = [];
  const discardedSeats = [];
  const seenSeats = new Set();

  for (let i = 0; i < input.seats.length; i += 1) {
    const seat = input.seats[i];
    if (!isPlainObject(seat) || !isNonEmptyString(seat.seatId)) {
      throw malformedError(`Aggregate seat at index ${i} must be an object with a non-empty seatId.`);
    }
    for (const key of Object.keys(seat)) {
      if (!ALLOWED_AGGREGATE_SEAT_KEYS.has(key)) {
        throw new GuardError(
          'INVALID_ARGS',
          `Unrecognized field "${sanitizeSingleLine(key)}" on aggregate seat "${sanitizeSingleLine(seat.seatId)}". Allowed: ${[...ALLOWED_AGGREGATE_SEAT_KEYS].join(', ')}.`,
          EXIT_CODES.ERROR,
        );
      }
    }
    const sid = seat.seatId.trim();
    if (seenSeats.has(sid)) {
      throw new GuardError(
        'INVALID_ARGS',
        `Duplicate seatId "${sid}" in aggregate input.`,
        EXIT_CODES.ERROR,
      );
    }
    seenSeats.add(sid);
    const terminalState = isNonEmptyString(seat.terminalState) ? seat.terminalState.trim() : 'FAILED';
    const r2TerminalState =
      seat.round2TerminalState === undefined || seat.round2TerminalState === null
        ? null
        : isNonEmptyString(seat.round2TerminalState)
          ? seat.round2TerminalState.trim()
          : 'FAILED';
    if (round2Status === 'completed' && r2TerminalState === null) {
      const hasR2Data = ROUND2_SEAT_DATA_KEYS.some(
        (key) => Array.isArray(seat[key]) && seat[key].length > 0,
      );
      if (hasR2Data) {
        throw new GuardError(
          'INVALID_ARGS',
          `Seat "${sid}" includes Round 2 data without an explicit round2TerminalState.`,
          EXIT_CODES.ERROR,
        );
      }
    }
    if (SURVIVING_SEAT_STATES.has(terminalState)) {
      survivingSeats.push({ ...seat, seatId: sid, terminalState, round2TerminalState: r2TerminalState });
    } else {
      discardedSeats.push({ seatId: sid, terminalState });
    }
  }

  // Build claim lookup so Round 2 AGREE evaluations can resolve peer severity & criterion.
  const claimLookup = new Map();
  const registerClaim = (claim) => {
    if (!isPlainObject(claim)) return;
    const id = isNonEmptyString(claim.id)
      ? claim.id.trim()
      : isNonEmptyString(claim.claimId)
        ? claim.claimId.trim()
        : null;
    if (!id) return;
    const severity = SEVERITIES.includes(claim.severity) ? claim.severity : null;
    const criterion = resolveCriterion(claim.criterion, lookup, {
      allowOther: true,
      allowGeneral: false,
    });
    if (severity && criterion) {
      claimLookup.set(id, { id, severity, criterion });
    }
  };
  if (Array.isArray(input.round1Claims)) {
    for (const c of input.round1Claims) registerClaim(c);
  }
  for (const seat of survivingSeats) {
    if (Array.isArray(seat.verifiedFindings)) {
      for (const f of seat.verifiedFindings) registerClaim(f);
    }
  }

  const isSeatR2Clean = (seat) =>
    round2Status === 'completed' &&
    typeof seat.round2TerminalState === 'string' &&
    SURVIVING_SEAT_STATES.has(seat.round2TerminalState);

  const criteriaScores = [];
  for (const criterion of criteria) {
    const perJudge = [];
    const numericForMedian = [];
    const bySeverity = { P0: 0, P1: 0, P2: 0, P3: 0 };
    let verifiedFindingsCount = 0;
    const flags = [];

    for (const seat of survivingSeats) {
      const r1Excluded = isArtifactMode && seat.terminalState === 'SURVIVED_ZERO_VERIFIED';

      // Resolve Round 1 score.
      let r1Status = 'MISSING';
      let r1Score = null;
      let r1Rationale = null;

      if (Array.isArray(seat.scores)) {
        const hit = seat.scores.find(
          (s) =>
            isPlainObject(s) &&
            resolveCriterion(s.criterion, lookup, { allowOther: false, allowGeneral: false }) === criterion,
        );
        if (hit) {
          if (Number.isInteger(hit.score) && hit.score >= 1 && hit.score <= 5) {
            r1Status = 'SCORED';
            r1Score = hit.score;
          } else if (typeof hit.score === 'string' && hit.score.trim().toUpperCase() === 'N/A') {
            r1Status = 'NA';
            r1Score = 'N/A';
          }
          r1Rationale = isNonEmptyString(hit.rationale) ? hit.rationale.trim() : null;
        }
      }
      if (r1Status === 'MISSING' && Array.isArray(seat.quarantinedScores)) {
        const qHit = seat.quarantinedScores.find(
          (q) =>
            isPlainObject(q) &&
            resolveCriterion(q.criterion, lookup, { allowOther: false, allowGeneral: false }) === criterion,
        );
        if (qHit) {
          r1Status = 'QUARANTINED';
        }
      }
      if (r1Status === 'MISSING' && isPlainObject(seat.scoresByCriterion)) {
        const bc = seat.scoresByCriterion[criterion];
        if (isPlainObject(bc)) {
          if (bc.status === 'SCORED' && Number.isInteger(bc.score) && bc.score >= 1 && bc.score <= 5) {
            r1Status = 'SCORED';
            r1Score = bc.score;
            r1Rationale = isNonEmptyString(bc.rationale) ? bc.rationale.trim() : null;
          } else if (bc.status === 'NA' || bc.score === 'N/A') {
            r1Status = 'NA';
            r1Score = 'N/A';
            r1Rationale = isNonEmptyString(bc.rationale) ? bc.rationale.trim() : null;
          } else if (bc.status === 'QUARANTINED') {
            r1Status = 'QUARANTINED';
          }
        }
      }

      // Optional Round 2 score revision overlay (excluded if Round 2 ended SURVIVED_ZERO_VERIFIED in Artifact Mode).
      const r2Clean = isSeatR2Clean(seat);
      const applyR2Revision =
        r2Clean && !(isArtifactMode && seat.round2TerminalState === 'SURVIVED_ZERO_VERIFIED');
      let revised = false;
      let r2Score = null;
      let r2Status = null;
      let r2Rationale = null;
      if (applyR2Revision && Array.isArray(seat.round2RevisedScores)) {
        const revHit = seat.round2RevisedScores.find(
          (s) =>
            isPlainObject(s) &&
            resolveCriterion(s.criterion, lookup, { allowOther: false, allowGeneral: false }) === criterion,
        );
        if (revHit) {
          if (Number.isInteger(revHit.score) && revHit.score >= 1 && revHit.score <= 5) {
            revised = true;
            r2Score = revHit.score;
            r2Status = 'SCORED';
            r2Rationale = isNonEmptyString(revHit.rationale) ? revHit.rationale.trim() : null;
          } else if (typeof revHit.score === 'string' && revHit.score.trim().toUpperCase() === 'N/A') {
            revised = true;
            r2Score = 'N/A';
            r2Status = 'NA';
            r2Rationale = isNonEmptyString(revHit.rationale) ? revHit.rationale.trim() : null;
          }
        }
      }

      const finalScore = revised ? r2Score : r1Score;
      const finalStatus = revised ? r2Status : r1Status;
      const changed = revised && r1Score !== r2Score;
      const r1Token = formatScoreToken(r1Score, r1Status);
      const finalToken = formatScoreToken(finalScore, finalStatus);
      const display = changed ? `${r1Token} -> ${finalToken}` : finalToken;

      if (finalStatus === 'SCORED' && typeof finalScore === 'number' && !r1Excluded) {
        numericForMedian.push(finalScore);
      }

      let ownVerifiedCount = 0;
      let ownP0Count = 0;
      let agreedPeerVerifiedCount = 0;
      let agreedPeerP0Count = 0;

      if (isArtifactMode) {
        if (Array.isArray(seat.verifiedFindings)) {
          for (const f of seat.verifiedFindings) {
            if (!isPlainObject(f)) continue;
            const fc = resolveCriterion(f.criterion, lookup, { allowOther: true, allowGeneral: false });
            if (fc !== criterion) continue;
            ownVerifiedCount += 1;
            verifiedFindingsCount += 1;
            if (SEVERITIES.includes(f.severity)) {
              bySeverity[f.severity] += 1;
              if (f.severity === 'P0') ownP0Count += 1;
            }
          }
        }

        if (r2Clean) {
          if (Array.isArray(seat.round2Evaluations)) {
            for (const ev of seat.round2Evaluations) {
              if (!isPlainObject(ev) || ev.verdict !== 'AGREE' || !isNonEmptyString(ev.claimId)) continue;
              const claim = claimLookup.get(ev.claimId.trim());
              if (!claim || claim.criterion !== criterion) continue;
              agreedPeerVerifiedCount += 1;
              if (claim.severity === 'P0') agreedPeerP0Count += 1;
            }
          }
          if (Array.isArray(seat.round2AgreedP0Criteria) && agreedPeerP0Count === 0) {
            const matched = seat.round2AgreedP0Criteria.some(
              (c) => resolveCriterion(c, lookup, { allowOther: false, allowGeneral: false }) === criterion,
            );
            if (matched) {
              agreedPeerP0Count += 1;
              agreedPeerVerifiedCount += 1;
            }
          }
        }

        if (finalStatus === 'SCORED' && typeof finalScore === 'number') {
          if (finalScore >= 4 && (ownP0Count > 0 || agreedPeerP0Count > 0)) {
            flags.push({
              code: 'SCORE_EVIDENCE_TENSION',
              kind: 'HIGH_SCORE_WITH_P0',
              seatId: seat.seatId,
              criterion,
              score: finalScore,
              ownP0Count,
              agreedPeerP0Count,
              message: `${seat.seatId} scored ${finalScore} on "${criterion}" despite verified P0 finding(s) (own: ${ownP0Count}, R2 agreed: ${agreedPeerP0Count}).`,
            });
          } else if (finalScore <= 2 && ownVerifiedCount === 0 && agreedPeerVerifiedCount === 0) {
            flags.push({
              code: 'SCORE_EVIDENCE_TENSION',
              kind: 'LOW_SCORE_ZERO_FINDINGS',
              seatId: seat.seatId,
              criterion,
              score: finalScore,
              ownVerifiedCount: 0,
              agreedPeerVerifiedCount: 0,
              message: `${seat.seatId} scored ${finalScore} on "${criterion}" with 0 verified findings.`,
            });
          }
        }
      }

      perJudge.push({
        seatId: seat.seatId,
        family: isNonEmptyString(seat.family) ? seat.family.trim() : null,
        terminalState: seat.terminalState,
        round1Status: r1Status,
        round1Score: r1Score,
        round1Rationale: r1Rationale,
        revised,
        changed,
        round2Score: revised ? r2Score : null,
        round2Rationale: revised ? r2Rationale : null,
        finalStatus,
        finalScore,
        display,
        excludedFromAggregation: r1Excluded,
        excludedReason: r1Excluded ? 'SURVIVED_ZERO_VERIFIED' : null,
        ...(isArtifactMode
          ? {
              ownVerifiedCount,
              ownP0Count,
              agreedPeerVerifiedCount,
              agreedPeerP0Count,
            }
          : {}),
      });
    }

    numericForMedian.sort((a, b) => a - b);
    let median = null;
    let medianDisplay = 'N/A';
    let singleJudgeNote = null;
    let range = null;
    let rangeDisplay = 'N/A';

    if (numericForMedian.length === 1) {
      median = numericForMedian[0];
      singleJudgeNote = `(1/${survivingSeats.length} — single judge)`;
      medianDisplay = `${formatScoreNumber(median)} ${singleJudgeNote}`;
      range = { min: median, max: median };
      rangeDisplay = String(median);
    } else if (numericForMedian.length > 1) {
      const len = numericForMedian.length;
      if (len % 2 === 1) {
        median = numericForMedian[(len - 1) / 2];
      } else {
        median = Math.round(((numericForMedian[len / 2 - 1] + numericForMedian[len / 2]) / 2) * 10) / 10;
      }
      range = { min: numericForMedian[0], max: numericForMedian[len - 1] };
      rangeDisplay = range.min === range.max ? String(range.min) : `${range.min}–${range.max}`;
      medianDisplay = formatScoreNumber(median);
    }

    criteriaScores.push({
      criterion,
      median,
      medianDisplay,
      singleJudgeNote,
      includedCount: numericForMedian.length,
      range,
      rangeDisplay,
      perJudge,
      ...(isArtifactMode ? { verifiedFindingsCount, bySeverity } : {}),
      flags,
    });
  }

  // Recommendation aggregation + peer scoring + overlapsWith recurrence.
  const recEntries = [];
  const recById = new Map();
  for (const seat of survivingSeats) {
    if (!Array.isArray(seat.recommendations)) continue;
    for (const rec of seat.recommendations) {
      if (!isPlainObject(rec) || !isNonEmptyString(rec.id)) continue;
      const id = rec.id.trim();
      if (recById.has(id)) continue;
      const entry = {
        id,
        seatId: seat.seatId,
        family: isNonEmptyString(seat.family) ? seat.family.trim() : null,
        title: isNonEmptyString(rec.title) ? rec.title.trim() : '',
        criterion: resolveCriterion(rec.criterion, lookup, { allowOther: false, allowGeneral: true }) ?? GENERAL_RECOMMENDATION_CRITERION,
        suggestion: isNonEmptyString(rec.suggestion) ? rec.suggestion.trim() : '',
        rationale: isNonEmptyString(rec.rationale) ? rec.rationale.trim() : '',
        peerRatings: [],
        mean: null,
        meanDisplay: 'N/A',
        includedRatingCount: 0,
        recurringCount: 1,
        recurringBadge: null,
        relatedRecIds: [],
      };
      recById.set(id, entry);
      recEntries.push(entry);
    }
  }

  const recParent = new Map(recEntries.map((r) => [r.id, r.id]));
  const findRec = (id) => {
    let cur = id;
    while (recParent.get(cur) !== cur) {
      const next = recParent.get(cur);
      recParent.set(cur, recParent.get(next));
      cur = next;
    }
    return cur;
  };
  const unionRecs = (a, b) => {
    const ra = findRec(a);
    const rb = findRec(b);
    if (ra !== rb) recParent.set(rb, ra);
  };

  if (round2Status === 'completed') {
    const seenRatings = new Set();
    for (const seat of survivingSeats) {
      if (!isSeatR2Clean(seat) || !Array.isArray(seat.round2RecommendationScores)) continue;
      const r2Excluded =
        isArtifactMode &&
        (seat.terminalState === 'SURVIVED_ZERO_VERIFIED' ||
          seat.round2TerminalState === 'SURVIVED_ZERO_VERIFIED');
      for (const rs of seat.round2RecommendationScores) {
        if (!isPlainObject(rs) || !isNonEmptyString(rs.recId)) continue;
        const target = recById.get(rs.recId.trim());
        if (!target || target.seatId === seat.seatId) continue;
        const pairKey = `${target.id}::${seat.seatId}`;
        if (seenRatings.has(pairKey)) continue;
        if (!Number.isInteger(rs.score) || rs.score < 1 || rs.score > 5) continue;
        seenRatings.add(pairKey);

        const overlapsWith = isNonEmptyString(rs.overlapsWith) ? rs.overlapsWith.trim() : null;
        target.peerRatings.push({
          seatId: seat.seatId,
          family: isNonEmptyString(seat.family) ? seat.family.trim() : null,
          score: rs.score,
          rationale: isNonEmptyString(rs.rationale) ? rs.rationale.trim() : null,
          overlapsWith,
          excludedFromMean: r2Excluded,
          excludedReason: r2Excluded ? 'SURVIVED_ZERO_VERIFIED' : null,
        });

        if (overlapsWith && recById.has(overlapsWith) && recById.get(overlapsWith).seatId === seat.seatId) {
          unionRecs(target.id, overlapsWith);
        }
      }
    }
  }

  const components = new Map();
  for (const rec of recEntries) {
    const root = findRec(rec.id);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(rec);
  }

  for (const rec of recEntries) {
    rec.peerRatings.sort((a, b) => cmpStr(a.seatId, b.seatId));
    const included = rec.peerRatings.filter((r) => !r.excludedFromMean && Number.isInteger(r.score));
    rec.includedRatingCount = included.length;
    if (included.length > 0) {
      const mean = Math.round((included.reduce((s, r) => s + r.score, 0) / included.length) * 10) / 10;
      rec.mean = mean;
      rec.meanDisplay = mean.toFixed(1);
    }

    const comp = components.get(findRec(rec.id)) ?? [rec];
    const distinctJudges = new Set(comp.map((item) => item.seatId));
    rec.recurringCount = distinctJudges.size;
    rec.recurringBadge = distinctJudges.size >= 2 ? `[Recurring: ${distinctJudges.size} judges]` : null;
    rec.relatedRecIds = comp
      .map((item) => item.id)
      .filter((id) => id !== rec.id)
      .sort(cmpStr);
  }

  recEntries.sort((a, b) => {
    const aHas = a.mean !== null ? 0 : 1;
    const bHas = b.mean !== null ? 0 : 1;
    if (aHas !== bHas) return aHas - bHas;
    if (a.mean !== null && b.mean !== null && b.mean !== a.mean) return b.mean - a.mean;
    if (b.recurringCount !== a.recurringCount) return b.recurringCount - a.recurringCount;
    return cmpStr(a.id, b.id);
  });

  return {
    schema: SCHEMA_VERSION,
    mode: input.mode,
    criteria,
    round2Status,
    survivingJudges: survivingSeats.length,
    survivingSeats: survivingSeats.map((s) => ({
      seatId: s.seatId,
      family: isNonEmptyString(s.family) ? s.family.trim() : null,
      terminalState: s.terminalState,
      ...(s.round2TerminalState !== undefined ? { round2TerminalState: s.round2TerminalState } : {}),
    })),
    discardedSeats,
    criteriaScores,
    recommendations: recEntries,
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
    'Usage: node verify-citations.mjs --mode round1|round2|proposal-round1|proposal-round2|cluster|aggregate [options]',
    '',
    'Options:',
    '  --mode <mode>                  Mode: round1, round2, proposal-round1, proposal-round2, cluster, or aggregate (required)',
    '  --root <dir>                   Root directory of standalone clone (required for round1, round2)',
    '  --input <file>                 Input JSON or single ```json fenced output file (required)',
    '  --criteria <name>              Repeatable criterion label (1..6; required for round1, round2, proposal-round1, proposal-round2)',
    '  --claims <json>                JSON file of peer Round 1 claims (round2; required unless --recommendations is supplied)',
    '  --round2 <json>                Round 2 verify-citations --mode round2 --json output (repeatable; cluster only)',
    '  --recommendations <json>       JSON file of peer Round 1 recommendations (required for proposal-round2; optional for round2)',
    '  --own-recommendations <json>   JSON file of this seat\'s own Round 1 recommendation IDs (optional for round2, proposal-round2)',
    '  --seat <seatId>                Authoritative reviewer seat ID (round1, round2, proposal-round1, proposal-round2)',
    '  --surviving-judges <n>         Total clean surviving judges (required for cluster)',
    '  --max-findings <n>             Positive integer item cap (default: 20 for round1/proposal-round1; claims length/30 for round2)',
    '  --json                         Emit schema: 1 JSON envelope to stdout',
    '  --help, -h                     Show this help message and exit 0',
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

function readJsonFileWithCap(filePath, label, errorCode) {
  const raw = readUtf8WithCap(filePath, MAX_CLUSTER_INPUT_BYTES, label);
  try {
    return JSON.parse(stripLeadingBom(raw));
  } catch (err) {
    throw new GuardError(
      errorCode,
      `${label} is not valid JSON: ${err.message}`,
      errorCode === 'MALFORMED_OUTPUT' ? EXIT_CODES.FAIL : EXIT_CODES.ERROR,
    );
  }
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
      valueFlags: [
        'mode',
        'root',
        'input',
        'claims',
        'recommendations',
        'own-recommendations',
        'seat',
        'surviving-judges',
        'max-findings',
      ],
      repeatableFlags: ['criteria', 'round2'],
      aliases: { '-h': '--help' },
      allowPositionals: false,
    });
    json = Boolean(flags.json);

    if (!flags.mode || !VALID_MODES.has(flags.mode)) {
      throw new GuardError(
        'INVALID_ARGS',
        `Flag --mode is required and must be one of round1, round2, proposal-round1, proposal-round2, cluster, aggregate.`,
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
      if (flags.criteria.length === 0) {
        throw new GuardError(
          'INVALID_ARGS',
          'At least one --criteria <name> is required for --mode round1.',
          EXIT_CODES.ERROR,
        );
      }
      const envelope = extractJsonEnvelope(flags.input);
      const extra = verifyRound1Output(envelope, flags.root, {
        maxFindings: maxFindings ?? DEFAULT_MAX_FINDINGS,
        seatId: flags.seat ?? null,
        criteria: flags.criteria,
      });
      const status =
        extra.counts.verified > 0
          ? 'VERIFIED'
          : extra.counts.unverified + extra.counts.quarantined > 0
            ? 'SURVIVED_ZERO_VERIFIED'
            : 'CLEAN';
      const summary = `round1 ${status} (${extra.counts.verified} verified, ${extra.counts.unverified} unverified, ${extra.counts.quarantined} quarantined, ${extra.counts.scores} scored, ${extra.counts.recommendations} recommendations)`;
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

    if (flags.mode === 'proposal-round1') {
      if (flags.criteria.length === 0) {
        throw new GuardError(
          'INVALID_ARGS',
          'At least one --criteria <name> is required for --mode proposal-round1.',
          EXIT_CODES.ERROR,
        );
      }
      const envelope = extractJsonEnvelope(flags.input);
      const extra = verifyProposalRound1Output(envelope, {
        maxFindings: maxFindings ?? DEFAULT_MAX_FINDINGS,
        seatId: flags.seat ?? null,
        criteria: flags.criteria,
      });
      const status = 'VALIDATED';
      const summary = `proposal-round1 ${status} (${extra.counts.critiques} critiques, ${extra.counts.quarantinedCritiques} quarantined, ${extra.counts.scores} scored, ${extra.counts.recommendations} recommendations)`;
      const payload = buildJsonEnvelope({
        check: CHECK_NAME,
        status,
        summary,
        findings: [],
        extra,
      });
      const humanText = formatHumanReport(summary, extra.quarantinedCritiques, 'title');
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
      if (flags.criteria.length === 0) {
        throw new GuardError(
          'INVALID_ARGS',
          'At least one --criteria <name> is required for --mode round2.',
          EXIT_CODES.ERROR,
        );
      }
      if (!isNonEmptyString(flags.claims) && !isNonEmptyString(flags.recommendations)) {
        throw new GuardError(
          'INVALID_ARGS',
          'At least one of --claims or --recommendations is required for --mode round2.',
          EXIT_CODES.ERROR,
        );
      }
      const claims = isNonEmptyString(flags.claims)
        ? readJsonFileWithCap(flags.claims, 'Claims file', 'INVALID_CLAIMS')
        : [];
      const peerRecommendations = isNonEmptyString(flags.recommendations)
        ? readJsonFileWithCap(flags.recommendations, 'Recommendations file', 'INVALID_RECOMMENDATIONS')
        : [];
      const ownRecommendationIds = isNonEmptyString(flags['own-recommendations'])
        ? readJsonFileWithCap(
            flags['own-recommendations'],
            'Own recommendations file',
            'INVALID_RECOMMENDATIONS',
          )
        : undefined;
      const envelope = extractJsonEnvelope(flags.input);
      const extra = verifyRound2Output(envelope, flags.root, claims, {
        maxFindings,
        seatId: flags.seat ?? null,
        criteria: flags.criteria,
        peerRecommendations,
        ownRecommendationIds,
      });
      const status =
        extra.counts.totalInput === 0
          ? 'CLEAN'
          : extra.counts.agreed + extra.counts.verifiedRebuttals > 0
            ? 'VERIFIED'
            : 'SURVIVED_ZERO_VERIFIED';
      const summary = `round2 ${status} (${extra.counts.agreed} agreed, ${extra.counts.verifiedRebuttals} verified rebuttals, ${extra.counts.unverifiedRebuttals} unverified rebuttals, ${extra.counts.quarantined} quarantined, ${extra.counts.revisedScores} revised scores, ${extra.counts.recommendationScores} recommendation scores)`;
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

    if (flags.mode === 'proposal-round2') {
      if (flags.criteria.length === 0) {
        throw new GuardError(
          'INVALID_ARGS',
          'At least one --criteria <name> is required for --mode proposal-round2.',
          EXIT_CODES.ERROR,
        );
      }
      if (!isNonEmptyString(flags.recommendations)) {
        throw new GuardError(
          'INVALID_ARGS',
          'Flag --recommendations is required for --mode proposal-round2.',
          EXIT_CODES.ERROR,
        );
      }
      const peerRecommendations = readJsonFileWithCap(
        flags.recommendations,
        'Recommendations file',
        'INVALID_RECOMMENDATIONS',
      );
      const ownRecommendationIds = isNonEmptyString(flags['own-recommendations'])
        ? readJsonFileWithCap(
            flags['own-recommendations'],
            'Own recommendations file',
            'INVALID_RECOMMENDATIONS',
          )
        : undefined;
      const envelope = extractJsonEnvelope(flags.input);
      const extra = verifyProposalRound2Output(envelope, {
        seatId: flags.seat ?? null,
        criteria: flags.criteria,
        peerRecommendations,
        ownRecommendationIds,
      });
      const status = 'VALIDATED';
      const summary = `proposal-round2 ${status} (${extra.counts.revisedScores} revised scores, ${extra.counts.recommendationScores} recommendation scores)`;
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
    }

    if (flags.mode === 'aggregate') {
      const parsedAggregate = readJsonFileWithCap(
        flags.input,
        'Aggregate input file',
        'MALFORMED_OUTPUT',
      );
      const extra = aggregatePanel(parsedAggregate);
      const status = 'AGGREGATED';
      const summary = `aggregate ${status} (${extra.criteriaScores.length} criteria, ${extra.recommendations.length} recommendations, ${extra.survivingJudges} surviving judges)`;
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
    const parsedFindings = readJsonFileWithCap(
      flags.input,
      'Cluster input file',
      'MALFORMED_OUTPUT',
    );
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

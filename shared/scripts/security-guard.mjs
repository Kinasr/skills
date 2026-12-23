import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT_CODES = Object.freeze({
  CLEAN: 0,
  BLOCKED: 1,
  GIT_INTEGRITY_DRIFT: 2,
  REVIEWER_WRITE: 2,
  ERROR: 4,
});

export const SCHEMA_VERSION = 1;
export const MAX_FINDINGS = 50;

const SNAPSHOT_PREFIX = 'kinasr-security-guard-';
const SNAPSHOT_FILE_NAME = 'snapshot.json';
const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const STREAM_CHUNK_CHARS = 64 * 1024;
const STREAM_OVERLAP_CHARS = 1024;
const BINARY_PROBE_BYTES = 8 * 1024;
const MAX_UNTRACKED_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_HEADER_LINE_CHARS = 16 * 1024;
const SHIM_SENTINEL = '# kinasr-security-guard-shim';

const GIT_GLOBAL_PREFIX = Object.freeze([
  '--no-optional-locks',
  '--no-replace-objects',
  '-c', 'core.quotepath=false',
  '-c', 'color.ui=never',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.bigFileThreshold=512m',
  '-c', 'diff.noprefix=false',
  '-c', 'diff.mnemonicPrefix=false',
  '-c', 'diff.relative=false',
  '-c', 'diff.ignoreSubmodules=none',
  '-c', 'log.showSignature=false',
]);

const GIT_DIFF_SUFFIX = Object.freeze([
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/',
]);

export const PRE_PUSH_SHIM = [
  '#!/usr/bin/env sh',
  SHIM_SENTINEL,
  'set -eu',
  '',
  'if ! command -v node >/dev/null 2>&1; then',
  '  echo "security-guard: \'node\' was not found on PATH. Install Node.js 20+ or bypass cooperatively with \'git push --no-verify\'." >&2',
  '  exit 1',
  'fi',
  '',
  'GUARD_SOURCE=""',
  'GUARD_PATH="${KINASR_SECURITY_GUARD:-}"',
  'if [ -n "$GUARD_PATH" ]; then',
  '  GUARD_SOURCE="KINASR_SECURITY_GUARD"',
  'else',
  '  GUARD_PATH="$(git config --local --get kinasr.securityGuardPath 2>/dev/null || true)"',
  '  if [ -n "$GUARD_PATH" ]; then',
  '    GUARD_SOURCE="git config --local kinasr.securityGuardPath"',
  '  fi',
  'fi',
  '',
  'if [ -z "$GUARD_PATH" ]; then',
  '  echo "security-guard: guard script path is not configured (checked KINASR_SECURITY_GUARD and git config --local kinasr.securityGuardPath)." >&2',
  '  echo "security-guard: run \'node <path-to-security-guard.mjs> install-hook\' or set KINASR_SECURITY_GUARD." >&2',
  '  exit 1',
  'fi',
  '',
  'if [ ! -f "$GUARD_PATH" ] || [ ! -r "$GUARD_PATH" ]; then',
  '  echo "security-guard: guard script at \'$GUARD_PATH\' (from $GUARD_SOURCE) is missing or unreadable." >&2',
  '  echo "security-guard: run \'node <path-to-security-guard.mjs> install-hook\' or set KINASR_SECURITY_GUARD." >&2',
  '  exit 1',
  'fi',
  '',
  'if command -v cygpath >/dev/null 2>&1; then',
  '  GUARD_PATH="$(cygpath -w "$GUARD_PATH")"',
  'fi',
  '',
  'exec node "$GUARD_PATH" pre-push "$@"',
  '',
].join('\n');

const ENV_EXEMPT_BASENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

export const SENSITIVE_PATH_RULES = Object.freeze({
  anyDepthBasenameRegex: /^\.env(?:\..+)?$/i,
  anyDepthExemptBasenames: Object.freeze(['.env.example', '.env.sample', '.env.template']),
  anyDepthBasenames: Object.freeze([
    'agents.md',
    'claude.md',
    'gemini.md',
    'opencode.json',
    'opencode.jsonc',
    '.mcp.json',
    '.gitattributes',
    '.gitmodules',
  ]),
  anyDepthSegments: Object.freeze([
    '.agents',
    '.claude',
    '.gemini',
    '.codex',
    '.opencode',
    '.delegate',
    '.githooks',
    '.husky',
    '.git',
  ]),
  rootPrefixes: Object.freeze(['.github/workflows/', '.github/actions/']),
});

export const KEY_FILE_RULES = Object.freeze([
  { id: 'pem-file', regex: /\.pem$/i },
  { id: 'key-file', regex: /\.key$/i },
  { id: 'p12-file', regex: /\.p12$/i },
  { id: 'ssh-rsa-key', regex: /^id_rsa(?:\.(?!pub$).+)?$/i },
  { id: 'ssh-ed25519-key', regex: /^id_ed25519(?:\.(?!pub$).+)?$/i },
]);

const PEM_BEGIN_TOKEN = ['-----', 'BEGIN '].join('');
const PEM_END_TOKEN = ['PRIVATE ', 'KEY-----'].join('');
const PGP_END_TOKEN = ['PRIVATE ', 'KEY ', 'BLOCK-----'].join('');
const PEM_HEADER_REGEX = new RegExp(
  `${PEM_BEGIN_TOKEN}(?:(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED) )?${PEM_END_TOKEN}|PGP ${PGP_END_TOKEN})`,
  'g',
);
const HEX_OID_REGEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

const PLACEHOLDER_TOKENS = Object.freeze([
  'example',
  'placeholder',
  'dummy',
  'changeme',
  'redacted',
  'your_',
  'test_',
  'fake_',
]);

const COOKIE_ATTR_NAMES = new Set([
  'path',
  'domain',
  'expires',
  'max-age',
  'httponly',
  'secure',
  'samesite',
  'partitioned',
  'priority',
]);

const COOKIE_SENSITIVE_NAME_REGEX = /(?:session|token|auth|sid|jwt|csrf|api[_-]?key)/i;
const SRI_HASH_REGEX = /^sha(?:256|384|512)-[A-Za-z0-9+/=]+$/i;
const INTERPOLATION_REGEX = /^(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|process\.env\.[A-Za-z_][A-Za-z0-9_]*|\{\{[^}]+\}\}|<[^>]+>)$/;
const SINGLE_CHAR_REPEAT_REGEX = /^(.)\1+$/;
const LOCKFILE_INTEGRITY_LINE_REGEX = /^\s*["']?integrity["']?\s*[:=]/i;

function makePrefixRedactor(prefix) {
  return (raw) => `${prefix}****(len=${raw.length})`;
}

export const SECRET_RULES = Object.freeze([
  {
    id: 'private-key-block',
    tier: 'prefix',
    regex: PEM_HEADER_REGEX,
    redact: (raw) => `${PEM_BEGIN_TOKEN}... ${PEM_END_TOKEN}(len=${raw.length})`,
  },
  {
    id: 'github-pat-classic',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])(ghp_[A-Za-z0-9]{36})(?![A-Za-z0-9_-])/g,
    redact: makePrefixRedactor('ghp_'),
  },
  {
    id: 'github-oauth',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])(gho_[A-Za-z0-9]{36})(?![A-Za-z0-9_-])/g,
    redact: makePrefixRedactor('gho_'),
  },
  {
    id: 'github-user-token',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])(ghu_[A-Za-z0-9]{36})(?![A-Za-z0-9_-])/g,
    redact: makePrefixRedactor('ghu_'),
  },
  {
    id: 'github-server-token',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])(ghs_[A-Za-z0-9]{36})(?![A-Za-z0-9_-])/g,
    redact: makePrefixRedactor('ghs_'),
  },
  {
    id: 'github-refresh-token',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])(ghr_[A-Za-z0-9]{36})(?![A-Za-z0-9_-])/g,
    redact: makePrefixRedactor('ghr_'),
  },
  {
    id: 'github-fine-grained-pat',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])(github_pat_[A-Za-z0-9_]{22,})(?![A-Za-z0-9_-])/g,
    redact: makePrefixRedactor('github_pat_'),
  },
  {
    id: 'gitlab-pat',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])(glpat-[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g,
    redact: makePrefixRedactor('glpat-'),
  },
  {
    id: 'aws-access-key',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])((?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g,
    redact: (raw) => `${raw.slice(0, 4)}****(len=${raw.length})`,
  },
  {
    id: 'google-api-key',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])(AIza[A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])/g,
    redact: makePrefixRedactor('AIza'),
  },
  {
    id: 'slack-token',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])(xox[baprs]-[0-9A-Za-z-]{10,})(?![A-Za-z0-9_-])/g,
    redact: (raw) => {
      const dash = raw.indexOf('-');
      return `${raw.slice(0, dash + 1)}****(len=${raw.length})`;
    },
  },
  {
    id: 'anthropic-api-key',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])(sk-ant-[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g,
    redact: makePrefixRedactor('sk-ant-'),
  },
  {
    id: 'openai-project-key',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])(sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g,
    redact: (raw) => {
      const secondDash = raw.indexOf('-', 3);
      return `${raw.slice(0, secondDash + 1)}****(len=${raw.length})`;
    },
  },
  {
    id: 'openai-api-key',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])(sk-[A-Za-z0-9]{20,})(?![A-Za-z0-9_-])/g,
    redact: makePrefixRedactor('sk-'),
  },
  {
    id: 'npm-access-token',
    tier: 'prefix',
    regex: /(?<![A-Za-z0-9_-])(npm_[A-Za-z0-9]{36})(?![A-Za-z0-9_-])/g,
    redact: makePrefixRedactor('npm_'),
  },
  {
    id: 'credentialed-url',
    tier: 'generic',
    regex: /\b(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|ftp):\/\/([^/\s:@?#]+):([^/\s@?#]+)@([^/\s@?#]+)/gi,
    redact: (raw) => `****(len=${raw.length})`,
  },
  {
    id: 'auth-header',
    tier: 'generic',
    regex: /\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic)\s+([^\s"',;}\])]+)/gi,
    redact: (raw) => `****(len=${raw.length})`,
  },
  {
    id: 'api-key-header',
    tier: 'generic',
    regex: /\bx-api-key["']?\s*[:=]\s*["']?([^\s"',;}\])]+)/gi,
    redact: (raw) => `****(len=${raw.length})`,
  },
  {
    id: 'cookie-secret',
    tier: 'generic',
    regex: /\b(?:set-cookie|cookie)["']?\s*[:=]\s*["']?([^\r\n"']+)/gi,
    redact: (raw) => `****(len=${raw.length})`,
  },
  {
    id: 'secret-assignment',
    tier: 'generic',
    regex: /(?:^|[\s,;{("'[])(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*(?:_TOKEN|_KEY|_SECRET|_PASSWORD)|PASSWORD|PASSPHRASE)["']?\s*[:=]\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"',;)}\]#]+))/gi,
    redact: (raw) => `****(len=${raw.length})`,
  },
]);

class GuardError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
    this.exitCode = EXIT_CODES.ERROR;
  }
}

export function isMainModule(metaUrl = import.meta.url) {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync(fileURLToPath(metaUrl));
    const b = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

function cmpStr(a, b) {
  const sa = a ?? '';
  const sb = b ?? '';
  if (sa < sb) return -1;
  if (sa > sb) return 1;
  return 0;
}

function foldCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function normalizeSlash(p) {
  return String(p).replace(/\\/g, '/');
}

function normalizeRepoPath(p) {
  let out = normalizeSlash(p);
  while (out.startsWith('./')) out = out.slice(2);
  return out;
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function fingerprintSecret(ruleId, normalizedPathLower, rawMatch) {
  return sha256Hex(`${ruleId}:${normalizedPathLower}:${rawMatch}`).slice(0, 16);
}

function stripTrailingLineEnd(str) {
  if (str.endsWith('\r\n')) return str.slice(0, -2);
  if (str.endsWith('\n') || str.endsWith('\r')) return str.slice(0, -1);
  return str;
}

function validateDeclaredPath(raw) {
  if (typeof raw !== 'string') {
    throw new GuardError('INVALID_DECLARED', '--declared value must be a string path.');
  }
  if (raw.includes('\0')) {
    throw new GuardError('INVALID_DECLARED', 'Invalid --declared path: NUL byte is not allowed.');
  }
  const normalized = normalizeRepoPath(raw);
  if (normalized.length === 0) {
    throw new GuardError('INVALID_DECLARED', 'Invalid --declared path: path must not be empty.');
  }
  if (normalized.startsWith('/')) {
    throw new GuardError('INVALID_DECLARED', `Invalid --declared path "${raw}": absolute paths are not allowed.`);
  }
  if (normalized.includes(':')) {
    throw new GuardError('INVALID_DECLARED', `Invalid --declared path "${raw}": ":" is not allowed.`);
  }
  if (/[*?[\]]/.test(normalized)) {
    throw new GuardError('INVALID_DECLARED', `Invalid --declared path "${raw}": glob characters are not allowed.`);
  }
  if (normalized.split('/').includes('..')) {
    throw new GuardError('INVALID_DECLARED', `Invalid --declared path "${raw}": ".." path segments are not allowed.`);
  }
  return { raw, normalized, lower: normalized.toLowerCase() };
}

function validateAckFingerprint(raw) {
  if (typeof raw !== 'string' || !/^[0-9a-f]{16}$/.test(raw)) {
    throw new GuardError('INVALID_ACK_FINDING', `Invalid --ack-finding "${raw}": expected 16 lowercase hex characters.`);
  }
  return raw;
}

function isSensitivePath(repoRelPath) {
  const normalized = normalizeRepoPath(repoRelPath).toLowerCase();
  const segments = normalized.split('/');
  const basename = segments[segments.length - 1];

  for (const prefix of SENSITIVE_PATH_RULES.rootPrefixes) {
    if (normalized.startsWith(prefix)) return true;
  }
  for (const seg of segments) {
    if (SENSITIVE_PATH_RULES.anyDepthSegments.includes(seg)) return true;
  }
  if (SENSITIVE_PATH_RULES.anyDepthBasenames.includes(basename)) return true;
  if (SENSITIVE_PATH_RULES.anyDepthBasenameRegex.test(basename) && !ENV_EXEMPT_BASENAMES.has(basename)) {
    return true;
  }
  return false;
}

function matchKeyFileRule(repoRelPath) {
  const normalized = normalizeRepoPath(repoRelPath).toLowerCase();
  const segments = normalized.split('/');
  const basename = segments[segments.length - 1];
  for (const rule of KEY_FILE_RULES) {
    if (rule.regex.test(basename)) return rule;
  }
  return null;
}

function stripOuterQuotesAndPunctuation(val) {
  let out = val.trim();
  while (out.length >= 2 && ((out.startsWith('"') && out.endsWith('"')) || (out.startsWith("'") && out.endsWith("'")))) {
    out = out.slice(1, -1).trim();
  }
  out = out.replace(/[,;)\]}]+$/, '');
  return out;
}

function isExcludedGenericValue(rawVal, fullLine, { requireMinLength = true } = {}) {
  const val = rawVal.trim();
  if (requireMinLength && (val.length < 16 || /\s/.test(val))) return true;
  if (!val) return true;
  if (LOCKFILE_INTEGRITY_LINE_REGEX.test(fullLine)) return true;
  if (SRI_HASH_REGEX.test(val)) return true;
  if (INTERPOLATION_REGEX.test(val)) return true;
  const lower = val.toLowerCase();
  for (const token of PLACEHOLDER_TOKENS) {
    if (lower.includes(token)) return true;
  }
  if (SINGLE_CHAR_REPEAT_REGEX.test(val)) return true;
  return false;
}

function scanWindowForSecrets(text, fullLine, baseCol) {
  const matches = [];
  const prefixSpans = [];
  const prefixValues = new Set();

  for (const rule of SECRET_RULES) {
    if (rule.tier !== 'prefix') continue;
    const re = new RegExp(rule.regex.source, rule.regex.flags);
    let m;
    while ((m = re.exec(text)) !== null) {
      const val = m[1] ?? m[0];
      const relStart = m[1] !== undefined ? m.index + m[0].indexOf(m[1]) : m.index;
      const absStart = baseCol + relStart;
      const absEnd = absStart + val.length;
      prefixSpans.push([absStart, absEnd]);
      prefixValues.add(val);
      matches.push({
        ruleId: rule.id,
        rawMatch: val,
        redactedMatch: rule.redact(val),
        absStart,
        absEnd,
      });
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }

  function overlapsPrefix(absStart, absEnd, val) {
    if (prefixValues.has(val)) return true;
    for (const [ps, pe] of prefixSpans) {
      if (absStart < pe && absEnd > ps) return true;
    }
    return false;
  }

  for (const rule of SECRET_RULES) {
    if (rule.tier !== 'generic') continue;
    const re = new RegExp(rule.regex.source, rule.regex.flags);
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      if (rule.id === 'credentialed-url') {
        const pass = m[2];
        const relStart = m.index + m[0].indexOf(`:${pass}@`) + 1;
        const absStart = baseCol + relStart;
        const absEnd = absStart + pass.length;
        if (!isExcludedGenericValue(pass, fullLine, { requireMinLength: false }) && !overlapsPrefix(absStart, absEnd, pass)) {
          matches.push({
            ruleId: rule.id,
            rawMatch: pass,
            redactedMatch: rule.redact(pass),
            absStart,
            absEnd,
          });
        }
      } else if (rule.id === 'cookie-secret') {
        const headerVal = m[1];
        const headerRelOffset = m.index + m[0].indexOf(headerVal);
        const parts = headerVal.split(';');
        let cursor = 0;
        for (const part of parts) {
          const eqIdx = part.indexOf('=');
          if (eqIdx !== -1) {
            const name = part.slice(0, eqIdx).trim();
            const rawPartVal = part.slice(eqIdx + 1);
            const val = stripOuterQuotesAndPunctuation(rawPartVal);
            if (
              !COOKIE_ATTR_NAMES.has(name.toLowerCase()) &&
              COOKIE_SENSITIVE_NAME_REGEX.test(name) &&
              !isExcludedGenericValue(val, fullLine, { requireMinLength: true })
            ) {
              const valOffsetInPart = rawPartVal.indexOf(val);
              const absStart = baseCol + headerRelOffset + cursor + eqIdx + 1 + Math.max(0, valOffsetInPart);
              const absEnd = absStart + val.length;
              if (!overlapsPrefix(absStart, absEnd, val)) {
                matches.push({
                  ruleId: rule.id,
                  rawMatch: val,
                  redactedMatch: rule.redact(val),
                  absStart,
                  absEnd,
                });
              }
            }
          }
          cursor += part.length + 1;
        }
      } else if (rule.id === 'secret-assignment') {
        const rawCaptured = m[2] ?? m[3] ?? m[4] ?? '';
        const val = stripOuterQuotesAndPunctuation(rawCaptured);
        if (!isExcludedGenericValue(val, fullLine, { requireMinLength: true })) {
          const valIdx = m[0].lastIndexOf(val);
          const absStart = baseCol + m.index + Math.max(0, valIdx);
          const absEnd = absStart + val.length;
          if (!overlapsPrefix(absStart, absEnd, val)) {
            matches.push({
              ruleId: rule.id,
              rawMatch: val,
              redactedMatch: rule.redact(val),
              absStart,
              absEnd,
            });
          }
        }
      } else {
        const val = stripOuterQuotesAndPunctuation(m[1] ?? '');
        if (!isExcludedGenericValue(val, fullLine, { requireMinLength: true })) {
          const valIdx = m[0].lastIndexOf(val);
          const absStart = baseCol + m.index + Math.max(0, valIdx);
          const absEnd = absStart + val.length;
          if (!overlapsPrefix(absStart, absEnd, val)) {
            matches.push({
              ruleId: rule.id,
              rawMatch: val,
              redactedMatch: rule.redact(val),
              absStart,
              absEnd,
            });
          }
        }
      }
    }
  }

  return matches;
}

function createLineSecretScanner(onMatch) {
  let buf = '';
  let baseCol = 0;
  let seen = new Set();

  function flush(isEndOfLine) {
    if (buf.length > 0) {
      const scanText = isEndOfLine && buf.endsWith('\r') ? buf.slice(0, -1) : buf;
      const matches = scanWindowForSecrets(scanText, scanText, baseCol);
      const deferThreshold = isEndOfLine ? Infinity : baseCol + Math.max(0, scanText.length - STREAM_OVERLAP_CHARS);
      for (const hit of matches) {
        if (!isEndOfLine && hit.absEnd > deferThreshold) continue;
        const key = `${hit.ruleId}:${hit.absStart}:${hit.absEnd}`;
        if (seen.has(key)) continue;
        seen.add(key);
        onMatch(hit);
      }
    }
    if (isEndOfLine) {
      buf = '';
      baseCol = 0;
      seen = new Set();
    } else if (buf.length > STREAM_OVERLAP_CHARS) {
      const drop = buf.length - STREAM_OVERLAP_CHARS;
      buf = buf.slice(drop);
      baseCol += drop;
    }
  }

  return {
    push(fragment) {
      let offset = 0;
      while (offset < fragment.length) {
        const space = STREAM_CHUNK_CHARS - buf.length;
        if (fragment.length - offset < space) {
          buf += fragment.slice(offset);
          break;
        }
        buf += fragment.slice(offset, offset + space);
        offset += space;
        flush(false);
      }
    },
    endLine() {
      flush(true);
    },
  };
}

function feedTextLines(onLineEvent) {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let isLineStart = true;

  function processString(str) {
    let start = 0;
    while (start < str.length) {
      const nl = str.indexOf('\n', start);
      if (nl === -1) {
        const part = str.slice(start);
        if (part.length > 0) {
          onLineEvent(part, isLineStart, false);
          isLineStart = false;
        }
        break;
      }
      const part = str.slice(start, nl);
      onLineEvent(part, isLineStart, true);
      isLineStart = true;
      start = nl + 1;
    }
  }

  return {
    pushBuffer(buf) {
      processString(decoder.decode(buf, { stream: true }));
    },
    end() {
      const tail = decoder.decode();
      if (tail.length > 0) processString(tail);
      if (!isLineStart) {
        onLineEvent('', false, true);
        isLineStart = true;
      }
    },
  };
}

function feedNulTokens(onToken) {
  let chunks = [];
  let totalLen = 0;

  return {
    pushBuffer(buf) {
      let start = 0;
      while (start < buf.length) {
        const nul = buf.indexOf(0, start);
        if (nul === -1) {
          const rest = buf.subarray(start);
          chunks.push(Buffer.from(rest));
          totalLen += rest.length;
          break;
        }
        const piece = buf.subarray(start, nul);
        if (chunks.length === 0) {
          onToken(piece.toString('utf8'));
        } else {
          chunks.push(Buffer.from(piece));
          onToken(Buffer.concat(chunks, totalLen + piece.length).toString('utf8'));
          chunks = [];
          totalLen = 0;
        }
        start = nul + 1;
      }
    },
    end() {
      if (chunks.length > 0) {
        onToken(Buffer.concat(chunks, totalLen).toString('utf8'));
        chunks = [];
        totalLen = 0;
      }
    },
  };
}

function spawnGitCapture(args, { cwd, stdinData = null, allowedExitCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...GIT_GLOBAL_PREFIX, ...args], {
      cwd,
      stdio: [stdinData !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const outChunks = [];
    const errChunks = [];
    let settled = false;

    child.stdout.on('data', (chunk) => outChunks.push(chunk));
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (err?.code === 'ENOENT') {
        reject(new GuardError('GIT_MISSING', 'git executable was not found on PATH.'));
      } else {
        reject(new GuardError('RUNTIME_ERROR', `Failed to execute git: ${err.message}`));
      }
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (!allowedExitCodes.includes(code)) {
        reject(new GuardError('RUNTIME_ERROR', `git ${args.slice(0, 3).join(' ')} failed (exit ${code})${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
        return;
      }
      resolve({ status: code, stdout, stderr });
    });

    if (stdinData !== null) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinData);
    }
  });
}

function spawnGitStream(args, { cwd, stdinLines = null, onChunk, allowedExitCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...GIT_GLOBAL_PREFIX, ...args], {
      cwd,
      stdio: [stdinLines !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const errChunks = [];
    let settled = false;

    child.stdout.on('data', (chunk) => {
      try {
        onChunk(chunk);
      } catch (err) {
        if (!settled) {
          settled = true;
          child.kill();
          reject(err);
        }
      }
    });
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (err?.code === 'ENOENT') {
        reject(new GuardError('GIT_MISSING', 'git executable was not found on PATH.'));
      } else {
        reject(new GuardError('RUNTIME_ERROR', `Failed to execute git: ${err.message}`));
      }
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (!allowedExitCodes.includes(code)) {
        reject(new GuardError('RUNTIME_ERROR', `git ${args.slice(0, 3).join(' ')} failed (exit ${code})${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
        return;
      }
      resolve({ status: code, stderr });
    });

    if (stdinLines !== null) {
      child.stdin.on('error', () => {});
      (async () => {
        for (const line of stdinLines) {
          if (child.stdin.destroyed) break;
          const ok = child.stdin.write(`${line}\n`);
          if (!ok) {
            await new Promise((r) => child.stdin.once('drain', r));
          }
        }
        if (!child.stdin.destroyed) child.stdin.end();
      })().catch(() => {});
    }
  });
}

function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function checkGitVersion(cwd) {
  const res = await spawnGitCapture(['--version'], { cwd });
  const m = /git version (\d+)\.(\d+)/.exec(res.stdout);
  if (!m) {
    throw new GuardError('GIT_VERSION_UNSUPPORTED', `Unable to parse git version from "${res.stdout.trim()}".`);
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major < 2 || (major === 2 && minor < 31)) {
    throw new GuardError('GIT_VERSION_UNSUPPORTED', `Git ${major}.${minor} is unsupported; require Git >= 2.31.`);
  }
}

async function resolveRepoContext(cwd) {
  const absCwd = path.resolve(cwd);
  let stat;
  try {
    stat = fs.statSync(absCwd);
  } catch {
    throw new GuardError('NOT_A_GIT_REPO', `Directory does not exist: ${absCwd}`);
  }
  if (!stat.isDirectory()) {
    throw new GuardError('NOT_A_GIT_REPO', `Path is not a directory: ${absCwd}`);
  }

  await checkGitVersion(absCwd);

  const bareRes = await spawnGitCapture(['rev-parse', '--is-bare-repository'], {
    cwd: absCwd,
    allowedExitCodes: [0, 128],
  });
  if (bareRes.status !== 0) {
    throw new GuardError('NOT_A_GIT_REPO', `Not a Git repository: ${absCwd}`);
  }
  if (stripTrailingLineEnd(bareRes.stdout).trim() === 'true') {
    throw new GuardError('BARE_REPO_UNSUPPORTED', `Bare repositories are not supported: ${absCwd}`);
  }

  const topRes = await spawnGitCapture(['rev-parse', '--show-toplevel'], {
    cwd: absCwd,
    allowedExitCodes: [0, 128],
  });
  const topRaw = stripTrailingLineEnd(topRes.stdout);
  if (topRes.status !== 0 || !topRaw) {
    throw new GuardError('NOT_A_GIT_REPO', `Not inside a Git work tree: ${absCwd}`);
  }

  const gitDirRes = await spawnGitCapture(['rev-parse', '--git-dir'], { cwd: absCwd });
  const gitCommonRes = await spawnGitCapture(['rev-parse', '--git-common-dir'], { cwd: absCwd });
  const objFmtRes = await spawnGitCapture(['rev-parse', '--show-object-format'], { cwd: absCwd });
  const headRes = await spawnGitCapture(['rev-parse', '--verify', 'HEAD'], {
    cwd: absCwd,
    allowedExitCodes: [0, 128],
  });
  const emptyTreeRes = await spawnGitCapture(['hash-object', '-t', 'tree', '--stdin'], {
    cwd: absCwd,
    stdinData: '',
  });

  const repoRoot = fs.realpathSync(path.resolve(absCwd, topRaw));
  const gitDir = fs.realpathSync(path.resolve(absCwd, stripTrailingLineEnd(gitDirRes.stdout)));
  const gitCommonDir = fs.realpathSync(path.resolve(absCwd, stripTrailingLineEnd(gitCommonRes.stdout)));
  const objectFormat = stripTrailingLineEnd(objFmtRes.stdout).trim() || 'sha1';
  const head = headRes.status === 0 ? stripTrailingLineEnd(headRes.stdout).trim() : null;
  const emptyTreeOid = stripTrailingLineEnd(emptyTreeRes.stdout).trim();

  return {
    cwd: absCwd,
    repoRoot,
    gitDir,
    gitCommonDir,
    objectFormat,
    head,
    emptyTreeOid,
  };
}

function isExcludedWriteConfigKey(key) {
  if (!key.startsWith('branch.')) return false;
  const lastDot = key.lastIndexOf('.');
  if (lastDot <= 'branch.'.length) return false;
  return key.slice(lastDot + 1).toLowerCase() !== 'pushremote';
}

async function captureSecurityConfig(ctx, mode) {
  const tokens = [];
  const splitter = feedNulTokens((tok) => tokens.push(tok));
  await spawnGitStream(['config', '--list', '--show-scope', '--includes', '--null'], {
    cwd: ctx.repoRoot,
    onChunk: (buf) => splitter.pushBuffer(buf),
  });
  splitter.end();

  const entries = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const scope = tokens[i];
    const payload = tokens[i + 1];
    if (scope !== 'local' && scope !== 'worktree') continue;
    const nl = payload.indexOf('\n');
    const key = nl === -1 ? payload : payload.slice(0, nl);
    const value = nl === -1 ? null : payload.slice(nl + 1);
    if (mode === 'write' && isExcludedWriteConfigKey(key)) continue;
    entries.push([scope, key, value]);
  }
  entries.sort((a, b) => cmpStr(a[0], b[0]) || cmpStr(a[1], b[1]) || cmpStr(a[2], b[2]));
  return entries;
}

async function inspectInfoFile(fullPath) {
  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    return { kind: 'symlink', linkTarget: fs.readlinkSync(fullPath) };
  }
  if (stat.isFile()) {
    return { kind: 'file', sha256: await hashFileSha256(fullPath) };
  }
  return { kind: 'other' };
}

async function captureInfoFiles(ctx) {
  const excludeRes = await spawnGitCapture(['rev-parse', '--git-path', 'info/exclude'], { cwd: ctx.repoRoot });
  const attrsRes = await spawnGitCapture(['rev-parse', '--git-path', 'info/attributes'], { cwd: ctx.repoRoot });
  const excludePath = path.resolve(ctx.repoRoot, stripTrailingLineEnd(excludeRes.stdout));
  const attrsPath = path.resolve(ctx.repoRoot, stripTrailingLineEnd(attrsRes.stdout));
  return {
    exclude: await inspectInfoFile(excludePath),
    attributes: await inspectInfoFile(attrsPath),
  };
}

async function scanHooksDirectory(dirPath, dirLabel, entries) {
  let stat;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return;

  async function walk(curDir) {
    const names = fs.readdirSync(curDir).sort();
    for (const name of names) {
      const full = path.join(curDir, name);
      const entryStat = fs.lstatSync(full);
      if (entryStat.isDirectory() && !entryStat.isSymbolicLink()) {
        await walk(full);
        continue;
      }
      if (name.toLowerCase().endsWith('.sample')) continue;
      const relPath = normalizeSlash(path.relative(dirPath, full));
      if (entryStat.isSymbolicLink()) {
        entries.push({
          dir: dirLabel,
          relPath,
          sha256: null,
          executable: null,
          isSymlink: true,
          linkTarget: fs.readlinkSync(full),
        });
      } else if (entryStat.isFile()) {
        entries.push({
          dir: dirLabel,
          relPath,
          sha256: await hashFileSha256(full),
          executable: process.platform === 'win32' ? null : Boolean(entryStat.mode & 0o111),
          isSymlink: false,
          linkTarget: null,
        });
      } else {
        entries.push({
          dir: dirLabel,
          relPath,
          sha256: 'other',
          executable: null,
          isSymlink: false,
          linkTarget: null,
        });
      }
    }
  }

  await walk(dirPath);
}

async function getConfiguredHooksPath(cwd) {
  const res = await spawnGitCapture(['config', '--type=path', '--show-scope', '--get', '--null', 'core.hooksPath'], {
    cwd,
    allowedExitCodes: [0, 1],
  });
  if (res.status === 1) return null;
  const tokens = [];
  const splitter = feedNulTokens((tok) => tokens.push(tok));
  splitter.pushBuffer(Buffer.from(res.stdout, 'utf8'));
  splitter.end();
  if (tokens.length === 0) return null;
  return { scope: tokens[0], path: tokens[1] ?? '' };
}

function tryRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

async function captureHooks(ctx) {
  const defaultHooksDir = tryRealpath(path.join(ctx.gitCommonDir, 'hooks'));
  const cfg = await getConfiguredHooksPath(ctx.repoRoot);
  const configuredHooksPath = cfg ? cfg.path : null;
  let resolvedHooksPath = null;
  if (configuredHooksPath !== null && configuredHooksPath !== '') {
    resolvedHooksPath = tryRealpath(path.resolve(ctx.repoRoot, configuredHooksPath));
  }

  const entries = [];
  await scanHooksDirectory(defaultHooksDir, 'default', entries);
  if (resolvedHooksPath !== null && foldCase(resolvedHooksPath) !== foldCase(defaultHooksDir)) {
    await scanHooksDirectory(resolvedHooksPath, 'configured', entries);
  }
  entries.sort((a, b) => cmpStr(a.dir, b.dir) || cmpStr(a.relPath, b.relPath));

  return {
    defaultHooksDir,
    configuredHooksPath,
    resolvedHooksPath,
    entries,
  };
}

async function parsePorcelainStatusZ(ctx) {
  const tokens = [];
  const splitter = feedNulTokens((tok) => tokens.push(tok));
  await spawnGitStream(['status', '--porcelain=v1', '-z', '-uall'], {
    cwd: ctx.repoRoot,
    onChunk: (buf) => splitter.pushBuffer(buf),
  });
  splitter.end();

  const untracked = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const rawPath = entry.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i += 1; // Consume original path token for rename/copy.
    }
    if (xy === '??') {
      const cleanRel = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
      untracked.push(cleanRel);
    }
  }
  return untracked;
}

async function streamCommandSha256(args, cwd) {
  const hash = crypto.createHash('sha256');
  await spawnGitStream(args, {
    cwd,
    onChunk: (buf) => hash.update(buf),
  });
  return hash.digest('hex');
}

async function captureUntrackedMap(ctx) {
  const untracked = await parsePorcelainStatusZ(ctx);
  const pairs = [];
  for (const rel of untracked) {
    const full = path.join(ctx.repoRoot, rel);
    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    const normRel = normalizeSlash(rel);
    if (stat.isSymbolicLink()) {
      pairs.push([normRel, { kind: 'symlink', linkTarget: fs.readlinkSync(full) }]);
    } else if (stat.isDirectory()) {
      pairs.push([normRel, { kind: 'dir' }]);
    } else if (stat.isFile()) {
      pairs.push([normRel, { kind: 'file', sha256: await hashFileSha256(full), size: stat.size }]);
    } else {
      pairs.push([normRel, { kind: 'other' }]);
    }
  }
  pairs.sort((a, b) => cmpStr(a[0], b[0]));
  return Object.fromEntries(pairs);
}

async function captureIndexFlags(ctx) {
  const entries = [];
  const splitter = feedNulTokens((rec) => {
    if (rec.length < 3 || rec[1] !== ' ') return;
    const tag = rec[0];
    if (tag !== 'S' && tag !== 's' && tag !== 'h') return;
    entries.push([normalizeSlash(rec.slice(2)), tag]);
  });
  await spawnGitStream(['ls-files', '-v', '-z'], {
    cwd: ctx.repoRoot,
    onChunk: (buf) => splitter.pushBuffer(buf),
  });
  splitter.end();
  entries.sort((a, b) => cmpStr(a[0], b[0]));
  return Object.fromEntries(entries);
}

function diffIndexFlags(prevFlags, currFlags, findings) {
  const prev = prevFlags && typeof prevFlags === 'object' ? prevFlags : {};
  const curr = currFlags && typeof currFlags === 'object' ? currFlags : {};
  const hasSkipWorktree = (tag) => tag === 'S' || tag === 's';
  const hasAssumeUnchanged = (tag) => tag === 'h' || tag === 's';

  for (const relPath of Object.keys(curr).sort(cmpStr)) {
    const currTag = curr[relPath];
    const prevTag = Object.hasOwn(prev, relPath) ? prev[relPath] : null;
    const addedFlags = [];
    if (!hasSkipWorktree(prevTag) && hasSkipWorktree(currTag)) {
      addedFlags.push('skip-worktree');
    }
    if (!hasAssumeUnchanged(prevTag) && hasAssumeUnchanged(currTag)) {
      addedFlags.push('assume-unchanged');
    }
    if (addedFlags.length > 0) {
      findings.push(makeFinding({
        guardExitCode: EXIT_CODES.GIT_INTEGRITY_DRIFT,
        category: 'git-integrity',
        code: 'GIT_INDEX_FLAG_DRIFT',
        path: relPath,
        message: `Git index flag(s) newly set (${addedFlags.join(', ')}): ${relPath}.`,
      }));
    }
  }
}

async function captureReadOnlyBaseline(ctx) {
  const symRes = await spawnGitCapture(['symbolic-ref', '-q', 'HEAD'], {
    cwd: ctx.repoRoot,
    allowedExitCodes: [0, 1],
  });
  const headSymref = symRes.status === 0 ? stripTrailingLineEnd(symRes.stdout) : null;
  const statusPorcelainSha256 = await streamCommandSha256(['status', '--porcelain=v1', '-z', '-uall'], ctx.repoRoot);
  const indexFlagsSha256 = await streamCommandSha256(['ls-files', '-v', '-z'], ctx.repoRoot);
  const diffTarget = ctx.head ?? ctx.emptyTreeOid;
  const diffHeadBinarySha256 = await streamCommandSha256(['diff', ...GIT_DIFF_SUFFIX, '--binary', diffTarget], ctx.repoRoot);
  const diffCachedBinarySha256 = await streamCommandSha256(['diff', ...GIT_DIFF_SUFFIX, '--cached', '--binary'], ctx.repoRoot);
  const untrackedFiles = await captureUntrackedMap(ctx);
  const refsSha256 = await streamCommandSha256(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)'], ctx.repoRoot);

  return {
    headSymref,
    statusPorcelainSha256,
    indexFlagsSha256,
    diffHeadBinarySha256,
    diffCachedBinarySha256,
    untrackedFiles,
    refsSha256,
  };
}

function makeFinding({
  guardExitCode,
  category,
  code,
  path: filePath = null,
  commit = null,
  line = null,
  ruleId = null,
  redactedMatch = null,
  fingerprint = null,
  message,
  remediation = null,
}) {
  const obj = {
    guardExitCode,
    category,
    code,
    path: filePath,
    commit,
    line,
    ruleId,
    redactedMatch,
    fingerprint,
    message,
  };
  if (remediation !== null) obj.remediation = remediation;
  return obj;
}

function sortFindings(findings) {
  return findings.sort((a, b) => (
    (b.guardExitCode - a.guardExitCode) ||
    cmpStr(a.category, b.category) ||
    cmpStr(a.path, b.path) ||
    cmpStr(a.commit, b.commit) ||
    ((a.line ?? -1) - (b.line ?? -1)) ||
    cmpStr(a.code, b.code) ||
    cmpStr(a.ruleId, b.ruleId) ||
    cmpStr(a.fingerprint, b.fingerprint)
  ));
}

function diffSecurityConfig(prevEntries, currEntries, findings) {
  const keyOf = (e) => `${e[0]}\0${e[1]}\0${e[2] === null ? '<noval>' : `v:${e[2]}`}`;
  const prevSet = new Set(prevEntries.map(keyOf));
  const currSet = new Set(currEntries.map(keyOf));
  const changedKeys = new Map();

  for (const entry of prevEntries) {
    if (!currSet.has(keyOf(entry))) {
      const id = `${entry[0]}\0${entry[1]}`;
      changedKeys.set(id, { scope: entry[0], key: entry[1], kind: 'removed' });
    }
  }
  for (const entry of currEntries) {
    if (!prevSet.has(keyOf(entry))) {
      const id = `${entry[0]}\0${entry[1]}`;
      if (changedKeys.has(id)) {
        changedKeys.set(id, { scope: entry[0], key: entry[1], kind: 'changed' });
      } else {
        changedKeys.set(id, { scope: entry[0], key: entry[1], kind: 'added' });
      }
    }
  }

  for (const item of changedKeys.values()) {
    findings.push(makeFinding({
      guardExitCode: EXIT_CODES.GIT_INTEGRITY_DRIFT,
      category: 'git-integrity',
      code: 'GIT_CONFIG_DRIFT',
      message: `Git config drift (${item.scope}): "${item.key}" was ${item.kind}.`,
    }));
  }
}

function diffInfoFiles(prevInfo, currInfo, findings) {
  for (const name of ['exclude', 'attributes']) {
    const a = JSON.stringify(prevInfo?.[name] ?? null);
    const b = JSON.stringify(currInfo?.[name] ?? null);
    if (a !== b) {
      findings.push(makeFinding({
        guardExitCode: EXIT_CODES.GIT_INTEGRITY_DRIFT,
        category: 'git-integrity',
        code: 'GIT_INFO_FILE_DRIFT',
        path: `info/${name}`,
        message: `Git info/${name} changed since snapshot.`,
      }));
    }
  }
}

function diffHooks(prevHooks, currHooks, findings) {
  const prevCfg = prevHooks?.configuredHooksPath ?? null;
  const currCfg = currHooks?.configuredHooksPath ?? null;
  if (prevCfg !== currCfg) {
    findings.push(makeFinding({
      guardExitCode: EXIT_CODES.GIT_INTEGRITY_DRIFT,
      category: 'git-integrity',
      code: 'GIT_HOOK_DRIFT',
      message: 'Resolved core.hooksPath changed since snapshot.',
    }));
  }

  const prevMap = new Map((prevHooks?.entries ?? []).map((e) => [`${e.dir}:${e.relPath}`, e]));
  const currMap = new Map((currHooks?.entries ?? []).map((e) => [`${e.dir}:${e.relPath}`, e]));
  const allKeys = new Set([...prevMap.keys(), ...currMap.keys()]);

  for (const k of [...allKeys].sort()) {
    const a = prevMap.get(k);
    const b = currMap.get(k);
    if (!a) {
      findings.push(makeFinding({
        guardExitCode: EXIT_CODES.GIT_INTEGRITY_DRIFT,
        category: 'git-integrity',
        code: 'GIT_HOOK_DRIFT',
        path: `${b.dir}/${b.relPath}`,
        message: `Hook added: ${b.dir}/${b.relPath}.`,
      }));
    } else if (!b) {
      findings.push(makeFinding({
        guardExitCode: EXIT_CODES.GIT_INTEGRITY_DRIFT,
        category: 'git-integrity',
        code: 'GIT_HOOK_DRIFT',
        path: `${a.dir}/${a.relPath}`,
        message: `Hook removed: ${a.dir}/${a.relPath}.`,
      }));
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      findings.push(makeFinding({
        guardExitCode: EXIT_CODES.GIT_INTEGRITY_DRIFT,
        category: 'git-integrity',
        code: 'GIT_HOOK_DRIFT',
        path: `${b.dir}/${b.relPath}`,
        message: `Hook modified (content, executable bit, or symlink target): ${b.dir}/${b.relPath}.`,
      }));
    }
  }
}

function loadAndValidateSnapshot(snapshotPath, ctx, requestedMode) {
  if (!snapshotPath) {
    throw new GuardError('SNAPSHOT_INVALID', 'Missing required --snapshot <path> argument.');
  }
  const absSnap = path.resolve(snapshotPath);
  let stat;
  try {
    stat = fs.lstatSync(absSnap);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new GuardError('SNAPSHOT_INVALID', `Snapshot file not found: ${absSnap}`);
    }
    throw new GuardError('SNAPSHOT_INVALID', `Cannot inspect snapshot file: ${err.message}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new GuardError('SNAPSHOT_INVALID', `Snapshot path must be a regular non-symlink file: ${absSnap}`);
  }
  if (stat.size > MAX_SNAPSHOT_BYTES) {
    throw new GuardError('SNAPSHOT_INVALID', `Snapshot file exceeds maximum allowed size (${MAX_SNAPSHOT_BYTES} bytes).`);
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(absSnap, 'utf8'));
  } catch (err) {
    throw new GuardError('SNAPSHOT_INVALID', `Snapshot file is not valid JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GuardError('SNAPSHOT_INVALID', 'Snapshot root must be a JSON object.');
  }
  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    throw new GuardError('SNAPSHOT_INVALID', `Unsupported snapshot schemaVersion: ${String(parsed.schemaVersion)}`);
  }
  if (parsed.mode !== 'write' && parsed.mode !== 'read-only') {
    throw new GuardError('SNAPSHOT_INVALID', `Invalid snapshot mode: ${String(parsed.mode)}`);
  }
  if (typeof parsed.gitDir !== 'string' || typeof parsed.gitCommonDir !== 'string') {
    throw new GuardError('SNAPSHOT_INVALID', 'Snapshot is missing repository binding fields.');
  }
  if (foldCase(parsed.gitCommonDir) !== foldCase(ctx.gitCommonDir) || foldCase(parsed.gitDir) !== foldCase(ctx.gitDir)) {
    throw new GuardError('SNAPSHOT_MISMATCH', 'Snapshot belongs to a different Git repository or worktree.');
  }
  if (requestedMode !== null && requestedMode !== parsed.mode) {
    throw new GuardError('SNAPSHOT_MISMATCH', `Snapshot mode is "${parsed.mode}", but --mode "${requestedMode}" was requested.`);
  }
  if (parsed.head !== null && (typeof parsed.head !== 'string' || !HEX_OID_REGEX.test(parsed.head))) {
    throw new GuardError('SNAPSHOT_INVALID', 'Snapshot head must be null or a valid hex OID.');
  }
  if (!Array.isArray(parsed.securityConfig) || !parsed.securityConfig.every((e) => Array.isArray(e) && e.length === 3)) {
    throw new GuardError('SNAPSHOT_INVALID', 'Snapshot securityConfig must be an array of [scope, key, value] tuples.');
  }
  if (!parsed.infoFiles || typeof parsed.infoFiles !== 'object' || Array.isArray(parsed.infoFiles)) {
    throw new GuardError('SNAPSHOT_INVALID', 'Snapshot infoFiles must be an object.');
  }
  if (!parsed.hooks || typeof parsed.hooks !== 'object' || Array.isArray(parsed.hooks) || !Array.isArray(parsed.hooks.entries)) {
    throw new GuardError('SNAPSHOT_INVALID', 'Snapshot hooks must be an object with an entries array.');
  }
  if (
    parsed.indexFlags !== undefined &&
    parsed.indexFlags !== null &&
    (typeof parsed.indexFlags !== 'object' || Array.isArray(parsed.indexFlags))
  ) {
    throw new GuardError('SNAPSHOT_INVALID', 'Snapshot indexFlags must be an object or null.');
  }
  if (parsed.mode === 'read-only' && (!parsed.readOnlyBaseline || typeof parsed.readOnlyBaseline !== 'object' || Array.isArray(parsed.readOnlyBaseline))) {
    throw new GuardError('SNAPSHOT_INVALID', 'Read-only snapshot is missing readOnlyBaseline.');
  }
  return { absSnap, snapshot: parsed };
}

function safeDeleteSnapshot(absSnap) {
  let snapReal;
  try {
    snapReal = fs.realpathSync(absSnap);
    fs.unlinkSync(snapReal);
  } catch {
    return;
  }
  try {
    const parentReal = fs.realpathSync(path.dirname(snapReal));
    const tmpReal = fs.realpathSync(os.tmpdir());
    const parentOfParent = path.dirname(parentReal);
    const parentBase = path.basename(parentReal);
    if (foldCase(parentOfParent) === foldCase(tmpReal) && parentBase.startsWith(SNAPSHOT_PREFIX)) {
      fs.rmdirSync(parentReal);
    }
  } catch {
    // Non-empty or non-temp directory: leave untouched.
  }
}

function buildResultEnvelope({ mode, findings, overridesApplied, error = null }) {
  if (error) {
    return {
      schema: SCHEMA_VERSION,
      status: 'ERROR',
      guardExitCode: EXIT_CODES.ERROR,
      mode: mode ?? null,
      overridesApplied: [],
      totalFindings: 0,
      truncated: false,
      findings: [],
      error: { code: error.code, message: error.message },
    };
  }
  const sorted = sortFindings(findings);
  let guardExitCode = EXIT_CODES.CLEAN;
  let status = 'CLEAN';
  if (sorted.some((f) => f.guardExitCode === EXIT_CODES.GIT_INTEGRITY_DRIFT)) {
    guardExitCode = EXIT_CODES.GIT_INTEGRITY_DRIFT;
    status = mode === 'read-only' ? 'REVIEWER_WRITE' : 'GIT_INTEGRITY_DRIFT';
  } else if (sorted.some((f) => f.guardExitCode === EXIT_CODES.BLOCKED)) {
    guardExitCode = EXIT_CODES.BLOCKED;
    status = 'BLOCKED';
  }

  const totalFindings = sorted.length;
  const truncated = totalFindings > MAX_FINDINGS;
  const capped = truncated ? sorted.slice(0, MAX_FINDINGS) : sorted;

  return {
    schema: SCHEMA_VERSION,
    status,
    guardExitCode,
    mode,
    overridesApplied,
    totalFindings,
    truncated,
    findings: capped,
  };
}

function formatPlainText(result) {
  const lines = [];
  if (result.error) {
    lines.push(`[ERROR] ${result.error.code}: ${result.error.message}`);
    return lines.join('\n');
  }
  for (const f of result.findings) {
    const loc = f.path ? (f.line !== null ? ` ${f.path}:${f.line}` : ` ${f.path}`) : '';
    const fp = f.fingerprint ? ` (${f.fingerprint})` : '';
    const rem = f.remediation ? ` — ${f.remediation}` : '';
    lines.push(`[${f.code}]${loc} — ${f.message}${fp}${rem}`);
  }
  if (result.truncated) {
    lines.push(`... truncated (${result.findings.length} of ${result.totalFindings} findings shown)`);
  }
  lines.push(`Status: ${result.status} (exit ${result.guardExitCode}, ${result.totalFindings} finding(s))`);
  return lines.join('\n');
}

function createPolicyCollector({
  declaredEntries,
  allowSymlinks,
  allowSubmodules,
  ackFingerprints,
  guardAllowSensitive,
  isPrePush,
  stderrWrite,
}) {
  const findings = [];
  const overridesApplied = [];
  const recordedOverrides = new Set();
  const seenSensitive = new Set();
  const seenKeyFiles = new Set();
  const seenModes = new Set();
  const declaredMap = new Map(declaredEntries.map((d) => [d.lower, d]));

  function recordOverride(key, obj) {
    if (recordedOverrides.has(key)) return;
    recordedOverrides.add(key);
    overridesApplied.push(obj);
  }

  function recordSensitivePath(repoRelPath, source, commit = null) {
    if (!isSensitivePath(repoRelPath)) return;
    const norm = normalizeRepoPath(repoRelPath);
    const lower = norm.toLowerCase();
    const dedupKey = `${lower}\0${source}`;
    if (seenSensitive.has(dedupKey)) return;
    seenSensitive.add(dedupKey);

    if (declaredMap.has(lower)) {
      recordOverride(`declared:${lower}`, { type: 'declared', value: declaredMap.get(lower).normalized });
      return;
    }
    if (guardAllowSensitive) {
      recordOverride('guard-allow-sensitive', { type: 'guard-allow-sensitive' });
      stderrWrite?.(`Warning: GUARD_ALLOW_SENSITIVE=1 bypassed sensitive path check for ${norm}.\n`);
      return;
    }
    findings.push(makeFinding({
      guardExitCode: EXIT_CODES.BLOCKED,
      category: 'sensitive-path',
      code: 'SENSITIVE_PATH_UNDECLARED',
      path: norm,
      commit,
      message: `Sensitive path modified without declaration (${source}): ${norm}`,
    }));
  }

  function recordKeyFile(repoRelPath, source, commit = null) {
    const rule = matchKeyFileRule(repoRelPath);
    if (!rule) return;
    const norm = normalizeRepoPath(repoRelPath);
    const lower = norm.toLowerCase();
    const dedupKey = `${lower}\0${source}\0${commit ?? ''}`;
    if (seenKeyFiles.has(dedupKey)) return;
    seenKeyFiles.add(dedupKey);

    const remediation = isPrePush
      ? "Remove the key file (rewrite history if committed) or bypass cooperatively with 'git push --no-verify'."
      : null;
    findings.push(makeFinding({
      guardExitCode: EXIT_CODES.BLOCKED,
      category: 'key-file',
      code: 'KEY_FILE_MATCH',
      path: norm,
      commit,
      ruleId: rule.id,
      message: `Disallowed key file name (${source}): ${norm}`,
      remediation,
    }));
  }

  function recordDisallowedMode(repoRelPath, kind, source, commit = null) {
    const norm = normalizeRepoPath(repoRelPath);
    const lower = norm.toLowerCase();
    const dedupKey = `${kind}\0${lower}\0${source}\0${commit ?? ''}`;
    if (seenModes.has(dedupKey)) return;
    seenModes.add(dedupKey);

    if (kind === 'symlink' && allowSymlinks) {
      recordOverride('allow-symlinks', { type: 'allow-symlinks' });
      return;
    }
    if (kind === 'submodule' && allowSubmodules) {
      recordOverride('allow-submodules', { type: 'allow-submodules' });
      return;
    }
    if (guardAllowSensitive) {
      recordOverride('guard-allow-sensitive', { type: 'guard-allow-sensitive' });
      stderrWrite?.(`Warning: GUARD_ALLOW_SENSITIVE=1 bypassed ${kind} mode check for ${norm}.\n`);
      return;
    }
    findings.push(makeFinding({
      guardExitCode: EXIT_CODES.BLOCKED,
      category: 'file-mode',
      code: kind === 'symlink' ? 'SYMLINK_DISALLOWED' : 'SUBMODULE_DISALLOWED',
      path: norm,
      commit,
      message: kind === 'symlink'
        ? `Disallowed symlink entry (${source}): ${norm}`
        : `Disallowed submodule / nested repo entry (${source}): ${norm}`,
    }));
  }

  function recordSecretMatch({ hit, repoRelPath, commit = null, line = null }) {
    const norm = normalizeRepoPath(repoRelPath);
    const lower = norm.toLowerCase();
    const fp = fingerprintSecret(hit.ruleId, lower, hit.rawMatch);
    if (!isPrePush && ackFingerprints.has(fp)) {
      recordOverride(`ack:${fp}`, { type: 'ack-finding', fingerprint: fp, ruleId: hit.ruleId, path: norm });
      stderrWrite?.(`Notice: acknowledged SECRET_MATCH ${fp} (${hit.ruleId}) in ${norm}.\n`);
      return;
    }
    const remediation = isPrePush
      ? "Remove the secret (rewrite history if committed) or bypass cooperatively with 'git push --no-verify'."
      : null;
    findings.push(makeFinding({
      guardExitCode: EXIT_CODES.BLOCKED,
      category: 'secret',
      code: 'SECRET_MATCH',
      path: norm,
      commit,
      line,
      ruleId: hit.ruleId,
      redactedMatch: hit.redactedMatch,
      fingerprint: fp,
      message: `Secret pattern "${hit.ruleId}" matched (${hit.redactedMatch}).`,
      remediation,
    }));
  }

  return {
    findings,
    overridesApplied,
    recordSensitivePath,
    recordKeyFile,
    recordDisallowedMode,
    recordSecretMatch,
  };
}

async function scanRawStream(args, { cwd, stdinLines = null, source, collector }) {
  let currentCommit = null;
  let pendingMeta = null;

  const splitter = feedNulTokens((rawTok) => {
    const tok = rawTok.replace(/^[\r\n]+/, '');
    if (!tok) return;
    if (pendingMeta !== null) {
      const filePath = rawTok;
      const { newMode, status } = pendingMeta;
      pendingMeta = null;
      collector.recordSensitivePath(filePath, source, currentCommit);
      if (status === 'D') return;
      collector.recordKeyFile(filePath, source, currentCommit);
      if (newMode === '120000') collector.recordDisallowedMode(filePath, 'symlink', source, currentCommit);
      if (newMode === '160000') collector.recordDisallowedMode(filePath, 'submodule', source, currentCommit);
      return;
    }
    const commitMatch = /^\x1e([0-9a-f]+)\x1e$/i.exec(tok);
    if (commitMatch) {
      currentCommit = commitMatch[1];
      return;
    }
    const rawMatch = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z]\d*)$/.exec(tok);
    if (rawMatch) {
      pendingMeta = {
        oldMode: rawMatch[1],
        newMode: rawMatch[2],
        status: rawMatch[3][0],
      };
    }
  });

  await spawnGitStream(args, {
    cwd,
    stdinLines,
    onChunk: (buf) => splitter.pushBuffer(buf),
  });
  splitter.end();
}

async function scanPatchStream(args, { cwd, stdinLines = null, collector }) {
  let currentCommit = null;
  let currentPath = null;
  let inHunk = false;
  let remOld = 0;
  let remNew = 0;
  let newLineNo = 0;
  let lineKind = null;
  let lineHasNul = false;
  let headerBuf = '';
  let activeScanner = null;

  function stripDiffHeaderPath(raw) {
    if (raw === '/dev/null') return null;
    let p = raw.startsWith('b/') ? raw.slice(2) : raw;
    if (p.endsWith('\t')) p = p.slice(0, -1);
    return p;
  }

  const lineFeeder = feedTextLines((fragment, isStart, isEnd) => {
    if (isStart) {
      lineHasNul = false;
      if (inHunk) {
        const ch = fragment.length > 0 ? fragment[0] : (isEnd ? ' ' : '');
        if (ch === '+') {
          lineKind = 'add';
          const content = fragment.slice(1);
          if (content.includes('\0')) {
            lineHasNul = true;
            activeScanner = null;
          } else {
            const lineForReport = newLineNo;
            const commitForReport = currentCommit;
            const pathForReport = currentPath;
            if (pathForReport !== null) {
              activeScanner = createLineSecretScanner((hit) => {
                collector.recordSecretMatch({
                  hit,
                  repoRelPath: pathForReport,
                  commit: commitForReport,
                  line: lineForReport,
                });
              });
              activeScanner.push(content);
            } else {
              activeScanner = null;
            }
          }
          remNew -= 1;
          newLineNo += 1;
        } else if (ch === '-') {
          lineKind = 'del';
          remOld -= 1;
        } else if (ch === ' ') {
          lineKind = 'ctx';
          remOld -= 1;
          remNew -= 1;
          newLineNo += 1;
        } else if (ch === '\\') {
          lineKind = 'eof-marker';
        } else {
          // Unexpected line while inside hunk: close hunk and re-evaluate as header.
          inHunk = false;
          lineKind = 'header';
          headerBuf = fragment.slice(0, MAX_HEADER_LINE_CHARS);
        }
      } else {
        lineKind = 'header';
        headerBuf = fragment.slice(0, MAX_HEADER_LINE_CHARS);
      }
    } else if (lineKind === 'add' && activeScanner) {
      if (fragment.includes('\0')) {
        lineHasNul = true;
        activeScanner = null;
      } else {
        activeScanner.push(fragment);
      }
    } else if (lineKind === 'header' && headerBuf.length < MAX_HEADER_LINE_CHARS) {
      headerBuf += fragment.slice(0, MAX_HEADER_LINE_CHARS - headerBuf.length);
    }

    if (isEnd) {
      if (lineKind === 'add') {
        if (!lineHasNul) activeScanner?.endLine();
        activeScanner = null;
        lineHasNul = false;
        if (remOld <= 0 && remNew <= 0) inHunk = false;
      } else if (lineKind === 'del' || lineKind === 'ctx' || lineKind === 'eof-marker') {
        if (remOld <= 0 && remNew <= 0) inHunk = false;
      } else if (lineKind === 'header') {
        const line = stripTrailingLineEnd(headerBuf);
        headerBuf = '';
        const commitMatch = /^\x1e([0-9a-f]+)\x1e$/i.exec(line);
        if (commitMatch) {
          currentCommit = commitMatch[1];
          currentPath = null;
        } else if (line.startsWith('diff --git ')) {
          currentPath = null;
        } else if (line.startsWith('+++ ')) {
          currentPath = stripDiffHeaderPath(line.slice(4));
        } else if (line.startsWith('@@ ')) {
          const hm = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
          if (hm) {
            remOld = hm[2] === undefined ? 1 : Number(hm[2]);
            newLineNo = Number(hm[3]);
            remNew = hm[4] === undefined ? 1 : Number(hm[4]);
            inHunk = remOld > 0 || remNew > 0;
          }
        }
      }
      lineKind = null;
    }
  });

  await spawnGitStream(args, {
    cwd,
    stdinLines,
    onChunk: (buf) => lineFeeder.pushBuffer(buf),
  });
  lineFeeder.end();
}

async function scanCommitMessages(args, { cwd, stdinLines = null, collector }) {
  function processRecord(rec) {
    if (!rec) return;
    const sep = rec.indexOf('\x1f');
    if (sep === -1) return;
    const commit = rec.slice(0, sep).trim();
    const body = rec.slice(sep + 1);
    let lineNo = 1;
    let scanner = createLineSecretScanner((hit) => {
      collector.recordSecretMatch({
        hit,
        repoRelPath: '<commit-message>',
        commit,
        line: lineNo,
      });
    });

    let start = 0;
    while (start < body.length) {
      const nl = body.indexOf('\n', start);
      if (nl === -1) {
        scanner.push(body.slice(start));
        scanner.endLine();
        break;
      }
      scanner.push(body.slice(start, nl));
      scanner.endLine();
      lineNo += 1;
      start = nl + 1;
      scanner = createLineSecretScanner((hit) => {
        collector.recordSecretMatch({
          hit,
          repoRelPath: '<commit-message>',
          commit,
          line: lineNo,
        });
      });
    }
  }

  const splitter = feedNulTokens(processRecord);
  await spawnGitStream(args, {
    cwd,
    stdinLines,
    onChunk: (buf) => splitter.pushBuffer(buf),
  });
  splitter.end();
}

async function scanUntrackedFileContent(fullPath, relPath, collector, stderrWrite) {
  let probeBytes = 0;
  let isBinary = false;
  let bytesRead = 0;
  let warnedCap = false;
  let lineNo = 1;
  let activeScanner = null;

  const lineFeeder = feedTextLines((fragment, isStart, isEnd) => {
    if (isStart) {
      const reportLine = lineNo;
      activeScanner = createLineSecretScanner((hit) => {
        collector.recordSecretMatch({
          hit,
          repoRelPath: relPath,
          commit: null,
          line: reportLine,
        });
      });
    }
    activeScanner?.push(fragment);
    if (isEnd) {
      activeScanner?.endLine();
      activeScanner = null;
      lineNo += 1;
    }
  });

  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(fullPath);
    stream.on('data', (chunk) => {
      if (isBinary || warnedCap) {
        stream.destroy();
        return;
      }
      if (probeBytes < BINARY_PROBE_BYTES) {
        const slice = chunk.subarray(0, BINARY_PROBE_BYTES - probeBytes);
        if (slice.indexOf(0) !== -1) {
          isBinary = true;
          stream.destroy();
          return;
        }
        probeBytes += slice.length;
      }
      const remaining = MAX_UNTRACKED_TEXT_BYTES - bytesRead;
      if (remaining <= 0) {
        warnedCap = true;
        stderrWrite?.(`Warning: untracked file exceeds ${MAX_UNTRACKED_TEXT_BYTES} bytes scan cap; truncated scan: ${relPath}\n`);
        stream.destroy();
        return;
      }
      if (chunk.length > remaining) {
        lineFeeder.pushBuffer(chunk.subarray(0, remaining));
        bytesRead += remaining;
        warnedCap = true;
        stderrWrite?.(`Warning: untracked file exceeds ${MAX_UNTRACKED_TEXT_BYTES} bytes scan cap; truncated scan: ${relPath}\n`);
        stream.destroy();
        return;
      }
      lineFeeder.pushBuffer(chunk);
      bytesRead += chunk.length;
    });
    stream.on('error', reject);
    stream.on('close', resolve);
  });

  if (!isBinary) {
    lineFeeder.end();
  }
}

async function scanUntrackedEntries(ctx, collector, stderrWrite) {
  const untracked = await parsePorcelainStatusZ(ctx);
  for (const rel of untracked) {
    const full = path.join(ctx.repoRoot, rel);
    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    collector.recordSensitivePath(rel, 'untracked');
    collector.recordKeyFile(rel, 'untracked');

    if (stat.isSymbolicLink()) {
      collector.recordDisallowedMode(rel, 'symlink', 'untracked');
      continue;
    }
    if (stat.isDirectory()) {
      let hasDotGit = false;
      try {
        fs.lstatSync(path.join(full, '.git'));
        hasDotGit = true;
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      if (hasDotGit) {
        collector.recordDisallowedMode(rel, 'submodule', 'untracked');
      }
      continue;
    }
    if (!stat.isFile()) {
      stderrWrite?.(`Warning: skipping non-regular untracked file ${rel}.\n`);
      continue;
    }
    await scanUntrackedFileContent(full, rel, collector, stderrWrite);
  }
}

async function verifyWriteMode(ctx, snapshot, opts, stderrWrite) {
  const findings = [];

  // 1. Integrity & ancestry checks (exit 2).
  const currConfig = await captureSecurityConfig(ctx, 'write');
  const currInfo = await captureInfoFiles(ctx);
  const currHooks = await captureHooks(ctx);
  const currIndexFlags = await captureIndexFlags(ctx);
  diffSecurityConfig(snapshot.securityConfig ?? [], currConfig, findings);
  diffInfoFiles(snapshot.infoFiles ?? {}, currInfo, findings);
  diffHooks(snapshot.hooks ?? {}, currHooks, findings);
  diffIndexFlags(snapshot.indexFlags ?? {}, currIndexFlags, findings);

  let baseOid = null;
  if (opts.base !== null) {
    const baseRes = await spawnGitCapture(['rev-parse', '--verify', '--end-of-options', `${opts.base}^{commit}`], {
      cwd: ctx.repoRoot,
      allowedExitCodes: [0, 128],
    });
    if (baseRes.status !== 0) {
      throw new GuardError('INVALID_BASE', `Cannot resolve --base "${opts.base}" to a commit.`);
    }
    baseOid = stripTrailingLineEnd(baseRes.stdout).trim();
    if (!HEX_OID_REGEX.test(baseOid)) {
      throw new GuardError('INVALID_BASE', `Resolved --base "${opts.base}" is not a valid commit OID.`);
    }
  }

  if (snapshot.head !== null) {
    if (ctx.head === null) {
      findings.push(makeFinding({
        guardExitCode: EXIT_CODES.GIT_INTEGRITY_DRIFT,
        category: 'git-integrity',
        code: 'GIT_HISTORY_REWIND',
        message: 'HEAD became unborn after snapshot.',
      }));
    } else {
      const anc = await spawnGitCapture(['merge-base', '--is-ancestor', '--end-of-options', snapshot.head, ctx.head], {
        cwd: ctx.repoRoot,
        allowedExitCodes: [0, 1, 128],
      });
      if (anc.status === 128) {
        throw new GuardError('RUNTIME_ERROR', `Failed to verify ancestry for snapshot head ${snapshot.head}.`);
      }
      if (anc.status === 1) {
        findings.push(makeFinding({
          guardExitCode: EXIT_CODES.GIT_INTEGRITY_DRIFT,
          category: 'git-integrity',
          code: 'GIT_HISTORY_REWIND',
          message: `Current HEAD no longer descends from snapshot head ${snapshot.head.slice(0, 12)}.`,
        }));
      }
    }
  }

  if (baseOid !== null) {
    if (ctx.head === null) {
      findings.push(makeFinding({
        guardExitCode: EXIT_CODES.GIT_INTEGRITY_DRIFT,
        category: 'git-integrity',
        code: 'GIT_HISTORY_REWIND',
        message: `HEAD is unborn and does not descend from --base ${baseOid.slice(0, 12)}.`,
      }));
    } else {
      const baseAnc = await spawnGitCapture(['merge-base', '--is-ancestor', '--end-of-options', baseOid, ctx.head], {
        cwd: ctx.repoRoot,
        allowedExitCodes: [0, 1, 128],
      });
      if (baseAnc.status === 128) {
        throw new GuardError('RUNTIME_ERROR', `Failed to verify ancestry for --base ${baseOid}.`);
      }
      if (baseAnc.status === 1) {
        findings.push(makeFinding({
          guardExitCode: EXIT_CODES.GIT_INTEGRITY_DRIFT,
          category: 'git-integrity',
          code: 'GIT_HISTORY_REWIND',
          message: `Current HEAD no longer descends from --base ${baseOid.slice(0, 12)}.`,
        }));
      }
    }
  }

  // 2. Policy checks always run so --json returns complete findings in one pass.
  const collector = createPolicyCollector({
    declaredEntries: opts.declared.map(validateDeclaredPath),
    allowSymlinks: opts.allowSymlinks,
    allowSubmodules: opts.allowSubmodules,
    ackFingerprints: new Set(opts.ackFinding.map(validateAckFingerprint)),
    guardAllowSensitive: false,
    isPrePush: false,
    stderrWrite,
  });

  if (ctx.head !== null) {
    const startRef = baseOid ?? snapshot.head;
    const range = startRef !== null ? `${startRef}..${ctx.head}` : ctx.head;
    await scanRawStream(
      ['log', ...GIT_DIFF_SUFFIX, '--raw', '--no-abbrev', '-z', '--no-renames', '--diff-merges=first-parent', '--format=%x1e%H%x1e', '--end-of-options', range],
      { cwd: ctx.repoRoot, source: 'commit', collector },
    );
    await scanPatchStream(
      ['log', ...GIT_DIFF_SUFFIX, '--text', '-p', '-U0', '--no-renames', '--diff-merges=first-parent', '--format=%x1e%H%x1e', '--end-of-options', range],
      { cwd: ctx.repoRoot, collector },
    );
    await scanCommitMessages(
      ['log', '-z', '--format=%H%x1f%B', '--end-of-options', range],
      { cwd: ctx.repoRoot, collector },
    );
  }

  await scanRawStream(
    ['diff', ...GIT_DIFF_SUFFIX, '--cached', '--raw', '--no-abbrev', '-z', '--no-renames'],
    { cwd: ctx.repoRoot, source: 'staged', collector },
  );
  await scanRawStream(
    ['diff', ...GIT_DIFF_SUFFIX, '--raw', '--no-abbrev', '-z', '--no-renames'],
    { cwd: ctx.repoRoot, source: 'unstaged', collector },
  );
  await scanPatchStream(
    ['diff', ...GIT_DIFF_SUFFIX, '--text', '--cached', '-U0', '--no-renames'],
    { cwd: ctx.repoRoot, collector },
  );
  await scanPatchStream(
    ['diff', ...GIT_DIFF_SUFFIX, '--text', '-U0', '--no-renames'],
    { cwd: ctx.repoRoot, collector },
  );
  await scanUntrackedEntries(ctx, collector, stderrWrite);

  return {
    findings: [...findings, ...collector.findings],
    overridesApplied: collector.overridesApplied,
  };
}

async function verifyReadOnlyMode(ctx, snapshot) {
  const findings = [];
  const prev = snapshot.readOnlyBaseline;
  const curr = await captureReadOnlyBaseline(ctx);
  const currConfig = await captureSecurityConfig(ctx, 'read-only');
  const currInfo = await captureInfoFiles(ctx);
  const currHooks = await captureHooks(ctx);

  if ((snapshot.head ?? null) !== (ctx.head ?? null)) {
    findings.push(makeFinding({
      guardExitCode: EXIT_CODES.REVIEWER_WRITE,
      category: 'read-only',
      code: 'READONLY_HEAD_DRIFT',
      message: `HEAD changed from ${snapshot.head ?? 'null'} to ${ctx.head ?? 'null'}.`,
    }));
  }
  if ((prev.headSymref ?? null) !== (curr.headSymref ?? null)) {
    findings.push(makeFinding({
      guardExitCode: EXIT_CODES.REVIEWER_WRITE,
      category: 'read-only',
      code: 'READONLY_SYMREF_DRIFT',
      message: `HEAD symbolic ref changed from ${prev.headSymref ?? 'detached'} to ${curr.headSymref ?? 'detached'}.`,
    }));
  }
  if (prev.statusPorcelainSha256 !== curr.statusPorcelainSha256) {
    findings.push(makeFinding({
      guardExitCode: EXIT_CODES.REVIEWER_WRITE,
      category: 'read-only',
      code: 'READONLY_STATUS_DRIFT',
      message: 'git status --porcelain=v1 -z -uall changed during read-only run.',
    }));
  }
  if (prev.indexFlagsSha256 !== curr.indexFlagsSha256) {
    findings.push(makeFinding({
      guardExitCode: EXIT_CODES.REVIEWER_WRITE,
      category: 'read-only',
      code: 'READONLY_INDEX_FLAGS_DRIFT',
      message: 'Git index flags (assume-unchanged / skip-worktree) changed during read-only run.',
    }));
  }
  if (prev.diffHeadBinarySha256 !== curr.diffHeadBinarySha256) {
    findings.push(makeFinding({
      guardExitCode: EXIT_CODES.REVIEWER_WRITE,
      category: 'read-only',
      code: 'READONLY_DIFF_DRIFT',
      message: 'Tracked working-tree binary diff changed during read-only run.',
    }));
  }
  if (prev.diffCachedBinarySha256 !== curr.diffCachedBinarySha256) {
    findings.push(makeFinding({
      guardExitCode: EXIT_CODES.REVIEWER_WRITE,
      category: 'read-only',
      code: 'READONLY_CACHED_DIFF_DRIFT',
      message: 'Staged binary diff changed during read-only run.',
    }));
  }
  if (prev.refsSha256 !== curr.refsSha256) {
    findings.push(makeFinding({
      guardExitCode: EXIT_CODES.REVIEWER_WRITE,
      category: 'read-only',
      code: 'READONLY_REFS_DRIFT',
      message: 'Repository refs (branches, tags, or stashes) changed during read-only run.',
    }));
  }

  const prevUntracked = prev.untrackedFiles ?? {};
  const currUntracked = curr.untrackedFiles ?? {};
  const allUntracked = new Set([...Object.keys(prevUntracked), ...Object.keys(currUntracked)]);
  for (const relPath of [...allUntracked].sort()) {
    const a = prevUntracked[relPath];
    const b = currUntracked[relPath];
    if (!a) {
      findings.push(makeFinding({
        guardExitCode: EXIT_CODES.REVIEWER_WRITE,
        category: 'read-only',
        code: 'READONLY_UNTRACKED_DRIFT',
        path: relPath,
        message: `Untracked path added during read-only run: ${relPath}`,
      }));
    } else if (!b) {
      findings.push(makeFinding({
        guardExitCode: EXIT_CODES.REVIEWER_WRITE,
        category: 'read-only',
        code: 'READONLY_UNTRACKED_DRIFT',
        path: relPath,
        message: `Untracked path removed during read-only run: ${relPath}`,
      }));
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      findings.push(makeFinding({
        guardExitCode: EXIT_CODES.REVIEWER_WRITE,
        category: 'read-only',
        code: 'READONLY_UNTRACKED_DRIFT',
        path: relPath,
        message: `Untracked path modified during read-only run: ${relPath}`,
      }));
    }
  }

  diffInfoFiles(snapshot.infoFiles ?? {}, currInfo, findings);
  diffSecurityConfig(snapshot.securityConfig ?? [], currConfig, findings);
  diffHooks(snapshot.hooks ?? {}, currHooks, findings);

  return { findings, overridesApplied: [] };
}

export async function runSnapshot({ cwd = process.cwd(), mode = 'write' } = {}) {
  if (mode !== 'write' && mode !== 'read-only') {
    throw new GuardError('CLI_USAGE', `Invalid --mode "${mode}": expected "write" or "read-only".`);
  }
  const ctx = await resolveRepoContext(cwd);
  const securityConfig = await captureSecurityConfig(ctx, mode);
  const infoFiles = await captureInfoFiles(ctx);
  const hooks = await captureHooks(ctx);
  const indexFlags = mode === 'write' ? await captureIndexFlags(ctx) : null;
  const readOnlyBaseline = mode === 'read-only' ? await captureReadOnlyBaseline(ctx) : null;

  const snapshot = {
    schemaVersion: SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    mode,
    repoRoot: ctx.repoRoot,
    gitDir: ctx.gitDir,
    gitCommonDir: ctx.gitCommonDir,
    objectFormat: ctx.objectFormat,
    head: ctx.head,
    emptyTreeOid: ctx.emptyTreeOid,
    securityConfig,
    infoFiles,
    hooks,
    indexFlags,
    readOnlyBaseline,
  };

  const tmpRoot = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(tmpRoot, SNAPSHOT_PREFIX));
  const snapshotPath = path.join(dir, SNAPSHOT_FILE_NAME);
  fs.writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(dir, 0o700);
    fs.chmodSync(snapshotPath, 0o600);
  }

  return {
    schema: SCHEMA_VERSION,
    status: 'CLEAN',
    guardExitCode: EXIT_CODES.CLEAN,
    mode,
    snapshotPath,
    head: ctx.head,
  };
}

export async function runVerify({
  cwd = process.cwd(),
  snapshotPath,
  mode = null,
  base = null,
  declared = [],
  allowSymlinks = false,
  allowSubmodules = false,
  ackFinding = [],
  deleteSnapshot = false,
  stderrWrite = (msg) => process.stderr.write(msg),
} = {}) {
  if (mode !== null && mode !== 'write' && mode !== 'read-only') {
    throw new GuardError('CLI_USAGE', `Invalid --mode "${mode}": expected "write" or "read-only".`);
  }
  const ctx = await resolveRepoContext(cwd);
  const { absSnap, snapshot } = loadAndValidateSnapshot(snapshotPath, ctx, mode);
  const effectiveMode = mode ?? snapshot.mode;

  if (effectiveMode === 'read-only') {
    const hasWriteOnlyFlag = (
      base !== null ||
      declared.length > 0 ||
      allowSymlinks ||
      allowSubmodules ||
      ackFinding.length > 0
    );
    if (hasWriteOnlyFlag) {
      throw new GuardError(
        'CLI_USAGE',
        'Write-only flags (--base, --declared, --allow-symlinks, --allow-submodules, --ack-finding) are not allowed under --mode read-only.',
      );
    }
  } else {
    // Validate write-only arguments before scanning so malformed inputs exit 4 cleanly.
    for (const d of declared) validateDeclaredPath(d);
    for (const fp of ackFinding) validateAckFingerprint(fp);
  }

  const { findings, overridesApplied } = effectiveMode === 'read-only'
    ? await verifyReadOnlyMode(ctx, snapshot)
    : await verifyWriteMode(ctx, snapshot, { base, declared, allowSymlinks, allowSubmodules, ackFinding }, stderrWrite);

  const envelope = buildResultEnvelope({ mode: effectiveMode, findings, overridesApplied });
  if (deleteSnapshot) {
    safeDeleteSnapshot(absSnap);
  }
  return envelope;
}

function parsePrePushStdin(rawStdin) {
  const trimmed = rawStdin.trim();
  if (!trimmed) return [];
  const updates = [];
  const lines = rawStdin.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 4) {
      throw new GuardError('INVALID_STDIN', `Malformed pre-push stdin line: expected 4 fields, got ${parts.length}.`);
    }
    const [localRef, localOid, remoteRef, remoteOid] = parts;
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(localOid) || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(remoteOid)) {
      throw new GuardError('INVALID_STDIN', `Malformed OID in pre-push stdin line for "${localRef}".`);
    }
    updates.push({ localRef, localOid, remoteRef, remoteOid });
  }
  return updates;
}

async function resolvePrePushCommits(ctx, updates, remoteName) {
  const commitSet = new Set();
  const hasAnyRemotesRes = await spawnGitCapture(['for-each-ref', '--count=1', 'refs/remotes'], { cwd: ctx.repoRoot });
  const hasAnyRemotes = hasAnyRemotesRes.stdout.trim().length > 0;

  let matchesConfiguredRemote = false;
  if (remoteName) {
    const remotesRes = await spawnGitCapture(['remote'], { cwd: ctx.repoRoot });
    const remotes = remotesRes.stdout.split(/\r?\n/).map((r) => r.trim()).filter(Boolean);
    matchesConfiguredRemote = remotes.includes(remoteName);
  }

  for (const { localOid, remoteOid } of updates) {
    if (/^0+$/.test(localOid)) continue;
    const peelRes = await spawnGitCapture(['rev-parse', '--verify', `${localOid}^{commit}`], {
      cwd: ctx.repoRoot,
      allowedExitCodes: [0, 128],
    });
    if (peelRes.status !== 0) continue; // Non-commit tag/object.
    const commitOid = stripTrailingLineEnd(peelRes.stdout).trim();

    let revListArgs;
    if (!/^0+$/.test(remoteOid)) {
      const hasRemote = await spawnGitCapture(['cat-file', '-e', `${remoteOid}^{commit}`], {
        cwd: ctx.repoRoot,
        allowedExitCodes: [0, 1, 128],
      });
      if (hasRemote.status === 0) {
        revListArgs = ['rev-list', `${remoteOid}..${commitOid}`];
      }
    }
    if (!revListArgs) {
      if (!hasAnyRemotes) {
        revListArgs = ['rev-list', commitOid];
      } else if (matchesConfiguredRemote) {
        revListArgs = ['rev-list', commitOid, '--not', `--remotes=${remoteName}`];
      } else {
        revListArgs = ['rev-list', commitOid, '--not', '--remotes'];
      }
    }

    let revLine = '';
    const revFeeder = feedTextLines((fragment, isStart, isEnd) => {
      if (isStart) revLine = fragment;
      else revLine += fragment;
      if (isEnd) {
        const oid = revLine.trim();
        revLine = '';
        if (oid) commitSet.add(oid);
      }
    });
    await spawnGitStream(revListArgs, {
      cwd: ctx.repoRoot,
      onChunk: (buf) => revFeeder.pushBuffer(buf),
    });
    revFeeder.end();
  }

  return [...commitSet];
}

export async function runPrePush({
  cwd = process.cwd(),
  remoteName = null,
  stdinText = '',
  env = process.env,
  stderrWrite = (msg) => process.stderr.write(msg),
} = {}) {
  const updates = parsePrePushStdin(stdinText);
  if (updates.length === 0) {
    return buildResultEnvelope({ mode: 'pre-push', findings: [], overridesApplied: [] });
  }

  const ctx = await resolveRepoContext(cwd);
  const commits = await resolvePrePushCommits(ctx, updates, remoteName);
  if (commits.length === 0) {
    return buildResultEnvelope({ mode: 'pre-push', findings: [], overridesApplied: [] });
  }

  const collector = createPolicyCollector({
    declaredEntries: [],
    allowSymlinks: false,
    allowSubmodules: false,
    ackFingerprints: new Set(),
    guardAllowSensitive: env.GUARD_ALLOW_SENSITIVE === '1',
    isPrePush: true,
    stderrWrite,
  });

  await scanRawStream(
    ['log', ...GIT_DIFF_SUFFIX, '--no-walk=unsorted', '--stdin', '--raw', '--no-abbrev', '-z', '--no-renames', '--diff-merges=first-parent', '--format=%x1e%H%x1e'],
    { cwd: ctx.repoRoot, stdinLines: commits, source: 'commit', collector },
  );
  await scanPatchStream(
    ['log', ...GIT_DIFF_SUFFIX, '--text', '--no-walk=unsorted', '--stdin', '-p', '-U0', '--no-renames', '--diff-merges=first-parent', '--format=%x1e%H%x1e'],
    { cwd: ctx.repoRoot, stdinLines: commits, collector },
  );
  await scanCommitMessages(
    ['log', '-z', '--no-walk=unsorted', '--stdin', '--format=%H%x1f%B'],
    { cwd: ctx.repoRoot, stdinLines: commits, collector },
  );

  return buildResultEnvelope({
    mode: 'pre-push',
    findings: collector.findings,
    overridesApplied: collector.overridesApplied,
  });
}

function isVersionedCachePath(absPath) {
  const norm = normalizeSlash(absPath).toLowerCase();
  return (
    norm.includes('/plugins/cache/') ||
    norm.includes('/.claude/plugins/') ||
    norm.includes('/.gemini/config/plugins/') ||
    /\/\d+\.\d+\.\d+(?:[-+][^/]*)?\//.test(norm)
  );
}

export async function runInstallHook({
  cwd = process.cwd(),
  force = false,
  print = false,
  scriptPath = fileURLToPath(import.meta.url),
  stderrWrite = (msg) => process.stderr.write(msg),
} = {}) {
  if (print) {
    return { printed: true, shim: PRE_PUSH_SHIM };
  }

  const ctx = await resolveRepoContext(cwd);
  const cfg = await getConfiguredHooksPath(ctx.repoRoot);
  if (cfg !== null && cfg.path === '') {
    throw new GuardError('CLI_USAGE', 'core.hooksPath is explicitly set to empty string ""; unset it or set a valid directory before installing pre-push.');
  }
  if (cfg !== null && cfg.scope !== 'local' && cfg.scope !== 'worktree') {
    if (!force) {
      throw new GuardError(
        'CLI_USAGE',
        `core.hooksPath is configured in "${cfg.scope}" scope (${cfg.path}); installing there would break git push in other repositories without kinasr.securityGuardPath. Set core.hooksPath locally or pass --force.`,
      );
    }
    stderrWrite?.(
      `Warning: installing pre-push hook into "${cfg.scope}" scope core.hooksPath (${cfg.path}) because --force was specified.\n`,
    );
  }
  const configuredHooksPath = cfg ? cfg.path : null;

  const hooksDir = configuredHooksPath !== null
    ? path.resolve(ctx.repoRoot, configuredHooksPath)
    : path.join(ctx.gitCommonDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });

  const hookFile = path.join(hooksDir, 'pre-push');
  let existingStat = null;
  try {
    existingStat = fs.lstatSync(hookFile);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      if (!force) {
        throw new GuardError('HOOK_EXISTS', `Refusing to overwrite symlinked pre-push hook at ${hookFile}; pass --force to replace it.`);
      }
      fs.unlinkSync(hookFile);
    } else if (existingStat.isFile()) {
      const existingContent = fs.readFileSync(hookFile, 'utf8');
      if (!existingContent.includes(SHIM_SENTINEL) && !force) {
        throw new GuardError('HOOK_EXISTS', `Refusing to overwrite unrecognized pre-push hook at ${hookFile}; pass --force to replace it.`);
      }
    } else {
      throw new GuardError('HOOK_EXISTS', `Existing pre-push path is not a regular file: ${hookFile}`);
    }
  }

  fs.writeFileSync(hookFile, PRE_PUSH_SHIM, { encoding: 'utf8' });
  if (process.platform !== 'win32') {
    fs.chmodSync(hookFile, 0o755);
  }

  const resolvedSelf = fs.realpathSync(path.resolve(scriptPath));
  await spawnGitCapture(['config', '--local', 'kinasr.securityGuardPath', resolvedSelf], { cwd: ctx.repoRoot });

  if (isVersionedCachePath(resolvedSelf)) {
    stderrWrite?.(
      `Warning: kinasr.securityGuardPath points inside a versioned plugin cache (${resolvedSelf}). Pruning that cache breaks git push until install-hook is re-run.\n`,
    );
  }

  return { printed: false, hookPath: hookFile, guardPath: resolvedSelf };
}

function readAllStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('error', reject);
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function usageText() {
  return [
    'Usage:',
    '  node security-guard.mjs snapshot [--mode write|read-only] [--cwd <dir>] [--json]',
    '  node security-guard.mjs verify --snapshot <path> [--mode write|read-only] [--base <rev>] [--declared <path>]...',
    '      [--allow-symlinks] [--allow-submodules] [--ack-finding <16-hex>]... [--delete-snapshot] [--cwd <dir>] [--json]',
    '  node security-guard.mjs pre-push [<remote-name> [<remote-url>]] [--cwd <dir>] [--json]',
    '  node security-guard.mjs install-hook [--force] [--print] [--cwd <dir>]',
  ].join('\n');
}

function parseCliArgs(argv) {
  const json = argv.includes('--json');
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    return { help: true, json };
  }

  const subcommand = argv[0];
  if (subcommand.startsWith('-')) {
    throw new GuardError('CLI_USAGE', `Missing subcommand (got "${subcommand}").`);
  }
  const validSubcommands = new Set(['snapshot', 'verify', 'pre-push', 'install-hook']);
  if (!validSubcommands.has(subcommand)) {
    throw new GuardError('CLI_USAGE', `Unknown subcommand "${subcommand}".`);
  }

  const opts = {
    help: false,
    json,
    subcommand,
    cwd: process.cwd(),
    mode: null,
    snapshot: null,
    base: null,
    declared: [],
    allowSymlinks: false,
    allowSubmodules: false,
    ackFinding: [],
    deleteSnapshot: false,
    force: false,
    print: false,
    positionals: [],
  };

  const seenSingle = new Set();
  const valueFlags = new Set(['--cwd', '--mode', '--snapshot', '--base', '--declared', '--ack-finding']);
  const boolFlags = new Set(['--json', '--allow-symlinks', '--allow-submodules', '--delete-snapshot', '--force', '--print']);

  const allowedByCmd = {
    snapshot: new Set(['--cwd', '--mode', '--json']),
    verify: new Set(['--cwd', '--mode', '--snapshot', '--base', '--declared', '--allow-symlinks', '--allow-submodules', '--ack-finding', '--delete-snapshot', '--json']),
    'pre-push': new Set(['--cwd', '--json']),
    'install-hook': new Set(['--cwd', '--force', '--print']),
  };

  for (let i = 1; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('-')) {
      if (subcommand !== 'pre-push') {
        throw new GuardError('CLI_USAGE', `Unexpected positional argument "${raw}" for ${subcommand}.`);
      }
      opts.positionals.push(raw);
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx === -1 ? raw : raw.slice(0, eqIdx);
    const inlineVal = eqIdx === -1 ? undefined : raw.slice(eqIdx + 1);

    if (!valueFlags.has(flag) && !boolFlags.has(flag)) {
      throw new GuardError('CLI_USAGE', `Unknown flag "${flag}".`);
    }
    if (!allowedByCmd[subcommand].has(flag)) {
      throw new GuardError('CLI_USAGE', `Flag "${flag}" is not valid for subcommand "${subcommand}".`);
    }

    if (boolFlags.has(flag)) {
      if (inlineVal !== undefined) {
        throw new GuardError('CLI_USAGE', `Boolean flag "${flag}" does not accept a value.`);
      }
      if (flag === '--allow-symlinks') opts.allowSymlinks = true;
      else if (flag === '--allow-submodules') opts.allowSubmodules = true;
      else if (flag === '--delete-snapshot') opts.deleteSnapshot = true;
      else if (flag === '--force') opts.force = true;
      else if (flag === '--print') opts.print = true;
      continue;
    }

    let val;
    if (inlineVal !== undefined) {
      val = inlineVal;
    } else {
      if (i + 1 >= argv.length) {
        throw new GuardError('CLI_USAGE', `Missing value for flag "${flag}".`);
      }
      val = argv[i + 1];
      i += 1;
    }

    if (flag === '--declared') {
      opts.declared.push(val);
    } else if (flag === '--ack-finding') {
      opts.ackFinding.push(val);
    } else {
      if (seenSingle.has(flag)) {
        throw new GuardError('CLI_USAGE', `Duplicate flag "${flag}".`);
      }
      seenSingle.add(flag);
      if (flag === '--cwd') opts.cwd = val;
      else if (flag === '--mode') opts.mode = val;
      else if (flag === '--snapshot') opts.snapshot = val;
      else if (flag === '--base') opts.base = val;
    }
  }

  if (subcommand === 'pre-push' && opts.positionals.length > 2) {
    throw new GuardError('CLI_USAGE', 'pre-push accepts at most two positional arguments (<remote-name> [<remote-url>]).');
  }
  return opts;
}

async function main() {
  const argv = process.argv.slice(2);
  const preJson = argv.includes('--json');
  let modeForError = null;

  try {
    const opts = parseCliArgs(argv);
    if (opts.help) {
      process.stdout.write(`${usageText()}\n`);
      process.exitCode = EXIT_CODES.CLEAN;
      return;
    }
    modeForError = opts.mode ?? (opts.subcommand === 'pre-push' ? 'pre-push' : null);

    if (opts.subcommand === 'snapshot') {
      const result = await runSnapshot({ cwd: opts.cwd, mode: opts.mode ?? 'write' });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(`${result.snapshotPath}\n`);
      }
      process.exitCode = EXIT_CODES.CLEAN;
    } else if (opts.subcommand === 'verify') {
      const result = await runVerify({
        cwd: opts.cwd,
        snapshotPath: opts.snapshot,
        mode: opts.mode,
        base: opts.base,
        declared: opts.declared,
        allowSymlinks: opts.allowSymlinks,
        allowSubmodules: opts.allowSubmodules,
        ackFinding: opts.ackFinding,
        deleteSnapshot: opts.deleteSnapshot,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(`${formatPlainText(result)}\n`);
      }
      process.exitCode = result.guardExitCode;
    } else if (opts.subcommand === 'pre-push') {
      const stdinText = await readAllStdin();
      const result = await runPrePush({
        cwd: opts.cwd,
        remoteName: opts.positionals[0] ?? null,
        stdinText,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(`${formatPlainText(result)}\n`);
      }
      process.exitCode = result.guardExitCode;
    } else if (opts.subcommand === 'install-hook') {
      const result = await runInstallHook({
        cwd: opts.cwd,
        force: opts.force,
        print: opts.print,
      });
      if (result.printed) {
        process.stdout.write(result.shim);
      } else {
        process.stdout.write(`Installed pre-push hook at ${result.hookPath} (guard: ${result.guardPath})\n`);
      }
      process.exitCode = EXIT_CODES.CLEAN;
    }
  } catch (err) {
    const guardErr = err instanceof GuardError
      ? err
      : new GuardError('RUNTIME_ERROR', err?.message || String(err));
    if (preJson) {
      const env = buildResultEnvelope({ mode: modeForError, findings: [], overridesApplied: [], error: guardErr });
      process.stdout.write(`${JSON.stringify(env, null, 2)}\n`);
    } else {
      process.stderr.write(`Error [${guardErr.code}]: ${guardErr.message}\n`);
    }
    process.exitCode = EXIT_CODES.ERROR;
  }
}

if (isMainModule()) {
  main();
}

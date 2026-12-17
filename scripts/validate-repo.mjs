import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const REQUIRED_SKILLS = [
  'setup-flow',
  'triage',
  'backlog-audit',
  'to-tickets',
  'handoff',
  'go-ahead',
  'implement',
  'autopilot',
];

export const DENYLISTED_PLANNER_COMMANDS = [
  '/egm:egm-',
  '/egm-brainstorm',
  '/egm-draft',
  '/egm-review',
  '/egm-lite',
  '/egm-resolve',
  '/egm-bootstrap',
  '/egm-drift-report',
  '/egm-review-loop',
  '/skill:egm-',
];

export const FORBIDDEN_PATH_REGEX =
  /(?:^|[\s(`"'])(?:\.\.[\/\\]|\.[\/\\]scripts[\/\\]|(?:references|scripts)[\/\\])/m;

export const PRESCRIPTIVE_CODING_REGEX =
  /\b(write (failing )?unit tests? first|red-green-refactor|run tdd|enforce commit style|format pull request body)\b/i;

const UNTRUSTED_DATA_SKILLS = new Set([
  'triage',
  'backlog-audit',
  'to-tickets',
  'go-ahead',
  'implement',
  'autopilot',
]);
const STATE_DRIFT_SKILLS = new Set(['triage', 'backlog-audit', 'go-ahead', 'implement', 'autopilot']);
const CIRCUIT_OPEN_SKILLS = new Set([
  'setup-flow',
  'triage',
  'backlog-audit',
  'to-tickets',
  'go-ahead',
  'implement',
  'autopilot',
]);
const PROVENANCE_FOOTER_SKILLS = new Set([
  'triage',
  'backlog-audit',
  'handoff',
  'go-ahead',
  'implement',
  'autopilot',
]);
const PROVENANCE_FOOTER_REGEX =
  /(?:provenance\s+(?:\S+\s+){0,2}footer|<!--\s*kinasr-skills:|\[kinasr-skills:)/i;
const CONFIG_RESOLUTION_SKILLS = new Set(REQUIRED_SKILLS);
const CONFIG_PATH_MARKERS = ['.agents/work-tracking.md', '.claude/work-tracking.md'];

const EXPECTED_PLUGIN_NAME = 'kinasr-skills';
const EXPECTED_DISPLAY_NAME = 'Kinasr Skills';
const EXPECTED_LICENSE = 'MIT';

/**
 * Default git index query runner. Returns stdout string, or null when `git` is absent (ENOENT).
 * Throws on any non-ENOENT execution failure.
 */
export function defaultRunGitLsFiles(rootDir) {
  const result = spawnSync('git', ['ls-files', '-s'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (result.error) {
    if (result.error.code === 'ENOENT') {
      return null;
    }
    throw result.error;
  }

  if (result.status !== 0) {
    const stderr = (result.stderr || '').trim();
    throw new Error(
      `git ls-files -s failed with exit code ${result.status}${stderr ? `: ${stderr}` : ''}`,
    );
  }

  return result.stdout;
}

function assertNoSymlinks(dirPath, { isRepoRoot = false } = {}) {
  const rootStat = fs.lstatSync(dirPath);
  if (rootStat.isSymbolicLink()) {
    throw new Error(`Symlink not allowed: ${dirPath}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`Expected directory: ${dirPath}`);
  }

  for (const entry of fs.readdirSync(dirPath)) {
    if (isRepoRoot && entry === '.git') {
      continue;
    }
    const fullPath = path.join(dirPath, entry);
    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Symlink not allowed: ${fullPath}`);
    }
    if (stat.isDirectory()) {
      assertNoSymlinks(fullPath, { isRepoRoot: false });
    }
  }
}

function checkGitIndexSymlinks(rootDir, runGitLsFiles) {
  const dotGitPath = path.join(rootDir, '.git');
  let hasDotGit = false;
  try {
    fs.lstatSync(dotGitPath);
    hasDotGit = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }

  if (typeof runGitLsFiles !== 'function' && !hasDotGit) {
    return;
  }

  const lsFilesFn = runGitLsFiles ?? defaultRunGitLsFiles;
  let stdout;
  try {
    stdout = lsFilesFn(rootDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (stdout === null || stdout === undefined) {
    return;
  }

  const symlinkEntries = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    const tabMatch = /^(\d+)\s+\S+\s+\d+\t(.+)$/.exec(line);
    if (tabMatch) {
      if (tabMatch[1] === '120000') {
        symlinkEntries.push(tabMatch[2]);
      }
      continue;
    }
    const mode = line.trim().split(/\s+/)[0];
    if (mode === '120000') {
      symlinkEntries.push(line.trim());
    }
  }

  if (symlinkEntries.length > 0) {
    throw new Error(
      `Git index contains symlink entries (mode 120000): ${symlinkEntries.join(', ')}`,
    );
  }
}

function assertNonEmptyRegularFile(filePath, label) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error(`Missing required file ${label}: ${filePath}`);
    }
    throw err;
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Expected regular file for ${label}: ${filePath}`);
  }

  const content = fs.readFileSync(filePath, 'utf8');
  if (content.trim().length === 0) {
    throw new Error(`File ${label} must not be empty: ${filePath}`);
  }
  return content;
}

function readJsonObject(filePath, label) {
  const raw = assertNonEmptyRegularFile(filePath, label);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Malformed JSON in ${label} (${filePath}): ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${label}: ${filePath}`);
  }
  return parsed;
}

function assertNonEmptyString(value, fieldLabel) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Expected non-empty string for ${fieldLabel}`);
  }
  return value;
}

function validateManifests(rootDir) {
  const rootManifest = readJsonObject(path.join(rootDir, 'plugin.json'), 'plugin.json');
  const claudeManifest = readJsonObject(
    path.join(rootDir, '.claude-plugin', 'plugin.json'),
    '.claude-plugin/plugin.json',
  );
  const marketplace = readJsonObject(
    path.join(rootDir, '.claude-plugin', 'marketplace.json'),
    '.claude-plugin/marketplace.json',
  );

  if (Object.hasOwn(rootManifest, '$schema')) {
    throw new Error('Root plugin.json must not contain "$schema"');
  }

  // Exact required values and parity across plugin.json & .claude-plugin/plugin.json
  assertNonEmptyString(rootManifest.name, 'plugin.json:name');
  assertNonEmptyString(claudeManifest.name, '.claude-plugin/plugin.json:name');
  if (rootManifest.name !== EXPECTED_PLUGIN_NAME || claudeManifest.name !== EXPECTED_PLUGIN_NAME) {
    throw new Error(
      `Manifest "name" must equal "${EXPECTED_PLUGIN_NAME}" in plugin.json and .claude-plugin/plugin.json`,
    );
  }

  assertNonEmptyString(rootManifest.displayName, 'plugin.json:displayName');
  assertNonEmptyString(claudeManifest.displayName, '.claude-plugin/plugin.json:displayName');
  if (
    rootManifest.displayName !== EXPECTED_DISPLAY_NAME ||
    claudeManifest.displayName !== EXPECTED_DISPLAY_NAME
  ) {
    throw new Error(
      `Manifest "displayName" must equal "${EXPECTED_DISPLAY_NAME}" in plugin.json and .claude-plugin/plugin.json`,
    );
  }

  assertNonEmptyString(rootManifest.license, 'plugin.json:license');
  assertNonEmptyString(claudeManifest.license, '.claude-plugin/plugin.json:license');
  if (rootManifest.license !== EXPECTED_LICENSE || claudeManifest.license !== EXPECTED_LICENSE) {
    throw new Error(
      `Manifest "license" must equal "${EXPECTED_LICENSE}" in plugin.json and .claude-plugin/plugin.json`,
    );
  }

  for (const field of ['version', 'description', 'homepage', 'repository']) {
    const rootVal = assertNonEmptyString(rootManifest[field], `plugin.json:${field}`);
    const claudeVal = assertNonEmptyString(
      claudeManifest[field],
      `.claude-plugin/plugin.json:${field}`,
    );
    if (rootVal !== claudeVal) {
      throw new Error(
        `Manifest field "${field}" mismatch between plugin.json and .claude-plugin/plugin.json`,
      );
    }
  }

  const rootAuthor = assertNonEmptyString(rootManifest.author?.name, 'plugin.json:author.name');
  const claudeAuthor = assertNonEmptyString(
    claudeManifest.author?.name,
    '.claude-plugin/plugin.json:author.name',
  );
  if (rootAuthor !== claudeAuthor) {
    throw new Error(
      'Manifest field "author.name" mismatch between plugin.json and .claude-plugin/plugin.json',
    );
  }

  // .claude-plugin/plugin.json required extras
  if (
    !Array.isArray(claudeManifest.keywords) ||
    claudeManifest.keywords.length === 0 ||
    !claudeManifest.keywords.every((k) => typeof k === 'string' && k.trim().length > 0)
  ) {
    throw new Error('.claude-plugin/plugin.json:keywords must be a non-empty array of strings');
  }
  assertNonEmptyString(claudeManifest.documentationUrl, '.claude-plugin/plugin.json:documentationUrl');
  assertNonEmptyString(claudeManifest.supportUrl, '.claude-plugin/plugin.json:supportUrl');

  // .claude-plugin/marketplace.json parity
  const marketName = assertNonEmptyString(marketplace.name, '.claude-plugin/marketplace.json:name');
  if (marketName !== EXPECTED_PLUGIN_NAME) {
    throw new Error(`.claude-plugin/marketplace.json:name must equal "${EXPECTED_PLUGIN_NAME}"`);
  }

  const ownerName = assertNonEmptyString(
    marketplace.owner?.name,
    '.claude-plugin/marketplace.json:owner.name',
  );
  if (ownerName !== rootAuthor) {
    throw new Error(
      '.claude-plugin/marketplace.json:owner.name must match plugin.json:author.name',
    );
  }

  if (!Array.isArray(marketplace.plugins) || marketplace.plugins.length === 0) {
    throw new Error('.claude-plugin/marketplace.json:plugins must be a non-empty array');
  }

  const entry = marketplace.plugins[0];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('.claude-plugin/marketplace.json:plugins[0] must be an object');
  }

  const entryName = assertNonEmptyString(
    entry.name,
    '.claude-plugin/marketplace.json:plugins[0].name',
  );
  if (entryName !== EXPECTED_PLUGIN_NAME) {
    throw new Error(
      `.claude-plugin/marketplace.json:plugins[0].name must equal "${EXPECTED_PLUGIN_NAME}"`,
    );
  }

  const entrySource = assertNonEmptyString(
    entry.source,
    '.claude-plugin/marketplace.json:plugins[0].source',
  );
  if (entrySource !== './') {
    throw new Error('.claude-plugin/marketplace.json:plugins[0].source must equal "./"');
  }

  const entryDesc = assertNonEmptyString(
    entry.description,
    '.claude-plugin/marketplace.json:plugins[0].description',
  );
  if (entryDesc !== rootManifest.description) {
    throw new Error(
      '.claude-plugin/marketplace.json:plugins[0].description must match plugin.json:description',
    );
  }
}

function stripInlineYamlComment(text) {
  const match = /\s+#/.exec(text);
  return (match ? text.slice(0, match.index) : text).trim();
}

function readQuotedScalar(lines, startIdx, firstLineRest, quoteChar, filePath, key) {
  let lineIdx = startIdx;
  let pos = 1; // skip opening quote
  let current = firstLineRest;
  let value = '';

  while (true) {
    while (pos < current.length) {
      const ch = current[pos];
      if (quoteChar === '"') {
        if (ch === '\\') {
          if (pos + 1 < current.length) {
            const next = current[pos + 1];
            if (next === 'n') value += '\n';
            else if (next === 't') value += '\t';
            else if (next === 'r') value += '\r';
            else value += next;
            pos += 2;
            continue;
          }
          // Line-continuation backslash at end of line
          pos += 1;
          break;
        }
        if (ch === '"') {
          return { value, nextIndex: lineIdx + 1 };
        }
        value += ch;
        pos += 1;
      } else {
        // Single-quoted YAML: '' escapes a literal '
        if (ch === "'") {
          if (pos + 1 < current.length && current[pos + 1] === "'") {
            value += "'";
            pos += 2;
            continue;
          }
          return { value, nextIndex: lineIdx + 1 };
        }
        value += ch;
        pos += 1;
      }
    }

    lineIdx += 1;
    if (lineIdx >= lines.length) {
      throw new Error(`Unterminated ${quoteChar}-quoted scalar for "${key}" in ${filePath}`);
    }
    value += '\n';
    current = lines[lineIdx];
    pos = 0;
  }
}

function parseFrontmatter(rawContent, filePath) {
  const normalized = rawContent.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  if (lines.length < 3 || !/^---[ \t]*$/.test(lines[0])) {
    throw new Error(`Missing opening --- frontmatter fence in ${filePath}`);
  }

  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^---[ \t]*$/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    throw new Error(`Missing closing --- frontmatter fence in ${filePath}`);
  }

  const fmLines = lines.slice(1, endIdx);
  const fields = new Map();
  let i = 0;

  while (i < fmLines.length) {
    const line = fmLines[i];
    if (/^\s*(?:#.*)?$/.test(line)) {
      i += 1;
      continue;
    }

    const keyMatch = /^([A-Za-z0-9_-]+):(.*)$/.exec(line);
    if (!keyMatch) {
      i += 1;
      continue;
    }

    const key = keyMatch[1];
    const trimmedRest = keyMatch[2].trim();

    if (/^[|>](?:[+-]\d*|\d+[+-]?)?$/.test(trimmedRest)) {
      const isFolded = trimmedRest.startsWith('>');
      const blockLines = [];
      i += 1;
      while (i < fmLines.length) {
        const nextLine = fmLines[i];
        if (nextLine.trim() === '') {
          blockLines.push('');
          i += 1;
          continue;
        }
        if (/^[ \t]+/.test(nextLine)) {
          blockLines.push(nextLine);
          i += 1;
          continue;
        }
        break;
      }
      const indents = blockLines
        .filter((l) => l.length > 0)
        .map((l) => /^[ \t]*/.exec(l)[0].length);
      const minIndent = indents.length > 0 ? Math.min(...indents) : 0;
      const stripped = blockLines.map((l) => (l.length >= minIndent ? l.slice(minIndent) : ''));
      const value = isFolded
        ? stripped
            .map((l) => l.trim())
            .filter((l) => l.length > 0)
            .join(' ')
        : stripped.join('\n').trim();
      fields.set(key, value);
      continue;
    }

    if (trimmedRest.startsWith('"') || trimmedRest.startsWith("'")) {
      const quote = trimmedRest[0];
      const extracted = readQuotedScalar(fmLines, i, trimmedRest, quote, filePath, key);
      fields.set(key, extracted.value);
      i = extracted.nextIndex;
      continue;
    }

    const parts = [];
    if (trimmedRest.length > 0) {
      parts.push(stripInlineYamlComment(trimmedRest));
    }
    i += 1;
    while (i < fmLines.length) {
      const nextLine = fmLines[i];
      if (/^[ \t]+\S/.test(nextLine)) {
        if (parts.length === 0 && /^[ \t]+(?:-\s|[A-Za-z0-9_-]+:)/.test(nextLine)) {
          break;
        }
        parts.push(stripInlineYamlComment(nextLine.trim()));
        i += 1;
        continue;
      }
      if (nextLine.trim() === '') {
        let lookahead = i + 1;
        while (lookahead < fmLines.length && fmLines[lookahead].trim() === '') {
          lookahead += 1;
        }
        if (lookahead < fmLines.length && /^[ \t]+\S/.test(fmLines[lookahead])) {
          i += 1;
          continue;
        }
      }
      break;
    }
    fields.set(key, parts.join(' ').trim());
  }

  return fields;
}

function collectMarkdownFiles(dirPath) {
  const results = [];
  for (const entry of fs.readdirSync(dirPath)) {
    const fullPath = path.join(dirPath, entry);
    const stat = fs.lstatSync(fullPath);
    if (stat.isDirectory()) {
      results.push(...collectMarkdownFiles(fullPath));
    } else if (stat.isFile() && entry.toLowerCase().endsWith('.md')) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

const GIT_OPT_ARG_PATTERN = '(?:"[^"]*"|\'[^\']*\'|\\S+)';
const GIT_GLOBAL_OPTS_PATTERN =
  `(?:\\s+(?:-C(?:${GIT_OPT_ARG_PATTERN}|\\s+${GIT_OPT_ARG_PATTERN})|-c(?:${GIT_OPT_ARG_PATTERN}|\\s+${GIT_OPT_ARG_PATTERN})|--git-dir(?:=${GIT_OPT_ARG_PATTERN}|\\s+${GIT_OPT_ARG_PATTERN})|--work-tree(?:=${GIT_OPT_ARG_PATTERN}|\\s+${GIT_OPT_ARG_PATTERN})|--namespace(?:=${GIT_OPT_ARG_PATTERN}|\\s+${GIT_OPT_ARG_PATTERN})|--super-prefix(?:=${GIT_OPT_ARG_PATTERN}|\\s+${GIT_OPT_ARG_PATTERN})|--config-env(?:=${GIT_OPT_ARG_PATTERN}|\\s+${GIT_OPT_ARG_PATTERN})|--no-pager|-P|-p|--paginate|--bare|--no-replace-objects|--no-lazy-fetch|--no-optional-locks|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs))*`;

const GIT_DIFF_GLOBAL_REGEX = new RegExp(
  `\\bgit${GIT_GLOBAL_OPTS_PATTERN}\\s+diff(?=\\s|$)`,
  'g',
);

const GIT_SEPARATE_VALUE_GLOBAL_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

const GIT_SINGLE_GLOBAL_FLAGS = new Set([
  '--no-pager',
  '-P',
  '-p',
  '--paginate',
  '--bare',
  '--no-replace-objects',
  '--no-lazy-fetch',
  '--no-optional-locks',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
]);

const DIFF_VALUE_FLAGS = new Set([
  '-S',
  '-G',
  '-U',
  '-C',
  '-M',
  '-l',
  '-O',
  '--diff-filter',
  '--output',
  '--line-prefix',
  '--src-prefix',
  '--dst-prefix',
]);

const INLINE_SPAN_PRESERVE_REGEX =
  /^(?:--?[A-Za-z0-9][A-Za-z0-9-]*(?:=[^\s`]+)?|<[^>]+>|\S+\.\.\S+)(?:\s+(?:--?[A-Za-z0-9][A-Za-z0-9-]*(?:=[^\s`]+)?|<[^>]+>|\S+\.\.\S+))*$/;

const SHELL_FENCE_LANGS = new Set([
  '',
  'sh',
  'bash',
  'zsh',
  'shell',
  'console',
  'powershell',
  'pwsh',
  'cmd',
]);

const PROSE_FENCE_LANGS = new Set(['markdown', 'md', 'text', 'txt', 'plain']);

const GIT_DIFF_PROSE_CONNECTORS = new Set([
  'and',
  'or',
  'not',
  'never',
  'without',
  'instead',
  'vs',
  'versus',
  'over',
  'with',
  'plus',
  'it',
  'which',
  'that',
  'then',
  'because',
  'overrides',
  'drops',
  'do',
  'add',
  'pass',
  'combine',
]);

function extractShellCommands(text, { stripShellComments = true } = {}) {
  const normalized = text.replace(/\r\n/g, '\n');
  const commands = [];
  let currentTokens = [];
  let currentTok = null;
  let quote = null;
  let escaped = false;

  const pushToken = () => {
    if (currentTok !== null) {
      currentTokens.push(currentTok);
      currentTok = null;
    }
  };

  const pushCommand = () => {
    pushToken();
    if (currentTokens.length > 0) {
      commands.push(currentTokens);
      currentTokens = [];
    }
  };

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (escaped) {
      currentTok ??= { value: '', quoted: false };
      currentTok.value += ch;
      escaped = false;
      continue;
    }
    if (quote) {
      if (quote === '"' && ch === '\\') {
        if (normalized[i + 1] === '\n') {
          i += 1;
          continue;
        }
        escaped = true;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      currentTok ??= { value: '', quoted: true };
      currentTok.value += ch;
      continue;
    }

    if (ch === '\\') {
      if (normalized[i + 1] === '\n') {
        pushToken();
        i += 1;
        continue;
      }
      currentTok ??= { value: '', quoted: false };
      escaped = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      currentTok ??= { value: '', quoted: false };
      currentTok.quoted = true;
      continue;
    }
    if (stripShellComments && ch === '#' && currentTok === null) {
      while (i + 1 < normalized.length && normalized[i + 1] !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')' || ch === '`') {
      pushCommand();
      continue;
    }
    if (ch === '|') {
      if (normalized[i + 1] === '|') {
        i += 1;
      }
      pushCommand();
      continue;
    }
    if (ch === '&' && normalized[i + 1] === '&') {
      i += 1;
      pushCommand();
      continue;
    }
    if ((ch === '<' || ch === '>' || ch === '$') && normalized[i + 1] === '(') {
      i += 1;
      pushCommand();
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    currentTok ??= { value: '', quoted: false };
    currentTok.value += ch;
  }

  pushCommand();
  return commands;
}

function isAttachedGlobalGitFlag(val) {
  return (
    /^-C.+$/.test(val) ||
    /^-c.+$/.test(val) ||
    /^--(?:git-dir|work-tree|namespace|super-prefix|config-env)=/.test(val)
  );
}

function findPairedDiffInCommand(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (
      !tok.quoted &&
      (tok.value === '$' || tok.value === '>' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value))
    ) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= tokens.length || tokens[idx].value !== 'git') {
    return null;
  }
  idx += 1;
  while (idx < tokens.length) {
    const val = tokens[idx].value;
    if (GIT_SEPARATE_VALUE_GLOBAL_FLAGS.has(val)) {
      idx += 2;
      continue;
    }
    if (GIT_SINGLE_GLOBAL_FLAGS.has(val) || isAttachedGlobalGitFlag(val)) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= tokens.length || tokens[idx].value !== 'diff') {
    return null;
  }

  let seenNameStatus = false;
  let seenRaw = false;
  for (let j = idx + 1; j < tokens.length; j += 1) {
    const val = tokens[j].value;
    if (val === '--') {
      break;
    }
    if (val === '--name-status' || val.startsWith('--name-status=')) {
      seenNameStatus = true;
    } else if (val === '--raw') {
      seenRaw = true;
    }
    if (DIFF_VALUE_FLAGS.has(val)) {
      j += 1;
    }
  }
  return seenNameStatus && seenRaw ? tokens.map((t) => t.value).join(' ') : null;
}

export function hasPairedNameStatusAndRaw(commandText, { stripShellComments = true } = {}) {
  const commands = extractShellCommands(commandText, { stripShellComments });
  for (const tokens of commands) {
    const matched = findPairedDiffInCommand(tokens);
    if (matched) {
      return matched;
    }
  }
  return null;
}

function tokenizeProseDiffTail(tail) {
  const tokens = [];
  let tok = null;
  let quote = null;
  let escaped = false;

  const flush = () => {
    if (tok !== null) {
      tokens.push(tok);
      tok = null;
    }
  };

  for (let i = 0; i < tail.length; i += 1) {
    const ch = tail[i];
    if (escaped) {
      tok ??= { value: '', quoted: false, fromSpan: false };
      tok.value += ch;
      escaped = false;
      continue;
    }
    if (quote) {
      if (quote === '"' && ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      tok ??= { value: '', quoted: true, fromSpan: false };
      tok.value += ch;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      tok ??= { value: '', quoted: false, fromSpan: false };
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tok ??= { value: '', quoted: false, fromSpan: false };
      tok.quoted = true;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')' || ch === ',' || ch === '\n') {
      break;
    }
    if (ch === '.' && (i + 1 >= tail.length || /\s/.test(tail[i + 1]))) {
      break;
    }
    if (ch === ':' && (i + 1 >= tail.length || /\s/.test(tail[i + 1]))) {
      break;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === '\u0001') {
      tok ??= { value: '', quoted: false, fromSpan: true };
      tok.fromSpan = true;
      continue;
    }
    tok ??= { value: '', quoted: false, fromSpan: false };
    tok.value += ch;
    if (tok.value === '__CODE_SPAN__') {
      tok = null;
      break;
    }
  }
  flush();
  return tokens;
}

function checkNonShellMarkdown(filePath, text) {
  const unquotedBlockquote = text.replace(/^[ \t]*>[ \t]?/gm, '');
  let prose = '';
  let i = 0;
  while (i < unquotedBlockquote.length) {
    if (unquotedBlockquote[i] === '`') {
      let tickCount = 1;
      while (i + tickCount < unquotedBlockquote.length && unquotedBlockquote[i + tickCount] === '`') {
        tickCount += 1;
      }
      const closeRe = new RegExp(`(^|[^\`])\`{${tickCount}}(?!\`)`);
      const rest = unquotedBlockquote.slice(i + tickCount);
      const match = closeRe.exec(rest);
      if (match) {
        const closeOffset = match.index + match[1].length;
        const span = rest.slice(0, closeOffset);
        const badSeg = hasPairedNameStatusAndRaw(span, { stripShellComments: true });
        if (badSeg) {
          throw new Error(
            `git diff command must not combine --name-status and --raw ("${badSeg}") in ${filePath}`,
          );
        }
        const trimmedSpan = span.trim();
        if (INLINE_SPAN_PRESERVE_REGEX.test(trimmedSpan)) {
          const marked = trimmedSpan
            .split(/\s+/)
            .map((t) => `\u0001${t}`)
            .join(' ');
          prose += ` ${marked} `;
        } else {
          prose += ' __CODE_SPAN__ ';
        }
        i += tickCount + closeOffset + tickCount;
        continue;
      }
      prose += unquotedBlockquote.slice(i, i + tickCount);
      i += tickCount;
      continue;
    }
    prose += unquotedBlockquote[i];
    i += 1;
  }

  // Check unbackticked lines for bare `git diff` commands combining `--name-status` and `--raw`.
  const proseLines = prose.replace(/\\\n/g, ' ').split('\n');
  for (const line of proseLines) {
    GIT_DIFF_GLOBAL_REGEX.lastIndex = 0;
    let m;
    while ((m = GIT_DIFF_GLOBAL_REGEX.exec(line)) !== null) {
      const after = line.slice(m.index + m[0].length);
      const tokens = tokenizeProseDiffTail(after);
      if (tokens.length === 0) {
        continue;
      }
      let seenNameStatus = false;
      let seenRaw = false;
      let seenSpanFlag = false;
      let plainWordCount = 0;
      for (let j = 0; j < tokens.length; j += 1) {
        const { value: rawVal, quoted, fromSpan } = tokens[j];
        const tok = quoted ? rawVal : rawVal.replace(/^[('"]+|[.'")]+$/g, '');
        if (!tok) {
          continue;
        }
        if (tok === '--') {
          break;
        }
        if (tok === '--name-status' || tok.startsWith('--name-status=')) {
          seenNameStatus = true;
          if (fromSpan) {
            seenSpanFlag = true;
          }
        } else if (tok === '--raw') {
          seenRaw = true;
          if (fromSpan) {
            seenSpanFlag = true;
          }
        } else if (DIFF_VALUE_FLAGS.has(tok)) {
          j += 1;
        } else if (
          !quoted &&
          !fromSpan &&
          !tok.startsWith('-') &&
          !tok.includes('..') &&
          !tok.includes(':') &&
          !tok.includes('/') &&
          !/\d/.test(tok) &&
          !/^<[^>]+>$/.test(tok) &&
          tok !== 'HEAD'
        ) {
          if (seenSpanFlag || GIT_DIFF_PROSE_CONNECTORS.has(tok.toLowerCase())) {
            break;
          }
          plainWordCount += 1;
          if (plainWordCount > 2) {
            break;
          }
        }
        if (seenNameStatus && seenRaw) {
          throw new Error(
            `git diff command must not combine --name-status and --raw ("${m[0]} ${tokens.map((t) => t.value).join(' ')}") in ${filePath}`,
          );
        }
      }
    }
  }
}

export function assertNoGitDiffNameStatusWithRaw(filePath, content) {
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const outsideFenceLines = [];
  let fenceChar = null;
  let fenceLen = 0;
  let fenceLang = '';
  let fenceLines = [];

  const checkFenceBlock = () => {
    const blockText = fenceLines.join('\n');
    if (PROSE_FENCE_LANGS.has(fenceLang)) {
      checkNonShellMarkdown(filePath, blockText);
      return;
    }
    if (!SHELL_FENCE_LANGS.has(fenceLang)) {
      return;
    }
    const badSeg = hasPairedNameStatusAndRaw(blockText, { stripShellComments: true });
    if (badSeg) {
      throw new Error(
        `git diff command must not combine --name-status and --raw ("${badSeg}") in ${filePath}`,
      );
    }
  };

  for (const line of lines) {
    if (!fenceChar) {
      const openMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch && (openMatch[1][0] !== '`' || !openMatch[2].includes('`'))) {
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        fenceLang = openMatch[2].trim().toLowerCase().split(/\s+/)[0] || '';
        fenceLines = [];
        continue;
      }
      outsideFenceLines.push(line);
    } else {
      const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        checkFenceBlock();
        fenceChar = null;
        fenceLen = 0;
        fenceLang = '';
        fenceLines = [];
        outsideFenceLines.push('');
        continue;
      }
      fenceLines.push(line);
    }
  }
  if (fenceChar && fenceLines.length > 0) {
    checkFenceBlock();
  }

  checkNonShellMarkdown(filePath, outsideFenceLines.join('\n'));
}

function validateMarkdownBoundaries(filePath, content) {
  for (const cmd of DENYLISTED_PLANNER_COMMANDS) {
    if (content.includes(cmd)) {
      throw new Error(`Denylisted planner command "${cmd}" found in ${filePath}`);
    }
  }

  const forbiddenPathMatch = FORBIDDEN_PATH_REGEX.exec(content);
  if (forbiddenPathMatch) {
    throw new Error(
      `Forbidden relative path "${forbiddenPathMatch[0].trim()}" found in ${filePath}`,
    );
  }

  const prescriptiveMatch = PRESCRIPTIVE_CODING_REGEX.exec(content);
  if (prescriptiveMatch) {
    throw new Error(
      `Prescriptive coding/TDD directive "${prescriptiveMatch[0]}" found in ${filePath}`,
    );
  }

  assertNoGitDiffNameStatusWithRaw(filePath, content);
}

function validateSetupFlowContracts(combinedText, skillMdContent) {
  if (
    !combinedText.includes('needs-info, ready:direct, ready:lite, ready:design') ||
    !/protocol constant/i.test(combinedText)
  ) {
    throw new Error('Skill "setup-flow" must lock canonical Workflow States as protocol constants');
  }

  if (
    !combinedText.includes('Excluded Active/Terminal States') ||
    !/non-native/i.test(combinedText) ||
    !/effective\s+`?Decision Label`?/i.test(combinedText) ||
    !combinedText.includes('needs-decision')
  ) {
    throw new Error(
      'Skill "setup-flow" must document Excluded Active/Terminal States and Decision Label initialization',
    );
  }

  if (!/level\s+`?<= 2`?/i.test(combinedText)) {
    throw new Error('Skill "setup-flow" must stop ## Work Tracking edits at level <= 2 headings');
  }

  if (!combinedText.includes('ID Pattern') || !/RegExp/i.test(combinedText)) {
    throw new Error('Skill "setup-flow" must document custom ID Pattern regex validation');
  }

  const applyLines = skillMdContent.replace(/\r\n/g, '\n').split('\n');
  let inApply = false;
  let fenceChar = null;
  let fenceLen = 0;
  const applySteps = [];
  for (const line of applyLines) {
    if (!inApply) {
      if (/^### Apply(?:\s|$)/.test(line)) {
        inApply = true;
      }
      continue;
    }
    if (!fenceChar) {
      const openMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch && (openMatch[1][0] !== '`' || !openMatch[2].includes('`'))) {
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        if (applySteps.length > 0) {
          applySteps[applySteps.length - 1] += `\n${line}`;
        }
        continue;
      }
      if (/^#{1,3}\s/.test(line)) {
        break;
      }
      if (/^\d+\.\s+/.test(line)) {
        applySteps.push(line);
      } else if (applySteps.length > 0) {
        applySteps[applySteps.length - 1] += `\n${line}`;
      }
    } else {
      if (applySteps.length > 0) {
        applySteps[applySteps.length - 1] += `\n${line}`;
      }
      const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  const cleanupIdx = applySteps.findIndex((step) => /mode-switch|stale counterpart/i.test(step));
  const importIdx = applySteps.findIndex((step) =>
    /\binsert(?:ing|ion)?\b[^\n]*@AGENTS\.md/i.test(step),
  );
  if (cleanupIdx === -1 || importIdx === -1 || cleanupIdx >= importIdx) {
    throw new Error(
      'Skill "setup-flow" must sequence mode-switch cleanup before @AGENTS.md insertion',
    );
  }
}

function extractMarkdownSection(content, headingRegex) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let startIdx = -1;
  let headingLevel = 0;
  let fenceChar = null;
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!fenceChar) {
      const openMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch && (openMatch[1][0] !== '`' || !openMatch[2].includes('`'))) {
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        continue;
      }
    } else {
      const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const match = /^(#{1,6})\s+/.exec(line);
    if (startIdx === -1) {
      if (match && headingRegex.test(line)) {
        startIdx = i;
        headingLevel = match[1].length;
      }
      continue;
    }
    if (match && match[1].length <= headingLevel) {
      return lines.slice(startIdx, i).join('\n');
    }
  }
  return startIdx === -1 ? '' : lines.slice(startIdx).join('\n');
}

function validateTriageContracts(skillMdContent, batchWaveContent) {
  const normalizedSkill = skillMdContent.replace(/\r\n/g, '\n');
  const normalizedBatch = batchWaveContent.replace(/\r\n/g, '\n');

  const autoInvokeLine = /^[ \t]*[-*][ \t]+Never auto-invoke other skills\b[^\n]*/im.exec(
    normalizedSkill,
  );
  if (!autoInvokeLine || !/\bgo-ahead\b/.test(autoInvokeLine[0])) {
    throw new Error(
      'Skill "triage" must include "go-ahead" in the "Never auto-invoke other skills" boundary bullet in SKILL.md',
    );
  }

  const batchHeader = normalizedBatch.split(/\n---\n/)[0];
  if (
    !/bare\s+`?triage`?\s*\(no arguments\)\s*(?:defaults\s+to|->)\s*`?untriaged`?[^\n]*Batch Mode/i.test(
      normalizedSkill,
    ) ||
    !/no arguments\s*\(\s*bare\s+`?triage`?\s*->\s*`?untriaged`?\s*\)/i.test(batchHeader)
  ) {
    throw new Error(
      'Skill "triage" must document bare "triage" (no arguments) -> "untriaged" Batch Mode default in SKILL.md and batch-wave.md header',
    );
  }

  const hasMaintainerAllowlist = (text) => {
    const lines = text.split('\n');
    const allowlistOk = lines.some(
      (line) =>
        /needs-info/i.test(line) &&
        /maintainer/i.test(line) &&
        /\bOWNER\b/.test(line) &&
        /\bMEMBER\b/.test(line) &&
        /\bCOLLABORATOR\b/.test(line) &&
        /access_level\s*>=\s*40/.test(line),
    );
    const nonMaintainerTagOk = lines.some(
      (line) => /needs-info/i.test(line) && /\(non-maintainer\)/.test(line),
    );
    return allowlistOk && nonMaintainerTagOk;
  };
  if (!hasMaintainerAllowlist(normalizedSkill) || !hasMaintainerAllowlist(normalizedBatch)) {
    throw new Error(
      'Skill "triage" must enforce needs-info maintainer allowlists (OWNER, MEMBER, COLLABORATOR, >= 40, (non-maintainer)) in SKILL.md and batch-wave.md',
    );
  }

  const rankingRegex = /\bbug\b[\s\S]{0,300}?Priority Labels[\s\S]{0,300}?created_at/g;
  const subagentLessSection = extractMarkdownSection(
    normalizedBatch,
    /^##\s+1\.\s+Subagent Availability Probe\b/i,
  );
  const batchCapSection = extractMarkdownSection(
    normalizedBatch,
    /^##\s+2\.\s+Batch Cap\b/i,
  );
  const section1Matches = subagentLessSection.match(rankingRegex) || [];
  const section2Matches = batchCapSection.match(rankingRegex) || [];
  if (section1Matches.length < 1 || section2Matches.length < 2) {
    throw new Error(
      'Skill "triage" must rank batch candidates by bug, Priority Labels, and created_at across §1 and §2 (untriaged + explicit IDs) in references/batch-wave.md',
    );
  }

  const hasCleanTreeCheck = normalizedBatch
    .split('\n')
    .some(
      (line) =>
        /git status --porcelain/.test(line) &&
        /pre-wave/i.test(line) &&
        /post-wave/i.test(line),
    );
  if (!hasCleanTreeCheck) {
    throw new Error(
      'Skill "triage" must require pre-wave and post-wave "git status --porcelain" clean-tree checks in references/batch-wave.md',
    );
  }

  const postWaveSection = extractMarkdownSection(
    normalizedBatch,
    /^##\s+5\.\s+Cross-Wave Propagation/i,
  );
  if (
    !postWaveSection ||
    !/Post-Wave/i.test(postWaveSection) ||
    !postWaveSection.includes('wave(blocker)') ||
    !postWaveSection.includes('CYCLE_BLOCKED') ||
    !postWaveSection.includes('UPSTREAM_UNRESOLVED') ||
    !postWaveSection.includes('NEEDS_RECHECK')
  ) {
    throw new Error(
      'Skill "triage" must document post-wave reconciliation (wave(blocker), CYCLE_BLOCKED, UPSTREAM_UNRESOLVED, NEEDS_RECHECK) in references/batch-wave.md',
    );
  }

  const hasBlockedByDedupe = (text) =>
    text
      .split('\n')
      .some(
        (line) =>
          /deduplicat/i.test(line) &&
          /Blocked by/i.test(line) &&
          line.includes('## Links') &&
          /fenced code blocks/i.test(line),
      );
  if (!hasBlockedByDedupe(normalizedSkill) || !hasBlockedByDedupe(normalizedBatch)) {
    throw new Error(
      'Skill "triage" must document Blocked by deduplication and ## Links handling outside fenced code blocks in SKILL.md and batch-wave.md',
    );
  }

  const hasReceiptErrorToken = (text) => {
    for (const line of text.split('\n')) {
      const m = /Execution Receipt[^\n]*outcome tokens([^\n]*)/i.exec(line);
      if (m && /\bAPPLIED\b/.test(m[1]) && /\bERROR\b/.test(m[1])) {
        return true;
      }
    }
    return false;
  };
  if (!hasReceiptErrorToken(normalizedSkill) || !hasReceiptErrorToken(normalizedBatch)) {
    throw new Error(
      'Skill "triage" must include ERROR in Execution Receipt outcome tokens in SKILL.md and batch-wave.md',
    );
  }
}

function validateToTicketsContracts(skillMdContent, sliceRulesContent) {
  const normalizedSkill = skillMdContent.replace(/\r\n/g, '\n');
  const normalizedSliceRules = sliceRulesContent.replace(/\r\n/g, '\n');

  const anchorSection = extractMarkdownSection(
    normalizedSliceRules,
    /^##\s+1\.\s+GitHub Heading Anchor Normalization\b/i,
  );
  const anchorStripLineOk = anchorSection
    .split('\n')
    .some(
      (line) =>
        /strip/i.test(line) &&
        /non-alphanumeric/i.test(line) &&
        /(?:underscores?\s*\(\s*`?_`?\s*\)|\(\s*`_`\s*\))/i.test(line) &&
        line.includes('_'),
    );
  if (!anchorStripLineOk) {
    throw new Error(
      'Skill "to-tickets" must preserve underscores (_) in the heading anchor normalization step in references/slice-rules.md',
    );
  }

  const scanSection = extractMarkdownSection(
    normalizedSkill,
    /^##\s+4\.\s+Bounded Backlog Scan/i,
  );
  const overlapSearchOk =
    scanSection.includes('PARTIAL_OVERLAP_SCAN') &&
    /(?:capped at `?15`? searches|`?15`?-search cap)/i.test(scanSection) &&
    /403[^\n]*429[^\n]*5xx[^\n]*timeout/i.test(scanSection) &&
    /fall back to Pass[- ]1/i.test(scanSection);
  if (!overlapSearchOk) {
    throw new Error(
      'Skill "to-tickets" must document PARTIAL_OVERLAP_SCAN, 15-search cap, and 403/429/5xx/timeout Pass-1 fallback in SKILL.md',
    );
  }

  const skillResumeOk = /--resume[^\n]*(?:re-verify|live)[^\n]*created_ids[^\n]*origin_ticket/i.test(
    normalizedSkill,
  );
  const resumeSection = extractMarkdownSection(
    normalizedSliceRules,
    /^###\s+`?--resume\b/i,
  );
  const rulesResumeOk = /Live Re-Verification[\s\S]{0,200}created_ids[^\n]*origin_ticket/i.test(
    resumeSection,
  );
  if (!skillResumeOk || !rulesResumeOk) {
    throw new Error(
      'Skill "to-tickets" must require --resume live verification of created_ids and origin_ticket in SKILL.md and references/slice-rules.md',
    );
  }

  const hasToTicketsReceiptTokens = (text) => {
    for (const line of text.split('\n')) {
      const m = /Execution Receipt[^\n]*uppercase(?:\s+outcome)?\s+tokens([^\n]*)/i.exec(line);
      if (
        m &&
        /\bAPPLIED\b/.test(m[1]) &&
        m[1].includes('SKIPPED (UPSTREAM_UNRESOLVED)') &&
        /\bERROR\b/.test(m[1])
      ) {
        return true;
      }
    }
    return false;
  };
  if (
    !hasToTicketsReceiptTokens(normalizedSkill) ||
    !hasToTicketsReceiptTokens(normalizedSliceRules)
  ) {
    throw new Error(
      'Skill "to-tickets" must include ERROR and SKIPPED (UPSTREAM_UNRESOLVED) in Execution Receipt outcome tokens in SKILL.md and references/slice-rules.md',
    );
  }

  const receiptSchemaSection = extractMarkdownSection(
    normalizedSliceRules,
    /^###\s+Execution Receipt Table & Fenced JSON Schema\b/i,
  );
  const jsonFenceMatch = /```json[ \t]*\n([\s\S]*?)\n```/.exec(receiptSchemaSection);
  if (!jsonFenceMatch) {
    throw new Error(
      'Skill "to-tickets" is missing fenced JSON Execution Receipt schema block in references/slice-rules.md',
    );
  }

  let parsedReceipt;
  try {
    parsedReceipt = JSON.parse(jsonFenceMatch[1]);
  } catch (err) {
    throw new Error(
      `Skill "to-tickets" has invalid JSON in Execution Receipt schema block in references/slice-rules.md: ${err.message}`,
    );
  }

  if (!parsedReceipt || typeof parsedReceipt !== 'object' || Array.isArray(parsedReceipt)) {
    throw new Error(
      'Skill "to-tickets" Execution Receipt schema block must be a JSON object in references/slice-rules.md',
    );
  }

  if (
    !Object.hasOwn(parsedReceipt, 'pending_epic') ||
    (parsedReceipt.pending_epic !== null &&
      (typeof parsedReceipt.pending_epic !== 'object' ||
        Array.isArray(parsedReceipt.pending_epic)))
  ) {
    throw new Error(
      'Skill "to-tickets" Execution Receipt schema must define pending_epic (null or object) in references/slice-rules.md',
    );
  }

  if (
    !Array.isArray(parsedReceipt.pending_slices) ||
    parsedReceipt.pending_slices.some(
      (slice) =>
        !slice ||
        typeof slice !== 'object' ||
        Array.isArray(slice) ||
        !Object.hasOwn(slice, 'spec_ref'),
    )
  ) {
    throw new Error(
      'Skill "to-tickets" Execution Receipt schema pending_slices entries must each include spec_ref in references/slice-rules.md',
    );
  }

  const allowedEdgeTypes = new Set(['blocked_by', 'parent']);
  if (
    !Array.isArray(parsedReceipt.pending_edges) ||
    parsedReceipt.pending_edges.some(
      (edge) =>
        !edge ||
        typeof edge !== 'object' ||
        Array.isArray(edge) ||
        !allowedEdgeTypes.has(edge.edge_type),
    )
  ) {
    throw new Error(
      'Skill "to-tickets" Execution Receipt schema pending_edges entries must each have edge_type in ["blocked_by", "parent"] in references/slice-rules.md',
    );
  }

  if (
    !parsedReceipt.created_ids ||
    typeof parsedReceipt.created_ids !== 'object' ||
    Array.isArray(parsedReceipt.created_ids)
  ) {
    throw new Error(
      'Skill "to-tickets" Execution Receipt schema must define created_ids as an object in references/slice-rules.md',
    );
  }

  const createdKeys = new Set(Object.keys(parsedReceipt.created_ids));
  const pendingSliceKeys = new Set(
    parsedReceipt.pending_slices
      .map((slice) => slice.key)
      .filter((key) => typeof key === 'string' && key.length > 0),
  );
  const knownKeys = new Set([...createdKeys, ...pendingSliceKeys]);
  if (
    parsedReceipt.pending_epic &&
    typeof parsedReceipt.pending_epic.key === 'string' &&
    parsedReceipt.pending_epic.key.length > 0
  ) {
    knownKeys.add(parsedReceipt.pending_epic.key);
  }
  const syntacticIdRe = /^(?:#?\d+|[A-Z][A-Z0-9]+-\d+)$/;
  const isKnownKeyOrId = (val) => knownKeys.has(val) || syntacticIdRe.test(val);

  for (const edge of parsedReceipt.pending_edges) {
    if (pendingSliceKeys.has(edge.child_key)) {
      throw new Error(
        `Skill "to-tickets" Execution Receipt schema pending_edges[].child_key ("${edge.child_key}") must not duplicate pending_slices[].key in references/slice-rules.md`,
      );
    }
    if (!createdKeys.has(edge.child_key)) {
      throw new Error(
        `Skill "to-tickets" Execution Receipt schema pending_edges[].child_key ("${edge.child_key}") must reference a key in created_ids in references/slice-rules.md`,
      );
    }
    if (edge.edge_type === 'blocked_by') {
      if (
        typeof edge.blocker_key !== 'string' ||
        edge.blocker_key.trim().length === 0 ||
        Object.hasOwn(edge, 'parent_key')
      ) {
        throw new Error(
          'Skill "to-tickets" Execution Receipt schema "blocked_by" pending_edges entry must define blocker_key and omit parent_key in references/slice-rules.md',
        );
      }
      if (!isKnownKeyOrId(edge.blocker_key)) {
        throw new Error(
          `Skill "to-tickets" Execution Receipt schema pending_edges[].blocker_key ("${edge.blocker_key}") must reference a known key or valid ticket ID in references/slice-rules.md`,
        );
      }
    } else if (edge.edge_type === 'parent') {
      if (
        typeof edge.parent_key !== 'string' ||
        edge.parent_key.trim().length === 0 ||
        Object.hasOwn(edge, 'blocker_key')
      ) {
        throw new Error(
          'Skill "to-tickets" Execution Receipt schema "parent" pending_edges entry must define parent_key and omit blocker_key in references/slice-rules.md',
        );
      }
      if (!isKnownKeyOrId(edge.parent_key)) {
        throw new Error(
          `Skill "to-tickets" Execution Receipt schema pending_edges[].parent_key ("${edge.parent_key}") must reference a known key or valid ticket ID in references/slice-rules.md`,
        );
      }
    }
  }
}

/**
 * Validates a single self-contained skill directory.
 * @param {string} skillDir
 */
export function validateSkillDir(skillDir) {
  const absSkillDir = path.resolve(skillDir);
  assertNoSymlinks(absSkillDir, { isRepoRoot: false });

  const dirName = path.basename(absSkillDir);
  const skillMdPath = path.join(absSkillDir, 'SKILL.md');
  const skillMdContent = assertNonEmptyRegularFile(skillMdPath, `${dirName}/SKILL.md`);

  const frontmatter = parseFrontmatter(skillMdContent, skillMdPath);

  const fmName = frontmatter.get('name');
  if (fmName !== dirName) {
    throw new Error(
      `Frontmatter "name" (${fmName ?? '<missing>'}) must match directory name "${dirName}" in ${skillMdPath}`,
    );
  }

  const fmDesc = frontmatter.get('description');
  if (typeof fmDesc !== 'string' || fmDesc.trim().length === 0) {
    throw new Error(`Frontmatter "description" must be non-empty in ${skillMdPath}`);
  }

  const fmLicense = frontmatter.get('license');
  if (fmLicense !== EXPECTED_LICENSE) {
    throw new Error(
      `Frontmatter "license" (${fmLicense ?? '<missing>'}) must equal "${EXPECTED_LICENSE}" in ${skillMdPath}`,
    );
  }

  const fmDisableModel = frontmatter.get('disable-model-invocation');
  if (fmDisableModel !== 'true') {
    throw new Error(
      `Frontmatter "disable-model-invocation" (${fmDisableModel ?? '<missing>'}) must equal "true" in ${skillMdPath}`,
    );
  }

  // Verify ./references/<file>.md links and boundaries across every .md file inside the skill directory.
  const refRegex = /\.\/references\/([A-Za-z0-9._/-]+\.md)/g;
  const referencesRoot = path.resolve(absSkillDir, 'references') + path.sep;
  const markdownFiles = collectMarkdownFiles(absSkillDir);
  const combinedParts = [];
  for (const mdFile of markdownFiles) {
    const relLabel = (path.relative(absSkillDir, mdFile) || path.basename(mdFile))
      .split(path.sep)
      .join('/');
    const content = assertNonEmptyRegularFile(mdFile, `${dirName}/${relLabel}`);
    for (const match of content.matchAll(refRegex)) {
      const relTarget = match[1];
      const targetPath = path.resolve(absSkillDir, 'references', relTarget);
      if (!targetPath.startsWith(referencesRoot)) {
        throw new Error(`Invalid ./references/ path "${match[0]}" in ${mdFile}`);
      }
      assertNonEmptyRegularFile(targetPath, `${dirName}/references/${relTarget}`);
    }
    validateMarkdownBoundaries(mdFile, content);
    combinedParts.push(content);
  }
  const combinedText = combinedParts.join('\n');

  // Cross-skill contract parity checks for matching skill names.
  if (UNTRUSTED_DATA_SKILLS.has(dirName) && !combinedText.includes('<untrusted_ticket_data>')) {
    throw new Error(
      `Skill "${dirName}" is missing required "<untrusted_ticket_data>" contract marker`,
    );
  }

  if (STATE_DRIFT_SKILLS.has(dirName) && !combinedText.includes('STATE_DRIFT')) {
    throw new Error(`Skill "${dirName}" is missing required "STATE_DRIFT" contract marker`);
  }

  if (CIRCUIT_OPEN_SKILLS.has(dirName) && !combinedText.includes('CIRCUIT_OPEN')) {
    throw new Error(`Skill "${dirName}" is missing required "CIRCUIT_OPEN" contract marker`);
  }

  if (PROVENANCE_FOOTER_SKILLS.has(dirName) && !PROVENANCE_FOOTER_REGEX.test(combinedText)) {
    throw new Error(
      `Skill "${dirName}" is missing required remote provenance footer contract rule`,
    );
  }

  if (CONFIG_RESOLUTION_SKILLS.has(dirName)) {
    for (const marker of CONFIG_PATH_MARKERS) {
      if (!combinedText.includes(marker)) {
        throw new Error(
          `Skill "${dirName}" is missing required config path "${marker}" contract marker`,
        );
      }
    }
    if (!combinedText.includes('CONFIG_CONFLICT')) {
      throw new Error(
        `Skill "${dirName}" is missing required "CONFIG_CONFLICT" contract marker`,
      );
    }
  }

  if (dirName === 'setup-flow') {
    validateSetupFlowContracts(combinedText, skillMdContent);
  }

  if (dirName === 'triage') {
    const batchWavePath = path.join(absSkillDir, 'references', 'batch-wave.md');
    const batchWaveContent = assertNonEmptyRegularFile(
      batchWavePath,
      'triage/references/batch-wave.md',
    );
    validateTriageContracts(skillMdContent, batchWaveContent);
  }

  if (dirName === 'to-tickets') {
    const sliceRulesPath = path.join(absSkillDir, 'references', 'slice-rules.md');
    const sliceRulesContent = assertNonEmptyRegularFile(
      sliceRulesPath,
      'to-tickets/references/slice-rules.md',
    );
    validateToTicketsContracts(skillMdContent, sliceRulesContent);
  }

  if (dirName === 'autopilot' && /never create labels outside\s+`?setup-flow`?/i.test(combinedText)) {
    throw new Error(
      'Skill "autopilot" must not contradict triage/to-tickets interactive label creation',
    );
  }

  return {
    skillName: dirName,
    markdownFiles: markdownFiles.length,
  };
}

/**
 * Validates the entire repository structure, manifests, symlinks, and skills.
 * @param {string} rootDir
 * @param {{ allowMissingSkills?: boolean, runGitLsFiles?: (dir: string) => string | null }} [options]
 */
export function validateRepo(rootDir, { allowMissingSkills = false, runGitLsFiles } = {}) {
  const absRoot = path.resolve(rootDir);

  assertNoSymlinks(absRoot, { isRepoRoot: true });
  checkGitIndexSymlinks(absRoot, runGitLsFiles);

  assertNonEmptyRegularFile(path.join(absRoot, 'LICENSE'), 'LICENSE');
  assertNonEmptyRegularFile(path.join(absRoot, 'README.md'), 'README.md');

  validateManifests(absRoot);

  const skillsRoot = path.join(absRoot, 'skills');
  let skillsStat = null;
  try {
    skillsStat = fs.lstatSync(skillsRoot);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }

  if (!skillsStat) {
    if (allowMissingSkills) {
      return { ok: true, validatedSkills: [] };
    }
    throw new Error(`Missing required skills directory: ${skillsRoot}`);
  }

  if (!skillsStat.isDirectory()) {
    throw new Error(`Expected skills to be a directory: ${skillsRoot}`);
  }

  const presentSkillDirs = [];
  for (const entry of fs.readdirSync(skillsRoot)) {
    const entryPath = path.join(skillsRoot, entry);
    const stat = fs.lstatSync(entryPath);
    if (stat.isDirectory()) {
      presentSkillDirs.push(entry);
    }
  }
  presentSkillDirs.sort();

  if (!allowMissingSkills) {
    if (presentSkillDirs.length === 0) {
      throw new Error(`Skills directory must not be empty: ${skillsRoot}`);
    }
    for (const required of REQUIRED_SKILLS) {
      if (!presentSkillDirs.includes(required)) {
        throw new Error(`Missing required skill directory: skills/${required}`);
      }
    }
  }

  for (const skillName of presentSkillDirs) {
    validateSkillDir(path.join(skillsRoot, skillName));
  }

  return {
    ok: true,
    validatedSkills: presentSkillDirs,
  };
}

function parseCliArgs(argv) {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const opts = {
    rootDir: defaultRoot,
    allowMissingSkills: false,
    skillDir: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow-missing-skills') {
      opts.allowMissingSkills = true;
    } else if (arg === '--root') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --root');
      }
      opts.rootDir = path.resolve(argv[++i]);
    } else if (arg === '--skill-dir') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --skill-dir');
      }
      opts.skillDir = path.resolve(argv[++i]);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return opts;
}

function isMainModule() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const selfReal = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryReal = fs.realpathSync(path.resolve(process.argv[1]));
    if (process.platform === 'win32') {
      return selfReal.toLowerCase() === entryReal.toLowerCase();
    }
    return selfReal === entryReal;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const { rootDir, allowMissingSkills, skillDir } = parseCliArgs(process.argv.slice(2));
    if (skillDir) {
      const res = validateSkillDir(skillDir);
      console.log(`OK: validated skill "${res.skillName}" (${res.markdownFiles} markdown file(s))`);
    } else {
      const res = validateRepo(rootDir, { allowMissingSkills });
      console.log(
        `OK: validated repository (${res.validatedSkills.length} skill(s): ${res.validatedSkills.join(', ') || 'none'})`,
      );
    }
  } catch (err) {
    console.error(`Validation failed: ${err.message}`);
    process.exitCode = 1;
  }
}

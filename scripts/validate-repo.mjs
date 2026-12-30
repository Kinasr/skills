import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const REQUIRED_SKILLS = ['go-ahead', 'land', 'debate', 'jury', 'hill-climb', 'teach-me'];

export const PLANNER_TERMS = [
  'to-spec',
  'to-tickets',
  'wayfinder',
  'grill-with-docs',
  'egm-',
  'ready-for-agent',
  'ready-for-human',
  'docs/agents/',
];

export const FORBIDDEN_PATH_REGEX =
  /(?:^|[\s(`"'])(?:\.\.[\/\\]|\.[\/\\]scripts[\/\\]|(?:references|scripts)[\/\\])/m;

const SHARED_CANDIDATE_REGEX = /shared[\/\\](references|scripts|templates)(?:[\/\\]|$)/gim;
const CONCRETE_FILE_TAIL = /^([A-Za-z0-9._-]+\.md)(?![A-Za-z0-9_/\\-]|\.[A-Za-z0-9._/\\-])/;
const CONCRETE_SCRIPT_TAIL = /^([A-Za-z0-9._-]+\.mjs)(?![A-Za-z0-9_/\\-]|\.[A-Za-z0-9._/\\-])/;
const CONCRETE_TEMPLATE_TAIL = /^([A-Za-z0-9._-]+\.(?:md|json|sh|yml|yaml))(?![A-Za-z0-9_/\\-]|\.[A-Za-z0-9._/\\-])/;
const BARE_DIR_TAIL = /^(?![A-Za-z0-9_/\\<*|-]|\.(?=[A-Za-z0-9._/\\-]))/;
const SKILL_REF_TOKEN_REGEX = /\.\/references\/([^\s)`"',:;!?]+)/g;
const SKILL_REF_VALID_REGEX = /^([A-Za-z0-9._/-]+\.md)(?:\.)?$/;
const LEFT_DELIM_REGEX = /[\s(`"']/;
const LOGO_REL_PATH_REGEX = /^(?!\/)(?!\.\.?\/)(?!.*(?:^|\/)\.\.?(?:\/|$))(?!.*\\)(?!.*:\/\/)[A-Za-z0-9._/-]+\.(?:png|svg|jpg|jpeg|webp)$/i;

const EXPECTED_PLUGIN_NAME = 'kinasr-skills';
const EXPECTED_DISPLAY_NAME = 'Kinasr Skills';
const EXPECTED_LICENSE = 'MIT';

export function defaultRunGitLsFiles(rootDir) {
  const result = spawnSync('git', ['ls-files', '-s'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') return null;
    throw result.error;
  }
  if (result.status !== 0) {
    const stderr = (result.stderr || '').trim();
    throw new Error(`git ls-files -s failed with exit code ${result.status}${stderr ? `: ${stderr}` : ''}`);
  }
  return result.stdout;
}

function assertNoSymlinks(dirPath, { isRepoRoot = false } = {}) {
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink()) throw new Error(`Symlink not allowed: ${dirPath}`);
  if (!stat.isDirectory()) throw new Error(`Expected directory: ${dirPath}`);
  for (const entry of fs.readdirSync(dirPath)) {
    if (isRepoRoot && entry === '.git') continue;
    const full = path.join(dirPath, entry);
    const entryStat = fs.lstatSync(full);
    if (entryStat.isSymbolicLink()) throw new Error(`Symlink not allowed: ${full}`);
    if (entryStat.isDirectory()) assertNoSymlinks(full);
  }
}

function checkGitIndexSymlinks(rootDir, runGitLsFiles) {
  let hasDotGit = false;
  try {
    fs.lstatSync(path.join(rootDir, '.git'));
    hasDotGit = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (typeof runGitLsFiles !== 'function' && !hasDotGit) return;
  let stdout;
  try {
    stdout = (runGitLsFiles ?? defaultRunGitLsFiles)(rootDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (stdout == null) return;
  const symlinks = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^(\d+)\s+\S+\s+\d+\t(.+)$/.exec(line);
    if (match?.[1] === '120000') symlinks.push(match[2]);
    else if (!match && line.trim().split(/\s+/)[0] === '120000') symlinks.push(line.trim());
  }
  if (symlinks.length > 0) {
    throw new Error(`Git index contains symlink entries (mode 120000): ${symlinks.join(', ')}`);
  }
}

function assertNonEmptyRegularFile(filePath, label) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') throw new Error(`Missing required file ${label}: ${filePath}`);
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Expected regular file for ${label}: ${filePath}`);
  }
  const content = fs.readFileSync(filePath, 'utf8');
  if (content.trim().length === 0) throw new Error(`File ${label} must not be empty: ${filePath}`);
  return content;
}

function assertContainedRegularFile(baseDirParts, targetParts, relFile, label, sourceFile) {
  let current = baseDirParts[0];
  for (let i = 1; i < baseDirParts.length; i += 1) {
    current = path.join(current, baseDirParts[i]);
    let dirStat;
    try {
      dirStat = fs.lstatSync(current);
    } catch (err) {
      if (err?.code === 'ENOENT') throw new Error(`Missing required file ${label}: ${current} (referenced from ${sourceFile})`);
      throw err;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Expected directory (not symlink) for ${label}: ${current}`);
    }
  }
  const targetPath = path.resolve(current, ...targetParts);
  const content = assertNonEmptyRegularFile(targetPath, label);
  const realBase = fs.realpathSync(current) + path.sep;
  const realTarget = fs.realpathSync(targetPath);
  if (!realTarget.startsWith(realBase)) {
    throw new Error(`Pointer "${relFile}" escapes ${current} in ${sourceFile}`);
  }
  return content;
}

function assertNonEmptyString(val, label) {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new Error(`Expected non-empty string for ${label}`);
  }
  return val;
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

function assertNonEmptyAssetFile(rootDir, relPath, label) {
  if (!LOGO_REL_PATH_REGEX.test(relPath)) {
    throw new Error(`Invalid relative logo path "${relPath}" in ${label}`);
  }
  const parts = relPath.split('/');
  let current = rootDir;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = path.join(current, parts[i]);
    let dirStat;
    try {
      dirStat = fs.lstatSync(current);
    } catch (err) {
      if (err?.code === 'ENOENT') throw new Error(`Missing required asset ${label}: ${path.join(rootDir, ...parts)}`);
      throw err;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Expected directory (not symlink) for ${label}: ${current}`);
    }
  }
  const targetPath = path.join(current, parts[parts.length - 1]);
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') throw new Error(`Missing required asset ${label}: ${targetPath}`);
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Expected regular file for ${label}: ${targetPath}`);
  }
  if (stat.size === 0) {
    throw new Error(`Asset file ${label} must not be empty: ${targetPath}`);
  }
  const realRoot = fs.realpathSync(rootDir) + path.sep;
  const realTarget = fs.realpathSync(targetPath);
  if (!realTarget.startsWith(realRoot)) {
    throw new Error(`Asset path "${relPath}" escapes ${rootDir} in ${label}`);
  }
}

function validateManifests(rootDir) {
  const root = readJsonObject(path.join(rootDir, 'plugin.json'), 'plugin.json');
  const claude = readJsonObject(path.join(rootDir, '.claude-plugin', 'plugin.json'), '.claude-plugin/plugin.json');
  const market = readJsonObject(path.join(rootDir, '.claude-plugin', 'marketplace.json'), '.claude-plugin/marketplace.json');

  if (Object.hasOwn(root, '$schema')) throw new Error('Root plugin.json must not contain "$schema"');
  for (const [field, expected] of [['name', EXPECTED_PLUGIN_NAME], ['displayName', EXPECTED_DISPLAY_NAME], ['license', EXPECTED_LICENSE]]) {
    const r = assertNonEmptyString(root[field], `plugin.json:${field}`);
    const c = assertNonEmptyString(claude[field], `.claude-plugin/plugin.json:${field}`);
    if (r !== expected || c !== expected) {
      throw new Error(`Manifest "${field}" must equal "${expected}" in plugin.json and .claude-plugin/plugin.json`);
    }
  }
  for (const field of ['version', 'description', 'homepage', 'repository']) {
    const r = assertNonEmptyString(root[field], `plugin.json:${field}`);
    const c = assertNonEmptyString(claude[field], `.claude-plugin/plugin.json:${field}`);
    if (r !== c) throw new Error(`Manifest field "${field}" mismatch between plugin.json and .claude-plugin/plugin.json`);
  }
  const rootLogo = assertNonEmptyString(root.logo, 'plugin.json:logo');
  assertNonEmptyAssetFile(rootDir, rootLogo, 'plugin.json:logo');
  const claudeIcon = assertNonEmptyString(claude.icon, '.claude-plugin/plugin.json:icon');
  if (claudeIcon !== `./${rootLogo}`) {
    throw new Error(`.claude-plugin/plugin.json:icon ("${claudeIcon}") must equal "./${rootLogo}"`);
  }
  const rootAuthor = assertNonEmptyString(root.author?.name, 'plugin.json:author.name');
  if (rootAuthor !== assertNonEmptyString(claude.author?.name, '.claude-plugin/plugin.json:author.name')) {
    throw new Error('Manifest field "author.name" mismatch between plugin.json and .claude-plugin/plugin.json');
  }
  if (!Array.isArray(claude.keywords) || claude.keywords.length === 0 || !claude.keywords.every((k) => typeof k === 'string' && k.trim())) {
    throw new Error('.claude-plugin/plugin.json:keywords must be a non-empty array of strings');
  }
  assertNonEmptyString(claude.documentationUrl, '.claude-plugin/plugin.json:documentationUrl');
  assertNonEmptyString(claude.supportUrl, '.claude-plugin/plugin.json:supportUrl');

  if (assertNonEmptyString(market.name, '.claude-plugin/marketplace.json:name') !== EXPECTED_PLUGIN_NAME) {
    throw new Error(`.claude-plugin/marketplace.json:name must equal "${EXPECTED_PLUGIN_NAME}"`);
  }
  if (assertNonEmptyString(market.owner?.name, '.claude-plugin/marketplace.json:owner.name') !== rootAuthor) {
    throw new Error('.claude-plugin/marketplace.json:owner.name must match plugin.json:author.name');
  }
  const entry = Array.isArray(market.plugins) ? market.plugins[0] : null;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('.claude-plugin/marketplace.json:plugins must be a non-empty array of objects');
  }
  if (assertNonEmptyString(entry.name, '.claude-plugin/marketplace.json:plugins[0].name') !== EXPECTED_PLUGIN_NAME) {
    throw new Error(`.claude-plugin/marketplace.json:plugins[0].name must equal "${EXPECTED_PLUGIN_NAME}"`);
  }
  if (assertNonEmptyString(entry.source, '.claude-plugin/marketplace.json:plugins[0].source') !== './') {
    throw new Error('.claude-plugin/marketplace.json:plugins[0].source must equal "./"');
  }
  if (assertNonEmptyString(entry.description, '.claude-plugin/marketplace.json:plugins[0].description') !== root.description) {
    throw new Error('.claude-plugin/marketplace.json:plugins[0].description must match plugin.json:description');
  }
}

function readQuotedScalar(lines, startIdx, rest, quote, filePath, key) {
  let idx = startIdx;
  let pos = 1;
  let cur = rest;
  let value = '';
  while (true) {
    let continued = false;
    while (pos < cur.length) {
      const ch = cur[pos];
      if (quote === '"' && ch === '\\') {
        if (pos + 1 < cur.length) {
          const next = cur[pos + 1];
          value += next === 'n' ? '\n' : next === 't' ? '\t' : next === 'r' ? '\r' : next;
          pos += 2;
          continue;
        }
        continued = true;
        pos += 1;
        break;
      }
      if (ch === quote) {
        if (quote === "'" && cur[pos + 1] === "'") {
          value += "'";
          pos += 2;
          continue;
        }
        const trailing = cur.slice(pos + 1);
        if (!/^(?:[ \t]*|[ \t]+#.*)$/.test(trailing)) {
          throw new Error(`Trailing text after closing ${quote} quote for "${key}" in ${filePath}`);
        }
        return { value, nextIdx: idx + 1 };
      }
      value += ch;
      pos += 1;
    }
    idx += 1;
    if (idx >= lines.length) throw new Error(`Unterminated ${quote}-quoted scalar for "${key}" in ${filePath}`);
    if (/^[ ]*\t/.test(lines[idx])) throw new Error(`Tab indentation not allowed in frontmatter of ${filePath}`);
    if (!continued) value += '\n';
    cur = lines[idx];
    pos = 0;
  }
}

function parseStrictFrontmatter(raw, filePath) {
  const lines = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  if (lines.length < 3 || !/^---[ \t]*$/.test(lines[0])) {
    throw new Error(`Missing opening --- frontmatter fence in ${filePath}`);
  }
  const endIdx = lines.findIndex((line, i) => i > 0 && /^---[ \t]*$/.test(line));
  if (endIdx === -1) throw new Error(`Missing closing --- frontmatter fence in ${filePath}`);

  const fm = lines.slice(1, endIdx);
  const fields = new Map();
  for (let i = 0; i < fm.length; ) {
    const line = fm[i];
    if (/^[ ]*(?:#.*)?$/.test(line)) {
      i += 1;
      continue;
    }
    if (/^[ ]*\t/.test(line)) throw new Error(`Tab indentation not allowed in frontmatter of ${filePath}`);
    if (/^ +/.test(line)) throw new Error(`Unexpected indentation in frontmatter of ${filePath}: "${line}"`);
    const match = /^([A-Za-z0-9_-]+):(.*)$/.exec(line);
    if (!match) throw new Error(`Malformed frontmatter line in ${filePath}: "${line}"`);
    const [, key, rawRest] = match;
    if (fields.has(key)) throw new Error(`Duplicate frontmatter key "${key}" in ${filePath}`);
    if (rawRest.length > 0 && !rawRest.startsWith(' ')) {
      throw new Error(`Invalid frontmatter syntax for "${key}" in ${filePath}`);
    }
    const rest = rawRest.trim();
    if (!rest || rest.startsWith('#')) {
      throw new Error(`Empty value or nested structure not allowed for "${key}" in ${filePath}`);
    }

    if (/^[|>]/.test(rest)) {
      if (!/^[|>][+-]?$/.test(rest)) throw new Error(`Invalid block scalar header "${rest}" for "${key}" in ${filePath}`);
      const isFolded = rest.startsWith('>');
      const block = [];
      let baseIndent = null;
      i += 1;
      while (i < fm.length) {
        const next = fm[i];
        if (/^[ ]*\t/.test(next)) throw new Error(`Tab indentation not allowed in frontmatter of ${filePath}`);
        if (/^[ ]*$/.test(next)) {
          block.push('');
          i += 1;
          continue;
        }
        const spaces = /^ +/.exec(next)?.[0].length ?? 0;
        if (spaces === 0) break;
        if (baseIndent === null) baseIndent = spaces;
        else if (spaces < baseIndent) throw new Error(`Inconsistent block scalar indentation for "${key}" in ${filePath}`);
        block.push(next.slice(baseIndent));
        i += 1;
      }
      const value = isFolded
        ? block.map((l) => l.trim()).filter(Boolean).join(' ')
        : block.join('\n').trim();
      fields.set(key, value);
    } else if (rest.startsWith('"') || rest.startsWith("'")) {
      const extracted = readQuotedScalar(fm, i, rest, rest[0], filePath, key);
      fields.set(key, extracted.value);
      i = extracted.nextIdx;
    } else {
      if (/^[&*!{[]/.test(rest)) throw new Error(`Disallowed YAML indicator in value for "${key}" in ${filePath}`);
      const scalar = rest.replace(/\s+#.*$/, '').trimEnd();
      if (/: /.test(scalar)) throw new Error(`Unquoted ": " not allowed in plain scalar for "${key}" in ${filePath}`);
      fields.set(key, scalar);
      i += 1;
    }
  }
  return fields;
}

function collectFiles(dirPath) {
  const files = [];
  for (const entry of fs.readdirSync(dirPath)) {
    const full = path.join(dirPath, entry);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) files.push(...collectFiles(full));
    else if (stat.isFile()) files.push(full);
  }
  return files.sort();
}

export function assertNoPlannerTerms(filePath, content) {
  for (const term of PLANNER_TERMS) {
    if (content.includes(term)) throw new Error(`Planner-only term "${term}" found in ${filePath}`);
  }
}

function validateMarkdownPaths(filePath, content, { isSkillMd, isSharedFile, skillDir, repoRoot }) {
  const ranges = [];
  for (const m of content.matchAll(SHARED_CANDIDATE_REGEX)) {
    const idx = m.index;
    const subdir = m[1].toLowerCase();
    const canonical = `shared/${subdir}/`;
    if (m[0] !== canonical) throw new Error(`Invalid shared/${subdir} path "${m[0]}" in ${filePath}`);
    const hasParentPrefix = idx >= 6 && content.slice(idx - 6, idx) === '../../';
    const stripStart = hasParentPrefix ? idx - 6 : idx;
    if (hasParentPrefix && !isSkillMd) throw new Error(`Relative ../../${canonical} only allowed in SKILL.md: ${filePath}`);
    if (stripStart > 0 && !LEFT_DELIM_REGEX.test(content[stripStart - 1])) {
      throw new Error(`Invalid ${canonical} prefix in ${filePath}`);
    }
    const after = idx + m[0].length;
    const tail = content.slice(after);
    const tailRegex = subdir === 'scripts' ? CONCRETE_SCRIPT_TAIL : subdir === 'templates' ? CONCRETE_TEMPLATE_TAIL : CONCRETE_FILE_TAIL;
    const fileMatch = tailRegex.exec(tail);
    if (fileMatch) {
      const target = fileMatch[1];
      if (subdir === 'scripts' && /\.test\.mjs$/i.test(target)) {
        throw new Error(`Test script pointer "${canonical}${target}" is not allowed in ${filePath}`);
      }
      assertContainedRegularFile([repoRoot, 'shared', subdir], [target], target, `${canonical}${target}`, filePath);
      ranges.push([stripStart, after + target.length]);
    } else if (!hasParentPrefix && BARE_DIR_TAIL.test(tail)) {
      ranges.push([stripStart, after]);
    } else {
      throw new Error(`Invalid ${canonical} pointer in ${filePath}`);
    }
  }

  let sanitized = content;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    sanitized = sanitized.slice(0, ranges[i][0]) + ' ' + sanitized.slice(ranges[i][1]);
  }

  if (isSharedFile) {
    if (/\.[\/\\]references[\/\\]/.test(sanitized)) {
      throw new Error(`Forbidden ./references/ path inside shared file: ${filePath}`);
    }
  } else {
    if (/\.\\references[\/\\]|\.\/references\\/.test(sanitized)) {
      throw new Error(`Forbidden backslash .\\references\\ path in ${filePath}`);
    }
    for (const m of sanitized.matchAll(SKILL_REF_TOKEN_REGEX)) {
      const rawToken = m[1];
      const valid = SKILL_REF_VALID_REGEX.exec(rawToken);
      if (!valid || valid[1].split('/').includes('..')) {
        throw new Error(`Invalid ./references/ path "${m[0]}" in ${filePath}`);
      }
      const relParts = valid[1].split('/');
      assertContainedRegularFile([skillDir, 'references'], relParts, valid[1], `${path.basename(skillDir)}/references/${valid[1]}`, filePath);
    }
  }

  const forbidden = FORBIDDEN_PATH_REGEX.exec(sanitized);
  if (forbidden) throw new Error(`Forbidden relative path "${forbidden[0].trim()}" found in ${filePath}`);
}

function validateWarnLimit(warnSkillLines) {
  if (warnSkillLines == null) return null;
  if (!Number.isInteger(warnSkillLines) || warnSkillLines < 1) {
    throw new Error(`Invalid --warn-skill-lines value: ${warnSkillLines} (expected positive integer)`);
  }
  return warnSkillLines;
}

export function validateSkillDir(skillDir, { repoRoot, warnSkillLines } = {}) {
  const limit = validateWarnLimit(warnSkillLines);
  const absSkillDir = path.resolve(skillDir);
  assertNoSymlinks(absSkillDir);
  const effectiveRepoRoot = repoRoot ? path.resolve(repoRoot) : path.resolve(absSkillDir, '..', '..');
  const dirName = path.basename(absSkillDir);
  const skillMdPath = path.join(absSkillDir, 'SKILL.md');
  const skillMd = assertNonEmptyRegularFile(skillMdPath, `${dirName}/SKILL.md`);
  const fm = parseStrictFrontmatter(skillMd, skillMdPath);

  if (fm.get('name') !== dirName) throw new Error(`Frontmatter "name" (${fm.get('name') ?? '<missing>'}) must match directory name "${dirName}" in ${skillMdPath}`);
  if (!fm.get('description')?.trim()) throw new Error(`Frontmatter "description" must be non-empty in ${skillMdPath}`);
  if (fm.get('license') !== EXPECTED_LICENSE) throw new Error(`Frontmatter "license" (${fm.get('license') ?? '<missing>'}) must equal "${EXPECTED_LICENSE}" in ${skillMdPath}`);
  if (fm.get('disable-model-invocation') !== 'true') throw new Error(`Frontmatter "disable-model-invocation" (${fm.get('disable-model-invocation') ?? '<missing>'}) must equal "true" in ${skillMdPath}`);

  if (limit !== null) {
    const normalized = skillMd.replace(/\r\n/g, '\n').replace(/\n$/, '');
    const count = normalized.length === 0 ? 0 : normalized.split('\n').length;
    if (count > limit) console.error(`Warning: ${dirName}/SKILL.md has ${count} lines (budget: ${limit})`);
  }

  const files = collectFiles(absSkillDir);
  for (const file of files) {
    const rel = path.relative(absSkillDir, file).split(path.sep).join('/');
    const content = assertNonEmptyRegularFile(file, `${dirName}/${rel}`);
    assertNoPlannerTerms(file, content);
    if (file.toLowerCase().endsWith('.md')) {
      validateMarkdownPaths(file, content, { isSkillMd: file === skillMdPath, isSharedFile: false, skillDir: absSkillDir, repoRoot: effectiveRepoRoot });
    }
  }
  return { skillName: dirName, fileCount: files.length };
}

export function validateRepo(rootDir, { allowMissingSkills = false, runGitLsFiles, warnSkillLines } = {}) {
  const limit = validateWarnLimit(warnSkillLines);
  const absRoot = path.resolve(rootDir);
  assertNoSymlinks(absRoot, { isRepoRoot: true });
  checkGitIndexSymlinks(absRoot, runGitLsFiles);
  assertNonEmptyRegularFile(path.join(absRoot, 'LICENSE'), 'LICENSE');
  assertNonEmptyRegularFile(path.join(absRoot, 'README.md'), 'README.md');
  validateManifests(absRoot);

  const sharedRoot = path.join(absRoot, 'shared');
  let sharedStat = null;
  try { sharedStat = fs.lstatSync(sharedRoot); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
  if (sharedStat) {
    if (sharedStat.isSymbolicLink() || !sharedStat.isDirectory()) throw new Error(`Expected shared to be a directory: ${sharedRoot}`);
    for (const file of collectFiles(sharedRoot)) {
      const content = assertNonEmptyRegularFile(file, path.relative(absRoot, file).split(path.sep).join('/'));
      assertNoPlannerTerms(file, content);
      if (file.toLowerCase().endsWith('.md')) {
        validateMarkdownPaths(file, content, { isSkillMd: false, isSharedFile: true, repoRoot: absRoot });
      }
    }
  }

  const skillsRoot = path.join(absRoot, 'skills');
  let skillsStat = null;
  try { skillsStat = fs.lstatSync(skillsRoot); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
  if (!skillsStat) {
    if (allowMissingSkills) return { ok: true, validatedSkills: [] };
    throw new Error(`Missing required skills directory: ${skillsRoot}`);
  }
  if (!skillsStat.isDirectory()) throw new Error(`Expected skills to be a directory: ${skillsRoot}`);

  const skillDirs = [];
  for (const entry of fs.readdirSync(skillsRoot).sort()) {
    const entryPath = path.join(skillsRoot, entry);
    const stat = fs.lstatSync(entryPath);
    if (stat.isDirectory()) {
      skillDirs.push(entry);
    } else if (stat.isFile()) {
      const content = assertNonEmptyRegularFile(entryPath, `skills/${entry}`);
      assertNoPlannerTerms(entryPath, content);
      if (entry.toLowerCase().endsWith('.md')) {
        validateMarkdownPaths(entryPath, content, { isSkillMd: false, isSharedFile: true, repoRoot: absRoot });
      }
    }
  }
  if (!allowMissingSkills) {
    if (skillDirs.length === 0) throw new Error(`Skills directory must not be empty: ${skillsRoot}`);
    for (const req of REQUIRED_SKILLS) {
      if (!skillDirs.includes(req)) throw new Error(`Missing required skill directory: skills/${req}`);
    }
  }
  for (const name of skillDirs) validateSkillDir(path.join(skillsRoot, name), { repoRoot: absRoot, warnSkillLines: limit });
  return { ok: true, validatedSkills: skillDirs };
}

function parseCliArgs(argv) {
  const opts = { rootDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), hasRoot: false, allowMissingSkills: false, skillDir: null, warnSkillLines: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow-missing-skills') opts.allowMissingSkills = true;
    else if (arg === '--root' && argv[i + 1]) {
      opts.rootDir = path.resolve(argv[++i]);
      opts.hasRoot = true;
    } else if (arg === '--skill-dir' && argv[i + 1]) opts.skillDir = path.resolve(argv[++i]);
    else if (arg === '--warn-skill-lines' && argv[i + 1]) {
      const raw = argv[++i];
      if (!/^[1-9]\d*$/.test(raw)) throw new Error(`Invalid --warn-skill-lines value: ${raw}`);
      opts.warnSkillLines = Number(raw);
    } else throw new Error(`Unknown or incomplete CLI argument: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && (() => {
  try {
    const a = fs.realpathSync(fileURLToPath(import.meta.url));
    const b = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch { return false; }
})()) {
  try {
    const { rootDir, hasRoot, allowMissingSkills, skillDir, warnSkillLines } = parseCliArgs(process.argv.slice(2));
    if (skillDir) {
      const res = validateSkillDir(skillDir, { repoRoot: hasRoot ? rootDir : undefined, warnSkillLines });
      console.log(`OK: validated skill "${res.skillName}" (${res.fileCount} file(s))`);
    } else {
      const res = validateRepo(rootDir, { allowMissingSkills, warnSkillLines });
      console.log(`OK: validated repository (${res.validatedSkills.length} skill(s): ${res.validatedSkills.join(', ') || 'none'})`);
    }
  } catch (err) {
    console.error(`Validation failed: ${err.message}`);
    process.exitCode = 1;
  }
}

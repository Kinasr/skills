import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  PLANNER_TERMS,
  REQUIRED_SKILLS,
  validateRepo,
  validateSkillDir,
} from './validate-repo.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const VALIDATOR_PATH = path.join(THIS_DIR, 'validate-repo.mjs');
const tempDirs = [];

function makeTempDir(prefix = 'kinasr-validate-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createValidManifests(rootDir) {
  const description = 'Guardrail and review companion skills for AI coding agents.';
  writeFile(path.join(rootDir, 'LICENSE'), 'MIT License\n\nCopyright (c) 2026 kinasr\n');
  writeFile(path.join(rootDir, 'README.md'), '# Kinasr Skills\n\nCompanion toolkit.\n');
  fs.mkdirSync(path.join(rootDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'assets', 'logo.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  writeFile(path.join(rootDir, 'plugin.json'), JSON.stringify({
    name: 'kinasr-skills',
    displayName: 'Kinasr Skills',
    version: '0.7.0',
    license: 'MIT',
    author: { name: 'kinasr' },
    description,
    logo: 'assets/logo.png',
    homepage: 'https://github.com/Kinasr/skills',
    repository: 'https://github.com/Kinasr/skills',
  }, null, 2));
  writeFile(path.join(rootDir, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'kinasr-skills',
    displayName: 'Kinasr Skills',
    version: '0.7.0',
    license: 'MIT',
    author: { name: 'kinasr' },
    description,
    icon: './assets/logo.png',
    homepage: 'https://github.com/Kinasr/skills',
    repository: 'https://github.com/Kinasr/skills',
    keywords: ['agent-skills', 'guardrails'],
    documentationUrl: 'https://github.com/Kinasr/skills#readme',
    supportUrl: 'https://github.com/Kinasr/skills/issues',
  }, null, 2));
  writeFile(path.join(rootDir, '.claude-plugin', 'marketplace.json'), JSON.stringify({
    name: 'kinasr-skills',
    owner: { name: 'kinasr' },
    plugins: [{ name: 'kinasr-skills', source: './', description }],
  }, null, 2));
}

function createSkill(skillsDir, name, { body = 'See `./references/sample.md`.', refBody = '# Sample\n\nContent.\n', fm } = {}) {
  const dir = path.join(skillsDir, name);
  const frontmatter = fm ?? [
    '---',
    `name: ${name}`,
    'description: "Sample skill for validator tests."',
    'license: MIT',
    'disable-model-invocation: true',
    '---',
  ].join('\n');
  writeFile(path.join(dir, 'SKILL.md'), `${frontmatter}\n\n# ${name}\n\n${body}\n`);
  writeFile(path.join(dir, 'references', 'sample.md'), refBody);
  return dir;
}

function createFullValidRepo(rootDir, { withShared = true } = {}) {
  createValidManifests(rootDir);
  for (const name of REQUIRED_SKILLS) createSkill(path.join(rootDir, 'skills'), name);
  if (withShared) {
    writeFile(path.join(rootDir, 'shared', 'references', 'foo.md'), '# Shared Foo\n\nShared content.\n');
  }
  return rootDir;
}

function runCli(args) {
  return spawnSync(process.execPath, [VALIDATOR_PATH, ...args], { encoding: 'utf8' });
}

function trySymlink(target, linkPath, type, t) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === 'win32' && err?.code === 'EPERM') {
      t.skip('Filesystem symlink creation requires elevated permissions on Windows');
      return false;
    }
    throw err;
  }
}

describe('positive assertions', () => {
  it('passes validateRepo and CLI --root with CRLF, BOM, shared/, and planner terms in README', () => {
    const root = createFullValidRepo(makeTempDir());
    const skillMd = path.join(root, 'skills', 'go-ahead', 'SKILL.md');
    fs.writeFileSync(skillMd, '\uFEFF' + fs.readFileSync(skillMd, 'utf8').replace(/\n/g, '\r\n'), 'utf8');
    writeFile(path.join(root, 'README.md'), `# Kinasr\n\n${PLANNER_TERMS.join(' ')}\n`);

    const res = validateRepo(root);
    assert.equal(res.ok, true);
    assert.deepEqual(res.validatedSkills, [...REQUIRED_SKILLS].sort());
    const cli = runCli(['--root', root]);
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /^OK: validated repository/);
  });

  it('passes validateSkillDir and CLI line budget on live skills/debate', () => {
    const debateDir = path.resolve(THIS_DIR, '..', 'skills', 'debate');
    assert.equal(validateSkillDir(debateDir).skillName, 'debate');
    const cli = runCli(['--skill-dir', debateDir, '--warn-skill-lines', '120']);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(cli.stderr, '');
  });

  it('passes validateSkillDir and CLI line budget on live skills/jury', () => {
    const juryDir = path.resolve(THIS_DIR, '..', 'skills', 'jury');
    assert.equal(validateSkillDir(juryDir).skillName, 'jury');
    const cli = runCli(['--skill-dir', juryDir, '--warn-skill-lines', '120']);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(cli.stderr, '');
  });

  it('passes validateSkillDir and CLI line budget on live skills/hill-climb', () => {
    const hillClimbDir = path.resolve(THIS_DIR, '..', 'skills', 'hill-climb');
    assert.equal(validateSkillDir(hillClimbDir).skillName, 'hill-climb');
    const cli = runCli(['--skill-dir', hillClimbDir, '--warn-skill-lines', '120']);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(cli.stderr, '');
  });

  it('passes validateSkillDir and CLI line budget on live skills/teach-me', () => {
    const teachMeDir = path.resolve(THIS_DIR, '..', 'skills', 'teach-me');
    assert.equal(validateSkillDir(teachMeDir).skillName, 'teach-me');
    const cli = runCli(['--skill-dir', teachMeDir, '--warn-skill-lines', '120']);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(cli.stderr, '');
  });

  it('passes --allow-missing-skills with absent skills/ and absent shared/', () => {
    const root = makeTempDir('allow-missing-');
    createValidManifests(root);
    assert.deepEqual(validateRepo(root, { allowMissingSkills: true }).validatedSkills, []);
    const cli = runCli(['--root', root, '--allow-missing-skills']);
    assert.equal(cli.status, 0, cli.stderr);
  });

  it('supports strict YAML block scalars, quotes, blank block lines, and mid-sentence indicators', () => {
    const cases = [
      'description: >\n  Line one\n\n  Line two\nlicense: MIT',
      'description: |-\n  Alpha\n  Beta\nlicense: MIT',
      'description: "Multi\n  line"\nlicense: MIT',
      "description: 'Repo''s config'\nlicense: MIT",
      'description: Works with a & b, *.md, done!, [note], and {ok}.\nlicense: MIT',
      'description: "Escaped"\nlicense: MIT',
    ];
    for (const snippet of cases) {
      const dir = createSkill(makeTempDir('yaml-ok-'), 'sample-skill', {
        fm: `---\nname: sample-skill\n${snippet}\ndisable-model-invocation: true\n---`,
      });
      assert.equal(validateSkillDir(dir).skillName, 'sample-skill', snippet);
    }
    // Double-quoted trailing backslash folds line continuation without inserting \n
    const foldedNameDir = createSkill(makeTempDir('yaml-cont-'), 'sample-skill', {
      fm: '---\nname: "sample-\\\nskill"\ndescription: "Folds line continuation."\nlicense: MIT\ndisable-model-invocation: true\n---',
    });
    assert.equal(validateSkillDir(foldedNameDir).skillName, 'sample-skill');
  });

  it('allows valid shared/references/, shared/scripts/, ./references/, sentence-ending periods, and qualified external paths', () => {
    const root = createFullValidRepo(makeTempDir('paths-ok-'));
    writeFile(path.join(root, 'shared', 'references', 'bar.md'), 'See shared/references/foo.md and shared/scripts/helper.mjs. Stored in shared/references/ and shared/scripts/.\n');
    writeFile(path.join(root, 'shared', 'scripts', 'helper.mjs'), 'export const ok = true;\n');
    createSkill(path.join(root, 'skills'), 'extra', {
      body: [
        'See `shared/references/foo.md`, [bar](../../shared/references/bar.md), `shared/scripts/helper.mjs`, and [helper](../../shared/scripts/helper.mjs).',
        'Sentence end: shared/references/foo.md. Script sentence end: shared/scripts/helper.mjs. Dir: shared/references/ and shared/scripts/.',
        'Skill ref sentence end: ./references/sample.md.',
        'External: delegate-setup/scripts/config.mjs and codex-delegate/references/dispatch-and-poll.md.',
      ].join('\n'),
      refBody: 'Ref sees `shared/references/foo.md`, `shared/scripts/helper.mjs`, and delegate-setup/scripts/config.mjs.\n',
    });
    assert.equal(validateRepo(root).ok, true);
    assert.equal(runCli(['--skill-dir', path.join(root, 'skills', 'extra')]).status, 0);
  });

  it('allows valid shared/templates/ pointers for md, json, sh, yml, and yaml and bare directory references', () => {
    const root = createFullValidRepo(makeTempDir('templates-ok-'));
    writeFile(path.join(root, 'shared', 'templates', 'CODING_STANDARDS.md'), '# Coding Standards\n\nRules.\n');
    writeFile(path.join(root, 'shared', 'templates', 'hook.json'), '{"ok":true}\n');
    writeFile(path.join(root, 'shared', 'templates', 'hook.sh'), '#!/usr/bin/env sh\necho ok\n');
    writeFile(path.join(root, 'shared', 'templates', 'ci.yml'), 'name: CI\n');
    writeFile(path.join(root, 'shared', 'templates', 'alt.yaml'), 'name: Alt\n');
    writeFile(
      path.join(root, 'shared', 'references', 'templates.md'),
      'Stored in shared/templates/: shared/templates/CODING_STANDARDS.md, shared/templates/hook.json, shared/templates/hook.sh, shared/templates/ci.yml, and shared/templates/alt.yaml.\n',
    );
    createSkill(path.join(root, 'skills'), 'tpl-skill', {
      body: [
        'See `shared/templates/CODING_STANDARDS.md`, [hook](../../shared/templates/hook.json), `shared/templates/hook.sh`, `shared/templates/ci.yml`, and [alt](../../shared/templates/alt.yaml).',
        'Dir: shared/templates/. Sentence end: shared/templates/ci.yml.',
      ].join('\n'),
      refBody: 'Ref sees `shared/templates/hook.sh` and shared/templates/.\n',
    });
    assert.equal(validateRepo(root).ok, true);
    assert.equal(runCli(['--skill-dir', path.join(root, 'skills', 'tpl-skill')]).status, 0);
  });

  it('skips git-index check on ENOENT or absent .git', () => {
    const root = createFullValidRepo(makeTempDir());
    assert.equal(validateRepo(root, { runGitLsFiles: () => null }).ok, true);
    assert.equal(validateRepo(root, {
      runGitLsFiles: () => { throw Object.assign(new Error('missing git'), { code: 'ENOENT' }); },
    }).ok, true);
  });
});

describe('symlinks and git-index negative assertions', () => {
  it('rejects filesystem symlinks in skills/, shared/, and dangling shared symlink', (t) => {
    const r0 = createFullValidRepo(makeTempDir());
    if (!trySymlink(path.join(r0, 'README.md'), path.join(r0, 'skills', 'go-ahead', 'link.md'), 'file', t)) return;
    assert.throws(() => validateRepo(r0), /Symlink not allowed/);

    const r1 = createFullValidRepo(makeTempDir());
    if (!trySymlink(path.join(r1, 'README.md'), path.join(r1, 'shared', 'references', 'link.md'), 'file', t)) return;
    assert.throws(() => validateRepo(r1), /Symlink not allowed/);

    const r2 = createFullValidRepo(makeTempDir(), { withShared: false });
    if (!trySymlink(path.join(r2, 'does-not-exist'), path.join(r2, 'shared'), 'dir', t)) return;
    assert.throws(() => validateRepo(r2), /Symlink not allowed/);
  });

  it('rejects symlinked target and symlinked shared/ or shared/references/ parent dirs in --skill-dir mode', (t) => {
    const outside = makeTempDir('outside-');
    writeFile(path.join(outside, 'secret.md'), '# Outside\n');

    const rTarget = createFullValidRepo(makeTempDir());
    fs.rmSync(path.join(rTarget, 'shared', 'references', 'foo.md'));
    if (!trySymlink(path.join(outside, 'secret.md'), path.join(rTarget, 'shared', 'references', 'foo.md'), 'file', t)) return;
    createSkill(path.join(rTarget, 'skills'), 'go-ahead', { body: 'See shared/references/foo.md.' });
    assert.throws(() => validateSkillDir(path.join(rTarget, 'skills', 'go-ahead')), /Expected regular file/);

    const rShared = createFullValidRepo(makeTempDir(), { withShared: false });
    writeFile(path.join(outside, 'references', 'foo.md'), '# Outside\n');
    if (!trySymlink(outside, path.join(rShared, 'shared'), 'dir', t)) return;
    createSkill(path.join(rShared, 'skills'), 'go-ahead', { body: 'See shared/references/foo.md.' });
    assert.throws(() => validateSkillDir(path.join(rShared, 'skills', 'go-ahead')), /Expected directory/);

    const rRefs = createFullValidRepo(makeTempDir(), { withShared: false });
    fs.mkdirSync(path.join(rRefs, 'shared'), { recursive: true });
    if (!trySymlink(path.join(outside, 'references'), path.join(rRefs, 'shared', 'references'), 'dir', t)) return;
    createSkill(path.join(rRefs, 'skills'), 'go-ahead', { body: 'See shared/references/foo.md.' });
    assert.throws(() => validateSkillDir(path.join(rRefs, 'skills', 'go-ahead')), /Expected directory/);
  });

  it('rejects git index mode 120000 and non-ENOENT git errors', () => {
    const root = createFullValidRepo(makeTempDir());
    assert.throws(
      () => validateRepo(root, { runGitLsFiles: () => '120000 cafe1234 0\tskills/go-ahead/link.md\n' }),
      /mode 120000/,
    );
    assert.throws(
      () => validateRepo(root, {
        runGitLsFiles: () => { throw Object.assign(new Error('git permission denied'), { code: 'EACCES' }); },
      }),
      /git permission denied/,
    );
    if (!spawnSync('git', ['--version'], { stdio: 'ignore' }).error) {
      writeFile(path.join(root, '.git'), 'gitdir: /nonexistent-gitdir-for-test\n');
      assert.throws(() => validateRepo(root), /git ls-files -s failed/);
    }
  });
});

describe('static files and manifest parity negative assertions', () => {
  it('rejects missing/empty LICENSE, README.md, and unlinked empty files in skills/ and shared/', () => {
    for (const file of ['LICENSE', 'README.md']) {
      const missing = createFullValidRepo(makeTempDir());
      fs.rmSync(path.join(missing, file));
      assert.throws(() => validateRepo(missing), new RegExp(`Missing required file ${file}`));
      const blank = createFullValidRepo(makeTempDir());
      writeFile(path.join(blank, file), '   \r\n\t ');
      assert.throws(() => validateRepo(blank), new RegExp(`File ${file} must not be empty`));
    }
    const emptySkillFile = createFullValidRepo(makeTempDir());
    writeFile(path.join(emptySkillFile, 'skills', 'go-ahead', 'references', 'unused.md'), '  \n');
    assert.throws(() => validateRepo(emptySkillFile), /must not be empty/);
    const emptySharedFile = createFullValidRepo(makeTempDir());
    writeFile(path.join(emptySharedFile, 'shared', 'references', 'unused.md'), '\t\n');
    assert.throws(() => validateRepo(emptySharedFile), /must not be empty/);
  });

  it('rejects malformed JSON, $schema, and manifest parity drift across all 3 JSON files', () => {
    for (const rel of ['plugin.json', path.join('.claude-plugin', 'plugin.json'), path.join('.claude-plugin', 'marketplace.json')]) {
      const root = createFullValidRepo(makeTempDir());
      writeFile(path.join(root, rel), '{ bad json');
      assert.throws(() => validateRepo(root), /Malformed JSON/);
    }
    const withSchema = createFullValidRepo(makeTempDir());
    const pj = JSON.parse(fs.readFileSync(path.join(withSchema, 'plugin.json'), 'utf8'));
    pj.$schema = 'https://example.com/schema.json';
    writeFile(path.join(withSchema, 'plugin.json'), JSON.stringify(pj));
    assert.throws(() => validateRepo(withSchema), /\$schema/);

    const cases = [
      ['plugin.json', (d) => { d.name = 'other'; }, /Manifest "name"/],
      ['.claude-plugin/plugin.json', (d) => { d.displayName = 'Wrong'; }, /Manifest "displayName"/],
      ['plugin.json', (d) => { d.license = 'Apache-2.0'; }, /Manifest "license"/],
      ['.claude-plugin/plugin.json', (d) => { d.version = '0.9.0'; }, /"version" mismatch/],
      ['.claude-plugin/plugin.json', (d) => { d.description = 'Drift'; }, /"description" mismatch/],
      ['.claude-plugin/plugin.json', (d) => { d.author.name = 'other'; }, /"author\.name" mismatch/],
      ['.claude-plugin/plugin.json', (d) => { d.homepage = 'https://x.test'; }, /"homepage" mismatch/],
      ['plugin.json', (d) => { d.repository = 'https://x.test'; }, /"repository" mismatch/],
      ['.claude-plugin/plugin.json', (d) => { d.keywords = []; }, /keywords/],
      ['.claude-plugin/plugin.json', (d) => { delete d.documentationUrl; }, /documentationUrl/],
      ['.claude-plugin/plugin.json', (d) => { d.supportUrl = ''; }, /supportUrl/],
      ['.claude-plugin/marketplace.json', (d) => { d.name = 'wrong'; }, /marketplace\.json:name/],
      ['.claude-plugin/marketplace.json', (d) => { d.owner.name = 'wrong'; }, /owner\.name/],
      ['.claude-plugin/marketplace.json', (d) => { d.plugins[0].name = 'wrong'; }, /plugins\[0\]\.name/],
      ['.claude-plugin/marketplace.json', (d) => { d.plugins[0].source = './skills'; }, /plugins\[0\]\.source/],
      ['.claude-plugin/marketplace.json', (d) => { d.plugins[0].description = 'wrong'; }, /plugins\[0\]\.description/],
      ['plugin.json', (d) => { delete d.logo; }, /plugin\.json:logo/],
      ['plugin.json', (d) => { d.logo = ''; }, /plugin\.json:logo/],
      ['plugin.json', (d) => { d.logo = './assets/logo.png'; }, /Invalid relative logo path/],
      ['plugin.json', (d) => { d.logo = '/assets/logo.png'; }, /Invalid relative logo path/],
      ['plugin.json', (d) => { d.logo = 'https://example.com/logo.png'; }, /Invalid relative logo path/],
      ['plugin.json', (d) => { d.logo = '../logo.png'; }, /Invalid relative logo path/],
      ['plugin.json', (d) => { d.logo = 'assets\\logo.png'; }, /Invalid relative logo path/],
      ['plugin.json', (d) => { d.logo = 'assets/logo.gif'; }, /Invalid relative logo path/],
      ['.claude-plugin/plugin.json', (d) => { delete d.icon; }, /\.claude-plugin\/plugin\.json:icon/],
      ['.claude-plugin/plugin.json', (d) => { d.icon = ''; }, /\.claude-plugin\/plugin\.json:icon/],
      ['.claude-plugin/plugin.json', (d) => { d.icon = 'assets/logo.png'; }, /must equal "\.\/assets\/logo\.png"/],
      ['.claude-plugin/plugin.json', (d) => { d.icon = './assets/other.png'; }, /must equal "\.\/assets\/logo\.png"/],
    ];
    for (const [rel, mutate, err] of cases) {
      const root = createFullValidRepo(makeTempDir());
      const p = path.join(root, rel);
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      mutate(data);
      writeFile(p, JSON.stringify(data));
      assert.throws(() => validateRepo(root), err, rel);
    }

    const missingLogo = createFullValidRepo(makeTempDir());
    fs.rmSync(path.join(missingLogo, 'assets', 'logo.png'));
    assert.throws(() => validateRepo(missingLogo), /Missing required asset plugin\.json:logo/);

    const emptyLogo = createFullValidRepo(makeTempDir());
    fs.writeFileSync(path.join(emptyLogo, 'assets', 'logo.png'), Buffer.alloc(0));
    assert.throws(() => validateRepo(emptyLogo), /Asset file plugin\.json:logo must not be empty/);
  });
});

describe('strict YAML frontmatter negative assertions', () => {
  it('rejects missing fences, invalid required fields, and strict-subset YAML errors', () => {
    const cases = [
      ['no opening fence', 'name: sample-skill\n---\n', /opening ---/],
      ['no closing fence', '---\nname: sample-skill\ndescription: x\n', /closing ---/],
      ['name mismatch', '---\nname: other\ndescription: x\nlicense: MIT\ndisable-model-invocation: true\n---', /must match directory name/],
      ['license mismatch', '---\nname: sample-skill\ndescription: x\nlicense: ISC\ndisable-model-invocation: true\n---', /"license"/],
      ['empty description', '---\nname: sample-skill\ndescription: "  "\nlicense: MIT\ndisable-model-invocation: true\n---', /"description"/],
      ['disable-model-invocation false', '---\nname: sample-skill\ndescription: x\nlicense: MIT\ndisable-model-invocation: false\n---', /disable-model-invocation/],
      ['anchor indicator', '---\nname: sample-skill\ndescription: &a text\nlicense: MIT\ndisable-model-invocation: true\n---', /YAML indicator/],
      ['alias indicator', '---\nname: sample-skill\ndescription: *a\nlicense: MIT\ndisable-model-invocation: true\n---', /YAML indicator/],
      ['tag indicator', '---\nname: sample-skill\ndescription: !str x\nlicense: MIT\ndisable-model-invocation: true\n---', /YAML indicator/],
      ['flow map', '---\nname: sample-skill\ndescription: {a: 1}\nlicense: MIT\ndisable-model-invocation: true\n---', /YAML indicator/],
      ['flow seq', '---\nname: sample-skill\ndescription: [a, b]\nlicense: MIT\ndisable-model-invocation: true\n---', /YAML indicator/],
      ['unquoted colon-space', '---\nname: sample-skill\ndescription: Use when: user asks\nlicense: MIT\ndisable-model-invocation: true\n---', /Unquoted ": "/],
      ['nested mapping', '---\nname: sample-skill\ndescription:\n  nested: yes\nlicense: MIT\ndisable-model-invocation: true\n---', /Empty value or nested/],
      ['block sequence', '---\nname: sample-skill\ndescription: x\n- item\nlicense: MIT\ndisable-model-invocation: true\n---', /Malformed frontmatter/],
      ['tab indent', '---\nname: sample-skill\ndescription: >\n\tline\nlicense: MIT\ndisable-model-invocation: true\n---', /Tab indentation/],
      ['duplicate key', '---\nname: sample-skill\ndescription: a\ndescription: b\nlicense: MIT\ndisable-model-invocation: true\n---', /Duplicate frontmatter key/],
      ['orphan indent', '---\nname: sample-skill\n  orphan: x\ndescription: x\nlicense: MIT\ndisable-model-invocation: true\n---', /Unexpected indentation/],
      ['malformed line', '---\nname: sample-skill\njust-garbage\ndescription: x\nlicense: MIT\ndisable-model-invocation: true\n---', /Malformed frontmatter/],
      ['unclosed quote', '---\nname: sample-skill\ndescription: "oops\nlicense: MIT\ndisable-model-invocation: true\n---', /Unterminated/],
      ['trailing text after quote', '---\nname: sample-skill\ndescription: "ok" extra\nlicense: MIT\ndisable-model-invocation: true\n---', /Trailing text/],
      ['block header |2', '---\nname: sample-skill\ndescription: |2\n  line\nlicense: MIT\ndisable-model-invocation: true\n---', /Invalid block scalar header/],
      ['block header >-4', '---\nname: sample-skill\ndescription: >-4\n  line\nlicense: MIT\ndisable-model-invocation: true\n---', /Invalid block scalar header/],
      ['under-indented block line', '---\nname: sample-skill\ndescription: >\n    first\n  second\nlicense: MIT\ndisable-model-invocation: true\n---', /Inconsistent block scalar indentation/],
      ['tab continuation in quoted scalar', '---\nname: sample-skill\ndescription: "line 1\n\tline 2"\nlicense: MIT\ndisable-model-invocation: true\n---', /Tab indentation/],
      ['tab after colon', '---\nname: sample-skill\ndescription:\t"value"\nlicense: MIT\ndisable-model-invocation: true\n---', /Invalid frontmatter syntax/],
    ];
    for (const [label, fm, expected] of cases) {
      const dir = createSkill(makeTempDir('yaml-bad-'), 'sample-skill', { fm });
      assert.throws(() => validateSkillDir(dir), expected, label);
    }
  });
});

describe('path boundary, PLANNER_TERMS, --warn-skill-lines, and CLI assertions', () => {
  it('rejects missing, empty, or non-directory skills/ and shared/ roots and stray files under skills/', () => {
    const noSkills = makeTempDir('no-skills-');
    createValidManifests(noSkills);
    assert.throws(() => validateRepo(noSkills), /Missing required skills directory/);

    const skillsFile = makeTempDir('skills-file-');
    createValidManifests(skillsFile);
    writeFile(path.join(skillsFile, 'skills'), 'not a dir');
    assert.throws(() => validateRepo(skillsFile), /Expected skills to be a directory/);

    const emptySkills = makeTempDir('empty-skills-');
    createValidManifests(emptySkills);
    fs.mkdirSync(path.join(emptySkills, 'skills'));
    assert.throws(() => validateRepo(emptySkills), /Skills directory must not be empty/);

    const missingReq = makeTempDir('missing-req-');
    createValidManifests(missingReq);
    createSkill(path.join(missingReq, 'skills'), 'other-skill');
    assert.throws(() => validateRepo(missingReq), /Missing required skill directory: skills\/go-ahead/);

    const missingDebate = makeTempDir('missing-debate-');
    createValidManifests(missingDebate);
    createSkill(path.join(missingDebate, 'skills'), 'go-ahead');
    createSkill(path.join(missingDebate, 'skills'), 'land');
    assert.throws(() => validateRepo(missingDebate), /Missing required skill directory: skills\/debate/);

    const missingJury = makeTempDir('missing-jury-');
    createValidManifests(missingJury);
    createSkill(path.join(missingJury, 'skills'), 'go-ahead');
    createSkill(path.join(missingJury, 'skills'), 'land');
    createSkill(path.join(missingJury, 'skills'), 'debate');
    createSkill(path.join(missingJury, 'skills'), 'hill-climb');
    assert.throws(() => validateRepo(missingJury), /Missing required skill directory: skills\/jury/);

    const missingHillClimb = makeTempDir('missing-hill-climb-');
    createValidManifests(missingHillClimb);
    createSkill(path.join(missingHillClimb, 'skills'), 'go-ahead');
    createSkill(path.join(missingHillClimb, 'skills'), 'land');
    createSkill(path.join(missingHillClimb, 'skills'), 'debate');
    createSkill(path.join(missingHillClimb, 'skills'), 'jury');
    assert.throws(() => validateRepo(missingHillClimb), /Missing required skill directory: skills\/hill-climb/);

    const missingTeachMe = makeTempDir('missing-teach-me-');
    createValidManifests(missingTeachMe);
    createSkill(path.join(missingTeachMe, 'skills'), 'go-ahead');
    createSkill(path.join(missingTeachMe, 'skills'), 'land');
    createSkill(path.join(missingTeachMe, 'skills'), 'debate');
    createSkill(path.join(missingTeachMe, 'skills'), 'jury');
    createSkill(path.join(missingTeachMe, 'skills'), 'hill-climb');
    assert.throws(() => validateRepo(missingTeachMe), /Missing required skill directory: skills\/teach-me/);

    const sharedFile = createFullValidRepo(makeTempDir('shared-file-'), { withShared: false });
    writeFile(path.join(sharedFile, 'shared'), 'not a dir');
    assert.throws(() => validateRepo(sharedFile), /Expected shared to be a directory/);

    for (const [label, content, expected] of [
      ['empty stray', '  \n', /must not be empty/],
      ['planner term stray', 'Mentions to-tickets here.\n', /Planner-only term/],
      ['forbidden path stray', 'See ../secret.md\n', /Forbidden relative path/],
      ['local ref stray', 'See ./references/foo.md\n', /Forbidden \.\/references\/ path/],
    ]) {
      const root = createFullValidRepo(makeTempDir('stray-skill-'));
      writeFile(path.join(root, 'skills', 'stray.md'), content);
      assert.throws(() => validateRepo(root), expected, label);
    }
  });

  it('rejects invalid shared/references, ./references, and forbidden relative path variants', () => {
    const badInSkill = [
      ['shared\\references\\foo.md', /Invalid shared\/references path/],
      ['shared/references\\foo.md', /Invalid shared\/references path/],
      ['Shared/references/foo.md', /Invalid shared\/references path/],
      ['shared/references\nnext line', /Invalid shared\/references path/],
      ['other/shared/references/foo.md', /Invalid shared\/references\/ prefix/],
      ['./shared/references/foo.md', /Invalid shared\/references\/ prefix/],
      ['/shared/references/foo.md', /Invalid shared\/references\/ prefix/],
      ['../shared/references/foo.md', /Invalid shared\/references\/ prefix/],
      ['../../other/shared/references/foo.md', /Invalid shared\/references\/ prefix/],
      ['../../../shared/references/foo.md', /Invalid shared\/references\/ prefix/],
      ['../../shared/references/', /Invalid shared\/references\/ pointer/],
      ['shared/references/sub/foo.md', /Invalid shared\/references\/ pointer/],
      ['shared/references/../x.md', /Invalid shared\/references\/ pointer/],
      ['shared/references/foo.md/extra', /Invalid shared\/references\/ pointer/],
      ['shared/references/foo.md.bak', /Invalid shared\/references\/ pointer/],
      ['shared/references/*.md', /Invalid shared\/references\/ pointer/],
      ['shared/references/<file>.md', /Invalid shared\/references\/ pointer/],
      ['shared/references/.hidden', /Invalid shared\/references\/ pointer/],
      ['shared/references/..', /Invalid shared\/references\/ pointer/],
      ['shared/references/missing.md', /Missing required file shared\/references\/missing\.md/],
      ['.\\references\\missing.md', /Forbidden backslash/],
      ['./references\\missing.md', /Forbidden backslash/],
      ['./references/sample.md.bak', /Invalid \.\/references\/ path/],
      ['./references/../outside.md', /Invalid \.\/references\/ path/],
      ['../other.md', /Forbidden relative path/],
      ['./scripts/validate-repo.mjs', /Forbidden relative path/],
      ['references/sample.md', /Forbidden relative path/],
      ['scripts/helper.mjs', /Forbidden relative path/],
    ];
    for (const [snippet, expected] of badInSkill) {
      const root = createFullValidRepo(makeTempDir('bad-path-'));
      createSkill(path.join(root, 'skills'), 'go-ahead', { body: `See ${snippet}` });
      assert.throws(() => validateRepo(root), expected, `Expected failure in SKILL.md for: ${snippet}`);
    }

    const refParent = createFullValidRepo(makeTempDir('bad-ref-parent-'));
    createSkill(path.join(refParent, 'skills'), 'go-ahead', { refBody: 'See ../../shared/references/foo.md\n' });
    assert.throws(() => validateRepo(refParent), /only allowed in SKILL\.md/);

    const sharedParent = createFullValidRepo(makeTempDir('bad-shared-parent-'));
    writeFile(path.join(sharedParent, 'shared', 'references', 'bad.md'), 'See ../../shared/references/foo.md\n');
    assert.throws(() => validateRepo(sharedParent), /only allowed in SKILL\.md/);

    const sharedLocalRef = createFullValidRepo(makeTempDir('bad-shared-local-'));
    writeFile(path.join(sharedLocalRef, 'shared', 'references', 'bad.md'), 'See ./references/foo.md\n');
    assert.throws(() => validateRepo(sharedLocalRef), /Forbidden \.\/references\/ path/);

    const sharedBackslashRef = createFullValidRepo(makeTempDir('bad-shared-bs-'));
    writeFile(path.join(sharedBackslashRef, 'shared', 'references', 'bad.md'), 'See .\\references\\foo.md\n');
    assert.throws(() => validateRepo(sharedBackslashRef), /Forbidden \.\/references\/ path/);

    const missingSharedDir = createFullValidRepo(makeTempDir('missing-shared-'), { withShared: false });
    createSkill(path.join(missingSharedDir, 'skills'), 'go-ahead', { body: 'See shared/references/foo.md' });
    assert.throws(() => validateRepo(missingSharedDir), /Missing required file/);
    assert.throws(() => validateSkillDir(path.join(missingSharedDir, 'skills', 'go-ahead')), /Missing required file/);
  });

  it('rejects invalid shared/scripts pointers, *.test.mjs references, traversal, and planner terms in shared/scripts/', () => {
    const badScripts = [
      ['shared\\scripts\\helper.mjs', /Invalid shared\/scripts path/],
      ['Shared/scripts/helper.mjs', /Invalid shared\/scripts path/],
      ['shared/scripts/missing.mjs', /Missing required file shared\/scripts\/missing\.mjs/],
      ['shared/scripts/helper.test.mjs', /Test script pointer/],
      ['../../shared/scripts/', /Invalid shared\/scripts\/ pointer/],
      ['shared/scripts/../foo.mjs', /Invalid shared\/scripts\/ pointer/],
      ['shared/scripts/nested/helper.mjs', /Invalid shared\/scripts\/ pointer/],
      ['shared/scripts/helper.js', /Invalid shared\/scripts\/ pointer/],
    ];
    for (const [snippet, expected] of badScripts) {
      const root = createFullValidRepo(makeTempDir('bad-script-'));
      writeFile(path.join(root, 'shared', 'scripts', 'helper.mjs'), 'export const ok = true;\n');
      writeFile(path.join(root, 'shared', 'scripts', 'helper.test.mjs'), 'export const t = true;\n');
      createSkill(path.join(root, 'skills'), 'go-ahead', { body: `Run ${snippet}` });
      assert.throws(() => validateRepo(root), expected, `Expected failure for: ${snippet}`);
    }

    const refParent = createFullValidRepo(makeTempDir('bad-script-ref-parent-'));
    writeFile(path.join(refParent, 'shared', 'scripts', 'helper.mjs'), 'export const ok = true;\n');
    createSkill(path.join(refParent, 'skills'), 'go-ahead', { refBody: 'Run ../../shared/scripts/helper.mjs\n' });
    assert.throws(() => validateRepo(refParent), /only allowed in SKILL\.md/);

    const sharedParent = createFullValidRepo(makeTempDir('bad-script-shared-parent-'));
    writeFile(path.join(sharedParent, 'shared', 'scripts', 'helper.mjs'), 'export const ok = true;\n');
    writeFile(path.join(sharedParent, 'shared', 'references', 'bad.md'), 'Run ../../shared/scripts/helper.mjs\n');
    assert.throws(() => validateRepo(sharedParent), /only allowed in SKILL\.md/);

    const plannerInScript = createFullValidRepo(makeTempDir('pt-script-'));
    writeFile(path.join(plannerInScript, 'shared', 'scripts', 'bad.mjs'), '// mentions to-spec\n');
    assert.throws(() => validateRepo(plannerInScript), /Planner-only term/);
  });

  it('rejects invalid shared/templates pointers, traversal, subdirectories, disallowed extensions, and planner terms', () => {
    const badTemplates = [
      ['shared\\templates\\guide.md', /Invalid shared\/templates path/],
      ['Shared/templates/guide.md', /Invalid shared\/templates path/],
      ['shared/templates/missing.md', /Missing required file shared\/templates\/missing\.md/],
      ['../../shared/templates/', /Invalid shared\/templates\/ pointer/],
      ['shared/templates/../foo.md', /Invalid shared\/templates\/ pointer/],
      ['shared/templates/sub/foo.md', /Invalid shared\/templates\/ pointer/],
      ['shared/templates/foo.txt', /Invalid shared\/templates\/ pointer/],
      ['shared/templates/foo.mjs', /Invalid shared\/templates\/ pointer/],
    ];
    for (const [snippet, expected] of badTemplates) {
      const root = createFullValidRepo(makeTempDir('bad-template-'));
      writeFile(path.join(root, 'shared', 'templates', 'guide.md'), '# Guide\n');
      writeFile(path.join(root, 'shared', 'templates', 'sub', 'foo.md'), '# Nested\n');
      writeFile(path.join(root, 'shared', 'templates', 'foo.txt'), 'plain text\n');
      writeFile(path.join(root, 'shared', 'templates', 'foo.mjs'), 'export const x = 1;\n');
      createSkill(path.join(root, 'skills'), 'go-ahead', { body: `See ${snippet}` });
      assert.throws(() => validateRepo(root), expected, `Expected failure for: ${snippet}`);
    }

    const refParent = createFullValidRepo(makeTempDir('bad-template-ref-parent-'));
    writeFile(path.join(refParent, 'shared', 'templates', 'guide.md'), '# Guide\n');
    createSkill(path.join(refParent, 'skills'), 'go-ahead', { refBody: 'See ../../shared/templates/guide.md\n' });
    assert.throws(() => validateRepo(refParent), /only allowed in SKILL\.md/);

    const plannerInTemplateMd = createFullValidRepo(makeTempDir('pt-template-md-'));
    writeFile(path.join(plannerInTemplateMd, 'shared', 'templates', 'bad.md'), 'Uses to-spec here.\n');
    assert.throws(() => validateRepo(plannerInTemplateMd), /Planner-only term/);

    const plannerInTemplateJson = createFullValidRepo(makeTempDir('pt-template-json-'));
    writeFile(path.join(plannerInTemplateJson, 'shared', 'templates', 'bad.json'), '{"note":"wayfinder"}\n');
    assert.throws(() => validateRepo(plannerInTemplateJson), /Planner-only term/);
  });

  it('rejects every PLANNER_TERMS hit in skills/ (including non-.md) and shared/ while isolating --skill-dir', () => {
    for (const term of PLANNER_TERMS) {
      const rSkill = createFullValidRepo(makeTempDir('pt-skill-'));
      createSkill(path.join(rSkill, 'skills'), 'go-ahead', { body: `Uses ${term} here.` });
      assert.throws(() => validateRepo(rSkill), /Planner-only term/, term);
      assert.throws(() => validateSkillDir(path.join(rSkill, 'skills', 'go-ahead')), /Planner-only term/, term);

      const rRef = createFullValidRepo(makeTempDir('pt-ref-'));
      createSkill(path.join(rRef, 'skills'), 'go-ahead', { refBody: `Uses ${term} here.\n` });
      assert.throws(() => validateRepo(rRef), /Planner-only term/, term);

      const rShared = createFullValidRepo(makeTempDir('pt-shared-'));
      writeFile(path.join(rShared, 'shared', 'references', 'bad.md'), `Uses ${term} here.\n`);
      assert.throws(() => validateRepo(rShared), /Planner-only term/, term);
      // validateSkillDir scans <skillDir>/** only, never unrelated <repoRoot>/shared/**
      assert.equal(validateSkillDir(path.join(rShared, 'skills', 'go-ahead')).skillName, 'go-ahead', term);
    }

    const rSkillTxt = createFullValidRepo(makeTempDir('pt-skill-txt-'));
    writeFile(path.join(rSkillTxt, 'skills', 'go-ahead', 'notes.txt'), 'Uses to-spec here.\n');
    assert.throws(() => validateRepo(rSkillTxt), /Planner-only term/);

    const rSharedTxt = createFullValidRepo(makeTempDir('pt-shared-txt-'));
    writeFile(path.join(rSharedTxt, 'shared', 'references', 'notes.txt'), 'Uses wayfinder here.\n');
    assert.throws(() => validateRepo(rSharedTxt), /Planner-only term/);
  });

  it('forwards explicit --root with --skill-dir and handles --warn-skill-lines boundaries and errors', () => {
    const root = createFullValidRepo(makeTempDir('warn-lines-'));
    const externalParent = makeTempDir('ext-skill-');
    const externalSkill = createSkill(externalParent, 'ext-skill', { body: 'See shared/references/foo.md.' });
    assert.notEqual(runCli(['--skill-dir', externalSkill]).status, 0);
    assert.equal(runCli(['--skill-dir', externalSkill, '--root', root]).status, 0);

    const fm = '---\nname: go-ahead\ndescription: "Sample."\nlicense: MIT\ndisable-model-invocation: true\n---';
    const body54 = Array.from({ length: 54 }, (_, i) => `Line ${i + 1}`).join('\n');
    // 6 FM lines + 54 body lines = 60 logical lines ending in \n (LF and CRLF)
    writeFile(path.join(root, 'skills', 'go-ahead', 'SKILL.md'), `${fm}\n${body54}\n`);
    const silent60 = runCli(['--root', root, '--warn-skill-lines', '60']);
    assert.equal(silent60.status, 0, silent60.stderr);
    assert.equal(silent60.stderr, '');

    writeFile(path.join(root, 'skills', 'go-ahead', 'SKILL.md'), `${fm}\n${body54}\n`.replace(/\n/g, '\r\n'));
    const silentCrlf = runCli(['--root', root, '--warn-skill-lines', '60']);
    assert.equal(silentCrlf.status, 0, silentCrlf.stderr);
    assert.equal(silentCrlf.stderr, '');

    const omitted = runCli(['--root', root]);
    assert.equal(omitted.status, 0);
    assert.equal(omitted.stderr, '');

    // Double trailing newline strips only one \n -> 61 logical lines
    writeFile(path.join(root, 'skills', 'go-ahead', 'SKILL.md'), `${fm}\n${body54}\n\n`);
    const warnDoubleNl = runCli(['--root', root, '--warn-skill-lines', '60']);
    assert.equal(warnDoubleNl.status, 0);
    assert.match(warnDoubleNl.stderr, /Warning: go-ahead\/SKILL\.md has 61 lines \(budget: 60\)/);

    const warnSkillDir = runCli(['--skill-dir', path.join(root, 'skills', 'go-ahead'), '--warn-skill-lines', '60']);
    assert.equal(warnSkillDir.status, 0);
    assert.match(warnSkillDir.stderr, /Warning: go-ahead\/SKILL\.md has 61 lines \(budget: 60\)/);

    for (const bad of ['0', '-5', 'abc', '1.5']) {
      assert.notEqual(runCli(['--root', root, '--warn-skill-lines', bad]).status, 0, bad);
    }
    assert.throws(() => validateRepo(root, { warnSkillLines: 0 }), /Invalid --warn-skill-lines/);
    assert.throws(() => validateSkillDir(path.join(root, 'skills', 'go-ahead'), { warnSkillLines: 1.5 }), /Invalid --warn-skill-lines/);
    assert.notEqual(runCli(['--root', root, '--warn-skill-lines']).status, 0);
    assert.notEqual(runCli(['--unknown-flag']).status, 0);
  });

  it('requires skills/land and enforces shared pointer rules for land and land-loop.md', () => {
    const missingLand = makeTempDir('missing-land-');
    createValidManifests(missingLand);
    createSkill(path.join(missingLand, 'skills'), 'go-ahead');
    assert.throws(() => validateRepo(missingLand), /Missing required skill directory: skills\/land/);

    const validLandRepo = createFullValidRepo(makeTempDir('valid-land-'));
    writeFile(path.join(validLandRepo, 'shared', 'references', 'land-loop.md'), 'Run `shared/scripts/check-auto-merge.mjs` and read `shared/templates/CODING_STANDARDS.md`.\n');
    writeFile(path.join(validLandRepo, 'shared', 'scripts', 'check-auto-merge.mjs'), 'export const ok = true;\n');
    writeFile(path.join(validLandRepo, 'shared', 'templates', 'CODING_STANDARDS.md'), '# Standards\n');
    createSkill(path.join(validLandRepo, 'skills'), 'land', {
      body: 'Read `../../shared/references/land-loop.md`.',
    });

    const repoRes = validateRepo(validLandRepo);
    assert.deepEqual(repoRes.validatedSkills, [...REQUIRED_SKILLS].sort());
    assert.equal(validateSkillDir(path.join(validLandRepo, 'skills', 'land')).skillName, 'land');

    const badLandLoop = createFullValidRepo(makeTempDir('bad-land-loop-'));
    writeFile(path.join(badLandLoop, 'shared', 'references', 'land-loop.md'), 'Bad pointer `../../shared/scripts/check-auto-merge.mjs`.\n');
    writeFile(path.join(badLandLoop, 'shared', 'scripts', 'check-auto-merge.mjs'), 'export const ok = true;\n');
    assert.throws(() => validateRepo(badLandLoop), /only allowed in SKILL\.md/);
  });
});

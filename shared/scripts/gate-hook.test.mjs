import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLANNER_TERMS } from '../../scripts/validate-repo.mjs';
import { loadPrePushShim, resolveGateCommand, runInstallHook } from './gate-hook.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const GATE_HOOK_PATH = path.join(__dirname, 'gate-hook.mjs');
const TEMPLATES_DIR = path.join(REPO_ROOT, 'shared', 'templates');

const ZERO_SHA1 = '0'.repeat(40);
const NONZERO_SHA1 = 'a'.repeat(40);
const ZERO_SHA256 = '0'.repeat(64);
const NONZERO_SHA256 = 'b'.repeat(64);

const tempDirs = [];

function makeTempDir(prefix = 'gate-hook-test-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function git(args, cwd, env = {}) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...env,
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function initGitRepo({ withCommit = true, objectFormat = null } = {}) {
  const dir = makeTempDir('gate-hook-repo-');
  const initArgs = objectFormat ? ['init', `--object-format=${objectFormat}`] : ['init'];
  git(initArgs, dir);
  git(['config', 'core.autocrlf', 'false'], dir);
  if (withCommit) {
    fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
    git(['add', 'README.md'], dir);
    git(['commit', '-m', 'initial'], dir);
  }
  return dir;
}

function writeHelperScript(dir, name, code) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, code, 'utf8');
  return `"${process.execPath}" "${filePath}"`;
}

function runCli(args, { cwd = REPO_ROOT, stdin = '', env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      ...env,
    };
    if (!Object.hasOwn(env, 'KINASR_GATE_CMD')) {
      delete childEnv.KINASR_GATE_CMD;
    }
    if (env.KINASR_GATE_CMD === undefined && Object.hasOwn(env, 'KINASR_GATE_CMD')) {
      delete childEnv.KINASR_GATE_CMD;
    }

    const child = spawn(process.execPath, [GATE_HOOK_PATH, ...args], {
      cwd,
      env: childEnv,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.stdin.on('error', () => {
      // Child may close stdin early on >1 MiB overflow rejection.
    });
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({ status, stdout, stderr });
    });

    if (stdin !== '') {
      child.stdin.end(stdin);
    } else {
      child.stdin.end();
    }
  });
}

function hasSh() {
  const res = spawnSync('sh', ['-c', 'exit 0'], { windowsHide: true });
  return res.status === 0;
}

describe('gate-hook run', () => {
  test('passes with exact schema 1 JSON envelope', async () => {
    const repo = initGitRepo();
    const cmd = writeHelperScript(makeTempDir(), 'pass.mjs', 'console.log("all good");\n');
    const res = await runCli(['run', '--cwd', repo, '--cmd', cmd, '--json']);

    assert.equal(res.status, 0);
    assert.equal(res.stderr, '');
    const data = JSON.parse(res.stdout);
    assert.equal(data.schema, 1);
    assert.equal(data.check, 'gate-hook');
    assert.equal(data.status, 'PASS');
    assert.equal(data.base, null);
    assert.equal(data.head, null);
    assert.equal(data.command, cmd);
    assert.equal(data.exitCode, 0);
    assert.equal(typeof data.durationMs, 'number');
    assert.match(data.logTail, /all good/);
    assert.deepEqual(data.findings, []);
    assert.equal(data.totalFindings, 0);
    assert.equal(data.truncated, false);
    assert.equal(data.error, null);
  });

  test('fails with exit 1, ANSI-stripped logTail, and GATE_FAILED finding', async () => {
    const repo = initGitRepo();
    const cmd = writeHelperScript(
      makeTempDir(),
      'fail.mjs',
      'console.error("\\x1b[31mboom failure\\x1b[0m"); process.exit(2);\n',
    );
    const res = await runCli(['run', '--cwd', repo, '--cmd', cmd, '--json']);

    assert.equal(res.status, 1);
    const data = JSON.parse(res.stdout);
    assert.equal(data.status, 'FAIL');
    assert.equal(data.exitCode, 2);
    assert.equal(data.findings.length, 1);
    assert.deepEqual(data.findings[0].code, 'GATE_FAILED');
    assert.equal(data.findings[0].path, null);
    assert.match(data.logTail, /boom failure/);
    assert.doesNotMatch(data.logTail, /\x1b\[/);
  });

  test('returns exit 4 (ERROR) when runner is missing', async () => {
    const repo = initGitRepo();
    const res = await runCli([
      'run',
      '--cwd',
      repo,
      '--cmd',
      'definitely-nonexistent-gate-runner-xyz-54',
      '--json',
    ]);

    assert.equal(res.status, 4);
    const data = JSON.parse(res.stdout);
    assert.equal(data.status, 'ERROR');
    assert.equal(data.error.code, 'RUNNER_NOT_FOUND');
    assert.deepEqual(data.findings, []);
  });

  test('rejects empty --cmd with exit 4 across all subcommands', async () => {
    const repo = initGitRepo();
    for (const args of [
      ['run', '--cwd', repo, '--cmd', ''],
      ['run', '--cwd', repo, '--cmd', '   ', '--json'],
      ['claude-stop', '--cwd', repo, '--cmd', ''],
      ['pre-push', '--cwd', repo, '--cmd', ''],
      ['install-hook', '--cwd', repo, '--cmd', ''],
      ['install-hook', '--print', '--cmd', ''],
    ]) {
      const res = await runCli(args);
      assert.equal(res.status, 4, `expected exit 4 for ${args.join(' ')}`);
    }
  });

  test('enforces gateCmd precedence: --cmd > KINASR_GATE_CMD > git config > config.gateCmd', async () => {
    const repo = initGitRepo();
    const scriptsDir = makeTempDir();
    const cliCmd = writeHelperScript(scriptsDir, 'cli.mjs', 'console.log("FROM_CLI");\n');
    const envCmd = writeHelperScript(scriptsDir, 'env.mjs', 'console.log("FROM_ENV");\n');
    const gitCmd = writeHelperScript(scriptsDir, 'git.mjs', 'console.log("FROM_GIT");\n');
    const cfgCmd = writeHelperScript(scriptsDir, 'cfg.mjs', 'console.log("FROM_CFG");\n');
    const cfgPath = path.join(scriptsDir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ gateCmd: cfgCmd }), 'utf8');

    const rCfg = await runCli(['run', '--cwd', repo, '--config', cfgPath, '--json']);
    assert.equal(rCfg.status, 0);
    assert.match(JSON.parse(rCfg.stdout).logTail, /FROM_CFG/);

    git(['config', '--local', 'kinasr.gateCmd', gitCmd], repo);
    const rGit = await runCli(['run', '--cwd', repo, '--config', cfgPath, '--json']);
    assert.equal(rGit.status, 0);
    assert.match(JSON.parse(rGit.stdout).logTail, /FROM_GIT/);

    const rEmptyEnv = await runCli(['run', '--cwd', repo, '--config', cfgPath, '--json'], {
      env: { KINASR_GATE_CMD: '   ' },
    });
    assert.equal(rEmptyEnv.status, 0);
    assert.match(JSON.parse(rEmptyEnv.stdout).logTail, /FROM_GIT/);

    const rEnv = await runCli(['run', '--cwd', repo, '--config', cfgPath, '--json'], {
      env: { KINASR_GATE_CMD: envCmd },
    });
    assert.equal(rEnv.status, 0);
    assert.match(JSON.parse(rEnv.stdout).logTail, /FROM_ENV/);

    const rCli = await runCli(['run', '--cwd', repo, '--cmd', cliCmd, '--config', cfgPath, '--json'], {
      env: { KINASR_GATE_CMD: envCmd },
    });
    assert.equal(rCli.status, 0);
    assert.match(JSON.parse(rCli.stdout).logTail, /FROM_CLI/);
  });

  test('resolveGateCommand auto-detects runners in deterministic precedence order', () => {
    const emptyRepo = initGitRepo();
    assert.equal(resolveGateCommand({ repoRoot: emptyRepo, env: {} }), 'npm run gate');

    // Each Python marker resolves to pytest.
    for (const marker of ['pyproject.toml', 'pytest.ini', 'setup.cfg', 'setup.py']) {
      const pyDir = initGitRepo();
      fs.writeFileSync(path.join(pyDir, marker), '# python marker\n', 'utf8');
      assert.equal(resolveGateCommand({ repoRoot: pyDir, env: {} }), 'pytest', marker);
    }

    // Precedence: go.mod > Python markers.
    const polyDir = initGitRepo();
    fs.writeFileSync(path.join(polyDir, 'pyproject.toml'), '[project]\n', 'utf8');
    assert.equal(resolveGateCommand({ repoRoot: polyDir, env: {} }), 'pytest');
    fs.writeFileSync(path.join(polyDir, 'go.mod'), 'module example.com/demo\n', 'utf8');
    assert.equal(resolveGateCommand({ repoRoot: polyDir, env: {} }), 'go test ./...');

    // Precedence: Cargo.toml > go.mod.
    fs.writeFileSync(path.join(polyDir, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8');
    assert.equal(resolveGateCommand({ repoRoot: polyDir, env: {} }), 'cargo test');

    // Placeholder npm test script is ignored and falls through to Cargo.toml.
    fs.writeFileSync(
      path.join(polyDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
      'utf8',
    );
    assert.equal(resolveGateCommand({ repoRoot: polyDir, env: {} }), 'cargo test');

    // Placeholder npm test with no other markers falls back to npm run gate.
    const placeholderOnly = initGitRepo();
    fs.writeFileSync(
      path.join(placeholderOnly, 'package.json'),
      JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
      'utf8',
    );
    assert.equal(resolveGateCommand({ repoRoot: placeholderOnly, env: {} }), 'npm run gate');

    // Malformed package.json falls through cleanly to later rules.
    fs.writeFileSync(path.join(polyDir, 'package.json'), '{not valid json', 'utf8');
    assert.equal(resolveGateCommand({ repoRoot: polyDir, env: {} }), 'cargo test');

    // Real scripts.test beats Cargo.toml; scripts.gate beats scripts.test.
    fs.writeFileSync(
      path.join(polyDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'node --test' } }),
      'utf8',
    );
    assert.equal(resolveGateCommand({ repoRoot: polyDir, env: {} }), 'npm test');

    fs.writeFileSync(
      path.join(polyDir, 'package.json'),
      JSON.stringify({ scripts: { gate: 'node --test && npm run lint', test: 'node --test' } }),
      'utf8',
    );
    assert.equal(resolveGateCommand({ repoRoot: polyDir, env: {} }), 'npm run gate');

    // Blank scripts.gate falls through to scripts.test.
    fs.writeFileSync(
      path.join(polyDir, 'package.json'),
      JSON.stringify({ scripts: { gate: '   ', test: 'vitest run' } }),
      'utf8',
    );
    assert.equal(resolveGateCommand({ repoRoot: polyDir, env: {} }), 'npm test');

    // Explicit overrides still win over auto-detection.
    assert.equal(
      resolveGateCommand({ repoRoot: polyDir, env: {}, config: { gateCmd: 'custom-cfg' } }),
      'custom-cfg',
    );
    git(['config', '--local', 'kinasr.gateCmd', 'custom-git'], polyDir);
    assert.equal(
      resolveGateCommand({ repoRoot: polyDir, env: {}, config: { gateCmd: 'custom-cfg' } }),
      'custom-git',
    );
    assert.equal(
      resolveGateCommand({
        repoRoot: polyDir,
        env: { KINASR_GATE_CMD: 'custom-env' },
        config: { gateCmd: 'custom-cfg' },
      }),
      'custom-env',
    );
    assert.equal(
      resolveGateCommand({
        cliCmd: 'custom-cli',
        repoRoot: polyDir,
        env: { KINASR_GATE_CMD: 'custom-env' },
        config: { gateCmd: 'custom-cfg' },
      }),
      'custom-cli',
    );
  });

  test('runs outside a git repo only when --cmd is explicit', async () => {
    const nonGit = makeTempDir('non-git-');
    const cmd = writeHelperScript(nonGit, 'ok.mjs', 'console.log("OUTSIDE_OK");\n');

    const okRes = await runCli(['run', '--cwd', nonGit, '--cmd', cmd, '--json']);
    assert.equal(okRes.status, 0);
    assert.match(JSON.parse(okRes.stdout).logTail, /OUTSIDE_OK/);

    const errRes = await runCli(['run', '--cwd', nonGit, '--json']);
    assert.equal(errRes.status, 4);
    assert.equal(JSON.parse(errRes.stdout).error.code, 'NOT_A_GIT_REPO');
  });

  test('rejects --json on non-run subcommands', async () => {
    const repo = initGitRepo();
    for (const sub of ['claude-stop', 'pre-push', 'install-hook']) {
      const res = await runCli([sub, '--cwd', repo, '--json']);
      assert.equal(res.status, 4);
    }
  });

  test('enforces --timeout-ms and returns GATE_TIMEOUT (exit 4)', async () => {
    const repo = initGitRepo();
    const slowCmd = writeHelperScript(makeTempDir(), 'slow.mjs', 'setTimeout(() => {}, 10000);\n');
    const res = await runCli(['run', '--cwd', repo, '--cmd', slowCmd, '--timeout-ms', '200', '--json']);
    assert.equal(res.status, 4);
    assert.equal(JSON.parse(res.stdout).error.code, 'GATE_TIMEOUT');

    const bad = await runCli(['run', '--cwd', repo, '--cmd', slowCmd, '--timeout-ms', '0', '--json']);
    assert.equal(bad.status, 4);
    assert.equal(JSON.parse(bad.stdout).error.code, 'INVALID_TIMEOUT');
  });
});

describe('gate-hook claude-stop', () => {
  test('stop_hook_active: true exits 0 immediately without running gate', async () => {
    const repo = initGitRepo();
    const failCmd = writeHelperScript(makeTempDir(), 'fail.mjs', 'process.exit(1);\n');
    const res = await runCli(['claude-stop', '--cwd', repo, '--cmd', failCmd], {
      stdin: JSON.stringify({ stop_hook_active: true }),
    });

    assert.equal(res.status, 0);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
  });

  test('empty stdin runs gate and ignores payload.cwd', async () => {
    const repo = initGitRepo();
    const markerDir = makeTempDir();
    const cmd = writeHelperScript(
      markerDir,
      'record-cwd.mjs',
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(path.join(markerDir, 'cwd.txt'))}, process.cwd());\n`,
    );

    const emptyRes = await runCli(['claude-stop', '--cwd', repo, '--cmd', cmd], { stdin: '' });
    assert.equal(emptyRes.status, 0);
    assert.equal(
      fs.realpathSync.native(fs.readFileSync(path.join(markerDir, 'cwd.txt'), 'utf8')),
      fs.realpathSync.native(repo),
    );

    const bogusCwdRes = await runCli(['claude-stop', '--cwd', repo, '--cmd', cmd, '--no-cache'], {
      stdin: JSON.stringify({ cwd: path.join(markerDir, 'does-not-exist') }),
    });
    assert.equal(bogusCwdRes.status, 0);
    assert.equal(
      fs.realpathSync.native(fs.readFileSync(path.join(markerDir, 'cwd.txt'), 'utf8')),
      fs.realpathSync.native(repo),
    );
  });

  test('rejects invalid JSON, non-object JSON, and >1 MiB stdin with exit 4', async () => {
    const repo = initGitRepo();
    const cmd = writeHelperScript(makeTempDir(), 'ok.mjs', 'process.exit(0);\n');

    for (const bad of ['{invalid', '[]', 'null', '"hello"', '123', 'a'.repeat(1024 * 1024 + 16)]) {
      const res = await runCli(['claude-stop', '--cwd', repo, '--cmd', cmd], { stdin: bad });
      assert.equal(res.status, 4);
      assert.equal(res.stdout, '');
    }
  });

  test('caches clean-tree pass stamp, bypasses with --no-cache, deletes on dirty pass and failure', async () => {
    const repo = initGitRepo();
    const helperDir = makeTempDir();
    const countFile = path.join(helperDir, 'count.txt');
    const passCmd = writeHelperScript(
      helperDir,
      'count-pass.mjs',
      `import fs from 'node:fs'; const f = ${JSON.stringify(countFile)}; const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0; fs.writeFileSync(f, String(n + 1));\n`,
    );
    const failCmd = writeHelperScript(
      helperDir,
      'count-fail.mjs',
      `import fs from 'node:fs'; const f = ${JSON.stringify(countFile)}; const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0; fs.writeFileSync(f, String(n + 1)); console.error('\\x1b[31mstop fail\\x1b[0m'); process.exit(1);\n`,
    );
    const stampPath = path.join(repo, '.git', 'kinasr-gate-stamp.json');

    // First clean-tree run executes gate and creates stamp.
    assert.equal((await runCli(['claude-stop', '--cwd', repo, '--cmd', passCmd])).status, 0);
    assert.equal(fs.readFileSync(countFile, 'utf8'), '1');
    assert.equal(fs.existsSync(stampPath), true);

    // Second clean-tree run with identical HEAD/cmd/Node skips gate.
    assert.equal((await runCli(['claude-stop', '--cwd', repo, '--cmd', passCmd])).status, 0);
    assert.equal(fs.readFileSync(countFile, 'utf8'), '1');

    // --no-cache forces execution.
    assert.equal((await runCli(['claude-stop', '--cwd', repo, '--cmd', passCmd, '--no-cache'])).status, 0);
    assert.equal(fs.readFileSync(countFile, 'utf8'), '2');

    // Dirty-tree pass runs gate and deletes stale stamp.
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'untracked\n', 'utf8');
    assert.equal((await runCli(['claude-stop', '--cwd', repo, '--cmd', passCmd])).status, 0);
    assert.equal(fs.readFileSync(countFile, 'utf8'), '3');
    assert.equal(fs.existsSync(stampPath), false);

    // Restore clean tree, create stamp again, then failure deletes it and returns JSON block on exit 0.
    fs.unlinkSync(path.join(repo, 'dirty.txt'));
    assert.equal((await runCli(['claude-stop', '--cwd', repo, '--cmd', passCmd])).status, 0);
    assert.equal(fs.existsSync(stampPath), true);

    const failRes = await runCli(['claude-stop', '--cwd', repo, '--cmd', failCmd]);
    assert.equal(failRes.status, 0);
    assert.equal(fs.existsSync(stampPath), false);
    const block = JSON.parse(failRes.stdout);
    assert.equal(block.decision, 'block');
    assert.match(block.reason, /stop fail/);
    assert.doesNotMatch(block.reason, /\x1b\[/);
  });

  test('refuses symlinked pass stamp with exit 4', async () => {
    const repo = initGitRepo();
    const target = path.join(makeTempDir(), 'target.json');
    fs.writeFileSync(target, '{}\n', 'utf8');
    const stampPath = path.join(repo, '.git', 'kinasr-gate-stamp.json');
    try {
      fs.symlinkSync(target, stampPath);
    } catch (err) {
      if (process.platform === 'win32' && err?.code === 'EPERM') {
        return;
      }
      throw err;
    }

    const cmd = writeHelperScript(makeTempDir(), 'ok.mjs', 'process.exit(0);\n');
    const res = await runCli(['claude-stop', '--cwd', repo, '--cmd', cmd]);
    assert.equal(res.status, 4);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /symlink/i);
  });

  test('skips stamp read/write on unborn HEAD and outside git repo', async () => {
    const unborn = initGitRepo({ withCommit: false });
    const nonGit = makeTempDir('non-git-stop-');
    const cmd = writeHelperScript(makeTempDir(), 'ok.mjs', 'process.exit(0);\n');

    const unbornRes = await runCli(['claude-stop', '--cwd', unborn, '--cmd', cmd]);
    assert.equal(unbornRes.status, 0);
    assert.equal(fs.existsSync(path.join(unborn, '.git', 'kinasr-gate-stamp.json')), false);

    const nonGitRes = await runCli(['claude-stop', '--cwd', nonGit, '--cmd', cmd]);
    assert.equal(nonGitRes.status, 0);
  });

  test('missing runner exits 4 on stderr with no JSON block', async () => {
    const repo = initGitRepo();
    const res = await runCli([
      'claude-stop',
      '--cwd',
      repo,
      '--cmd',
      'definitely-nonexistent-stop-runner-xyz-54',
    ]);
    assert.equal(res.status, 4);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /RUNNER_NOT_FOUND/);
  });
});

describe('gate-hook pre-push', () => {
  test('accepts 0..2 positionals and rejects 3 with exit 4', async () => {
    const repo = initGitRepo();
    assert.equal((await runCli(['pre-push', '--cwd', repo], { stdin: '' })).status, 0);
    assert.equal((await runCli(['pre-push', 'origin', '--cwd', repo], { stdin: '' })).status, 0);
    assert.equal(
      (await runCli(['pre-push', 'origin', 'https://example.com/repo.git', '--cwd', repo], { stdin: '' })).status,
      0,
    );
    assert.equal(
      (await runCli(['pre-push', 'origin', 'https://example.com/repo.git', 'extra', '--cwd', repo], { stdin: '' })).status,
      4,
    );
  });

  test('skips gate on empty stdin and delete-only updates (SHA-1 & SHA-256)', async () => {
    const repo = initGitRepo();
    const failCmd = writeHelperScript(makeTempDir(), 'fail.mjs', 'process.exit(1);\n');

    assert.equal((await runCli(['pre-push', '--cwd', repo, '--cmd', failCmd], { stdin: '' })).status, 0);
    assert.equal(
      (await runCli(['pre-push', '--cwd', repo, '--cmd', failCmd], {
        stdin: `(delete) ${ZERO_SHA1} refs/heads/old ${NONZERO_SHA1}\n`,
      })).status,
      0,
    );
    assert.equal(
      (await runCli(['pre-push', '--cwd', repo, '--cmd', failCmd], {
        stdin: `(delete) ${ZERO_SHA256} refs/heads/old ${NONZERO_SHA256}\n`,
      })).status,
      0,
    );
  });

  test('runs gate on new branch push (remoteOid zero, localOid non-zero) for SHA-1 and SHA-256', async () => {
    const repo = initGitRepo();
    const failCmd = writeHelperScript(makeTempDir(), 'fail.mjs', 'console.error("gate blocked"); process.exit(1);\n');

    for (const [localOid, remoteOid] of [
      [NONZERO_SHA1, ZERO_SHA1],
      [NONZERO_SHA256, ZERO_SHA256],
    ]) {
      const res = await runCli(['pre-push', 'origin', 'url', '--cwd', repo, '--cmd', failCmd], {
        stdin: `refs/heads/feat ${localOid} refs/heads/feat ${remoteOid}\n`,
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /gate blocked/);
    }
  });

  test('rejects malformed stdin lines and >1 MiB overflow with exit 4', async () => {
    const repo = initGitRepo();
    const cmd = writeHelperScript(makeTempDir(), 'ok.mjs', 'process.exit(0);\n');

    for (const bad of [
      'only two\n',
      '   \n',
      `refs/heads/a nothex refs/heads/a ${NONZERO_SHA1}\n`,
      `refs/heads/a ${'a'.repeat(39)} refs/heads/a ${NONZERO_SHA1}\n`,
      'x'.repeat(1024 * 1024 + 16),
    ]) {
      const res = await runCli(['pre-push', '--cwd', repo, '--cmd', cmd], { stdin: bad });
      assert.equal(res.status, 4);
    }
  });

  test('warns on stderr when working tree is dirty and returns exit 4 on missing runner', async () => {
    const repo = initGitRepo();
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'change\n', 'utf8');
    const passCmd = writeHelperScript(makeTempDir(), 'ok.mjs', 'process.exit(0);\n');
    const update = `refs/heads/main ${NONZERO_SHA1} refs/heads/main ${NONZERO_SHA1}\n`;

    const dirtyRes = await runCli(['pre-push', '--cwd', repo, '--cmd', passCmd], { stdin: update });
    assert.equal(dirtyRes.status, 0);
    assert.match(dirtyRes.stderr, /uncommitted changes/i);

    const missRes = await runCli(
      ['pre-push', '--cwd', repo, '--cmd', 'definitely-nonexistent-prepush-runner-xyz-54'],
      { stdin: update },
    );
    assert.equal(missRes.status, 4);
  });
});

describe('gate-hook install-hook', () => {
  test('loadPrePushShim loads shared/templates/pre-push-gate.sh LF-normalized', () => {
    const templateRaw = fs.readFileSync(path.join(TEMPLATES_DIR, 'pre-push-gate.sh'), 'utf8');
    assert.equal(loadPrePushShim(), templateRaw.replace(/\r\n/g, '\n'));
    assert.equal(loadPrePushShim().includes('\r\n'), false);
  });

  test('--print outputs template outside a git repo', async () => {
    const nonGit = makeTempDir('print-non-git-');
    const res = await runCli(['install-hook', '--print', '--cwd', nonGit]);
    assert.equal(res.status, 0);
    assert.equal(res.stdout, loadPrePushShim());
  });

  test('installs hook, sets local config, and reinstalls idempotently', async () => {
    const repo = initGitRepo();
    const res = await runCli(['install-hook', '--cwd', repo]);
    assert.equal(res.status, 0);

    const hookFile = path.join(repo, '.git', 'hooks', 'pre-push');
    assert.equal(fs.readFileSync(hookFile, 'utf8'), loadPrePushShim());
    if (process.platform !== 'win32') {
      assert.equal((fs.statSync(hookFile).mode & 0o111) !== 0, true);
    }
    assert.equal(
      git(['config', '--local', '--get', 'kinasr.gateHookPath'], repo),
      fs.realpathSync(GATE_HOOK_PATH),
    );
    const cmdLookup = spawnSync('git', ['config', '--local', '--get', 'kinasr.gateCmd'], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(cmdLookup.status, 1);

    // Reinstall with --cmd sets kinasr.gateCmd idempotently.
    const reinstall = await runCli(['install-hook', '--cwd', repo, '--cmd', 'node --test']);
    assert.equal(reinstall.status, 0);
    assert.equal(git(['config', '--local', '--get', 'kinasr.gateCmd'], repo), 'node --test');

    // Flag-like --cmd values starting with '-' are stored verbatim via '--'.
    const flagCmd = await runCli(['install-hook', '--cwd', repo, '--cmd=--not-a-flag']);
    assert.equal(flagCmd.status, 0);
    assert.equal(git(['config', '--local', '--get', 'kinasr.gateCmd'], repo), '--not-a-flag');
  });

  test('refuses security-guard, unrecognized, and symlinked hooks without --force', async () => {
    const repo = initGitRepo();
    const hooksDir = path.join(repo, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookFile = path.join(hooksDir, 'pre-push');

    // security-guard shim
    fs.writeFileSync(hookFile, '#!/usr/bin/env sh\n# kinasr-security-guard-shim\n', 'utf8');
    assert.equal((await runCli(['install-hook', '--cwd', repo])).status, 4);
    assert.equal((await runCli(['install-hook', '--cwd', repo, '--force'])).status, 0);
    assert.equal(fs.readFileSync(hookFile, 'utf8'), loadPrePushShim());

    // unrecognized hook
    fs.writeFileSync(hookFile, '#!/usr/bin/env sh\necho custom\n', 'utf8');
    assert.equal((await runCli(['install-hook', '--cwd', repo])).status, 4);

    // symlinked hook
    const targetFile = path.join(makeTempDir(), 'real-hook.sh');
    fs.writeFileSync(targetFile, '#!/usr/bin/env sh\necho original\n', 'utf8');
    fs.unlinkSync(hookFile);
    try {
      fs.symlinkSync(targetFile, hookFile);
    } catch (err) {
      if (process.platform === 'win32' && err?.code === 'EPERM') {
        return;
      }
      throw err;
    }
    assert.equal((await runCli(['install-hook', '--cwd', repo])).status, 4);
    assert.equal((await runCli(['install-hook', '--cwd', repo, '--force'])).status, 0);
    assert.equal(fs.lstatSync(hookFile).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), '#!/usr/bin/env sh\necho original\n');
  });

  test('rejects empty core.hooksPath and non-local scope without --force', async () => {
    const repo = initGitRepo();
    git(['config', '--local', 'core.hooksPath', ''], repo);
    assert.equal((await runCli(['install-hook', '--cwd', repo])).status, 4);
    assert.equal((await runCli(['install-hook', '--cwd', repo, '--force'])).status, 4);
    git(['config', '--local', '--unset', 'core.hooksPath'], repo);

    const globalCfg = path.join(makeTempDir(), 'gitconfig');
    const globalHooksDir = path.join(makeTempDir(), 'global-hooks');
    fs.writeFileSync(globalCfg, `[core]\n\thooksPath = ${globalHooksDir.replace(/\\/g, '/')}\n`, 'utf8');

    const refused = await runCli(['install-hook', '--cwd', repo], {
      env: { GIT_CONFIG_GLOBAL: globalCfg },
    });
    assert.equal(refused.status, 4);

    const forced = await runCli(['install-hook', '--cwd', repo, '--force'], {
      env: { GIT_CONFIG_GLOBAL: globalCfg },
    });
    assert.equal(forced.status, 0);
    assert.match(forced.stderr, /global/);
    assert.equal(fs.existsSync(path.join(globalHooksDir, 'pre-push')), true);
  });

  test('warns on stderr (exit 0) when installed from a versioned plugin cache path', () => {
    const repo = initGitRepo();
    const cacheDir = path.join(makeTempDir(), 'plugins', 'cache', 'kinasr', '1.2.3');
    fs.mkdirSync(cacheDir, { recursive: true });
    const fakeScript = path.join(cacheDir, 'gate-hook.mjs');
    fs.writeFileSync(fakeScript, '// placeholder\n', 'utf8');

    let stderrOut = '';
    const res = runInstallHook({
      cwd: repo,
      scriptPath: fakeScript,
      stderrWrite: (msg) => { stderrOut += msg; },
    });
    assert.equal(res.printed, false);
    assert.match(stderrOut, /versioned plugin cache/i);
  });

  test('pre-push-gate.sh fails closed when unconfigured and runs gate when configured', { skip: !hasSh() }, () => {
    const repo = initGitRepo();
    const shimPath = path.join(TEMPLATES_DIR, 'pre-push-gate.sh');

    const missing = spawnSync('sh', [shimPath], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, KINASR_GATE_HOOK: '' },
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /not configured/i);

    const unreadable = spawnSync('sh', [shimPath], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, KINASR_GATE_HOOK: path.join(makeTempDir(), 'nope.mjs') },
    });
    assert.equal(unreadable.status, 1);
    assert.match(unreadable.stderr, /missing or unreadable/i);

    const configured = spawnSync('sh', [shimPath], {
      cwd: repo,
      input: '',
      encoding: 'utf8',
      env: { ...process.env, KINASR_GATE_HOOK: GATE_HOOK_PATH },
    });
    assert.equal(configured.status, 0);
  });
});

describe('Slice 4 templates and planner-agnostic checks', () => {
  test('claude-stop-hook.json is valid and matches Stop hook contract', () => {
    const raw = fs.readFileSync(path.join(TEMPLATES_DIR, 'claude-stop-hook.json'), 'utf8');
    const parsed = JSON.parse(raw);
    const stopHooks = parsed.hooks?.Stop;
    assert.ok(Array.isArray(stopHooks) && stopHooks.length === 1);
    const entry = stopHooks[0].hooks?.[0];
    assert.equal(entry.type, 'command');
    assert.match(entry.command, /shared\/scripts\/gate-hook\.mjs.*claude-stop --timeout-ms 285000\b/);
    assert.equal(entry.timeout, 300);
  });

  test('pre-push-gate.sh has sentinel, set -eu, and valid POSIX syntax', () => {
    const raw = fs.readFileSync(path.join(TEMPLATES_DIR, 'pre-push-gate.sh'), 'utf8').replace(/\r\n/g, '\n');
    const lines = raw.split('\n');
    assert.equal(lines[0], '#!/usr/bin/env sh');
    assert.equal(lines[1], '# kinasr-gate-hook-shim');
    assert.ok(lines.includes('set -eu'));
    if (hasSh()) {
      const check = spawnSync('sh', ['-n', path.join(TEMPLATES_DIR, 'pre-push-gate.sh')], { encoding: 'utf8' });
      assert.equal(check.status, 0, check.stderr);
    }
  });

  test('test-guards.yml defines workflow_call inputs, pinned action SHAs, required plugin_ref, and safe git fetch', () => {
    const raw = fs.readFileSync(path.join(TEMPLATES_DIR, 'test-guards.yml'), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(raw.includes('\t'), false);
    assert.match(raw, /^on:\n  workflow_call:/m);
    assert.match(raw, /permissions:\n  contents: read/m);
    assert.match(raw, /uses:\s*actions\/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4/);
    assert.match(raw, /uses:\s*actions\/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4/);
    assert.doesNotMatch(raw, /uses:\s*actions\/(?:checkout|setup-node)@v4\b/);
    assert.match(raw, /node-version:\s*20/);
    assert.match(raw, /plugin_ref:\n[^\n]*\n\s+required:\s*true\n\s+type:\s*string\n/);
    assert.doesNotMatch(raw, /plugin_ref:[\s\S]*?\n\s+default:/);
    assert.match(raw, /git fetch --no-tags --end-of-options origin "\$BASE_SHA"/);
    assert.match(raw, /sha_regex='\^\[0-9a-fA-F\]\{40\}\(\[0-9a-fA-F\]\{24\}\)\?\$'/);
    assert.match(raw, /for name in BASE_SHA HEAD_SHA PLUGIN_REF;/);
    for (const input of ['base_sha', 'head_sha', 'ticket_type', 'test_cmd', 'pr_body', 'config_path', 'plugin_ref']) {
      assert.match(raw, new RegExp(`^      ${input}:`, 'm'));
    }

    const lines = raw.split('\n');
    let inRunBlock = false;
    let runIndent = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (inRunBlock) {
        if (line.trim() === '') continue;
        const indent = /^ */.exec(line)[0].length;
        if (indent > runIndent) {
          assert.equal(
            line.includes('${{ inputs.'),
            false,
            `found \${{ inputs.* }} inside run block at line ${i + 1}: ${line}`,
          );
          continue;
        }
        inRunBlock = false;
      }
      const singleRun = /^(\s*)run:\s*(.*)$/.exec(line);
      if (singleRun) {
        const [, spaces, rest] = singleRun;
        if (/^[|>][+-]?$/.test(rest.trim())) {
          inRunBlock = true;
          runIndent = spaces.length;
        } else {
          assert.equal(
            rest.includes('${{ inputs.'),
            false,
            `found \${{ inputs.* }} inside inline run at line ${i + 1}: ${line}`,
          );
        }
      }
    }
  });

  test('CODING_STANDARDS.md covers all 5 review-time rules', () => {
    const raw = fs.readFileSync(path.join(TEMPLATES_DIR, 'CODING_STANDARDS.md'), 'utf8');
    assert.match(raw, /highest seam/i);
    assert.match(raw, /one test per invariant/i);
    assert.match(raw, /Test-Removal:/);
    assert.match(raw, /shared\/scripts\/check-test-removal\.mjs/);
    assert.match(raw, /tautological assertions/i);
    assert.match(raw, /mock drift/i);
  });

  test('all 6 Slice 4 files contain zero PLANNER_TERMS', () => {
    const files = [
      path.join(__dirname, 'gate-hook.mjs'),
      path.join(__dirname, 'gate-hook.test.mjs'),
      path.join(TEMPLATES_DIR, 'CODING_STANDARDS.md'),
      path.join(TEMPLATES_DIR, 'claude-stop-hook.json'),
      path.join(TEMPLATES_DIR, 'pre-push-gate.sh'),
      path.join(TEMPLATES_DIR, 'test-guards.yml'),
    ];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      for (const term of PLANNER_TERMS) {
        assert.equal(
          content.includes(term),
          false,
          `unexpected planner term "${term}" in ${file}`,
        );
      }
    }
  });
});

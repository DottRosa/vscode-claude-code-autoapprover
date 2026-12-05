'use strict';

// Runs against the compiled output: `npm test` compiles first.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { resolvePaths } = require('../out/core/paths');
const { StateStore, resolveState } = require('../out/core/store');
const { HooksInstaller, HOOK_EVENTS, addOurHooks, removeOurHooks } = require('../out/core/hooksInstaller');
const { buildHookCommand, parseHookCommand } = require('../out/core/runtime');
const { parseMinutes, formatRemaining } = require('../out/core/format');

const BUNDLED_HOOK = path.join(__dirname, '..', 'hook', 'hook.js');

function makePaths() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-core-'));
  return resolvePaths({
    CLAUDE_AUTOAPPROVER_HOME: path.join(root, '.claude-autoapprover'),
    CLAUDE_CONFIG_DIR: path.join(root, '.claude'),
  });
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

function pendingRequest(paths, id, extra) {
  writeJson(path.join(paths.pending, `${id}.json`), {
    id,
    sessionId: 'sess-1',
    agentId: null,
    cwd: '/tmp/p',
    toolName: 'Bash',
    toolInput: { command: 'ls' },
    summary: 'ls',
    remember: [],
    createdAt: Date.now(),
    hookPid: process.pid,
    claudePid: null,
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

test('only the first window to decide wins', () => {
  const paths = makePaths();
  const windowA = new StateStore(paths);
  const windowB = new StateStore(paths);
  windowA.start();
  windowB.start();
  try {
    pendingRequest(paths, '1-abc');
    assert.strictEqual(windowA.decide('1-abc', 'allow'), 'ok');
    assert.strictEqual(windowB.decide('1-abc', 'deny'), 'taken');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(paths.decisions, '1-abc.json'), 'utf8')).action, 'allow');
    assert.strictEqual(windowB.decide('9-missing', 'allow'), 'gone');
    assert.strictEqual(windowB.decide('../escape', 'allow'), 'gone');
  } finally {
    windowA.dispose();
    windowB.dispose();
  }
});

test('decided and orphaned requests are hidden and collected', () => {
  const paths = makePaths();
  const store = new StateStore(paths, (pid) => pid === process.pid);
  store.start();
  try {
    pendingRequest(paths, '1-live');
    pendingRequest(paths, '2-dead', { hookPid: 999999 });
    pendingRequest(paths, '3-decided');
    writeJson(path.join(paths.decisions, '3-decided.json'), { action: 'allow' });
    assert.deepStrictEqual(store.read().pending.map((r) => r.id), ['1-live']);
    store.gc();
    assert.strictEqual(fs.existsSync(path.join(paths.pending, '2-dead.json')), false);
    assert.strictEqual(fs.existsSync(path.join(paths.pending, '1-live.json')), true);
  } finally {
    store.dispose();
  }
});

test('ARM and DISARM are shared through auto.json', () => {
  const paths = makePaths();
  const windowA = new StateStore(paths);
  const windowB = new StateStore(paths);
  windowA.start();
  windowB.start();
  try {
    const now = Date.now();
    const auto = windowA.arm(480, now);
    assert.strictEqual(auto.until, now + 480 * 60000);
    assert.strictEqual(windowB.read().auto.minutes, 480);
    windowB.disarm();
    assert.strictEqual(windowA.read().auto, null);
    assert.throws(() => windowA.arm(0));
    assert.strictEqual(windowA.arm(10 ** 9, now).minutes, 7 * 24 * 60);
  } finally {
    windowA.dispose();
    windowB.dispose();
  }
});

test('emits change events when another process writes', async () => {
  const paths = makePaths();
  const store = new StateStore(paths);
  store.start();
  try {
    const changed = new Promise((resolve) => store.once('change', resolve));
    pendingRequest(paths, '5-new');
    const snap = await changed;
    assert.deepStrictEqual(snap.pending.map((r) => r.id), ['5-new']);
  } finally {
    store.dispose();
  }
});

test('merges Claude Code sessions with hook details', () => {
  const paths = makePaths();
  const store = new StateStore(paths, (pid) => pid === 4242 || pid === process.pid);
  const t = Date.now();
  writeJson(path.join(paths.claudeSessions, '4242.json'), {
    pid: 4242, sessionId: 's-a', cwd: '/w/alpha', name: 'alpha-1', status: 'busy', statusUpdatedAt: t - 5000, entrypoint: 'claude-vscode', kind: 'interactive',
  });
  writeJson(path.join(paths.claudeSessions, '5555.json'), { pid: 5555, sessionId: 's-dead', cwd: '/w/dead', status: 'idle' });
  writeJson(path.join(paths.sessions, 's-a.json'), {
    sessionId: 's-a', claudePid: 4242, cwd: '/w/alpha', state: 'tool', tool: { name: 'Bash', summary: 'npm test' }, updatedAt: t,
  });
  writeJson(path.join(paths.sessions, 's-cli.json'), { sessionId: 's-cli', cwd: '/w/beta', state: 'idle', updatedAt: t });
  pendingRequest(paths, '7-x', { sessionId: 's-cli' });

  const { sessions } = store.read();
  assert.deepStrictEqual(sessions.map((s) => s.name), ['beta', 'alpha-1']);
  assert.strictEqual(sessions[0].state, 'approval');
  assert.strictEqual(sessions[1].state, 'tool');
  assert.strictEqual(sessions[1].detail, 'npm test');
  assert.strictEqual(sessions[1].entrypoint, 'claude-vscode');
});

test('session state follows the most recent source', () => {
  const claude = { pid: 1, status: 'idle', statusUpdatedAt: 2000 };
  assert.strictEqual(resolveState(claude, { sessionId: 'x', state: 'tool', updatedAt: 1000 }, 0).state, 'idle');
  assert.strictEqual(resolveState(claude, { sessionId: 'x', state: 'waiting_input', updatedAt: 3000 }, 0).state, 'input');
  assert.strictEqual(resolveState({ pid: 1, status: 'busy', statusUpdatedAt: 1 }, undefined, 0).state, 'working');
  assert.strictEqual(resolveState(claude, undefined, 2).label, 'Waiting for approval (2)');
});

// ---------------------------------------------------------------------------
// Hooks installer
// ---------------------------------------------------------------------------

const USER_SETTINGS = {
  permissions: { allow: ['Bash(ls:*)'] },
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/my-guard.sh' }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'afplay /System/Library/Sounds/Glass.aiff', async: true }] }],
  },
  model: 'opus',
};

test('installs next to existing hooks and uninstalls back to the original', () => {
  const paths = makePaths();
  writeJson(paths.claudeSettings, USER_SETTINGS);
  const installer = new HooksInstaller(paths, BUNDLED_HOOK);
  const runtime = { kind: 'node', path: process.execPath };

  assert.strictEqual(installer.status().installed, false);
  assert.strictEqual(installer.install(runtime), true);
  assert.strictEqual(installer.install(runtime), false, 'second install is a no-op');

  const settings = JSON.parse(fs.readFileSync(paths.claudeSettings, 'utf8'));
  for (const event of Object.keys(HOOK_EVENTS)) {
    const ours = settings.hooks[event].flatMap((g) => g.hooks).filter((h) => h.command.includes(paths.hookScript));
    assert.strictEqual(ours.length, 1, `one hook for ${event}`);
  }
  assert.strictEqual(settings.hooks.PermissionRequest[0].hooks[0].timeout, 86400);
  assert.strictEqual(settings.hooks.PermissionRequest[0].hooks[0].async, undefined, 'PermissionRequest must block');
  assert.strictEqual(settings.hooks.PostToolUse[0].hooks[0].async, true);
  assert.deepStrictEqual(settings.hooks.PreToolUse[0], USER_SETTINGS.hooks.PreToolUse[0], 'user hook kept first');
  assert.strictEqual(settings.model, 'opus');
  assert.strictEqual(fs.readFileSync(paths.hookScript, 'utf8'), fs.readFileSync(BUNDLED_HOOK, 'utf8'));
  assert.ok(fs.existsSync(`${paths.claudeSettings}.autoapprover.bak`));

  const status = installer.status();
  assert.strictEqual(status.installed, true);
  assert.strictEqual(status.complete, true);
  assert.deepStrictEqual(installer.installedRuntime(), runtime);

  assert.strictEqual(installer.uninstall(), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(paths.claudeSettings, 'utf8')), USER_SETTINGS);
});

test('reinstalling with another runtime replaces the old entries', () => {
  const paths = makePaths();
  const installer = new HooksInstaller(paths, BUNDLED_HOOK);
  installer.install({ kind: 'node', path: '/old/node' });
  installer.install({ kind: 'electron', path: '/Applications/Code Helper' });
  const settings = JSON.parse(fs.readFileSync(paths.claudeSettings, 'utf8'));
  assert.strictEqual(settings.hooks.Stop.length, 1);
  assert.strictEqual(settings.hooks.Stop[0].hooks.length, 1);
  assert.match(settings.hooks.Stop[0].hooks[0].command, /^ELECTRON_RUN_AS_NODE=1 "\/Applications\/Code Helper"/);
});

test('refuses to touch invalid settings', () => {
  const paths = makePaths();
  fs.mkdirSync(path.dirname(paths.claudeSettings), { recursive: true });
  fs.writeFileSync(paths.claudeSettings, '{ "model": "opus", }');
  const installer = new HooksInstaller(paths, BUNDLED_HOOK);
  assert.throws(() => installer.install({ kind: 'node', path: process.execPath }), /not valid JSON/);
  assert.strictEqual(fs.readFileSync(paths.claudeSettings, 'utf8'), '{ "model": "opus", }');
  assert.match(installer.status().error, /not valid JSON/);
});

test('add/remove are pure and idempotent', () => {
  const command = buildHookCommand({ kind: 'node', path: '/usr/bin/node' }, '/h/.claude-autoapprover/bin/hook.js');
  const once = addOurHooks(USER_SETTINGS, command);
  assert.deepStrictEqual(addOurHooks(once, command), once);
  assert.deepStrictEqual(removeOurHooks(once), USER_SETTINGS);
  assert.strictEqual(USER_SETTINGS.hooks.Stop.length, 1, 'input not mutated');
  assert.strictEqual(USER_SETTINGS.hooks.PermissionRequest, undefined, 'input not mutated');
});

test('hook commands survive quoting round trips', () => {
  for (const runtime of [
    { kind: 'node', path: '/Users/me/.nvm/versions/node/v18.12.0/bin/node' },
    { kind: 'electron', path: '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)' },
    { kind: 'node', path: '/weird/"quoted"/$dir/node' },
  ]) {
    assert.deepStrictEqual(parseHookCommand(buildHookCommand(runtime, '/x/hook.js')), runtime);
  }
});

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

test('parses ARM minutes', () => {
  assert.strictEqual(parseMinutes(480), 480);
  assert.strictEqual(parseMinutes('480'), 480);
  assert.strictEqual(parseMinutes('ARM 480'), 480);
  assert.strictEqual(parseMinutes('arm 90 min'), 90);
  assert.strictEqual(parseMinutes('1,5'), 1.5);
  assert.strictEqual(parseMinutes('0'), undefined);
  assert.strictEqual(parseMinutes('-5'), undefined);
  assert.strictEqual(parseMinutes('soon'), undefined);
  assert.strictEqual(parseMinutes(undefined), undefined);
  assert.strictEqual(formatRemaining(480 * 60000), '8h 00m');
  assert.strictEqual(formatRemaining(61 * 1000), '2m');
});

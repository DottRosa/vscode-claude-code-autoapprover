'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const HOOK = path.join(__dirname, '..', 'hook', 'hook.js');

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-hook-'));
  for (const d of ['pending', 'decisions', 'sessions', 'clients']) fs.mkdirSync(path.join(home, d), { recursive: true });
  return home;
}

function runHook(home, input) {
  const child = spawn(process.execPath, [HOOK], {
    env: {
      ...process.env,
      CLAUDE_AUTOAPPROVER_HOME: home,
      CLAUDE_AUTOAPPROVER_POLL_MS: '40',
      CLAUDE_AUTOAPPROVER_CLIENT_TTL_MS: '1500',
      CLAUDE_AUTOAPPROVER_CLIENT_GRACE_MS: '300',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  const done = new Promise((resolve) => child.on('exit', (code) => resolve({ code, stdout, stderr })));
  child.stdin.end(JSON.stringify(input));
  return { child, done };
}

/** Simulates a VS Code window with the sidebar open. */
function startClient(home) {
  const file = path.join(home, 'clients', 'test-client.json');
  const beat = () => fs.writeFileSync(file, JSON.stringify({ ts: Date.now() }));
  beat();
  const timer = setInterval(beat, 200);
  return () => {
    clearInterval(timer);
    fs.rmSync(file, { force: true });
  };
}

async function waitFor(fn, timeoutMs = 4000) {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 30));
  }
}

function pendingRequests(home) {
  return fs.readdirSync(path.join(home, 'pending')).filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(home, 'pending', f), 'utf8')));
}

function decide(home, id, action) {
  fs.writeFileSync(path.join(home, 'decisions', `${id}.json`), JSON.stringify({ action }), { flag: 'wx' });
}

function permissionInput(overrides) {
  return Object.assign(
    {
      session_id: 'sess-1',
      transcript_path: '',
      cwd: '/tmp/project',
      permission_mode: 'default',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf node_modules', description: 'Remove node_modules' },
      permission_suggestions: [
        { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm -rf node_modules' }], behavior: 'allow', destination: 'localSettings' },
      ],
    },
    overrides,
  );
}

function decisionOf(stdout) {
  const out = JSON.parse(stdout);
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'PermissionRequest');
  return out.hookSpecificOutput.decision;
}

function readHistory(home) {
  const file = path.join(home, 'history.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('ignores questions that are not permission requests', async () => {
  const home = makeHome();
  const stop = startClient(home);
  const { done } = runHook(home, permissionInput({ tool_name: 'AskUserQuestion', tool_input: { questions: [] } }));
  const res = await done;
  stop();
  assert.strictEqual(res.stdout, '');
  assert.strictEqual(pendingRequests(home).length, 0);
});

test('steps aside when no sidebar is open', async () => {
  const home = makeHome();
  const res = await runHook(home, permissionInput()).done;
  assert.strictEqual(res.code, 0);
  assert.strictEqual(res.stdout, '');
  assert.strictEqual(pendingRequests(home).length, 0);
});

test('approves immediately while AUTO mode is armed', async () => {
  const home = makeHome();
  fs.writeFileSync(path.join(home, 'auto.json'), JSON.stringify({ until: Date.now() + 60000, minutes: 1, armedAt: Date.now() }));
  const res = await runHook(home, permissionInput()).done;
  assert.deepStrictEqual(decisionOf(res.stdout), { behavior: 'allow' });
  const history = readHistory(home);
  assert.strictEqual(history.length, 1);
  assert.strictEqual(history[0].source, 'auto');
  assert.strictEqual(history[0].summary, 'rm -rf node_modules');
});

test('ignores an expired AUTO mode', async () => {
  const home = makeHome();
  fs.writeFileSync(path.join(home, 'auto.json'), JSON.stringify({ until: Date.now() - 1000, minutes: 1, armedAt: 0 }));
  const res = await runHook(home, permissionInput()).done;
  assert.strictEqual(res.stdout, '');
});

for (const [action, expected] of [
  ['allow', { behavior: 'allow' }],
  [
    'always',
    {
      behavior: 'allow',
      updatedPermissions: [
        { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm -rf node_modules' }], behavior: 'allow', destination: 'localSettings' },
      ],
    },
  ],
]) {
  test(`returns the sidebar decision: ${action}`, async () => {
    const home = makeHome();
    const stop = startClient(home);
    const { done } = runHook(home, permissionInput());
    const [req] = await waitFor(() => {
      const list = pendingRequests(home);
      return list.length ? list : null;
    });
    assert.strictEqual(req.toolName, 'Bash');
    assert.strictEqual(req.summary, 'rm -rf node_modules');
    assert.strictEqual(req.description, 'Remove node_modules');
    decide(home, req.id, action);
    const res = await done;
    stop();
    assert.deepStrictEqual(decisionOf(res.stdout), expected);
    assert.strictEqual(pendingRequests(home).length, 0, 'pending file removed');
    assert.strictEqual(fs.readdirSync(path.join(home, 'decisions')).length, 0, 'decision file removed');
    assert.strictEqual(readHistory(home)[0].source, 'sidebar');
  });
}

test('denies with a message', async () => {
  const home = makeHome();
  const stop = startClient(home);
  const { done } = runHook(home, permissionInput());
  const [req] = await waitFor(() => pendingRequests(home).length && pendingRequests(home));
  decide(home, req.id, 'deny');
  const res = await done;
  stop();
  const decision = decisionOf(res.stdout);
  assert.strictEqual(decision.behavior, 'deny');
  assert.strictEqual(decision.interrupt, false);
  assert.match(decision.message, /denied/);
});

test('"always" on an edit without suggestions accepts edits for the session', async () => {
  const home = makeHome();
  const stop = startClient(home);
  const { done } = runHook(home, permissionInput({ tool_name: 'Edit', tool_input: { file_path: '/tmp/a.txt' }, permission_suggestions: undefined }));
  const [req] = await waitFor(() => pendingRequests(home).length && pendingRequests(home));
  assert.deepStrictEqual(req.remember, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]);
  decide(home, req.id, 'always');
  const res = await done;
  stop();
  assert.deepStrictEqual(decisionOf(res.stdout).updatedPermissions, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]);
});

test('"pass" hands the request back to Claude Code', async () => {
  const home = makeHome();
  const stop = startClient(home);
  const { done } = runHook(home, permissionInput());
  const [req] = await waitFor(() => pendingRequests(home).length && pendingRequests(home));
  decide(home, req.id, 'pass');
  const res = await done;
  stop();
  assert.strictEqual(res.stdout, '');
  assert.strictEqual(pendingRequests(home).length, 0);
});

test('arming AUTO mode approves requests already waiting', async () => {
  const home = makeHome();
  const stop = startClient(home);
  const { done } = runHook(home, permissionInput());
  await waitFor(() => pendingRequests(home).length);
  fs.writeFileSync(path.join(home, 'auto.json'), JSON.stringify({ until: Date.now() + 60000, minutes: 1, armedAt: Date.now() }));
  const res = await done;
  stop();
  assert.deepStrictEqual(decisionOf(res.stdout), { behavior: 'allow' });
  assert.strictEqual(readHistory(home)[0].source, 'auto');
});

test('falls back to Claude Code when every sidebar closes', async () => {
  const home = makeHome();
  const stop = startClient(home);
  const { done } = runHook(home, permissionInput());
  await waitFor(() => pendingRequests(home).length);
  stop();
  const res = await done;
  assert.strictEqual(res.stdout, '');
  assert.strictEqual(pendingRequests(home).length, 0);
});

test('a PostToolUse for the same call dismisses the request (answered in Claude Code)', async () => {
  const home = makeHome();
  const stop = startClient(home);
  const { done } = runHook(home, permissionInput());
  await waitFor(() => pendingRequests(home).length);
  await new Promise((r) => setTimeout(r, 20));
  await runHook(home, {
    session_id: 'sess-1',
    cwd: '/tmp/project',
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    // same input, different key order
    tool_input: { description: 'Remove node_modules', command: 'rm -rf node_modules' },
    tool_response: {},
  }).done;
  const res = await done;
  stop();
  assert.strictEqual(res.stdout, '');
  assert.strictEqual(pendingRequests(home).length, 0);
});

test('a tool_result in the transcript dismisses the request (answered in Claude Code)', async () => {
  const home = makeHome();
  const transcript = path.join(home, 'transcript.jsonl');
  const input = permissionInput({ transcript_path: transcript });
  fs.writeFileSync(
    transcript,
    `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_X', name: 'Bash', input: input.tool_input }] } })}\n`,
  );
  const stop = startClient(home);
  const { done } = runHook(home, input);
  await waitFor(() => pendingRequests(home).length);
  fs.appendFileSync(
    transcript,
    `${JSON.stringify({ type: 'user', message: { content: [{ tool_use_id: 'toolu_X', type: 'tool_result', content: 'rejected' }] } })}\n`,
  );
  const res = await done;
  stop();
  assert.strictEqual(res.stdout, '');
});

test('Stop dismisses main-agent requests but keeps subagent ones', async () => {
  const home = makeHome();
  const stop = startClient(home);
  const main = runHook(home, permissionInput());
  const sub = runHook(home, permissionInput({ agent_id: 'agent-7', agent_type: 'Explore', tool_input: { command: 'ls /' } }));
  await waitFor(() => pendingRequests(home).length === 2);
  await new Promise((r) => setTimeout(r, 20));
  await runHook(home, { session_id: 'sess-1', cwd: '/tmp/project', hook_event_name: 'Stop', stop_hook_active: false }).done;
  const mainRes = await main.done;
  assert.strictEqual(mainRes.stdout, '');
  const [left] = pendingRequests(home);
  assert.strictEqual(left.agentId, 'agent-7');
  decide(home, left.id, 'allow');
  const subRes = await sub.done;
  stop();
  assert.deepStrictEqual(decisionOf(subRes.stdout), { behavior: 'allow' });
});

test('cleans up its request when Claude Code cancels the hook', async () => {
  const home = makeHome();
  const stop = startClient(home);
  const { child, done } = runHook(home, permissionInput());
  await waitFor(() => pendingRequests(home).length);
  child.kill('SIGTERM');
  await done;
  stop();
  assert.strictEqual(pendingRequests(home).length, 0);
});

test('tracks session status through the lifecycle', async () => {
  const home = makeHome();
  const base = { session_id: 'sess-9', cwd: '/tmp/p', transcript_path: '/tmp/t.jsonl' };
  const sessionFile = path.join(home, 'sessions', 'sess-9.json');
  const read = () => JSON.parse(fs.readFileSync(sessionFile, 'utf8'));

  await runHook(home, { ...base, hook_event_name: 'SessionStart', source: 'startup', model: 'claude-x' }).done;
  assert.strictEqual(read().state, 'idle');
  assert.strictEqual(read().model, 'claude-x');

  await runHook(home, { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'fix the tests' }).done;
  assert.strictEqual(read().state, 'working');
  assert.strictEqual(read().lastPrompt, 'fix the tests');

  await runHook(home, { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't1' }).done;
  assert.deepStrictEqual(read().tool, { name: 'Bash', summary: 'npm test' });
  assert.strictEqual(read().state, 'tool');

  await runHook(home, { ...base, hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' }).done;
  assert.strictEqual(read().state, 'waiting_input');

  await runHook(home, { ...base, hook_event_name: 'Stop', stop_hook_active: false }).done;
  assert.strictEqual(read().state, 'idle');
  assert.strictEqual(read().tool, null);

  await runHook(home, { ...base, hook_event_name: 'SessionEnd', reason: 'other' }).done;
  assert.strictEqual(fs.existsSync(sessionFile), false);
});

test('never fails on garbage input', async () => {
  const home = makeHome();
  const child = spawn(process.execPath, [HOOK], { env: { ...process.env, CLAUDE_AUTOAPPROVER_HOME: home } });
  child.stdin.end('not json');
  const code = await new Promise((r) => child.on('exit', r));
  assert.strictEqual(code, 0);
});

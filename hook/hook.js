#!/usr/bin/env node
/*
 * Claude Code hook for Claude Code AutoApprover.
 *
 * A single script handles every hook event it is registered for:
 *  - PermissionRequest: auto-approves while AUTO mode is armed, otherwise
 *    publishes the request to the shared state directory and waits for a
 *    decision taken from the VS Code sidebar (any window).
 *  - Every other event: records the session status shown in the sidebar and
 *    dismisses pending requests that have been resolved elsewhere.
 *
 * The script must never break Claude Code: on any error it exits 0 without
 * output, which leaves Claude Code's normal permission flow untouched.
 * Plain CommonJS, no dependencies, Node >= 16.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

// The installed copy lives in <home>/bin/hook.js, so its home is its parent folder.
const HOME =
  process.env.CLAUDE_AUTOAPPROVER_HOME ||
  (path.basename(__dirname) === 'bin' ? path.dirname(__dirname) : path.join(os.homedir(), '.claude-autoapprover'));
const DIRS = {
  pending: path.join(HOME, 'pending'),
  decisions: path.join(HOME, 'decisions'),
  sessions: path.join(HOME, 'sessions'),
  clients: path.join(HOME, 'clients'),
};
const AUTO_FILE = path.join(HOME, 'auto.json');
const HISTORY_FILE = path.join(HOME, 'history.jsonl');

/** Tools that ask the user a question instead of asking for permission. */
const IGNORED_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
/** Tools whose "always" option is "accept edits for this session". */
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

const POLL_MS = Number(process.env.CLAUDE_AUTOAPPROVER_POLL_MS) || 250;
const CLIENT_TTL_MS = Number(process.env.CLAUDE_AUTOAPPROVER_CLIENT_TTL_MS) || 10000;
/** How long the sidebar may be gone before the request falls back to Claude Code. */
const CLIENT_GRACE_MS = Number(process.env.CLAUDE_AUTOAPPROVER_CLIENT_GRACE_MS) || 5000;
const TRANSCRIPT_CHECK_MS = 1500;
const LIVENESS_CHECK_MS = 2000;
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const DENY_MESSAGE = 'The user denied this action from the Claude Code AutoApprover sidebar.';

// ---------------------------------------------------------------------------
// Small fs helpers
// ---------------------------------------------------------------------------

function ensureDirs() {
  for (const dir of Object.values(DIRS)) fs.mkdirSync(dir, { recursive: true });
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

/** Atomic write: readers never observe a partially written file. */
function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

/** Exclusive create: only the first writer wins. Returns false if it already exists. */
function writeJsonExclusive(file, data) {
  try {
    fs.writeFileSync(file, JSON.stringify(data), { flag: 'wx' });
    return true;
  } catch (err) {
    if (err && err.code === 'EEXIST') return false;
    throw err;
  }
}

function unlinkQuiet(file) {
  try {
    fs.unlinkSync(file);
  } catch (_) {
    /* already gone */
  }
}

function listJson(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch (_) {
    return [];
  }
}

function readTail(file, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, size - length);
    return buf.toString('utf8');
  } catch (_) {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function sessionFile(sessionId) {
  return path.join(DIRS.sessions, `${sanitize(sessionId)}.json`);
}

function sanitize(value) {
  return String(value || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
}

/** JSON.stringify with sorted keys, so equal objects compare equal. */
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

// ---------------------------------------------------------------------------
// Shared state
// ---------------------------------------------------------------------------

function autoState(now) {
  const auto = readJson(AUTO_FILE);
  if (auto && typeof auto.until === 'number' && auto.until > (now || Date.now())) return auto;
  return null;
}

/** True while at least one VS Code window with the sidebar open sends heartbeats. */
function hasLiveClient(now) {
  const t = now || Date.now();
  for (const name of listJson(DIRS.clients)) {
    try {
      const { mtimeMs } = fs.statSync(path.join(DIRS.clients, name));
      if (t - mtimeMs < CLIENT_TTL_MS) return true;
    } catch (_) {
      /* removed meanwhile */
    }
  }
  return false;
}

function isPidAlive(pid) {
  if (!pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !!(err && err.code === 'EPERM');
  }
}

/**
 * Hooks are started through `sh -c`, so the parent is either the shell or
 * Claude Code itself. Walk up past shells to find the Claude Code process.
 */
function findClaudePid() {
  if (process.platform === 'win32') return null;
  let pid = process.ppid;
  for (let i = 0; i < 4 && pid > 1; i++) {
    let out;
    try {
      out = execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch (_) {
      return null;
    }
    const m = out.match(/^(\d+)\s+(.+)$/);
    if (!m) return null;
    const comm = path.basename(m[2].trim()).replace(/^-/, '');
    if (!/^(sh|bash|zsh|dash|ksh|fish)$/.test(comm)) return pid;
    pid = Number(m[1]);
  }
  return null;
}

function appendHistory(entry) {
  try {
    fs.appendFileSync(HISTORY_FILE, `${JSON.stringify(entry)}\n`);
  } catch (_) {
    /* history is best effort */
  }
}

// ---------------------------------------------------------------------------
// Tool summaries
// ---------------------------------------------------------------------------

function truncate(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function summarizeTool(toolName, input) {
  const i = input || {};
  switch (toolName) {
    case 'Bash':
      return truncate(i.command, 500);
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return truncate(i.file_path, 300);
    case 'NotebookEdit':
      return truncate(i.notebook_path, 300);
    case 'WebFetch':
      return truncate(i.url, 300);
    case 'WebSearch':
      return truncate(i.query, 300);
    case 'Glob':
    case 'Grep':
      return truncate([i.pattern, i.path].filter(Boolean).join('  in  '), 300);
    case 'Task':
    case 'Agent':
      return truncate(i.description || i.prompt, 300);
    default:
      return truncate(JSON.stringify(i), 300);
  }
}

/** The permission updates applied by the "always" button. */
function rememberOptions(input) {
  const suggestions = Array.isArray(input.permission_suggestions) ? input.permission_suggestions : [];
  if (suggestions.length > 0) return suggestions;
  if (EDIT_TOOLS.has(input.tool_name)) {
    return [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }];
  }
  return [
    {
      type: 'addRules',
      rules: [{ toolName: input.tool_name }],
      behavior: 'allow',
      destination: 'session',
    },
  ];
}

// ---------------------------------------------------------------------------
// Session status
// ---------------------------------------------------------------------------

function updateSession(input, patch, ts) {
  if (!input.session_id) return;
  const file = sessionFile(input.session_id);
  const current = readJson(file) || {};
  // Async hooks may finish out of order: never let an older event win.
  if (current.updatedAt && current.updatedAt > ts) return;
  const next = Object.assign({}, current, {
    sessionId: input.session_id,
    cwd: input.cwd || current.cwd,
    transcriptPath: input.transcript_path || current.transcriptPath,
    permissionMode: input.permission_mode || current.permissionMode,
    entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT || current.entrypoint,
    startedAt: current.startedAt || ts,
    updatedAt: ts,
    lastEvent: input.hook_event_name,
  }, patch);
  if (!next.claudePid) next.claudePid = findClaudePid();
  writeJsonAtomic(file, next);
}

/** Tells the hook processes waiting on matching requests that they are resolved. */
function dismissPending(predicate, reason) {
  for (const name of listJson(DIRS.pending)) {
    const req = readJson(path.join(DIRS.pending, name));
    if (!req || !predicate(req)) continue;
    try {
      writeJsonExclusive(path.join(DIRS.decisions, `${req.id}.json`), {
        action: 'dismiss',
        reason,
        decidedAt: Date.now(),
      });
    } catch (_) {
      /* ignore */
    }
  }
}

function handleStatusEvent(input) {
  const ts = Date.now();
  const event = input.hook_event_name;
  const sid = input.session_id;
  // Only requests created before this event can have been resolved by it.
  const sameSession = (req) => req.sessionId === sid && req.createdAt < ts;
  const mainAgent = (req) => sameSession(req) && !req.agentId;

  switch (event) {
    case 'SessionStart':
      updateSession(input, { state: 'idle', tool: null, model: input.model || null, source: input.source || null }, ts);
      break;
    case 'UserPromptSubmit':
      dismissPending(mainAgent, 'new prompt');
      updateSession(input, {
        state: 'working',
        tool: null,
        lastPrompt: truncate(input.prompt, 200),
        title: input.session_title || undefined,
      }, ts);
      break;
    case 'PreToolUse':
      updateSession(input, {
        state: 'tool',
        tool: { name: input.tool_name, summary: summarizeTool(input.tool_name, input.tool_input) },
      }, ts);
      break;
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const target = stableStringify(input.tool_input);
      dismissPending(
        (req) => sameSession(req) && req.toolName === input.tool_name && stableStringify(req.toolInput) === target,
        'tool already ran'
      );
      updateSession(input, { state: 'working', tool: null }, ts);
      break;
    }
    case 'Notification': {
      const type = input.notification_type || '';
      if (type === 'permission_prompt') {
        updateSession(input, { state: 'waiting_permission', notice: truncate(input.message, 200) }, ts);
      } else if (type === 'idle_prompt' || type.startsWith('elicitation')) {
        updateSession(input, { state: 'waiting_input', notice: truncate(input.message, 200) }, ts);
      }
      break;
    }
    case 'Stop':
      dismissPending(mainAgent, 'turn ended');
      updateSession(input, { state: 'idle', tool: null }, ts);
      break;
    case 'SubagentStop':
      if (input.agent_id) dismissPending((req) => sameSession(req) && req.agentId === input.agent_id, 'subagent ended');
      break;
    case 'PreCompact':
      updateSession(input, { state: 'compacting', tool: null }, ts);
      break;
    case 'SessionEnd':
      dismissPending(sameSession, 'session ended');
      if (sid) unlinkQuiet(sessionFile(sid));
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Permission requests
// ---------------------------------------------------------------------------

/** Finds the id of the tool_use block this permission request belongs to. */
function findToolUseId(transcriptPath, toolName, toolInput) {
  if (!transcriptPath) return null;
  const target = stableStringify(toolInput);
  const lines = readTail(transcriptPath, TRANSCRIPT_TAIL_BYTES).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"tool_use"') || !line.includes(toolName)) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (_) {
      continue;
    }
    const content = entry && entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'tool_use' && block.name === toolName && stableStringify(block.input) === target) {
        return block.id;
      }
    }
  }
  return null;
}

/** True once the transcript holds a tool_result for the tool_use: answered elsewhere. */
function hasToolResult(transcriptPath, toolUseId) {
  const tail = readTail(transcriptPath, TRANSCRIPT_TAIL_BYTES);
  if (!tail.includes(toolUseId)) return false;
  for (const line of tail.split('\n')) {
    if (!line.includes(toolUseId) || !line.includes('"tool_result"')) continue;
    try {
      const entry = JSON.parse(line);
      const content = entry && entry.message && entry.message.content;
      if (Array.isArray(content) && content.some((b) => b && b.type === 'tool_result' && b.tool_use_id === toolUseId)) {
        return true;
      }
    } catch (_) {
      /* partial line */
    }
  }
  return false;
}

function output(obj) {
  return new Promise((resolve) => {
    if (!obj) return resolve();
    process.stdout.write(JSON.stringify(obj), () => resolve());
  });
}

function permissionOutput(decision) {
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
}

function historyEntry(input, action, source) {
  return {
    ts: Date.now(),
    sessionId: input.session_id,
    cwd: input.cwd,
    toolName: input.tool_name,
    summary: summarizeTool(input.tool_name, input.tool_input),
    action,
    source,
  };
}

async function handlePermissionRequest(input) {
  const ts = Date.now();
  if (!input.tool_name || IGNORED_TOOLS.has(input.tool_name)) return;

  const allowNow = (source) => {
    appendHistory(historyEntry(input, 'allow', source));
    updateSession(input, { state: 'working' }, Date.now());
    return output(permissionOutput({ behavior: 'allow' }));
  };

  if (autoState(ts)) return allowNow('auto');
  updateSession(input, { state: 'waiting_permission' }, ts);
  if (!hasLiveClient(ts)) return; // nobody is watching: Claude Code asks as usual

  const id = `${ts}-${crypto.randomBytes(6).toString('hex')}`;
  const pendingFile = path.join(DIRS.pending, `${id}.json`);
  const decisionFile = path.join(DIRS.decisions, `${id}.json`);
  const session = readJson(sessionFile(input.session_id)) || {};
  const claudePid = session.claudePid || findClaudePid();

  writeJsonAtomic(pendingFile, {
    id,
    sessionId: input.session_id,
    agentId: input.agent_id || null,
    agentType: input.agent_type || null,
    cwd: input.cwd,
    toolName: input.tool_name,
    toolInput: input.tool_input,
    summary: summarizeTool(input.tool_name, input.tool_input),
    description: input.tool_input && typeof input.tool_input.description === 'string' ? truncate(input.tool_input.description, 300) : null,
    remember: rememberOptions(input),
    permissionMode: input.permission_mode || null,
    createdAt: ts,
    hookPid: process.pid,
    claudePid: claudePid || null,
  });

  const cleanup = () => {
    unlinkQuiet(pendingFile);
    unlinkQuiet(decisionFile);
  };
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => {
      cleanup();
      process.exit(0);
    });
  }

  let toolUseId = null;
  let lastTranscriptCheck = 0;
  let lastLivenessCheck = Date.now();
  let clientMissingSince = null;

  for (;;) {
    const now = Date.now();
    const decision = readJson(decisionFile);
    if (decision) {
      cleanup();
      switch (decision.action) {
        case 'allow':
          return allowNow('sidebar');
        case 'always':
          appendHistory(historyEntry(input, 'always', 'sidebar'));
          updateSession(input, { state: 'working' }, Date.now());
          return output(permissionOutput({ behavior: 'allow', updatedPermissions: rememberOptions(input) }));
        case 'deny':
          appendHistory(historyEntry(input, 'deny', 'sidebar'));
          updateSession(input, { state: 'working' }, Date.now());
          return output(permissionOutput({ behavior: 'deny', message: DENY_MESSAGE, interrupt: false }));
        default:
          // "pass" or "dismiss": leave the request to Claude Code's own prompt.
          return;
      }
    }

    if (autoState(now)) {
      cleanup();
      return allowNow('auto');
    }

    if (now - lastLivenessCheck >= LIVENESS_CHECK_MS) {
      lastLivenessCheck = now;
      if (claudePid && !isPidAlive(claudePid)) return cleanup();
      if (hasLiveClient(now)) {
        clientMissingSince = null;
      } else {
        clientMissingSince = clientMissingSince || now;
        if (now - clientMissingSince >= CLIENT_GRACE_MS) return cleanup();
      }
    }

    if (input.transcript_path && now - lastTranscriptCheck >= TRANSCRIPT_CHECK_MS) {
      lastTranscriptCheck = now;
      if (!toolUseId) toolUseId = findToolUseId(input.transcript_path, input.tool_name, input.tool_input);
      if (toolUseId && hasToolResult(input.transcript_path, toolUseId)) return cleanup();
    }

    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch (_) {
    return;
  }
  if (!input || typeof input !== 'object') return;
  ensureDirs();
  if (input.hook_event_name === 'PermissionRequest') {
    await handlePermissionRequest(input);
  } else {
    handleStatusEvent(input);
  }
}

if (require.main === module) {
  main()
    .catch(() => undefined)
    .then(() => process.exit(0));
}

module.exports = { summarizeTool, rememberOptions, stableStringify };

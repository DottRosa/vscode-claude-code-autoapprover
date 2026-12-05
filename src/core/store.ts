import { execFile } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import {
  isPidAlive,
  listJson,
  readJson,
  readTail,
  unlinkQuiet,
  writeJsonAtomic,
  writeJsonExclusive,
} from './fsutil';
import { ensureDirs, Paths } from './paths';
import {
  AutoState,
  ClaudeSessionFile,
  DecisionAction,
  HistoryEntry,
  HookSession,
  PendingRequest,
  SessionState,
  SessionView,
  Snapshot,
} from './types';

const HISTORY_LIMIT = 40;
const HISTORY_TAIL_BYTES = 128 * 1024;
const HISTORY_ROTATE_BYTES = 512 * 1024;
const REFRESH_MS = 2000;
const GC_MS = 30_000;
const DEBOUNCE_MS = 120;
const ORPHAN_DECISION_MS = 60_000;
const STALE_CLIENT_MS = 60_000;
/** Hook sessions without a known Claude Code pid are shown for this long after their last event. */
const UNTRACKED_SESSION_TTL_MS = 6 * 3600_000;
const HOOK_SESSION_MAX_AGE_MS = 7 * 24 * 3600_000;
export const MAX_ARM_MINUTES = 7 * 24 * 60;

export type DecideResult = 'ok' | 'taken' | 'gone';

/**
 * Reads and writes the state shared by every VS Code window. Nothing here is
 * owned by a single window: every write is either atomic (rename) or
 * exclusive (first writer wins), so any number of windows can run it.
 */
export class StateStore extends EventEmitter {
  private snapshot: Snapshot = { auto: null, pending: [], sessions: [], history: [] };
  private serialized = '';
  private watchers: fs.FSWatcher[] = [];
  private timers: NodeJS.Timeout[] = [];
  private debounce: NodeJS.Timeout | undefined;
  private readonly procStartChecks = new Map<number, { procStart: string; ok: boolean }>();

  constructor(
    private readonly paths: Paths,
    private readonly pidAlive: (pid: number) => boolean = isPidAlive,
  ) {
    super();
  }

  get current(): Snapshot {
    return this.snapshot;
  }

  start(): void {
    ensureDirs(this.paths);
    this.gc();
    this.refresh();
    for (const dir of [this.paths.home, this.paths.pending, this.paths.decisions, this.paths.sessions, this.paths.claudeSessions]) {
      try {
        const watcher = fs.watch(dir, () => this.scheduleRefresh());
        watcher.on('error', () => undefined);
        this.watchers.push(watcher);
      } catch {
        // the directory may not exist yet: the periodic refresh covers it
      }
    }
    this.timers.push(setInterval(() => this.refresh(), REFRESH_MS));
    this.timers.push(setInterval(() => this.gc(), GC_MS));
  }

  dispose(): void {
    for (const w of this.watchers) w.close();
    for (const t of this.timers) clearInterval(t);
    if (this.debounce) clearTimeout(this.debounce);
    this.watchers = [];
    this.timers = [];
    this.removeAllListeners();
  }

  private scheduleRefresh(): void {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.refresh(), DEBOUNCE_MS);
  }

  refresh(): void {
    let snap: Snapshot;
    try {
      snap = this.read();
    } catch {
      return;
    }
    const serialized = JSON.stringify(snap);
    if (serialized === this.serialized) return;
    this.serialized = serialized;
    this.snapshot = snap;
    this.emit('change', snap);
  }

  read(now: number = Date.now()): Snapshot {
    const pending = this.readPending();
    return {
      auto: this.readAuto(now),
      pending,
      sessions: this.readSessions(pending, now),
      history: this.readHistory(),
    };
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  /** Records a decision for a pending request. The first window to decide wins. */
  decide(id: string, action: DecisionAction): DecideResult {
    if (!/^[A-Za-z0-9-]+$/.test(id)) return 'gone';
    if (!fs.existsSync(path.join(this.paths.pending, `${id}.json`))) return 'gone';
    const written = writeJsonExclusive(path.join(this.paths.decisions, `${id}.json`), {
      action,
      decidedAt: Date.now(),
      by: process.pid,
    });
    this.scheduleRefresh();
    return written ? 'ok' : 'taken';
  }

  arm(minutes: number, now: number = Date.now()): AutoState {
    if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('Minutes must be a positive number.');
    const bounded = Math.min(minutes, MAX_ARM_MINUTES);
    const auto: AutoState = { until: now + Math.round(bounded * 60_000), minutes: bounded, armedAt: now };
    ensureDirs(this.paths);
    writeJsonAtomic(this.paths.autoFile, auto);
    this.refresh();
    return auto;
  }

  disarm(): void {
    unlinkQuiet(this.paths.autoFile);
    this.refresh();
  }

  /** Removes leftovers of processes that died. Safe to run from every window at once. */
  gc(now: number = Date.now()): void {
    for (const name of listJson(this.paths.pending)) {
      const file = path.join(this.paths.pending, name);
      const req = readJson<PendingRequest>(file);
      if (!req) continue;
      if (req.hookPid && !this.pidAlive(req.hookPid)) {
        unlinkQuiet(file);
        unlinkQuiet(path.join(this.paths.decisions, name));
      }
    }
    for (const name of listJson(this.paths.decisions)) {
      if (fs.existsSync(path.join(this.paths.pending, name))) continue;
      const file = path.join(this.paths.decisions, name);
      if (olderThan(file, ORPHAN_DECISION_MS, now)) unlinkQuiet(file);
    }
    for (const name of listJson(this.paths.clients)) {
      const file = path.join(this.paths.clients, name);
      if (olderThan(file, STALE_CLIENT_MS, now)) unlinkQuiet(file);
    }
    for (const name of listJson(this.paths.sessions)) {
      const file = path.join(this.paths.sessions, name);
      const s = readJson<HookSession>(file);
      if (!s) continue;
      const dead = s.claudePid ? !this.pidAlive(s.claudePid) : now - (s.updatedAt || 0) > HOOK_SESSION_MAX_AGE_MS;
      if (dead) unlinkQuiet(file);
    }
    try {
      if (fs.statSync(this.paths.historyFile).size > HISTORY_ROTATE_BYTES) {
        fs.renameSync(this.paths.historyFile, `${this.paths.historyFile}.1`);
      }
    } catch {
      // no history yet
    }
  }

  // -------------------------------------------------------------------------
  // Readers
  // -------------------------------------------------------------------------

  private readAuto(now: number): AutoState | null {
    const auto = readJson<AutoState>(this.paths.autoFile);
    return auto && typeof auto.until === 'number' && auto.until > now ? auto : null;
  }

  private readPending(): PendingRequest[] {
    const out: PendingRequest[] = [];
    for (const name of listJson(this.paths.pending)) {
      const req = readJson<PendingRequest>(path.join(this.paths.pending, name));
      if (!req || !req.id) continue;
      if (req.hookPid && !this.pidAlive(req.hookPid)) continue;
      // Already decided: the hook is about to pick it up.
      if (fs.existsSync(path.join(this.paths.decisions, name))) continue;
      out.push(req);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  private readHistory(): HistoryEntry[] {
    const lines = readTail(this.paths.historyFile, HISTORY_TAIL_BYTES).split('\n');
    const out: HistoryEntry[] = [];
    for (let i = lines.length - 1; i >= 0 && out.length < HISTORY_LIMIT; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        out.push(JSON.parse(line) as HistoryEntry);
      } catch {
        // first line of the tail may be cut
      }
    }
    return out;
  }

  private readClaudeSessions(): ClaudeSessionFile[] {
    const out: ClaudeSessionFile[] = [];
    for (const name of listJson(this.paths.claudeSessions)) {
      const s = readJson<ClaudeSessionFile>(path.join(this.paths.claudeSessions, name));
      if (!s || typeof s.pid !== 'number') continue;
      if (!this.isClaudeAlive(s)) continue;
      out.push(s);
    }
    return out;
  }

  /** Guards against pid reuse by comparing the recorded process start time once per pid. */
  private isClaudeAlive(s: ClaudeSessionFile): boolean {
    if (!this.pidAlive(s.pid)) return false;
    if (!s.procStart || process.platform === 'win32') return true;
    const cached = this.procStartChecks.get(s.pid);
    if (cached && cached.procStart === s.procStart) return cached.ok;
    this.procStartChecks.set(s.pid, { procStart: s.procStart, ok: true });
    execFile('ps', ['-o', 'lstart=', '-p', String(s.pid)], { env: { ...process.env, TZ: 'UTC' }, timeout: 3000 }, (err, stdout) => {
      if (err) return;
      const actual = normalizeSpaces(stdout);
      if (!actual) return;
      const ok = actual === normalizeSpaces(s.procStart || '');
      this.procStartChecks.set(s.pid, { procStart: s.procStart || '', ok });
      if (!ok) this.scheduleRefresh();
    });
    return true;
  }

  private readSessions(pending: PendingRequest[], now: number): SessionView[] {
    const hookSessions = listJson(this.paths.sessions)
      .map((name) => readJson<HookSession>(path.join(this.paths.sessions, name)))
      .filter((s): s is HookSession => !!s && !!s.sessionId);
    const pendingBySession = new Map<string, number>();
    for (const req of pending) pendingBySession.set(req.sessionId, (pendingBySession.get(req.sessionId) || 0) + 1);

    const used = new Set<HookSession>();
    const views: SessionView[] = [];

    for (const cs of this.readClaudeSessions()) {
      const candidates = hookSessions.filter(
        (h) => !used.has(h) && (h.claudePid === cs.pid || (!!cs.sessionId && h.sessionId === cs.sessionId)),
      );
      // After /clear the same process gets a new session id: keep the freshest record.
      const hook = candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
      for (const c of candidates) used.add(c);
      const sessionId = cs.sessionId || hook?.sessionId || null;
      views.push(
        buildView({
          key: `pid-${cs.pid}`,
          sessionId,
          pid: cs.pid,
          name: hook?.title || cs.name || basename(cs.cwd || hook?.cwd),
          cwd: cs.cwd || hook?.cwd || '',
          entrypoint: cs.entrypoint || hook?.entrypoint || null,
          kind: cs.kind || null,
          version: cs.version || null,
          startedAt: cs.startedAt || hook?.startedAt || null,
          claude: cs,
          hook,
          pendingCount: countPending(pendingBySession, [cs.sessionId, ...candidates.map((c) => c.sessionId)]),
        }),
      );
    }

    for (const hook of hookSessions) {
      if (used.has(hook)) continue;
      const alive = hook.claudePid ? this.pidAlive(hook.claudePid) : now - (hook.updatedAt || 0) < UNTRACKED_SESSION_TTL_MS;
      if (!alive) continue;
      views.push(
        buildView({
          key: `session-${hook.sessionId}`,
          sessionId: hook.sessionId,
          pid: hook.claudePid || null,
          name: hook.title || basename(hook.cwd),
          cwd: hook.cwd || '',
          entrypoint: hook.entrypoint || null,
          kind: null,
          version: null,
          startedAt: hook.startedAt || null,
          hook,
          pendingCount: pendingBySession.get(hook.sessionId) || 0,
        }),
      );
    }

    return views.sort((a, b) => stateRank(a.state) - stateRank(b.state) || (b.updatedAt || 0) - (a.updatedAt || 0));
  }
}

// ---------------------------------------------------------------------------
// Session state resolution
// ---------------------------------------------------------------------------

interface ViewInput {
  key: string;
  sessionId: string | null;
  pid: number | null;
  name: string;
  cwd: string;
  entrypoint: string | null;
  kind: string | null;
  version: string | null;
  startedAt: number | null;
  claude?: ClaudeSessionFile;
  hook?: HookSession;
  pendingCount: number;
}

function buildView(v: ViewInput): SessionView {
  const resolved = resolveState(v.claude, v.hook, v.pendingCount);
  const claudeTs = v.claude ? v.claude.statusUpdatedAt || v.claude.updatedAt || 0 : 0;
  const hookTs = v.hook?.updatedAt || 0;
  return {
    key: v.key,
    sessionId: v.sessionId,
    pid: v.pid,
    name: v.name || 'Claude Code',
    cwd: v.cwd,
    entrypoint: v.entrypoint,
    kind: v.kind,
    version: v.version,
    state: resolved.state,
    stateLabel: resolved.label,
    detail: resolved.detail,
    lastPrompt: v.hook?.lastPrompt || null,
    pendingCount: v.pendingCount,
    startedAt: v.startedAt,
    updatedAt: Math.max(claudeTs, hookTs) || null,
    tracked: !!v.hook,
  };
}

export function resolveState(
  claude: ClaudeSessionFile | undefined,
  hook: HookSession | undefined,
  pendingCount: number,
): { state: SessionState; label: string; detail: string | null } {
  if (pendingCount > 0) {
    return { state: 'approval', label: pendingCount > 1 ? `Waiting for approval (${pendingCount})` : 'Waiting for approval', detail: null };
  }
  const claudeTs = claude ? claude.statusUpdatedAt || claude.updatedAt || 0 : 0;
  const hookTs = hook?.updatedAt || 0;

  if (hook && hook.state && hookTs >= claudeTs) {
    switch (hook.state) {
      case 'tool':
        return { state: 'tool', label: `Running ${hook.tool?.name || 'tool'}`, detail: hook.tool?.summary || null };
      case 'waiting_permission':
        return { state: 'permission', label: 'Waiting for permission in Claude Code', detail: hook.notice || null };
      case 'waiting_input':
        return { state: 'input', label: 'Waiting for input', detail: hook.notice || null };
      case 'compacting':
        return { state: 'compacting', label: 'Compacting', detail: null };
      case 'working':
        return { state: 'working', label: 'Working', detail: null };
      case 'idle':
        return { state: 'idle', label: 'Idle', detail: null };
    }
  }
  if (claude && claude.status) {
    switch (claude.status) {
      case 'busy':
        return { state: 'working', label: 'Working', detail: null };
      case 'idle':
        return { state: 'idle', label: 'Idle', detail: null };
      default:
        return { state: 'unknown', label: capitalize(claude.status), detail: null };
    }
  }
  return { state: 'unknown', label: 'Unknown', detail: null };
}

const STATE_ORDER: SessionState[] = ['approval', 'permission', 'input', 'tool', 'working', 'compacting', 'unknown', 'idle'];

function stateRank(state: SessionState): number {
  return STATE_ORDER.indexOf(state);
}

function countPending(bySession: Map<string, number>, ids: (string | undefined)[]): number {
  let total = 0;
  for (const id of new Set(ids.filter((x): x is string => !!x))) total += bySession.get(id) || 0;
  return total;
}

function olderThan(file: string, ms: number, now: number): boolean {
  try {
    return now - fs.statSync(file).mtimeMs > ms;
  } catch {
    return false;
  }
}

function basename(p: string | undefined): string {
  return p ? path.basename(p) : '';
}

function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function normalizeSpaces(s: string): string {
  return s.trim().replace(/\s+/g, ' ');
}

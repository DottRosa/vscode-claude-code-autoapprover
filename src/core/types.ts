/** A permission update entry, as Claude Code defines it for hooks. */
export interface PermissionUpdate {
  type: string;
  rules?: { toolName: string; ruleContent?: string }[];
  behavior?: string;
  mode?: string;
  directories?: string[];
  destination?: string;
}

/** Written by the hook in `pending/<id>.json` while it waits for a decision. */
export interface PendingRequest {
  id: string;
  sessionId: string;
  agentId: string | null;
  agentType: string | null;
  cwd: string;
  toolName: string;
  toolInput: unknown;
  summary: string;
  description: string | null;
  remember: PermissionUpdate[];
  permissionMode: string | null;
  createdAt: number;
  hookPid: number;
  claudePid: number | null;
}

export type DecisionAction = 'allow' | 'always' | 'deny' | 'pass';

/** Written by the hook in `sessions/<session_id>.json`. */
export interface HookSession {
  sessionId: string;
  cwd?: string;
  transcriptPath?: string;
  permissionMode?: string;
  entrypoint?: string;
  claudePid?: number | null;
  state?: 'idle' | 'working' | 'tool' | 'waiting_permission' | 'waiting_input' | 'compacting';
  tool?: { name: string; summary: string } | null;
  lastPrompt?: string;
  title?: string;
  notice?: string;
  model?: string | null;
  startedAt?: number;
  updatedAt?: number;
  lastEvent?: string;
}

/** Written by Claude Code itself in `~/.claude/sessions/<pid>.json`. */
export interface ClaudeSessionFile {
  pid: number;
  sessionId?: string;
  cwd?: string;
  startedAt?: number;
  procStart?: string;
  version?: string;
  kind?: string;
  entrypoint?: string;
  name?: string;
  status?: string;
  updatedAt?: number;
  statusUpdatedAt?: number;
}

export type SessionState =
  | 'approval'
  | 'permission'
  | 'input'
  | 'tool'
  | 'working'
  | 'compacting'
  | 'idle'
  | 'unknown';

export interface SessionView {
  key: string;
  sessionId: string | null;
  pid: number | null;
  name: string;
  cwd: string;
  entrypoint: string | null;
  kind: string | null;
  version: string | null;
  state: SessionState;
  stateLabel: string;
  detail: string | null;
  lastPrompt: string | null;
  pendingCount: number;
  startedAt: number | null;
  updatedAt: number | null;
  tracked: boolean;
}

export interface AutoState {
  until: number;
  minutes: number;
  armedAt: number;
}

export interface HistoryEntry {
  ts: number;
  sessionId: string;
  cwd: string;
  toolName: string;
  summary: string;
  action: 'allow' | 'always' | 'deny';
  source: 'auto' | 'sidebar';
}

export interface Snapshot {
  auto: AutoState | null;
  pending: PendingRequest[];
  sessions: SessionView[];
  history: HistoryEntry[];
}

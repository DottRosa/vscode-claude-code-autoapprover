import * as fs from 'fs';
import * as path from 'path';
import { unlinkQuiet, writeFileAtomic } from './fsutil';
import { ensureDirs, Paths } from './paths';
import { buildHookCommand, parseHookCommand, Runtime } from './runtime';

interface HookOptions {
  timeout: number;
  async?: boolean;
}

/**
 * Events the hook is registered for. Only PermissionRequest blocks Claude
 * Code (it waits for the sidebar); every other event only records status,
 * so it runs in the background.
 */
export const HOOK_EVENTS: Readonly<Record<string, HookOptions>> = {
  PermissionRequest: { timeout: 86400 },
  SessionStart: { timeout: 30, async: true },
  UserPromptSubmit: { timeout: 30, async: true },
  PreToolUse: { timeout: 30, async: true },
  PostToolUse: { timeout: 30, async: true },
  PostToolUseFailure: { timeout: 30, async: true },
  Notification: { timeout: 30, async: true },
  Stop: { timeout: 30, async: true },
  SubagentStop: { timeout: 30, async: true },
  PreCompact: { timeout: 30, async: true },
  SessionEnd: { timeout: 5 },
};

const MARKER = /claude-autoapprover[\\/]+bin[\\/]+hook\.js/;
const LOCK_STALE_MS = 15_000;

/* eslint-disable @typescript-eslint/no-explicit-any */
type Settings = Record<string, any>;

interface HookEntry {
  type: string;
  command?: string;
  timeout?: number;
  async?: boolean;
  [key: string]: unknown;
}

export interface HooksStatus {
  /** At least one of our hooks is registered. */
  installed: boolean;
  /** Every event is registered with the expected command. */
  complete: boolean;
  command: string | null;
  error: string | null;
}

export function isOurHook(hook: unknown, hookScript?: string): boolean {
  const command = (hook as HookEntry | null)?.command;
  if (typeof command !== 'string') return false;
  return MARKER.test(command) || (!!hookScript && command.includes(hookScript));
}

function desiredEntry(event: string, command: string): HookEntry {
  const opts = HOOK_EVENTS[event];
  const entry: HookEntry = { type: 'command', command, timeout: opts.timeout };
  if (opts.async) entry.async = true;
  return entry;
}

/** Our entries per event, as found in the settings. */
function ourEntries(settings: Settings, hookScript?: string): Map<string, HookEntry[]> {
  const found = new Map<string, HookEntry[]>();
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object') return found;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!group || !Array.isArray(group.hooks)) continue;
      for (const h of group.hooks) {
        if (isOurHook(h, hookScript)) found.set(event, [...(found.get(event) || []), h]);
      }
    }
  }
  return found;
}

export function findOurCommand(settings: Settings, hookScript?: string): string | null {
  const entries = ourEntries(settings, hookScript);
  const preferred = entries.get('PermissionRequest') || [...entries.values()][0];
  return preferred?.[0]?.command || null;
}

export function hooksComplete(settings: Settings, command: string, hookScript?: string): boolean {
  const entries = ourEntries(settings, hookScript);
  if (entries.size !== Object.keys(HOOK_EVENTS).length) return false;
  for (const event of Object.keys(HOOK_EVENTS)) {
    const list = entries.get(event);
    if (!list || list.length !== 1) return false;
    if (JSON.stringify(list[0]) !== JSON.stringify(desiredEntry(event, command))) return false;
  }
  return true;
}

/** Returns a copy of the settings without our hooks; other hooks are left as they are. */
export function removeOurHooks(settings: Settings, hookScript?: string): Settings {
  const copy: Settings = JSON.parse(JSON.stringify(settings));
  const hooks = copy.hooks;
  if (!hooks || typeof hooks !== 'object') return copy;
  let changed = false;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept: unknown[] = [];
    let eventChanged = false;
    for (const group of groups) {
      if (!group || !Array.isArray(group.hooks)) {
        kept.push(group);
        continue;
      }
      const remaining = group.hooks.filter((h: unknown) => !isOurHook(h, hookScript));
      if (remaining.length === group.hooks.length) {
        kept.push(group);
        continue;
      }
      eventChanged = true;
      if (remaining.length > 0) kept.push({ ...group, hooks: remaining });
    }
    if (!eventChanged) continue;
    changed = true;
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }
  if (changed && Object.keys(hooks).length === 0) delete copy.hooks;
  return copy;
}

/** Returns a copy of the settings with exactly one of our hooks per event. */
export function addOurHooks(settings: Settings, command: string, hookScript?: string): Settings {
  const copy = removeOurHooks(settings, hookScript);
  if (!copy.hooks || typeof copy.hooks !== 'object' || Array.isArray(copy.hooks)) copy.hooks = {};
  for (const event of Object.keys(HOOK_EVENTS)) {
    const groups = Array.isArray(copy.hooks[event]) ? copy.hooks[event] : [];
    groups.push({ hooks: [desiredEntry(event, command)] });
    copy.hooks[event] = groups;
  }
  return copy;
}

/**
 * Registers the hook in Claude Code's user settings (~/.claude/settings.json)
 * and keeps a copy of the hook script in a stable location, independent of
 * the extension's install folder.
 */
export class HooksInstaller {
  constructor(private readonly paths: Paths, private readonly bundledHook: string) {}

  status(): HooksStatus {
    try {
      const { data } = this.readSettings();
      const command = findOurCommand(data, this.paths.hookScript);
      return {
        installed: command !== null,
        complete: command !== null && hooksComplete(data, command, this.paths.hookScript) && this.hookScriptCurrent(),
        command,
        error: null,
      };
    } catch (err) {
      return { installed: false, complete: false, command: null, error: (err as Error).message };
    }
  }

  /** The runtime of the installed hook, if any. */
  installedRuntime(): Runtime | null {
    const { command } = this.status();
    return command ? parseHookCommand(command) : null;
  }

  install(runtime: Runtime): boolean {
    this.syncHookScript();
    const command = buildHookCommand(runtime, this.paths.hookScript);
    return this.withLock(() => {
      const { raw, data } = this.readSettings();
      if (hooksComplete(data, command, this.paths.hookScript)) return false;
      this.writeSettings(raw, addOurHooks(data, command, this.paths.hookScript));
      return true;
    });
  }

  uninstall(): boolean {
    return this.withLock(() => {
      const { raw, data } = this.readSettings();
      if (findOurCommand(data, this.paths.hookScript) === null) return false;
      this.writeSettings(raw, removeOurHooks(data, this.paths.hookScript));
      return true;
    });
  }

  /** Copies the bundled hook script when the installed copy differs. */
  syncHookScript(): boolean {
    if (this.hookScriptCurrent()) return false;
    ensureDirs(this.paths);
    writeFileAtomic(this.paths.hookScript, fs.readFileSync(this.bundledHook, 'utf8'), 0o755);
    return true;
  }

  private hookScriptCurrent(): boolean {
    try {
      return fs.readFileSync(this.paths.hookScript, 'utf8') === fs.readFileSync(this.bundledHook, 'utf8');
    } catch {
      return false;
    }
  }

  private readSettings(): { raw: string | null; data: Settings } {
    let raw: string | null = null;
    try {
      raw = fs.readFileSync(this.paths.claudeSettings, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (raw === null || raw.trim() === '') return { raw, data: {} };
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      throw new Error(`${this.paths.claudeSettings} is not valid JSON: ${(err as Error).message}`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`${this.paths.claudeSettings} does not contain a JSON object.`);
    }
    return { raw, data: data as Settings };
  }

  private writeSettings(raw: string | null, data: Settings): void {
    fs.mkdirSync(path.dirname(this.paths.claudeSettings), { recursive: true });
    const backup = `${this.paths.claudeSettings}.autoapprover.bak`;
    if (raw !== null && !fs.existsSync(backup)) fs.writeFileSync(backup, raw);
    const indentMatch = raw?.match(/\n([ \t]+)"/);
    const indent = indentMatch ? indentMatch[1] : 2;
    const trailingNewline = raw === null || raw.endsWith('\n') ? '\n' : '';
    let mode: number | undefined;
    try {
      mode = fs.statSync(this.paths.claudeSettings).mode & 0o777;
    } catch {
      mode = undefined;
    }
    writeFileAtomic(this.paths.claudeSettings, JSON.stringify(data, null, indent) + trailingNewline, mode);
  }

  /** Serializes settings updates coming from several VS Code windows. */
  private withLock<T>(fn: () => T): T {
    ensureDirs(this.paths);
    let fd: number | undefined;
    for (let attempt = 0; attempt < 2 && fd === undefined; attempt++) {
      try {
        fd = fs.openSync(this.paths.installLock, 'wx');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        let age = Infinity;
        try {
          age = Date.now() - fs.statSync(this.paths.installLock).mtimeMs;
        } catch {
          // removed meanwhile
        }
        if (age < LOCK_STALE_MS) {
          throw new Error('Another VS Code window is updating the Claude Code settings. Try again in a moment.');
        }
        unlinkQuiet(this.paths.installLock);
      }
    }
    if (fd === undefined) throw new Error('Could not lock the Claude Code settings.');
    try {
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      return fn();
    } finally {
      fs.closeSync(fd);
      unlinkQuiet(this.paths.installLock);
    }
  }
}

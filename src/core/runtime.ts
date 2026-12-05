import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** The program that runs the hook script. */
export type Runtime = { kind: 'node'; path: string } | { kind: 'electron'; path: string };

const COMMON_NODE_PATHS = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Asks the user's login shell where `node` is, since GUI apps often lack the shell PATH. */
function nodeFromLoginShell(): Promise<string | null> {
  if (process.platform === 'win32') return Promise.resolve(null);
  const shell = process.env.SHELL || '/bin/zsh';
  return new Promise((resolve) => {
    execFile(shell, ['-ilc', 'command -v node'], { timeout: 8000 }, (err, stdout) => {
      if (err) return resolve(null);
      const candidate = stdout
        .split('\n')
        .map((l) => l.trim())
        .reverse()
        .find((l) => path.isAbsolute(l) && /[\\/]node(\.exe)?$/.test(l));
      resolve(candidate && isExecutable(candidate) ? candidate : null);
    });
  });
}

export async function resolveRuntime(configuredNodePath?: string): Promise<Runtime> {
  if (configuredNodePath && isExecutable(configuredNodePath)) return { kind: 'node', path: configuredNodePath };
  const fromShell = await nodeFromLoginShell();
  if (fromShell) return { kind: 'node', path: fromShell };
  const common = COMMON_NODE_PATHS.find(isExecutable);
  if (common) return { kind: 'node', path: common };
  // VS Code's own executable runs plain Node.js scripts with ELECTRON_RUN_AS_NODE.
  return { kind: 'electron', path: process.execPath };
}

export function runtimeExists(runtime: Runtime): boolean {
  return isExecutable(runtime.path);
}

function quote(p: string): string {
  return `"${p.replace(/(["\\$`])/g, '\\$1')}"`;
}

export function buildHookCommand(runtime: Runtime, hookScript: string): string {
  const prefix = runtime.kind === 'electron' ? 'ELECTRON_RUN_AS_NODE=1 ' : '';
  return `${prefix}${quote(runtime.path)} ${quote(hookScript)}`;
}

/** Recovers the runtime from a command written by buildHookCommand. */
export function parseHookCommand(command: string): Runtime | null {
  const m = command.match(/^(ELECTRON_RUN_AS_NODE=1 )?"((?:[^"\\]|\\.)*)"/);
  if (!m) return null;
  const p = m[2].replace(/\\(.)/g, '$1');
  return m[1] ? { kind: 'electron', path: p } : { kind: 'node', path: p };
}

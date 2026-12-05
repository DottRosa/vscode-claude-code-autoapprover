import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Locations shared by every VS Code window and by the hook script. */
export interface Paths {
  home: string;
  pending: string;
  decisions: string;
  sessions: string;
  clients: string;
  bin: string;
  hookScript: string;
  autoFile: string;
  historyFile: string;
  installLock: string;
  claudeConfigDir: string;
  claudeSessions: string;
  claudeSettings: string;
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const home = env.CLAUDE_AUTOAPPROVER_HOME || path.join(os.homedir(), '.claude-autoapprover');
  const claudeConfigDir = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const bin = path.join(home, 'bin');
  return {
    home,
    pending: path.join(home, 'pending'),
    decisions: path.join(home, 'decisions'),
    sessions: path.join(home, 'sessions'),
    clients: path.join(home, 'clients'),
    bin,
    hookScript: path.join(bin, 'hook.js'),
    autoFile: path.join(home, 'auto.json'),
    historyFile: path.join(home, 'history.jsonl'),
    installLock: path.join(home, 'install.lock'),
    claudeConfigDir,
    claudeSessions: path.join(claudeConfigDir, 'sessions'),
    claudeSettings: path.join(claudeConfigDir, 'settings.json'),
  };
}

export function ensureDirs(paths: Paths): void {
  for (const dir of [paths.home, paths.pending, paths.decisions, paths.sessions, paths.clients, paths.bin]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

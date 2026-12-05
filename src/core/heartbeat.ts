import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { unlinkQuiet, writeJsonAtomic } from './fsutil';
import { Paths } from './paths';

/**
 * Tells the hook that a sidebar is open somewhere. While at least one window
 * beats, permission requests are routed to the sidebar; when none does, the
 * hook steps aside and Claude Code asks as usual.
 */
export class ClientHeartbeat {
  private timer: NodeJS.Timeout | undefined;
  private readonly file: string;

  constructor(private readonly paths: Paths, private readonly intervalMs = 3000) {
    this.file = path.join(paths.clients, `${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`);
  }

  get active(): boolean {
    return this.timer !== undefined;
  }

  start(): void {
    if (this.timer) return;
    this.beat();
    this.timer = setInterval(() => this.beat(), this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    unlinkQuiet(this.file);
  }

  private beat(): void {
    try {
      fs.mkdirSync(this.paths.clients, { recursive: true });
      writeJsonAtomic(this.file, { pid: process.pid, ts: Date.now() });
    } catch {
      // next beat retries
    }
  }
}

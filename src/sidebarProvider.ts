import * as crypto from 'crypto';
import * as os from 'os';
import * as vscode from 'vscode';
import { ClientHeartbeat } from './core/heartbeat';
import { HooksStatus } from './core/hooksInstaller';
import { StateStore } from './core/store';
import { DecisionAction } from './core/types';

export interface SidebarActions {
  decide(id: string, action: DecisionAction): void;
  arm(minutes: number): void;
  disarm(): void;
  installHooks(): void;
  uninstallHooks(): void;
  hooksStatus(): HooksStatus;
  defaultMinutes(): number;
}

const DECISIONS: ReadonlySet<string> = new Set(['allow', 'always', 'deny', 'pass']);

/**
 * The sidebar. Every window renders the same shared state; while the view is
 * open in a window, that window counts as a client for the hook.
 */
export class SidebarProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly store: StateStore,
    private readonly heartbeat: ClientHeartbeat,
    private readonly actions: SidebarActions,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    this.heartbeat.start();

    view.onDidDispose(() => {
      if (this.view !== view) return;
      this.view = undefined;
      this.heartbeat.stop();
    });
    view.onDidChangeVisibility(() => this.update());
    view.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
    this.update();
  }

  update(): void {
    const view = this.view;
    if (!view) return;
    const snap = this.store.current;
    const count = snap.pending.length;
    view.badge = count > 0 ? { value: count, tooltip: `${count} Claude Code request${count > 1 ? 's' : ''} to approve` } : undefined;
    void view.webview.postMessage({
      type: 'state',
      state: {
        ...snap,
        hooks: this.actions.hooksStatus(),
        defaultMinutes: this.actions.defaultMinutes(),
        home: os.homedir(),
        now: Date.now(),
      },
    });
  }

  private onMessage(msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    const m = msg as Record<string, unknown>;
    switch (m.type) {
      case 'ready':
        this.update();
        break;
      case 'decide':
        if (typeof m.id === 'string' && typeof m.action === 'string' && DECISIONS.has(m.action)) {
          this.actions.decide(m.id, m.action as DecisionAction);
        }
        break;
      case 'arm':
        if (typeof m.minutes === 'number') this.actions.arm(m.minutes);
        break;
      case 'disarm':
        this.actions.disarm();
        break;
      case 'installHooks':
        this.actions.installHooks();
        break;
      case 'uninstallHooks':
        this.actions.uninstallHooks();
        break;
    }
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(media, 'sidebar.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(media, 'sidebar.css'));
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `img-src ${webview.cspSource} data:`,
      `font-src ${webview.cspSource}`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${style}">
  <title>Claude AutoApprover</title>
</head>
<body>
  <div id="auto"></div>
  <div id="hooks"></div>
  <section>
    <h2>Pending approvals <span class="count" id="pending-count">0</span></h2>
    <div id="pending"></div>
  </section>
  <section>
    <h2>Claude Code sessions <span class="count" id="sessions-count">0</span></h2>
    <div id="sessions"></div>
  </section>
  <details id="history-box">
    <summary>Recent decisions</summary>
    <div id="history"></div>
  </details>
  <footer id="footer"></footer>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }
}

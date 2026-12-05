import * as path from 'path';
import * as vscode from 'vscode';
import { ClientHeartbeat } from './core/heartbeat';
import { HooksInstaller, HooksStatus } from './core/hooksInstaller';
import { formatRemaining, parseMinutes } from './core/format';
import { ensureDirs, resolvePaths } from './core/paths';
import { resolveRuntime, Runtime, runtimeExists } from './core/runtime';
import { MAX_ARM_MINUTES, StateStore } from './core/store';
import { AutoState, DecisionAction } from './core/types';
import { SidebarProvider } from './sidebarProvider';

const VIEW_ID = 'claudeAutoApprover.sidebar';
const OPEN_SIDEBAR = 'workbench.view.extension.claudeAutoApprover';
const HOOKS_RECHECK_MS = 30_000;
const STATUS_TICK_MS = 10_000;

export function activate(context: vscode.ExtensionContext): void {
  const paths = resolvePaths();
  ensureDirs(paths);
  const store = new StateStore(paths);
  const installer = new HooksInstaller(paths, context.asAbsolutePath(path.join('hook', 'hook.js')));
  const heartbeat = new ClientHeartbeat(paths);
  let hooks: HooksStatus = installer.status();

  const config = () => vscode.workspace.getConfiguration('claudeAutoApprover');
  const defaultMinutes = () => {
    const value = config().get<number>('defaultArmMinutes', 480);
    return Number.isFinite(value) && value > 0 ? value : 480;
  };

  const refreshHooksStatus = () => {
    hooks = installer.status();
    sidebar.update();
    updateStatusBar();
  };

  async function pickRuntime(preferInstalled: boolean): Promise<Runtime> {
    const configured = config().get<string>('nodePath', '').trim();
    const installed = preferInstalled && !configured ? installer.installedRuntime() : null;
    if (installed && runtimeExists(installed)) return installed;
    return resolveRuntime(configured || undefined);
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  async function installHooks(): Promise<void> {
    try {
      const runtime = await pickRuntime(false);
      const changed = installer.install(runtime);
      refreshHooksStatus();
      void vscode.window.showInformationMessage(
        changed
          ? `Claude Code hooks installed in ${paths.claudeSettings}. Restart Claude Code sessions that were already running if their requests do not show up.`
          : 'Claude Code hooks are already installed.',
      );
    } catch (err) {
      void vscode.window.showErrorMessage(`Could not install the Claude Code hooks: ${(err as Error).message}`);
    }
  }

  async function uninstallHooks(): Promise<void> {
    try {
      const changed = installer.uninstall();
      refreshHooksStatus();
      void vscode.window.showInformationMessage(
        changed ? 'Claude Code hooks removed.' : 'Claude Code hooks were not installed.',
      );
    } catch (err) {
      void vscode.window.showErrorMessage(`Could not remove the Claude Code hooks: ${(err as Error).message}`);
    }
  }

  /** Keeps installed hooks current (new events, moved runtime, updated script). Silent. */
  async function refreshInstalledHooks(): Promise<void> {
    if (!installer.status().installed) return;
    try {
      installer.syncHookScript();
      if (!installer.status().complete) installer.install(await pickRuntime(true));
    } catch {
      // another window may be doing the same; the next activation retries
    }
    refreshHooksStatus();
  }

  function decide(id: string, action: DecisionAction): void {
    const result = store.decide(id, action);
    if (result === 'taken') vscode.window.setStatusBarMessage('Request already answered from another window.', 3000);
    if (result === 'gone') vscode.window.setStatusBarMessage('Request is no longer pending.', 3000);
  }

  function arm(minutes: number): AutoState | undefined {
    try {
      const auto = store.arm(minutes);
      const until = new Date(auto.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const warning = hooks.installed ? '' : ' Claude Code hooks are not installed, so nothing will be approved yet.';
      void vscode.window
        .showWarningMessage(
          `AUTO mode armed for ${auto.minutes} minutes (until ${until}): every Claude Code permission request is approved.${warning}`,
          ...(hooks.installed ? ['DISARM'] : ['Install hooks', 'DISARM']),
        )
        .then((choice) => {
          if (choice === 'DISARM') disarm();
          if (choice === 'Install hooks') void installHooks();
        });
      return auto;
    } catch (err) {
      void vscode.window.showErrorMessage((err as Error).message);
      return undefined;
    }
  }

  function disarm(): void {
    const wasArmed = !!store.current.auto;
    store.disarm();
    if (wasArmed) vscode.window.setStatusBarMessage('AUTO mode disarmed.', 4000);
  }

  async function armCommand(arg?: unknown): Promise<void> {
    let minutes = parseMinutes(arg);
    if (minutes === undefined) {
      const value = await vscode.window.showInputBox({
        title: 'ARM — Claude Code AUTO mode',
        prompt: `Minutes during which every Claude Code permission request is approved automatically (max ${MAX_ARM_MINUTES}).`,
        value: String(defaultMinutes()),
        validateInput: (v) => (parseMinutes(v) === undefined ? 'Enter a number of minutes, e.g. 480' : undefined),
      });
      if (value === undefined) return;
      minutes = parseMinutes(value);
    }
    if (minutes !== undefined) arm(minutes);
  }

  // -------------------------------------------------------------------------
  // UI
  // -------------------------------------------------------------------------

  const sidebar = new SidebarProvider(context.extensionUri, store, heartbeat, {
    decide,
    arm: (m) => void arm(m),
    disarm,
    installHooks: () => void installHooks(),
    uninstallHooks: () => void uninstallHooks(),
    hooksStatus: () => hooks,
    defaultMinutes,
  });

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBar.command = OPEN_SIDEBAR;
  let lastAuto: AutoState | null = null;

  function updateStatusBar(): void {
    const snap = store.current;
    const now = Date.now();
    if (lastAuto && !snap.auto && lastAuto.until <= now + 1000 && vscode.window.state.focused) {
      void vscode.window.showInformationMessage('Claude Code AUTO mode expired: permission requests need your approval again.');
    }
    lastAuto = snap.auto;

    if (snap.auto) {
      statusBar.text = `$(zap) AUTO ${formatRemaining(snap.auto.until - now)}`;
      statusBar.tooltip = `Claude Code AUTO mode: every permission request is approved until ${new Date(snap.auto.until).toLocaleString()}.`;
      statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else if (snap.pending.length > 0) {
      statusBar.text = `$(bell-dot) ${snap.pending.length} to approve`;
      statusBar.tooltip = 'Claude Code requests waiting for approval. Click to open the sidebar.';
      statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
      statusBar.text = `$(shield) ${snap.sessions.length}`;
      statusBar.tooltip = `Claude AutoApprover — ${snap.sessions.length} Claude Code session(s)${hooks.installed ? '' : ' — hooks not installed'}`;
      statusBar.backgroundColor = undefined;
    }
    statusBar.show();
  }

  store.on('change', () => {
    sidebar.update();
    updateStatusBar();
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, sidebar, { webviewOptions: { retainContextWhenHidden: true } }),
    statusBar,
    vscode.commands.registerCommand('claudeAutoApprover.arm', armCommand),
    vscode.commands.registerCommand('claudeAutoApprover.disarm', disarm),
    vscode.commands.registerCommand('claudeAutoApprover.installHooks', installHooks),
    vscode.commands.registerCommand('claudeAutoApprover.uninstallHooks', uninstallHooks),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeAutoApprover.nodePath') && hooks.installed) {
        void pickRuntime(false).then((runtime) => {
          try {
            installer.install(runtime);
          } catch (err) {
            void vscode.window.showErrorMessage(`Could not update the Claude Code hooks: ${(err as Error).message}`);
          }
          refreshHooksStatus();
        });
      }
      if (e.affectsConfiguration('claudeAutoApprover.defaultArmMinutes')) sidebar.update();
    }),
  );

  const statusTimer = setInterval(updateStatusBar, STATUS_TICK_MS);
  const hooksTimer = setInterval(() => {
    const next = installer.status();
    if (JSON.stringify(next) !== JSON.stringify(hooks)) refreshHooksStatus();
  }, HOOKS_RECHECK_MS);
  context.subscriptions.push({
    dispose: () => {
      clearInterval(statusTimer);
      clearInterval(hooksTimer);
      heartbeat.stop();
      store.dispose();
    },
  });

  store.start();
  updateStatusBar();
  void refreshInstalledHooks();
}

export function deactivate(): void {
  // disposables registered in activate() clean everything up
}

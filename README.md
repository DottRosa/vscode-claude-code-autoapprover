# Claude Code AutoApprover

A VS Code extension that adds a sidebar where you can answer every Claude Code
permission request from one place, across all VS Code windows, and arm a
time-limited **AUTO** mode that approves every request on its own.

## Features

- **Pending approvals**: every Claude Code request that needs your permission
  (Bash commands, file edits, web fetches, MCP tools…) is shown with its
  command or path and four buttons:
  - **Allow**: run it once.
  - **Allow & remember**: run it and save the rule Claude Code itself would
    offer (for example `Bash(npm test:*)` for this project, or "accept edits
    for this session"). The rule is shown under the buttons.
  - **Deny**: refuse it; Claude is told the request was denied.
  - **Skip**: remove it from the sidebar and let Claude Code's own prompt
    handle it.
- Questions from Claude (`AskUserQuestion`) and plan approvals
  (`ExitPlanMode`) are not permission requests and are left to Claude Code.
- **AUTO mode**: run **ARM** from the Command Palette
  (`Claude AutoApprover: ARM`) and enter the minutes, e.g. `480`. Until it
  expires, every permission request is approved immediately, including the
  ones already waiting. **DISARM** stops it early. The remaining time is shown
  in the sidebar and in the status bar of every window.
- **Sessions**: every running Claude Code instance (VS Code panel or CLI) with
  its current state: idle, working, running a tool, waiting for approval,
  waiting for input, compacting.
- **Recent decisions**: what was approved or denied, and whether by you or by
  AUTO mode.

### Several VS Code windows

The state is shared through files in `~/.claude-autoapprover`, not owned by a
window: opening the sidebar in one window handles the Claude Code sessions of
every window, and opening it in several windows at once is safe. When two
windows answer the same request, the first answer wins and the other is
ignored. ARM and DISARM apply everywhere.

## How it works

The extension registers a command hook in Claude Code's user settings
(`~/.claude/settings.json`) for these events:

| Event | Purpose |
| --- | --- |
| `PermissionRequest` | Approves while AUTO mode is armed; otherwise publishes the request and waits for the sidebar. |
| `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Notification`, `Stop`, `SubagentStop`, `PreCompact`, `SessionEnd` | Record each session's status. These run in the background (`async`) and never slow Claude down. |

The hook script is copied to `~/.claude-autoapprover/bin/hook.js`, so it does
not depend on where the extension is installed. It runs with the Node.js found
in your login shell, or with the Node.js runtime bundled with VS Code
(`claudeAutoApprover.nodePath` overrides it).

A request is routed to the sidebar only while the sidebar is open in at least
one window. When no window has it open, or every window closes, the hook steps
aside and Claude Code asks as usual. A request answered in Claude Code's own
prompt disappears from the sidebar.

The hook never blocks Claude Code on errors: if anything goes wrong it exits
without a decision and Claude Code falls back to its normal prompt.

Shared state:

```
~/.claude-autoapprover/
  bin/hook.js          hook script run by Claude Code
  pending/<id>.json    requests waiting for a decision
  decisions/<id>.json  decisions (created exclusively: first window wins)
  sessions/<id>.json   session status recorded by the hook
  clients/<id>.json    heartbeats of the windows with the sidebar open
  auto.json            AUTO mode expiry
  history.jsonl        decision log
```

The list of running sessions also comes from Claude Code's own
`~/.claude/sessions/<pid>.json`, so sessions started before the hooks were
installed still appear.

## Installation

```sh
npm install
npm run package
code --install-extension claude-code-autoapprover-0.1.0.vsix
```

Then open the **Claude AutoApprover** view in the activity bar and click
**Install hooks**. Before the first change a backup of the settings is saved as
`~/.claude/settings.json.autoapprover.bak`. Claude Code sessions that were
already running may need a restart to load the hooks.

To remove the hooks: **Uninstall** at the bottom of the sidebar, or
`Claude AutoApprover: Uninstall Claude Code Hooks`. Only the extension's own
entries are removed; other hooks are left as they are.

## Commands and settings

| Command | |
| --- | --- |
| `Claude AutoApprover: ARM` | Arms AUTO mode. Asks for the minutes; also accepts a number as argument, e.g. a keybinding with `"args": 480`. |
| `Claude AutoApprover: DISARM` | Stops AUTO mode. |
| `Claude AutoApprover: Install Claude Code Hooks` | Adds or updates the hooks. |
| `Claude AutoApprover: Uninstall Claude Code Hooks` | Removes the hooks. |

| Setting | Default | |
| --- | --- | --- |
| `claudeAutoApprover.defaultArmMinutes` | `480` | Minutes proposed by ARM. |
| `claudeAutoApprover.nodePath` | `""` | Node.js binary for the hook. Empty: auto-detect. |

Example keybinding:

```json
{ "key": "ctrl+alt+a", "command": "claudeAutoApprover.arm", "args": 480 }
```

## Safety notes

- AUTO mode approves **everything** Claude Code would ask about, for as long
  as it is armed (at most 7 days). Deny rules in your Claude Code settings
  still apply: a hook cannot approve what a deny rule refuses.
- "Allow & remember" persists rules exactly like the matching option in
  Claude Code's prompt; check the destination shown under the buttons.

## Development

```sh
npm install
npm test        # compiles, then runs the hook and core tests
```

Press `F5` in VS Code to start an Extension Development Host. `src/core` has
no dependency on the `vscode` module and is covered by `test/core.test.js`;
the hook is covered by `test/hook.test.js`, which runs it as Claude Code does.

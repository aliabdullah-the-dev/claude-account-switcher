# Changelog

## 1.5.0

- Switching now checks whether Claude Code is working in any window. If a chat is running a turn or waiting for your permission, you get a warning that names the account and project, and Switch Anyway is the only way to continue. Idle chats do not warn. The check covers every configured account folder, so a window on another account is included.
- Also applies to the Add Account setup step. The startup auto-apply uses the same check.
- New setting `claudeAccounts.warnWhenClaudeBusy` (default on).
- The check reads `sessions/<pid>.json` in each account folder. Claude Code does not document that format, so it is read defensively, and a file it cannot understand is ignored. See TESTING.md section J to verify it on your machine.

## 1.4.1

- Fix: the caveat list showed everything unticked on the second run. Items that are linked now start ticked and say "Linked now (your selection)". Items that are not linked say "Not linked (default)", or "Not linked (a normal copy is there)" when a normal file replaced a link.
- Unticking an item that is linked now removes its link. The shared data stays in the main folder, and a `.bak` copy from the earlier link is moved back into place. The confirmation names what will be unlinked.

## 1.4.0

- New link check. At startup the extension verifies that every shared item it linked is still a link, and warns if Claude Code replaced one with a normal file (confirmed in testing: `claude purge` run under the Work account replaced the `history.jsonl` link). Repair renames the replaced copy to `.bak` and links it again.
- New command **Claude Accounts: Verify Shared Links** and setting `claudeAccounts.verifyLinks` (default on).
- The paste-cache note now explains that it belongs with `history.jsonl` and that a purge does not break it, because it is a folder link.

## 1.3.3

- Removed the "not ticked by default" label from the caveat list.
- Clearer history.jsonl note: the only risk is that claude purge can rewrite the file and replace the link, and purging a project removes its prompts for both accounts.

## 1.3.2

- `plugins` is no longer ticked by default in the caveat list. Nothing with a caveat is ticked until you tick it.
- The plugins note now explains what linking does to the existing Work folder (renamed to `plugins.bak`), and that plugins marked `@synced` come from your claude.ai account and gain nothing from sharing.

## 1.3.1

- Default shared items now cover everything the Claude Code docs list as user config or state that is safe to share: `rules`, `output-styles`, `workflows`, `themes`, `agent-memory`, `hooks`, `scripts`, `plans`, `tasks`, `keybindings.json`, plus `history.jsonl` and `paste-cache`.
- Items with caveats (`plugins`, `history.jsonl`, `paste-cache`) are confirmed in a tick list each time you link, with the reason shown. `history.jsonl` and `paste-cache` start unticked. Escape cancels linking.
- Optional files such as `history.jsonl` and `keybindings.json` are skipped until they exist in the main folder, instead of being created empty (an empty keybindings file is not valid).
- Tests now run against a throwaway home folder.

## 1.3.0

- New command **Claude Accounts: Add Account**. It asks for a name and a new folder, saves the account, creates the folder, switches to it, guides you through signing in, reloads once, then offers to link the shared folders. The startup question is skipped right after setup.
- Default shared items now also include `file-history` (rewind snapshots) and `plugins` (installed plugin files). Run Link Shared Folders again on existing accounts to pick them up. Existing real folders are renamed to `.bak`, never deleted.
- Folders that stay separate on purpose: `backups`, `cache`, `telemetry`, `state`, `sessions`, `.claude.json`, `.last-cleanup` and `.credentials.json`.
- New walkthrough step for adding more accounts.

## 1.2.1

- The setup walkthrough now signs in before linking, so nothing shared is touched until the new account works.
- Linking no longer blames Developer Mode when a folder is in use. It reports which item is in use and changes nothing.
- If creating a link fails after an existing copy was moved aside, the original is put back.

## 1.2.0

- Correction: 1.1.1 said the Claude panel switches right away and a reload is only needed if it does not. Testing showed that chats already open keep the previous account until the window reloads, and report "Not logged in" if that account has no login. The prompt now says so.
- New setting `claudeAccounts.reloadAfterSwitch`: `ask` (default), `always` or `never`.
- The status bar shows a sync marker and a warning background after a switch until the window reloads, and the first item in the switch picker reloads the window.

## 1.1.1

- When the Claude Code extension refuses a workspace-level account setting, the extension now remembers the refusal for that Claude Code version, stops retrying and repeating the warning, and offers a one-click switch to global mode.
- New walkthrough step and command, Two Windows, Two Accounts (Profiles Guide), explaining how to run two accounts in two windows with VS Code Profiles.
- The reload prompt now says the Claude panel normally switches right away and a reload is only needed if it does not.
- Picking per project mode on a version that already refused it warns up front.

## 1.1.0

- New setting `claudeAccounts.settingsScope`: `global` (default) or `workspace`. Workspace mode stores the account per project so two windows can use two accounts at once, verifies the write, and falls back to global with a warning if the Claude Code extension refuses it.
- New setting `claudeAccounts.excludeFromGit` and a git-exclude helper so a created `.vscode/settings.json` is never committed.
- New command Choose Where the Account Is Stored and a walkthrough step for it.
- Switching in workspace mode clears a leftover user-level value so Main stays Main.
- Real VS Code integration tests (`npm run test:integration`), F5 launch config, TESTING.md and CLAUDE.md.

## 1.0.0

- Status bar account switcher for the Claude Code VS Code extension.
- Startup prompt: when a project opens with no saved account, ask which one to use. Options are use now, always use this account for the project, never ask in this project, and stop asking everywhere.
- Per-project saved choices, with a command to change or forget them.
- Link shared folders (projects, memory, commands, skills, agents, CLAUDE.md, settings.json) between accounts. Existing data is backed up, login files are never linked.
- Setup walkthrough with a Windows Developer Mode check and shortcut to Windows settings.
- Reload loop protection, workspace override warning, and a log channel.

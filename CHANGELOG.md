# Changelog

## 1.7.0

- New: see which account each open chat belongs to. A chat belongs to the account that started it, which can differ from the active account, and then it cannot send. A marker next to Claude's own buttons in its sidebar, and in the Sessions list's title bar, shows a check, or a yellow warning when a chat in the window belongs to another account. Click it for every open chat and its account, with *Switch to* or *Copy /fork* for a chat that cannot send. New setting `claudeAccounts.showChatAccount` (default on) and command **Show Which Account Each Chat Belongs To**.
- New: tidy chats forked after an account switch. A chat belongs to the account that started it, so after a switch an open chat asks you to `/fork` it, leaving a stuck original and "*title* (fork)". New setting `claudeAccounts.tidyForks` (default `off`): `rename` gives a fork that has worked on the new account its original's title; `renameAndArchive` also moves the original, and other forks of it that could not send, to `archived-chats` in the main account's folder. Forks made on purpose on the same account are left alone, open originals wait until they close, and originals used again after the fork are kept. Nothing is deleted: a notification offers Undo, and the new command **Restore an Archived Chat** puts an archive back. The new command **Tidy Forked Chats Now** does it on demand after showing what will change.

## 1.6.2

- Fix: after switching from the status bar, the window reload showed the startup prompt again, and picking the same account then offered to save it. A status bar switch now counts as the answer for that project.
- The startup prompt asks at most once per project each time VS Code starts. Reloading the window, for example after a switch or an extension update, no longer brings it back. It returns the next time VS Code starts, unless the project has a saved choice.

## 1.6.1

- The account pickers (the startup prompt and the status bar switcher) now open with the active account highlighted, so Enter keeps it. Before, the first item was always highlighted. If the active folder is not one of your accounts, the first item is highlighted as before.

## 1.6.0

- New: choose the main account, the one the others link to, with `"main": true` on an account. Without it, the account on the default folder is main, else the first account. Before, the main folder was always `~/.claude`.
- When the main account changes, the extension asks once to relink the other accounts. Links to the old main folder are replaced, real files are renamed to `.bak`, and items that already share the same data are left alone, so promoting a linked account cannot create a link loop.
- The default folder written out as `${home}/.claude` now counts as the default account: it shows as that account instead of "custom", and switching to it removes `CLAUDE_CONFIG_DIR` instead of writing it, which would have made Claude Code look for the login in the wrong place.
- Fix: the publisher is `ali-abdullah` again. A comma-separated publisher changed the extension ID, so VS Code did not load it and saved state would have been lost.
- Security: `claudeAccounts.accounts`, `claudeAccounts.sharedItems` and `claudeAccounts.settingsScope` are now user settings only. A project's `.vscode/settings.json` can no longer define accounts, which could have pointed `CLAUDE_CONFIG_DIR` at a folder inside the repository.
- The reload loop guard no longer depends on timing. Before a startup apply the extension records which account it applied, clears the record once that account shows up active, and warns if it is still not active on the next start, however long the reload took. An answer to the startup prompt now skips only the next start, also without a time limit.
- Picking *Use now* for the same account twice in a row in a project offers to save it, so the prompt stops.
- New: when a project opens and its account would be applied globally, the extension asks first if Claude is open in other VS Code windows on a different account, since the switch changes every window. Offers the Profiles guide. Terminal sessions and chats in the window being opened are not counted. New setting `claudeAccounts.warnOtherWindows` (default on).
- README: fixed the per project fallback wording, pointed the global mode limitation at Profiles, and listed the missing settings and commands.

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

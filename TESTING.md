# Manual test checklist

Automated tests cannot open two real windows, so run this once on a Windows machine with two Claude accounts. Install the .vsix first.

## A. Setup
1. Windows Settings > System > For developers: Developer Mode on.
2. Run **Claude Accounts: Check Windows Developer Mode**. Expect a message that file links work.
3. Switch to Work from the status bar, sign in from the Claude panel (or run **Open Terminal as Account** and use `/login`). Do not start a chat yet.
4. Reload the window, then run **Link Shared Folders to an Account** and pick Work. Expect no errors in the output panel.

## B0. Reload behavior
1. Start a chat on Main and send a message. Switch to Work from the status bar without reloading and send another message in the same chat. Expected: it can report "Not logged in" or keep the old account. The status bar shows a sync marker.
2. Click the status bar item. The first entry reloads the window. After the reload the same chat must use the new account.
3. Set `claudeAccounts.reloadAfterSwitch` to `always` and repeat. The window should reload by itself.

## B. Global mode (default)
1. Click the status bar item, pick Work, click Reload Window. Expect "Claude: Work" and the Work email in the Claude panel.
2. Pick Main. Expect Main again after reload.

## C. Startup prompt
1. Open a folder with no saved account. Expect the picker.
2. Pick "Always use Work here". Expect a reload, then Work, with a pin in the status bar.
3. Close and reopen the folder. Expect no prompt.
4. Open a second folder, pick "Never ask in this project". Reopen it. Expect no prompt.
5. Run **Saved Account for This Project** and choose Forget. Reopen. Expect the prompt again.
6. Open a third folder, pick "Stop asking at startup in every project". Expect no prompt in any new folder. Projects with a saved account still switch.

## D. Per project mode, two windows at once
1. Run **Choose Where the Account Is Stored** and pick Per project.
2. Window 1: open project A, switch to Work, reload.
3. Window 2 (File > New Window): open project B, switch to Main, reload.
4. In both windows start a new Claude conversation. Window 1 must show the Work account and window 2 the Main account. Check the email in each Claude panel.
5. Check `.vscode/settings.json` in project A contains `CLAUDE_CONFIG_DIR`, and `git status` in project A does not list it.
6. Expected on some versions: a warning saying the Claude Code extension does not accept a workspace-level account setting. The account is then set globally and both windows change together. Use section F instead.
7. If step 4 shows the same account in both windows, or you saw a warning about workspace-level settings, your Claude Code version refuses workspace settings. Switch back to Global, or use VS Code Profiles. Note the Claude Code extension version for a bug report.

## E. Shared data
1. In window 1 (Work) start a conversation in project A and let Claude save a memory note.
2. Switch the window to Main, reopen project A. Expect the same history in `/resume` and the same project memory.

## F. Two windows with VS Code Profiles
1. Gear icon > Profiles > Create Profile, name it Work, copy from the default profile.
2. Keep `claudeAccounts.settingsScope` on Global. Sign in to both accounts once with **Open Terminal as Account**.
3. Window 1 on the default profile: switch to Main. Window 2 on the Work profile (use Profiles > Switch Profile, then open another folder): switch to Work.
4. Switch again in window 2. Window 1 must keep Main. Check the email in each Claude panel.
5. Close and reopen both folders. Each should reopen on its own profile and account.

## G. Add Account wizard

1. Run Claude Accounts: Add Account. Try a name that already exists and the main folder. Both should be refused.
2. Add a new account with a new folder. The folder is created and the status bar picker lists it.
3. Choose Start setup. The Claude panel shows the login screen. Sign in with a private browser window, then click Continue.
4. The window reloads. A message offers to link shared folders. Choose Link now.
5. Check the new folder: projects, file-history and plugins are junctions, CLAUDE.md and settings.json are symlinks.
6. Open an old chat in the new account. It should be visible.

## H. Caveat confirmation

1. Run Link Shared Folders to an Account for Work. A tick list shows plugins, history.jsonl and paste-cache, each with its reason. Nothing is ticked.
2. Confirm, then check Work: rules, output-styles, agent-memory and the other folders are junctions. history.jsonl is absent.
3. Run it again, tick history.jsonl (Developer Mode on). Work\history.jsonl is now a symlink. Press the up arrow in a Work chat and see prompts typed in Main.
4. Optional: tick plugins only if you installed plugins by hand. Plugins marked @synced come from your claude.ai login and need no sharing.

## I. Link check

1. Link history.jsonl to Work. Run Claude Accounts: Verify Shared Links. It says all links are intact.
2. Replace the link as a purge would: `Remove-Item C:\Users\Romeo\.claude-work\history.jsonl; "x" | Set-Content C:\Users\Romeo\.claude-work\history.jsonl`.
3. Reload the window. A warning names Work and history.jsonl. Click Repair.
4. `Get-Item C:\Users\Romeo\.claude-work\history.jsonl | Select LinkType` shows SymbolicLink, and history.jsonl.bak exists next to it.
5. Optional: repeat the real test. Run `claude purge` on a throwaway project with CLAUDE_CONFIG_DIR set to Work, reload, and confirm the warning appears.

## J. Busy warning

1. Start a long task in a Claude chat in one window (for example ask it to read many files and summarize).
2. While it is working, in PowerShell: `Get-ChildItem C:\Users\Romeo\.claude-work\sessions | ForEach-Object { Get-Content $_.FullName }` (use `.claude` for the main account). You should see a file with `"status":"busy"`. If the file or the field is missing, tell me what it shows, because the warning depends on it.
3. From the status bar, try to switch accounts. A warning names the account and project. Cancel, and confirm nothing changed.
4. Wait for the chat to finish, switch again. No warning.
5. Leave a permission prompt unanswered. The warning should say the chat is waiting for you.

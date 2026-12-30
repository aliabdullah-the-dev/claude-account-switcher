# Claude Account Switcher

Use more than one Claude plan in VS Code without losing your projects, history or memory. Created by Ali Abdullah.

The Claude Code extension keeps your login, history and project memory in one config folder. This extension gives each account its own folder (so each keeps its own login), links the folders you want shared (history, project memory, skills, settings), and lets you switch from the status bar.

## Features

- **Status bar switcher.** Shows the active account, with a pin icon when the project has a saved account.
- **Ask at startup.** When a project opens with no saved account, a picker asks which one to use. It asks at most once per project each time VS Code starts: reloading the window does not bring it back, and switching from the status bar counts as your answer.
  - *Use now* switches for this time only. If you pick the same account this way twice in a row for a project, you are offered to save it.
  - *Always use X here* saves the account for the project and never asks again.
  - *Never ask in this project* keeps the active account and stops the prompt for that project.
  - *Stop asking at startup* turns the prompt off everywhere. Saved project choices still apply.
- **Saved choices per project.** Change or forget one with **Claude Accounts: Saved Account for This Project**.
- **Choose where the account is stored.** *Global* (default) shares one account across all windows. *Per project* stores it in each project's `.vscode/settings.json`, but only works if your Claude Code extension accepts workspace-level settings, and many versions refuse them. If yours does not, the extension falls back to global, remembers the refusal for that Claude Code version, tells you once, and offers to switch to global mode. In per project mode the settings file is added to `.git/info/exclude` when this extension creates it, so it is never committed.
- **Shared data.** One command links `projects`, `commands`, `skills`, `agents`, `CLAUDE.md` and `settings.json` from your main account into each other account. Existing copies are renamed to `.bak`. Login files are never linked.
- **Windows onboarding.** A setup walkthrough checks whether Developer Mode is on, opens the Windows setting for you, and guides you through accounts, linking, sign in and startup behaviour.

## Two windows on two accounts

In global mode a switch changes every window. When a project opens and its saved account would switch every window while Claude is open in another window on a different account, you are asked first and can keep the current account. If your Claude Code version refuses per project settings, use **VS Code Profiles** instead, because each profile has its own user settings:

1. Gear icon > Profiles > Create Profile. Name it "Work" and copy from your default profile.
2. In a window on the Work profile, switch to Work from the status bar. Keep `claudeAccounts.settingsScope` on `global`.
3. Leave the default profile on Main.
4. VS Code remembers which profile each folder was last opened with.

Sign in to each account once first. Run **Claude Accounts: Two Windows, Two Accounts (Profiles Guide)** to open this as a walkthrough step. Saved project choices are stored by this extension and have not been tested across profiles.

## Getting started

1. Install the extension and accept the setup offer on first run, which opens a walkthrough (reopen it any time with **Claude Accounts: Open Setup Walkthrough**).
2. On Windows, turn on Developer Mode (Settings > System > For developers). Without it, `CLAUDE.md` and `settings.json` cannot be linked. Folders link without it.
3. Switch to the other account from the status bar and sign in from the Claude panel (or use **Open Terminal as Account** and `/login`). Do not start a chat yet.
4. Reload the window, then run **Link Shared Folders to an Account**.
5. Pick how startup should behave with **Configure Startup Prompt**.

## Adding an account

Run **Claude Accounts: Add Account**. The wizard names the account, creates its folder, switches to it so the Claude panel shows the login screen, waits while you sign in, reloads the window once, and then links the shared folders. You can stop at any step and run **Link Shared Folders to an Account** later.

## What is shared and what is not

| Item | Shared | Why |
| --- | --- | --- |
| `projects` | Yes | Chat transcripts and auto memory per project |
| `file-history` | Yes | Rewind snapshots, keyed by session so nothing collides |
| `commands`, `skills`, `agents`, `rules`, `output-styles`, `workflows`, `themes` | Yes | Your customizations |
| `agent-memory` | Yes | Persistent memory for subagents |
| `hooks`, `scripts` | Yes | Files the shared `settings.json` hooks may call |
| `plans`, `tasks` | Yes | Plan files and task lists |
| `CLAUDE.md`, `settings.json`, `keybindings.json` | Yes | Instructions, preferences and shortcuts (file links need Windows Developer Mode) |
| `plugins` | Confirmed, off by default | Plugins synced from your claude.ai account download here, so accounts can overwrite each other's synced plugins |
| `history.jsonl` | Confirmed, off by default | Shared prompt history. Tested: `claude purge` run under Work replaces the link with a normal file. The extension detects this and offers a repair. Purge from the Main account to avoid it |
| `paste-cache` | Confirmed, off by default | Text of large pastes. Prompt history points to it, so tick it together with `history.jsonl`. A folder link, so a purge does not break it |
| `.credentials.json`, `.claude.json` | Never | Login, MCP servers added at user scope, and per-project trust |
| `stats-cache.json`, `sessions`, `jobs`, `daemon`, `ide`, `backups`, `cache`, `telemetry`, `state`, `.last-cleanup` | No | Account or running-process specific |

Things linking cannot share: connectors (they follow the claude.ai login) and MCP servers added with `claude mcp add` at user scope (they live in `.claude.json`). Add those again in each account, or put them in a project `.mcp.json`.

## The main account

The other accounts link their shared items to the main account. By default that is the account on the default folder (`~/.claude`, written as an empty `configDir`). To use another account, add `"main": true` to it in `claudeAccounts.accounts`. If no account is on the default folder and none is marked, the first account is main.

When the main account changes, the extension asks once whether to relink the other accounts to it. Links to the old main folder are replaced, real files in the way are renamed to `.bak`, and items that already share the same data (for example when a linked account becomes main) are left alone. If you postpone it, the link check offers a repair later.

The account on the default folder never gets `CLAUDE_CONFIG_DIR` written, even if you write its folder out as `${home}/.claude`. With the variable set, Claude Code looks for its login inside that folder and the account would look signed out.

## Choosing items with caveats

Linking shows a tick list for `plugins`, `history.jsonl` and `paste-cache`. Items that are linked right now start ticked and say "Linked now (your selection)", the others say "Not linked (default)". Unticking a linked item removes its link, and the shared data stays in the main folder.

## Warning when Claude is working

Switching accounts changes the setting for every window, and the reload stops running chats. Before switching, the extension looks at the running Claude Code processes in each account folder and warns if any is working or waiting for you. You can cancel, wait for it to finish, or choose Switch Anyway. Turn this off with `claudeAccounts.warnWhenClaudeBusy`.

## Warning about other windows

When a project opens and its account would be applied globally (global mode, or per project mode refused by your Claude Code version), the switch reaches every VS Code window. If Claude chats are open in other windows on a different account, even idle ones, the extension names them and asks before switching. *Switch All Windows* goes ahead, dismissing keeps the current account, and *Two windows, two accounts* opens the Profiles guide. Chats in the window being opened and Claude sessions started in a terminal are not counted, because the setting does not affect them. Turn this off with `claudeAccounts.warnOtherWindows`.

Both checks rely on files Claude Code keeps in each account's `sessions` folder, which are not a documented interface and may change between versions.

## Which account a chat belongs to

The status bar shows the active account, but an open chat can belong to a different account: the one it was started with. Claude Code will not send from a chat whose account differs from the one its process runs on. So the extension puts a marker next to Claude's own buttons (history, new session) in the activity bar of Claude's sidebar, and in the title bar of the Sessions list: a check when every chat in this window belongs to the account it runs on, a yellow warning when one does not. VS Code only allows fixed icons there, not text.

Click the marker, or run **Claude Accounts: Show Which Account Each Chat Belongs To**, for the list of open chats and their accounts. For a chat that cannot send, it offers to switch to the chat's account or copies `/fork` for you. The owner comes from the chat's transcript and is matched to your accounts through each account's sign-in file, so chats from an account you have not set up here show as "another account". Turn this off with `claudeAccounts.showChatAccount`.

## Tidying chats forked after a switch

A Claude Code chat belongs to the account that started it. After a switch, an open chat from the other account refuses to send ("this session can't continue on your current sign-in") and offers `/fork`, which copies the whole conversation into a new chat on the current account. That leaves two entries in the chat list: the stuck original and "*title* (fork)".

With `claudeAccounts.tidyForks` set, the extension tidies this up for you:

- `rename`: once the fork has had a real reply on the new account, it gets the original's title, without "(fork)".
- `renameAndArchive`: it also moves the original, and any other forks of it that could not send, to `archived-chats` in the main account's folder. Each archive keeps the chat's transcript, its side folder, file history and session data, with a manifest. **Claude Accounts: Restore an Archived Chat** puts one back. Nothing is ever deleted.

It only acts on forks whose account differs from the original's, so a fork you make on purpose on the same account is never touched. An original that is still open in Claude Code is archived only after it closes, and an original that was used again after the fork is kept. After an automatic tidy, a notification offers *Undo*. Only one window acts on each fork. **Claude Accounts: Tidy Forked Chats Now** does the same on demand for forks from the last 30 days, after showing what it will do.

This relies on Claude Code's transcript files, which are not a documented interface. When they look unfamiliar, it does nothing.

## Link check

The extension remembers what it linked and checks at startup that each item is still a link. If Claude Code replaced one with a normal file, for example `history.jsonl` after `claude purge` under a linked account, you get a warning with a Repair button. Repair renames the replaced copy to `.bak` and links it again. Run **Claude Accounts: Verify Shared Links** to check on demand, or turn the startup check off with `claudeAccounts.verifyLinks`.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `claudeAccounts.accounts` | Main (`~/.claude`), Work (`~/.claude-work`) | Accounts and their config folders. Labels must be unique. Add `"main": true` to one account to make it the main account. User settings only. |
| `claudeAccounts.startupPrompt` | `ask` | `ask` or `never`. Saved project choices always apply. |
| `claudeAccounts.settingsScope` | `global` | `global` or `workspace`. Workspace lets two windows use two accounts at once, if your Claude Code version accepts it. User settings only. |
| `claudeAccounts.excludeFromGit` | `true` | In workspace mode, add the created `.vscode/settings.json` to `.git/info/exclude`. |
| `claudeAccounts.reloadAfterSwitch` | `ask` | After a status bar switch: `ask` (notification with a Reload button), `always` (reload automatically, which interrupts a streaming reply) or `never`. The status bar marks a pending reload in every mode. |
| `claudeAccounts.autoReload` | `true` | At startup only: reload automatically after a saved account is applied. |
| `claudeAccounts.showStatusBar` | `true` | Show the status bar item. |
| `claudeAccounts.sharedItems` | projects, file-history, commands, skills, agents, rules, output-styles, workflows, themes, agent-memory, hooks, scripts, plans, tasks, CLAUDE.md, settings.json, keybindings.json, plugins, history.jsonl, paste-cache | What gets linked between accounts. User settings only. |
| `claudeAccounts.verifyLinks` | `true` | At startup, check that shared items are still linked and offer a repair. |
| `claudeAccounts.warnWhenClaudeBusy` | `true` | Before switching, warn if Claude is working or waiting for you in any window. |
| `claudeAccounts.warnOtherWindows` | `true` | Before a startup switch that reaches every window, ask if Claude is open in other windows on a different account. |
| `claudeAccounts.showChatAccount` | `true` | Show a marker in Claude's sidebar: a check when every open chat belongs to the account it runs on, a warning when one does not. Click it for each chat's account. |
| `claudeAccounts.tidyForks` | `off` | After a switch: `rename` gives a working fork its original's title, `renameAndArchive` also archives the stuck original. See *Tidying chats forked after a switch*. |

The settings marked *User settings only* are ignored in a project's `.vscode/settings.json`, so a cloned repository cannot change which folders are used as accounts or linked.

## Commands

All are under the **Claude Accounts** category in the command palette: Add Account, Switch Account, Choose Account for This Project, Saved Account for This Project, Configure Startup Prompt, Choose Where the Account Is Stored, Two Windows Two Accounts (Profiles Guide), Link Shared Folders to an Account, Verify Shared Links, Open Terminal as Account, Check Windows Developer Mode, Open Windows Developer Settings, Open Extension Settings, Open Setup Walkthrough, Tidy Forked Chats Now, Restore an Archived Chat, Show Which Account Each Chat Belongs To.

## How it works

Switching writes `CLAUDE_CONFIG_DIR` into your user-level `claudeCode.environmentVariables` setting and leaves any other variables in that list alone. The Claude Code extension reads it when it starts, so the window reloads after a switch. The extension makes no network requests and collects no telemetry. Saved project choices live in VS Code's own extension storage on your machine.

## Limitations

- In global mode the setting is shared, so two windows cannot reliably use different accounts. Use VS Code Profiles for that (see *Two windows on two accounts*), or per project mode if your Claude Code version accepts it.
- Per project mode depends on the Claude Code extension accepting workspace-level settings. It was refused on at least one tested version. Run `npm run test:integration` or follow `TESTING.md` section D to check yours, or use VS Code Profiles as described above.
- After a switch, the Claude panel picks up the new account right away, but chats that were already open keep the previous account until the window reloads. If that account has no login, they report "Not logged in". The status bar shows a reload marker until you reload, and the `claudeAccounts.reloadAfterSwitch` setting chooses whether to be asked (default), reload automatically, or never be prompted.
- A chat that was open when you switched cannot continue on the new account; that is Claude Code's rule. Use `/fork` in it, and let `claudeAccounts.tidyForks` clean up the duplicate. When a fork is renamed while it is open, Claude Code may write the old title again from memory; the extension puts the new title back for a day after tidying.
- A `CLAUDE_CONFIG_DIR` set in a workspace's `.vscode/settings.json` overrides this extension. You get a warning when that happens.
- If another extension or settings sync keeps resetting `claudeCode.environmentVariables`, startup stops after one attempt and tells you, instead of reloading in a loop. This does not depend on how long the reload takes. The next reload after the warning tries once more.
- How fully the Claude Code extension honours `CLAUDE_CONFIG_DIR` depends on its version. Check the account shown in its sign-in panel after switching.
- Remote sessions (SSH, WSL, containers) are untested. Paths are resolved on the machine where the extension runs.
- If one login is a company seat, shared history and memory carry project details across both accounts. Check your employer's policy.

## Development

```
npm install
npm run typecheck
npm test                  # unit and mocked-API tests
npm run test:integration  # real VS Code in a throwaway profile
npm run package
```

## Releasing

Releases are built by GitHub Actions (`.github/workflows/release.yml`). Pushing a version tag runs the typecheck and tests, packages the `.vsix`, and publishes a GitHub release with the file attached and the notes taken from `CHANGELOG.md`.

1. Bump `version` in `package.json`, for example to `1.6.3`.
2. Add a `## 1.6.3` section at the top of `CHANGELOG.md`. The release notes are every section added since the previous tag.
3. Commit, then tag and push:

   ```
   git tag -a v1.6.3 -m "Release 1.6.3"
   git push origin main --tags
   ```

The tag must match the `package.json` version, otherwise the workflow stops without releasing. Pushing to `main` without a tag does not release anything.

To release a tag that already exists, open **Actions > Release > Run workflow** on GitHub and enter the tag, for example `v1.6.2`. Only this manual run asks for a tag; a pushed tag is picked up automatically.

MIT licensed.

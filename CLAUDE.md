# Claude Account Switcher (VS Code extension)

Author: Ali Abdullah. Lets people use several Claude Code accounts in VS Code, ask which one to use when a project opens, save a choice per project, and keep history and memory shared between accounts.

## Layout
- `src/accounts.ts` account model, CLAUDE_CONFIG_DIR list editing, path helpers (no vscode import)
- `src/linker.ts` links shared folders between account folders (no vscode import)
- `src/projectStore.ts` per-project saved choices on top of a Memento (no vscode import)
- `src/decision.ts` pure startup decision (ask, apply, none, loop-guard)
- `src/devmode.ts` real symlink probe for the Windows Developer Mode check
- `src/gitExclude.ts` adds a pattern to `.git/info/exclude`
- `src/activity.ts` running Claude Code processes from each account's `sessions` folder (no vscode import)
- `src/forks.ts` finds chats forked after an account switch, plans and applies the rename and archive, restores archives (no vscode import)
- `src/forkWatcher.ts` watches the transcript folders with Node's watcher and runs forks.ts when a fork has worked (no vscode import)
- `src/chatOwner.ts` which account each open chat belongs to versus the account its process runs on (no vscode import). Feeds the `claudeAccounts.chatState` context key (none, ok, mismatch) behind the marker in Claude's sidebar title bar. Title bar buttons cannot show dynamic text, so the accounts are listed when the marker is clicked. The owner asked for no status bar item for this.
- `src/extension.ts` all VS Code glue: status bar, pickers, commands, scope handling
- `test/*.test.ts` unit tests plus `extension.test.ts`, which drives the real extension against a fake vscode API
- `test/integration/` tests that run inside a real VS Code via @vscode/test-electron

## Commands
- `npm run typecheck` strict TypeScript
- `npm test` unit and mocked-API tests (fast, no VS Code needed)
- `npm run test:integration` real VS Code in a throwaway profile. Downloads VS Code on first run and tries to install `anthropic.claude-code` into the throwaway extensions folder. Never touches the user's own settings.
- `npm run package` typecheck, tests, then builds the .vsix

## How to test this (for Claude Code)
1. Run `npm run typecheck && npm test`. All must pass.
2. Run `npm run test:integration`. Report the result of the test named `REAL CHECK: the Claude Code extension accepts claudeCode.environmentVariables at workspace level`. It decides whether per-project mode (`claudeAccounts.settingsScope = workspace`) works on the installed Claude Code version. If it fails, say so plainly. The extension already falls back to global in that case.
3. Tests that need the Claude Code extension are skipped when it could not be installed. A skip is not a pass, so say which tests were skipped.
4. The two-window scenario cannot be automated. Walk the user through `TESTING.md` and ask for the results.

## Rules to keep
- Never link or copy `.credentials.json` or `.claude.json`.
- Never delete user data. Existing files are renamed to `.bak`.
- Keep the reload loop guard in `decision.ts` and `extension.ts`.
- Do not write em dashes in user-facing text or docs.
- Keep `src/accounts.ts`, `linker.ts`, `projectStore.ts`, `decision.ts`, `devmode.ts`, `gitExclude.ts`, `activity.ts`, `forks.ts`, `forkWatcher.ts` and `chatOwner.ts` free of any `vscode` import so they stay unit-testable.
- Fork tidying never deletes a chat: it moves it to `archived-chats` with a manifest. It only acts when the fork's account differs from the original's, the fork has a real reply (a `requestId`, not Claude Code's `<synthetic>` refusal), and the original is not open in a running process. Keep those three checks.

## Known facts
- Observed on the owner's machine: the installed Claude Code extension refuses `claudeCode.environmentVariables` at workspace level. The extension falls back to global and remembers the refusal per Claude Code version (`workspaceRefusedFor` in globalState). Do not remove that memory, it prevents a warning on every switch.
- The Claude panel reacts to a change of `claudeCode.environmentVariables` immediately and shows its login screen if the target folder has never signed in. But chats that were already open keep the previous account until the window reloads, and report "Not logged in" if that account has no login. Observed by the owner. This is why `reloadAfterSwitch` exists, do not claim a reload is unnecessary.
- Two windows on two accounts is done with VS Code Profiles, since each profile has its own user settings.

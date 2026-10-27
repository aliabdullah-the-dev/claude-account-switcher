# Changelog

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

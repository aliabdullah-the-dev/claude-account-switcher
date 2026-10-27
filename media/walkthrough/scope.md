# Choose where the account is stored

- **Global**: the account is stored in your user settings and shared by every window. Simple, but two windows share one account.
- **Per project**: the account is stored in each project's `.vscode/settings.json`, so two windows can run two different accounts at the same time.

Per project mode needs the Claude Code extension to accept workspace-level settings. If it does not, this extension notices, falls back to global and tells you. By default it also adds `.vscode/settings.json` to `.git/info/exclude` when it creates the file, so the file is never committed.

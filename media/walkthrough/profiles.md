# Two windows, two accounts

Some Claude Code versions refuse to store the account per project, so a switch changes every window. VS Code Profiles solve this, because each profile has its own user settings.

1. Click the gear icon, choose **Profiles**, then **Create Profile**. Name it "Work" and copy from your default profile so your extensions come along.
2. In a window on the Work profile, click the status bar item and switch to **Work**. Keep `claudeAccounts.settingsScope` on `global`.
3. Keep your default profile on **Main**.
4. VS Code remembers which profile each folder was last opened with, so projects reopen with the right one.

Sign in to each account once first, using **Open Terminal as Account** and `/login`. The shared folders you linked keep history and memory the same in both.

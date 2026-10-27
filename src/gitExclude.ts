import * as fs from 'fs';
import * as path from 'path';

export type ExcludeResult = 'added' | 'already' | 'no-git' | 'error';

/**
 * Adds a pattern to <root>/.git/info/exclude, the per-clone ignore file that is never committed.
 * This keeps a machine-specific .vscode/settings.json out of git without touching .gitignore.
 */
export function excludeFromGit(root: string, pattern: string): ExcludeResult {
  try {
    const gitDir = path.join(root, '.git');
    let stat: fs.Stats;
    try {
      stat = fs.statSync(gitDir);
    } catch {
      return 'no-git';
    }
    if (!stat.isDirectory()) {
      return 'no-git'; // worktrees and submodules use a .git file, leave those alone
    }
    const infoDir = path.join(gitDir, 'info');
    fs.mkdirSync(infoDir, { recursive: true });
    const file = path.join(infoDir, 'exclude');
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (current.split(/\r?\n/).some((l) => l.trim() === pattern)) {
      return 'already';
    }
    const prefix = current && !current.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(file, `${prefix}# Added by Claude Account Switcher\n${pattern}\n`);
    return 'added';
  } catch {
    return 'error';
  }
}

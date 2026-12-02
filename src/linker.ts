import * as fs from 'fs';
import * as path from 'path';
import { sameDir } from './accounts';

/** Login files must never be shared between accounts. */
const NEVER_SHARE = new Set(['.credentials.json', '.claude.json']);
const DIR_ITEMS = new Set([
  'projects',
  'commands',
  'skills',
  'agents',
  'plugins',
  'plans',
  'ide',
  'file-history',
  'rules',
  'output-styles',
  'workflows',
  'themes',
  'agent-memory',
  'hooks',
  'scripts',
  'tasks',
  'paste-cache',
]);

/** File items that are created empty in the main folder when missing. Other files are skipped until they exist. */
const CREATE_IF_MISSING = new Set(['settings.json', 'CLAUDE.md']);

/** Items that need an explicit yes before linking, with the reason shown to the person. */
export const ITEM_CAVEATS: Readonly<Record<string, string>> = {
  'history.jsonl':
    'Both accounts share one prompt history for up-arrow and Ctrl+R recall. Claude Code rewrites this file when you run claude purge, and that rewrite may replace the link with a normal file. If that happens the accounts quietly stop sharing history. Run Link Shared Folders again to fix it. Purging a project also removes its prompts for both accounts.',
  'paste-cache':
    'Holds the text of large pastes. Prompt history points to it, so tick it together with history.jsonl or recalled prompts from the other account lose their pasted text. It is a normal folder link, so a purge does not break it.',
  plugins:
    'Linking makes Work use the main plugins folder, and the existing Work plugins folder is renamed to plugins.bak. Plugins marked @synced (for example cowork-plugin-management@synced) come from your claude.ai account and are downloaded for each login, so sharing gains nothing and the accounts can overwrite each other. Leave this unticked unless you installed plugins by hand and want them in both accounts.',
};

export type LinkStatus = 'linked' | 'ok' | 'skipped' | 'error' | 'unlinked';

export interface LinkResult {
  item: string;
  status: LinkStatus;
  detail: string;
}

function exists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function pointsTo(linkPath: string, target: string): boolean {
  try {
    return sameDir(fs.realpathSync(linkPath), fs.realpathSync(target));
  } catch {
    return false;
  }
}

/** Removes a symlink or a Windows folder junction. Never touches what it points to. */
function removeLink(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch {
    fs.rmdirSync(p); // a Windows junction to a folder is removed this way
  }
}

function isSafeItemName(item: string): boolean {
  return (
    item.length > 0 &&
    item !== '.' &&
    item !== '..' &&
    !item.includes('/') &&
    !item.includes('\\') &&
    !item.includes('\0')
  );
}

function freeBackupName(p: string): string {
  let candidate = `${p}.bak`;
  let n = 1;
  while (exists(candidate)) {
    candidate = `${p}.bak${n++}`;
  }
  return candidate;
}

/**
 * Links <targetDir>/<item> to <mainPath>/<item> for each item.
 * Existing real files or folders in the target are renamed to *.bak, never deleted.
 * Folders use junctions, which need no special rights on Windows. Files use symlinks,
 * which need Developer Mode on Windows.
 */
export function linkShared(mainPath: string, targetPath: string, items: readonly string[]): LinkResult[] {
  if (sameDir(mainPath, targetPath)) {
    return [{ item: '*', status: 'skipped', detail: 'This is the main folder, nothing to link.' }];
  }
  fs.mkdirSync(mainPath, { recursive: true });
  fs.mkdirSync(targetPath, { recursive: true });

  const results: LinkResult[] = [];
  for (const item of items) {
    if (!isSafeItemName(item)) {
      results.push({ item, status: 'error', detail: 'Invalid item name.' });
      continue;
    }
    if (NEVER_SHARE.has(item)) {
      results.push({ item, status: 'skipped', detail: 'Login files are never shared.' });
      continue;
    }
    const src = path.join(mainPath, item);
    const dst = path.join(targetPath, item);
    const isDir = DIR_ITEMS.has(item) || !path.extname(item);

    try {
      // Create the source first so the link is never dangling.
      if (!exists(src)) {
        if (isDir) {
          fs.mkdirSync(src, { recursive: true });
        } else if (CREATE_IF_MISSING.has(item)) {
          fs.writeFileSync(src, item.endsWith('.json') ? '{}' : '');
        } else {
          results.push({ item, status: 'skipped', detail: 'Not in the main folder yet. Run this again after Claude Code creates it.' });
          continue;
        }
      }
      // Same data on both sides already: a link here to the main folder, or (after the main account
      // changed) the main folder's item is itself a link to this one. Linking again would make a loop.
      if (pointsTo(dst, src)) {
        results.push({ item, status: 'ok', detail: isLink(dst) ? 'Already linked.' : 'Already the same data.' });
        continue;
      }

      let backup: string | undefined;
      if (isLink(dst)) {
        // A link to somewhere else, for example the old main folder. It holds no data, so replace it.
        removeLink(dst);
      } else if (exists(dst)) {
        backup = freeBackupName(dst);
        try {
          fs.renameSync(dst, backup);
        } catch {
          results.push({
            item,
            status: 'error',
            detail: `Could not move the existing ${item} aside because something is using it. Reload the window or close open Claude chats for this account, then run this again. Nothing was changed.`,
          });
          continue;
        }
      }
      try {
        fs.symlinkSync(src, dst, isDir ? 'junction' : 'file');
      } catch (err) {
        if (backup) {
          try {
            fs.renameSync(backup, dst); // put the original back so a failure changes nothing
          } catch {
            /* nothing more we can do, the backup is still on disk */
          }
        }
        throw err;
      }
      results.push({ item, status: 'linked', detail: src });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      results.push({
        item,
        status: 'error',
        detail:
          code === 'EPERM' && !DIR_ITEMS.has(item) && !!path.extname(item)
            ? 'Windows blocked the file link. Turn on Developer Mode (Settings > System > For developers) and run this again. The original file was left in place.'
            : String((err as Error).message ?? err),
      });
    }
  }
  return results;
}

export type LinkState = 'ok' | 'replaced' | 'missing';

export interface LinkHealth {
  item: string;
  state: LinkState;
}

/**
 * Checks that each item in the target is still a link to the main folder.
 * 'replaced' means a normal file or folder (or a link somewhere else) sits where the link should be,
 * which is what happens when Claude Code rewrites a linked file, for example during claude purge.
 */
export function checkLinks(mainPath: string, targetPath: string, items: readonly string[]): LinkHealth[] {
  return items
    .filter((item) => isSafeItemName(item) && !NEVER_SHARE.has(item))
    .map((item) => {
      const src = path.join(mainPath, item);
      const dst = path.join(targetPath, item);
      if (!exists(dst)) {
        return { item, state: 'missing' as const };
      }
      return { item, state: pointsTo(dst, src) ? ('ok' as const) : ('replaced' as const) };
    });
}

/**
 * Removes the link for each item in the target. Only links are removed, never real files or the
 * shared data behind them. A <item>.bak left by an earlier link is moved back into place.
 */
export function unlinkShared(targetPath: string, items: readonly string[]): LinkResult[] {
  const results: LinkResult[] = [];
  for (const item of items) {
    if (!isSafeItemName(item) || NEVER_SHARE.has(item)) {
      results.push({ item, status: 'error', detail: 'Invalid item name.' });
      continue;
    }
    const dst = path.join(targetPath, item);
    if (!exists(dst)) {
      results.push({ item, status: 'skipped', detail: 'Nothing there.' });
      continue;
    }
    if (!isLink(dst)) {
      results.push({ item, status: 'skipped', detail: 'Not a link, left alone.' });
      continue;
    }
    try {
      removeLink(dst);
      const bak = `${dst}.bak`;
      let detail = 'Link removed.';
      if (exists(bak) && !exists(dst)) {
        fs.renameSync(bak, dst);
        detail = 'Link removed and the earlier copy restored from .bak.';
      }
      results.push({ item, status: 'unlinked', detail });
    } catch (err) {
      results.push({ item, status: 'error', detail: String((err as Error).message ?? err) });
    }
  }
  return results;
}

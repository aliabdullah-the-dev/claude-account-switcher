import * as fs from 'fs';
import * as path from 'path';
import { sameDir } from './accounts';

/** Login files must never be shared between accounts. */
const NEVER_SHARE = new Set(['.credentials.json', '.claude.json']);
const DIR_ITEMS = new Set(['projects', 'commands', 'skills', 'agents', 'plugins', 'plans', 'ide']);

export type LinkStatus = 'linked' | 'ok' | 'skipped' | 'error';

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
        } else {
          fs.writeFileSync(src, item.endsWith('.json') ? '{}' : '');
        }
      }
      if (isLink(dst) && pointsTo(dst, src)) {
        results.push({ item, status: 'ok', detail: 'Already linked.' });
        continue;
      }
      if (exists(dst)) {
        fs.renameSync(dst, freeBackupName(dst));
      }
      fs.symlinkSync(src, dst, isDir ? 'junction' : 'file');
      results.push({ item, status: 'linked', detail: src });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      results.push({
        item,
        status: 'error',
        detail:
          code === 'EPERM'
            ? 'Windows blocked the file link. Turn on Developer Mode (Settings > System > For developers) and run this again.'
            : String((err as Error).message ?? err),
      });
    }
  }
  return results;
}

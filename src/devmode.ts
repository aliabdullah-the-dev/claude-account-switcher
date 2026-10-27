import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface SymlinkCheck {
  /** True on Windows, where file symlinks need Developer Mode. */
  required: boolean;
  /** True when a file symlink could be created. */
  ok: boolean;
  detail?: string;
}

/**
 * Tries to create a real file symlink in a temp folder. This is more reliable than reading
 * the registry because it also covers administrator sessions and group policy.
 */
export function checkFileSymlinks(
  platform: NodeJS.Platform = process.platform,
  tmpRoot: string = os.tmpdir()
): SymlinkCheck {
  const required = platform === 'win32';
  let dir: string | undefined;
  try {
    dir = fs.mkdtempSync(path.join(tmpRoot, 'cas-check-'));
    const target = path.join(dir, 'target.txt');
    fs.writeFileSync(target, 'x');
    fs.symlinkSync(target, path.join(dir, 'link.txt'), 'file');
    return { required, ok: true };
  } catch (err) {
    return { required, ok: false, detail: (err as NodeJS.ErrnoException).code ?? String(err) };
  } finally {
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* temp cleanup is best effort */
      }
    }
  }
}

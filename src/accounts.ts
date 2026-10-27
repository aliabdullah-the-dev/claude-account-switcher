import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const ENV_NAME = 'CLAUDE_CONFIG_DIR';

export interface Account {
  label: string;
  /** Claude config folder. Empty string means the default folder (~/.claude). */
  configDir: string;
}

export interface EnvVar {
  name: string;
  value: string;
}

/** Expands ${home}, %USERPROFILE% and a leading ~ . Returns '' for empty input. */
export function expand(p: string | undefined, home: string = os.homedir()): string {
  if (!p) {
    return '';
  }
  let out = p.replace(/\$\{home\}/gi, home).replace(/%USERPROFILE%/gi, home);
  if (out === '~' || out.startsWith('~/') || out.startsWith('~\\')) {
    out = home + out.slice(1);
  }
  return path.normalize(out);
}

function normalizeForCompare(p: string): string {
  if (!p) {
    return '';
  }
  const n = path.normalize(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

export function sameDir(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

/** Reads CLAUDE_CONFIG_DIR out of a claudeCode.environmentVariables list. */
export function currentDir(env: readonly EnvVar[] | undefined): string {
  if (!Array.isArray(env)) {
    return '';
  }
  const hit = env.find((e) => e && e.name === ENV_NAME);
  return hit && hit.value ? String(hit.value) : '';
}

/**
 * Returns a new list with CLAUDE_CONFIG_DIR replaced, or removed when dir is empty.
 * Every other variable is preserved untouched.
 */
export function applyAccount(env: readonly EnvVar[] | undefined, dir: string): EnvVar[] {
  const rest = (Array.isArray(env) ? env : []).filter((e) => !(e && e.name === ENV_NAME));
  if (dir) {
    rest.push({ name: ENV_NAME, value: dir });
  }
  return rest;
}

/** Finds which configured account matches the effective environment, if any. */
export function findActive(
  accounts: readonly Account[],
  env: readonly EnvVar[] | undefined,
  home: string = os.homedir()
): Account | undefined {
  const cur = currentDir(env);
  if (!cur) {
    return accounts.find((a) => !a.configDir);
  }
  return accounts.find((a) => a.configDir && sameDir(expand(a.configDir, home), cur));
}

/** The folder every other account links its shared items to. */
export function mainDir(home: string = os.homedir()): string {
  return path.join(home, '.claude');
}

/** Best effort: the signed-in email for an account folder, or ''. */
export function readEmail(configDir: string, home: string = os.homedir()): string {
  try {
    const file = configDir ? path.join(configDir, '.claude.json') : path.join(home, '.claude.json');
    const json = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      oauthAccount?: { emailAddress?: string };
    };
    return json.oauthAccount?.emailAddress ?? '';
  } catch {
    return '';
  }
}

/** Validates the user-provided accounts setting. Drops invalid and duplicate entries. */
export function sanitizeAccounts(raw: unknown): Account[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: Account[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const { label, configDir } = item as { label?: unknown; configDir?: unknown };
    if (typeof label !== 'string' || !label.trim() || typeof configDir !== 'string') {
      continue;
    }
    const key = label.trim().toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({ label: label.trim(), configDir: configDir.trim() });
  }
  return out;
}

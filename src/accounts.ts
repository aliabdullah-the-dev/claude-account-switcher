import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const ENV_NAME = 'CLAUDE_CONFIG_DIR';

export interface Account {
  label: string;
  /** Claude config folder. Empty string means the default folder (~/.claude). */
  configDir: string;
  /** The account the others link their shared items to. At most one account should set it. */
  main?: boolean;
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

/** Claude Code's own default folder, used when CLAUDE_CONFIG_DIR is not set. */
export function defaultDir(home: string = os.homedir()): string {
  return path.join(home, '.claude');
}

/** The real folder an account uses. An empty configDir means the default folder. */
export function accountFolder(a: Account, home: string = os.homedir()): string {
  return a.configDir ? expand(a.configDir, home) : defaultDir(home);
}

/**
 * The value to write into CLAUDE_CONFIG_DIR for an account, or '' to leave the variable out.
 * The default folder always gets '', even when written out as ${home}/.claude: with the variable set,
 * Claude Code looks for its login file inside that folder instead of ~/.claude.json, and the account looks signed out.
 */
export function envDirFor(a: Account, home: string = os.homedir()): string {
  const folder = accountFolder(a, home);
  return sameDir(folder, defaultDir(home)) ? '' : folder;
}

/** Finds which configured account matches the effective environment, if any. */
export function findActive(
  accounts: readonly Account[],
  env: readonly EnvVar[] | undefined,
  home: string = os.homedir()
): Account | undefined {
  const cur = currentDir(env) || defaultDir(home);
  const matches = accounts.filter((a) => sameDir(accountFolder(a, home), cur));
  // Prefer the account written as an empty configDir when two describe the default folder.
  return matches.find((a) => !a.configDir) ?? matches[0];
}

/**
 * The account every other account links its shared items to: the one marked main, else the one on
 * the default folder, else the first one.
 */
export function mainAccount(accounts: readonly Account[], home: string = os.homedir()): Account | undefined {
  return (
    accounts.find((a) => a.main) ??
    accounts.find((a) => sameDir(accountFolder(a, home), defaultDir(home))) ??
    accounts[0]
  );
}

/** The folder of the main account, or the default folder when no accounts are configured. */
export function mainDir(accounts: readonly Account[] = [], home: string = os.homedir()): string {
  const main = mainAccount(accounts, home);
  return main ? accountFolder(main, home) : defaultDir(home);
}

/** True when this account is the main account. */
export function isMain(a: Account, accounts: readonly Account[], home: string = os.homedir()): boolean {
  const main = mainAccount(accounts, home);
  return !!main && sameDir(accountFolder(main, home), accountFolder(a, home));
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

export interface AccountIdentity {
  accountUuid: string;
  organizationName: string;
  email: string;
}

/**
 * Best effort: who is signed in to an account folder, from Claude Code's .claude.json. Takes the same
 * configDir as readEmail ('' for the default folder, whose file is ~/.claude.json). Undefined when signed out.
 */
export function readIdentity(configDir: string, home: string = os.homedir()): AccountIdentity | undefined {
  try {
    const file = configDir ? path.join(configDir, '.claude.json') : path.join(home, '.claude.json');
    const json = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      oauthAccount?: { accountUuid?: unknown; organizationName?: unknown; emailAddress?: unknown };
    };
    const o = json.oauthAccount;
    if (!o || typeof o.accountUuid !== 'string' || !o.accountUuid) {
      return undefined;
    }
    return {
      accountUuid: o.accountUuid,
      organizationName: typeof o.organizationName === 'string' ? o.organizationName : '',
      email: typeof o.emailAddress === 'string' ? o.emailAddress : '',
    };
  } catch {
    return undefined;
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
    const { label, configDir, main } = item as { label?: unknown; configDir?: unknown; main?: unknown };
    if (typeof label !== 'string' || !label.trim() || typeof configDir !== 'string') {
      continue;
    }
    const key = label.trim().toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const acct: Account = { label: label.trim(), configDir: configDir.trim() };
    if (main === true && !out.some((a) => a.main)) {
      acct.main = true; // only the first account marked main counts
    }
    out.push(acct);
  }
  return out;
}

/** Returns an error message, or undefined when the label is acceptable. */
export function validateLabel(value: string, existing: readonly Account[]): string | undefined {
  const label = value.trim();
  if (!label) {
    return 'Enter a name.';
  }
  if (label.length > 40) {
    return 'Keep the name under 40 characters.';
  }
  if (existing.some((a) => a.label.toLowerCase() === label.toLowerCase())) {
    return 'An account with this name already exists.';
  }
  return undefined;
}

/** Returns an error message, or undefined when the folder is acceptable for a new account. */
export function validateConfigDir(
  value: string,
  existing: readonly Account[],
  home: string = os.homedir()
): string | undefined {
  const raw = value.trim();
  if (!raw) {
    return 'Enter a folder.';
  }
  if (raw.includes('\0')) {
    return 'The folder contains an invalid character.';
  }
  const dir = expand(raw, home);
  if (!path.isAbsolute(dir)) {
    return 'Use a full path, for example ${home}/.claude-client.';
  }
  if (sameDir(dir, defaultDir(home))) {
    return 'That is the default Claude folder. An account for it uses an empty configDir. Each account needs its own folder.';
  }
  if (existing.some((a) => sameDir(accountFolder(a, home), dir))) {
    return 'Another account already uses this folder. Each account needs its own folder.';
  }
  return undefined;
}

/** Turns a label into a safe folder suffix, for example "Client A" becomes "client-a". */
export function slugify(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'account';
}

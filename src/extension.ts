import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  Account,
  EnvVar,
  accountFolder,
  applyAccount,
  currentDir,
  envDirFor,
  findActive,
  isMain,
  mainAccount,
  mainDir,
  readEmail,
  readIdentity,
  sameDir,
  sanitizeAccounts,
  slugify,
  validateConfigDir,
  validateLabel,
  ENV_NAME,
} from './accounts';
import { decideStartup, StartupPromptMode } from './decision';
import { checkFileSymlinks } from './devmode';
import { excludeFromGit } from './gitExclude';
import { describeSession, findBusySessions, findOpenSessions, isVsCodeSession, sessionProject } from './activity';
import { ITEM_CAVEATS, checkLinks, linkShared, unlinkShared } from './linker';
import { ProjectChoice, ProjectStore } from './projectStore';
import { ForkTidier, TidyMode } from './forkWatcher';
import { ChatInfo, KnownAccount, describeChats, ownerLabel } from './chatOwner';
import {
  TidyPlan,
  TidyResult,
  appendTitle,
  applyTidy,
  claimFork,
  findRecentForks,
  listArchives,
  planTidy,
  restoreArchive,
} from './forks';

const SELF = 'claudeAccounts';
const CLAUDE = 'claudeCode';
const ENV_KEY = 'environmentVariables';
const CLAUDE_EXTENSION_ID = 'anthropic.claude-code';

const KEY_ONBOARDING_DONE = 'onboardingDone';
const KEY_LAST_APPLY = 'lastApply';
const KEY_ANSWERED_AT = 'answeredAt';
const KEY_PROMPTED_SESSION = 'promptedSession';
const KEY_WORKSPACE_REFUSED = 'workspaceRefusedFor';
const KEY_PENDING_SETUP = 'pendingAccountSetup';
const KEY_LINKED = 'linkedItems';
const KEY_ONCE_PICKS = 'oncePicks';
const KEY_MAIN_DIR = 'mainDir';
const PENDING_SETUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** How long an apply record or an answer stays valid if the window is never reloaded. Not a timing guess for the reload itself. */
const APPLY_RECORD_MAX_AGE_MS = 30 * 60 * 1000;
const ANSWER_MAX_AGE_MS = 30 * 60 * 1000;
/** After this many "Use now" picks of the same account in a row, offer to remember it for the project. */
const OFFER_REMEMBER_AFTER = 2;
const RELOAD_DELAY_MS = 600;

/** Written before a startup apply. Cleared once the account shows up active, which is what arms the loop guard. */
interface ApplyRecord {
  key?: string;
  account?: string;
  ts?: number;
}

type AskChoice =
  | { kind: 'once'; account: Account }
  | { kind: 'remember'; account: Account }
  | { kind: 'skipProject' }
  | { kind: 'disableStartup' };

interface ChoiceItem extends vscode.QuickPickItem {
  choice?: AskChoice;
}

let context: vscode.ExtensionContext;
let store: ProjectStore;
let statusItem: vscode.StatusBarItem;
let out: vscode.LogOutputChannel;
/** True after a switch that has not been followed by a window reload yet. */
let reloadPending = false;
let tidier: ForkTidier | undefined;
let chatsReady = false;
let lastChats: ChatInfo[] = [];
let lastChatState = '';

export interface ExtensionApi {
  /** Resolves when the startup flow for this window has finished. */
  ready: Promise<void>;
  /** Switches account by label with no prompts and no reload. Intended for tests and other extensions. */
  switchAccount(label: string): Promise<'unchanged' | 'changed' | 'failed' | 'cancelled'>;
}

// ---------------------------------------------------------------- settings

function ownConfig(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(SELF);
}

function accounts(): Account[] {
  return sanitizeAccounts(ownConfig().get<unknown>('accounts'));
}

function startupMode(): StartupPromptMode {
  return ownConfig().get<string>('startupPrompt') === 'never' ? 'never' : 'ask';
}

export type ReloadMode = 'ask' | 'always' | 'never';

function reloadMode(): ReloadMode {
  const v = ownConfig().get<string>('reloadAfterSwitch');
  return v === 'always' || v === 'never' ? v : 'ask';
}

export type SettingsScope = 'global' | 'workspace';

function settingsScope(): SettingsScope {
  return ownConfig().get<string>('settingsScope') === 'workspace' ? 'workspace' : 'global';
}

function sharedItems(): string[] {
  const raw = ownConfig().get<unknown>('sharedItems');
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
}

function effectiveEnv(): EnvVar[] | undefined {
  return vscode.workspace.getConfiguration(CLAUDE).get<EnvVar[]>(ENV_KEY);
}

/** The CLAUDE_CONFIG_DIR value for an account, '' for the default folder. Also what readEmail expects. */
function accountDir(a: Account): string {
  return envDirFor(a);
}

/** The folder every other account links its shared items to. */
function mainFolder(): string {
  return mainDir(accounts());
}

function activeAccount(list: Account[]): Account | undefined {
  return findActive(list, effectiveEnv());
}

// ---------------------------------------------------------------- project identity

function projectKey(): string | undefined {
  const file = vscode.workspace.workspaceFile;
  if (file && file.scheme !== 'untitled') {
    return file.toString();
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.toString();
}

function projectName(): string {
  return vscode.workspace.name ?? 'this project';
}

// ---------------------------------------------------------------- status bar

function refreshStatus(): void {
  if (!ownConfig().get<boolean>('showStatusBar', true)) {
    statusItem.hide();
    return;
  }
  const list = accounts();
  const active = activeAccount(list);
  const key = projectKey();
  const choice = key ? store.get(key) : undefined;
  const pinned = choice?.mode === 'account' ? ' $(pin)' : '';

  const pending = reloadPending ? ' $(sync)' : '';
  const pendingNote = reloadPending ? 'Reload the window so open Claude chats use this account.\n' : '';
  if (active) {
    const email = readEmail(accountDir(active));
    statusItem.text = `$(account) Claude: ${active.label}${pinned}${pending}`;
    statusItem.tooltip =
      `${pendingNote}Claude Code account: ${active.label}${email ? ` (${email})` : ''}\n` +
      `${describeChoice(choice)}\nClick to switch.`;
  } else {
    statusItem.text = `$(account) Claude: custom${pending}`;
    statusItem.tooltip = `${pendingNote}${ENV_NAME} is ${currentDir(effectiveEnv())}, which is not in claudeAccounts.accounts.\nClick to switch.`;
  }
  statusItem.backgroundColor = reloadPending ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  statusItem.show();
}

function describeChoice(choice: ProjectChoice | undefined): string {
  if (!choice) {
    return 'No saved account for this project.';
  }
  return choice.mode === 'skip'
    ? 'This project never asks and keeps the active account.'
    : `This project always uses ${choice.account}.`;
}

// ---------------------------------------------------------------- applying an account

function claudeConfig(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(CLAUDE);
}

/** User-level write. Shared by every window. Returns true if it changed. */
async function writeGlobal(dir: string): Promise<boolean> {
  const cfg = claudeConfig();
  const globalEnv = cfg.inspect<EnvVar[]>(ENV_KEY)?.globalValue ?? [];
  if (sameDir(currentDir(globalEnv), dir)) {
    return false;
  }
  const next = applyAccount(globalEnv, dir);
  await cfg.update(ENV_KEY, next.length ? next : undefined, vscode.ConfigurationTarget.Global);
  return true;
}

class ScopeRejectedError extends Error {}

function singleFolderRoot(): string | undefined {
  // With a .code-workspace file the workspace settings live in that file, not .vscode/settings.json.
  if (vscode.workspace.workspaceFile) {
    return undefined;
  }
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder && folder.uri.scheme === 'file' ? folder.uri.fsPath : undefined;
}

/**
 * Per-project write. Each window carries its own account, so two windows can run different
 * accounts at the same time. Any leftover user-level value is cleared so "Main" means no variable anywhere.
 */
async function writeWorkspace(dir: string): Promise<boolean> {
  let changed = false;
  const before = claudeConfig().inspect<EnvVar[]>(ENV_KEY);
  if (currentDir(before?.globalValue)) {
    changed = (await writeGlobal('')) || changed;
  }
  const wsEnv = before?.workspaceValue ?? [];
  if (sameDir(currentDir(wsEnv), dir)) {
    return changed;
  }
  const root = singleFolderRoot();
  const settingsFileExisted = root ? fs.existsSync(path.join(root, '.vscode', 'settings.json')) : true;

  const next = applyAccount(wsEnv, dir);
  await claudeConfig().update(ENV_KEY, next.length ? next : undefined, vscode.ConfigurationTarget.Workspace);

  // Some versions drop machine-scoped settings silently, so confirm the value really landed.
  const after = vscode.workspace.getConfiguration(CLAUDE).inspect<EnvVar[]>(ENV_KEY);
  if (!sameDir(currentDir(after?.workspaceValue), dir)) {
    throw new ScopeRejectedError('the value was not stored at workspace level');
  }

  if (root && dir && !settingsFileExisted && ownConfig().get<boolean>('excludeFromGit', true)) {
    const result = excludeFromGit(root, '.vscode/settings.json');
    out.info(`Git exclude for .vscode/settings.json: ${result}`);
  }
  return true;
}

function claudeExtensionVersion(): string {
  const version = vscode.extensions.getExtension(CLAUDE_EXTENSION_ID)?.packageJSON?.version;
  return typeof version === 'string' && version ? version : 'unknown';
}

async function openProfileGuide(): Promise<void> {
  const walkthrough = `${context.extension.id}#claudeAccounts.setup`;
  await vscode.commands.executeCommand(
    'workbench.action.openWalkthrough',
    { category: walkthrough, step: `${walkthrough}#profiles` },
    false
  );
}

/** Shown once per Claude Code version that refuses workspace-level settings. */
async function showWorkspaceRefusedNotice(version: string): Promise<void> {
  const useGlobal = 'Switch to global mode';
  const guide = 'Two windows, two accounts';
  const label = version === 'unknown' ? 'Your Claude Code extension' : `Claude Code ${version}`;
  const pick = await vscode.window.showWarningMessage(
    `${label} does not accept a workspace-level account setting, so the account was set globally and all windows share it. Switch to global mode to stop retrying, or see how to run two windows on two accounts with VS Code Profiles.`,
    useGlobal,
    guide
  );
  if (pick === useGlobal) {
    await ownConfig().update('settingsScope', 'global', vscode.ConfigurationTarget.Global);
  } else if (pick === guide) {
    await openProfileGuide();
  }
}

/**
 * Writes CLAUDE_CONFIG_DIR at the scope the user chose. If the Claude Code extension refuses
 * workspace-level settings, fall back to user level, remember the refusal for that Claude Code
 * version so we do not retry or nag on every switch, and tell the user once.
 */
async function writeAccountSetting(acct: Account): Promise<boolean> {
  const dir = accountDir(acct);
  const hasFolder = !!vscode.workspace.workspaceFolders?.length;
  if (settingsScope() === 'workspace' && hasFolder) {
    const version = claudeExtensionVersion();
    if (context.globalState.get<string>(KEY_WORKSPACE_REFUSED) === version) {
      out.info(`Skipping the workspace write: Claude Code ${version} refused it earlier. Using the global setting.`);
      return writeGlobal(dir);
    }
    try {
      return await writeWorkspace(dir);
    } catch (err) {
      out.warn(`Workspace-level write failed on Claude Code ${version}, using the global setting instead: ${String(err)}`);
      await context.globalState.update(KEY_WORKSPACE_REFUSED, version);
      void showWorkspaceRefusedNotice(version);
      return writeGlobal(dir);
    }
  }
  return writeGlobal(dir);
}

function workspaceOverride(): string {
  const insp = vscode.workspace.getConfiguration(CLAUDE).inspect<EnvVar[]>(ENV_KEY);
  return currentDir(insp?.workspaceValue) || currentDir(insp?.workspaceFolderValue);
}

type SwitchOutcome = 'unchanged' | 'changed' | 'failed' | 'cancelled';

function sessionDirs(): { account: string; dir: string }[] {
  return accounts().map((a) => ({ account: a.label, dir: accountFolder(a) }));
}

/**
 * Switching changes the account for every window and reloading stops any chat that is running.
 * If Claude is working or waiting for you in any window, warn first.
 * Returns 'clear' when nothing was running, 'accepted' after Switch Anyway, 'cancelled' to stop.
 */
async function confirmNoClaudeWorking(action: string): Promise<'clear' | 'accepted' | 'cancelled'> {
  if (ownConfig().get<boolean>('warnWhenClaudeBusy') === false) {
    return 'clear';
  }
  const busy = findBusySessions(sessionDirs());
  if (!busy.length) {
    return 'clear';
  }
  out.warn(`Claude is active: ${busy.map(describeSession).join('; ')}`);
  const list = busy.map(describeSession).join(', ');
  const pick = await vscode.window.showWarningMessage(
    `Claude is still active in ${busy.length === 1 ? 'a window' : `${busy.length} windows`} (${list}). ${action} can interrupt it and reloading the window stops the chat. Wait until it finishes, then try again.`,
    { modal: true },
    'Switch Anyway'
  );
  return pick === 'Switch Anyway' ? 'accepted' : 'cancelled';
}

/** True when a switch will land in the user-level setting, so it reaches every window. */
function writesGlobally(): boolean {
  if (settingsScope() === 'global' || !vscode.workspace.workspaceFolders?.length) {
    return true;
  }
  return context.globalState.get<string>(KEY_WORKSPACE_REFUSED) === claudeExtensionVersion();
}

function insideThisWindow(cwd: string): boolean {
  if (!cwd) {
    return false;
  }
  return (vscode.workspace.workspaceFolders ?? []).some((f) => {
    if (f.uri.scheme !== 'file') {
      return false;
    }
    const rel = path.relative(f.uri.fsPath, cwd); // case-insensitive on Windows
    return !path.isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..';
  });
}

/**
 * A startup switch in global mode changes the account in every VS Code window, not just this one.
 * If Claude chats are open in other windows on a different account, ask first. Returns false to stop.
 */
async function confirmOtherWindows(acct: Account): Promise<boolean> {
  if (!writesGlobally() || ownConfig().get<boolean>('warnOtherWindows') === false) {
    return true;
  }
  const others = findOpenSessions(sessionDirs()).filter(
    (s) => s.account !== acct.label && isVsCodeSession(s) && !insideThisWindow(s.cwd)
  );
  if (!others.length) {
    return true;
  }
  const byAccount = new Map<string, Set<string>>();
  for (const s of others) {
    const set = byAccount.get(s.account) ?? new Set<string>();
    set.add(sessionProject(s));
    byAccount.set(s.account, set);
  }
  const list = Array.from(byAccount, ([account, projects]) => `${Array.from(projects).join(', ')} on ${account}`).join('; ');
  out.info(`Other windows with Claude open: ${list}`);
  const switchAll = 'Switch All Windows';
  const guide = 'Two windows, two accounts';
  const pick = await vscode.window.showWarningMessage(
    `Switching ${projectName()} to ${acct.label} changes the Claude account in every VS Code window, because the account is stored globally. Claude is open in other windows (${list}). Their open chats keep their account until those windows reload, and new chats there will use ${acct.label}. To keep separate accounts in separate windows, use VS Code Profiles.`,
    { modal: true },
    switchAll,
    guide
  );
  if (pick === guide) {
    await openProfileGuide();
  }
  if (pick !== switchAll) {
    out.info(`Kept the current account instead of switching to ${acct.label}.`);
    return false;
  }
  return true;
}

async function switchTo(acct: Account, how: 'startup' | 'manual' | 'api'): Promise<SwitchOutcome> {
  if (how !== 'api') {
    const current = activeAccount(accounts());
    if (!current || current.label !== acct.label) {
      const busy = await confirmNoClaudeWorking(`Switching to ${acct.label}`);
      if (busy === 'cancelled') {
        return 'cancelled';
      }
      // The busy warning already covers other windows, so only ask once.
      if (how === 'startup' && busy === 'clear' && !(await confirmOtherWindows(acct))) {
        return 'cancelled';
      }
    }
  }
  let changed: boolean;
  try {
    changed = await writeAccountSetting(acct);
  } catch (err) {
    out.error(`Could not write ${CLAUDE}.${ENV_KEY}: ${String(err)}`);
    const installed = vscode.extensions.getExtension(CLAUDE_EXTENSION_ID);
    void vscode.window.showErrorMessage(
      installed
        ? `Could not switch account: ${String((err as Error).message ?? err)}`
        : 'Could not switch account because the Claude Code extension (anthropic.claude-code) is not installed.'
    );
    return 'failed';
  }
  refreshStatus();
  if (!changed) {
    return 'unchanged';
  }
  if (how === 'manual' && projectKey()) {
    // Choosing from the status bar answers the startup question, so the reload that follows does not ask again.
    await markPromptedThisSession();
  }
  out.info(`Switched to ${acct.label} (${accountDir(acct) || 'default folder'}) via ${how}.`);

  const override = settingsScope() === 'global' ? workspaceOverride() : '';
  if (override) {
    void vscode.window.showWarningMessage(
      `This workspace sets its own ${ENV_NAME} (${override}) in .vscode/settings.json, which overrides the switcher here.`
    );
  }

  if (how === 'api') {
    return 'changed';
  }

  if (how === 'startup') {
    const record: ApplyRecord = { key: projectKey(), account: acct.label, ts: Date.now() };
    await context.globalState.update(KEY_LAST_APPLY, record);
  }

  if (how === 'startup' && ownConfig().get<boolean>('autoReload', true)) {
    vscode.window.setStatusBarMessage(`Claude account: switching to ${acct.label}, reloading...`, RELOAD_DELAY_MS + 1000);
    await new Promise((r) => setTimeout(r, RELOAD_DELAY_MS));
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
    return 'changed';
  }

  const mode = reloadMode();
  if (mode === 'always') {
    vscode.window.setStatusBarMessage(`Claude account: switching to ${acct.label}, reloading...`, RELOAD_DELAY_MS + 1000);
    await new Promise((r) => setTimeout(r, RELOAD_DELAY_MS));
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
    return 'changed';
  }

  // Chats that were open keep the previous account until the window reloads, and report
  // "Not logged in" if that account has no login. Make the pending reload hard to miss.
  reloadPending = true;
  refreshStatus();
  if (mode === 'never') {
    void vscode.window.showInformationMessage(
      `Claude Code account set to ${acct.label}. Open Claude chats keep the previous account until you reload the window.`
    );
    return 'changed';
  }

  const key = projectKey();
  const saved = key ? store.get(key) : undefined;
  const buttons = ['Reload Window'];
  const rememberLabel =
    key && !(saved?.mode === 'account' && saved.account === acct.label) ? `Always use ${acct.label} here` : undefined;
  if (rememberLabel) {
    buttons.push(rememberLabel);
  }
  const pick = await vscode.window.showInformationMessage(
    `Claude Code account set to ${acct.label}. Reload the window so open Claude chats use it. Until then they can report "Not logged in". If this account has not signed in yet, sign in from the Claude panel after the reload.`,
    ...buttons
  );
  if (pick && pick === rememberLabel && key) {
    await store.set(key, { mode: 'account', account: acct.label });
    refreshStatus();
  }
  if (pick) {
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }
  return 'changed';
}

// ---------------------------------------------------------------- pickers

/**
 * A single-choice picker that opens with `active` highlighted. showQuickPick always highlights the
 * first item, so this uses createQuickPick, which lets us choose the starting item.
 */
function pickOne<T extends vscode.QuickPickItem>(
  items: readonly T[],
  opts: { title?: string; placeHolder?: string; ignoreFocusOut?: boolean; active?: T }
): Promise<T | undefined> {
  const qp = vscode.window.createQuickPick<T>();
  qp.items = items;
  qp.title = opts.title;
  qp.placeholder = opts.placeHolder;
  qp.ignoreFocusOut = !!opts.ignoreFocusOut;
  if (opts.active) {
    qp.activeItems = [opts.active];
  }
  return new Promise<T | undefined>((resolve) => {
    let settled = false;
    const finish = (value: T | undefined): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
      qp.dispose();
    };
    qp.onDidAccept(() => finish(qp.selectedItems[0] ?? qp.activeItems[0]));
    qp.onDidHide(() => finish(undefined));
    qp.show();
    if (opts.active) {
      qp.activeItems = [opts.active]; // set again after show, some VS Code versions reset it on show
    }
  });
}

async function askWhichAccount(opts: { allowDisable: boolean }): Promise<AskChoice | undefined> {
  const list = accounts();
  if (!list.length) {
    void vscode.window.showWarningMessage('No accounts configured. Add some under claudeAccounts.accounts.');
    return undefined;
  }
  const active = activeAccount(list);
  const detail = (a: Account): string => accountDir(a) || 'Default folder (~/.claude)';
  const desc = (a: Account): string => readEmail(accountDir(a)) + (a === active ? '  (active)' : '');

  const items: ChoiceItem[] = [
    { label: 'Use now', kind: vscode.QuickPickItemKind.Separator },
    ...list.map<ChoiceItem>((a) => ({
      label: `$(account) ${a.label}`,
      description: desc(a),
      detail: detail(a),
      choice: { kind: 'once', account: a },
    })),
    { label: 'Remember for this project', kind: vscode.QuickPickItemKind.Separator },
    ...list.map<ChoiceItem>((a) => ({
      label: `$(pin) Always use ${a.label} here`,
      description: 'Saved, you will not be asked again',
      choice: { kind: 'remember', account: a },
    })),
    { label: 'Other', kind: vscode.QuickPickItemKind.Separator },
    {
      label: '$(circle-slash) Never ask in this project',
      description: 'Keep whichever account is active',
      choice: { kind: 'skipProject' },
    },
  ];
  if (opts.allowDisable) {
    items.push({
      label: '$(bell-slash) Stop asking at startup in every project',
      description: 'Saved project choices still apply. Turn back on any time.',
      choice: { kind: 'disableStartup' },
    });
  }
  const picked = await pickOne(items, {
    title: `Claude Code: which account for ${projectName()}?`,
    placeHolder: 'Pick an account, or press Escape to decide later',
    ignoreFocusOut: true,
    active: items.find((i) => i.choice?.kind === 'once' && i.choice.account === active),
  });
  return picked?.choice;
}

async function markAnswered(): Promise<void> {
  await context.workspaceState.update(KEY_ANSWERED_AT, Date.now());
}

/**
 * Identifies the running VS Code. The extension host is a child of VS Code's main process, which survives
 * window reloads and changes when VS Code restarts. If this ever misjudges, the prompt just asks once more.
 */
function vsCodeSession(): string {
  return String(process.ppid);
}

/** The startup prompt was shown, or the account was chosen by hand, for this project in this VS Code session. */
async function markPromptedThisSession(): Promise<void> {
  await context.workspaceState.update(KEY_PROMPTED_SESSION, vsCodeSession());
}

type OncePicks = Record<string, { account: string; count: number }>;

/** Counts "Use now" picks in a row per project. Returns the new count for this account. */
async function countOncePick(key: string, account: string): Promise<number> {
  const all: OncePicks = { ...(context.globalState.get<OncePicks>(KEY_ONCE_PICKS) ?? {}) };
  const count = all[key]?.account === account ? all[key].count + 1 : 1;
  all[key] = { account, count };
  await context.globalState.update(KEY_ONCE_PICKS, all);
  return count;
}

async function forgetOncePicks(key: string): Promise<void> {
  const all: OncePicks = { ...(context.globalState.get<OncePicks>(KEY_ONCE_PICKS) ?? {}) };
  if (key in all) {
    delete all[key];
    await context.globalState.update(KEY_ONCE_PICKS, all);
  }
}

/** After the same "Use now" pick a few times in a row, offer to save it so the prompt stops. */
async function offerToRemember(key: string, acct: Account): Promise<boolean> {
  const count = await countOncePick(key, acct.label);
  if (count < OFFER_REMEMBER_AFTER) {
    return false;
  }
  const always = `Always use ${acct.label} here`;
  const pick = await vscode.window.showInformationMessage(
    `You picked ${acct.label} for ${projectName()} ${count} times in a row. Save it for this project so you are not asked again?`,
    always,
    'Just this time'
  );
  return pick === always;
}

async function handleAskChoice(choice: AskChoice): Promise<void> {
  const key = projectKey();
  if (key && choice.kind !== 'once') {
    await forgetOncePicks(key);
  }
  switch (choice.kind) {
    case 'once':
      if (key && (await offerToRemember(key, choice.account))) {
        await handleAskChoice({ kind: 'remember', account: choice.account });
        return;
      }
      await markAnswered();
      await switchTo(choice.account, 'startup');
      return;
    case 'remember':
      if (key) {
        await store.set(key, { mode: 'account', account: choice.account.label });
      }
      await markAnswered();
      refreshStatus();
      await switchTo(choice.account, 'startup');
      return;
    case 'skipProject':
      if (key) {
        await store.set(key, { mode: 'skip' });
      }
      await markAnswered();
      refreshStatus();
      void vscode.window.showInformationMessage(
        'Got it. This project will not ask again. Undo it with "Claude Accounts: Saved Account for This Project".'
      );
      return;
    case 'disableStartup': {
      await ownConfig().update('startupPrompt', 'never', vscode.ConfigurationTarget.Global);
      await markAnswered();
      const undo = await vscode.window.showInformationMessage(
        'The startup prompt is off. Projects with a saved account will still switch automatically.',
        'Undo'
      );
      if (undo === 'Undo') {
        await ownConfig().update('startupPrompt', 'ask', vscode.ConfigurationTarget.Global);
      }
      return;
    }
  }
}

// ---------------------------------------------------------------- startup flow

async function runStartup(onboardingJustShown: boolean): Promise<void> {
  const list = accounts();
  const key = projectKey();
  const active = activeAccount(list);
  const now = Date.now();

  // Loop guard: an apply record for this project that is still open means the last apply did not stick.
  // The record is cleared as soon as its account shows up active, so a slow reload cannot slip past it.
  let lastApply = context.globalState.get<ApplyRecord>(KEY_LAST_APPLY);
  if (lastApply && (now - (lastApply.ts ?? 0) > APPLY_RECORD_MAX_AGE_MS || (lastApply.key === key && lastApply.account === active?.label))) {
    await context.globalState.update(KEY_LAST_APPLY, undefined);
    lastApply = undefined;
  }
  const choice = key ? store.get(key) : undefined;
  const applyPending =
    !!lastApply && lastApply.key === key && choice?.mode === 'account' && lastApply.account === choice.account;

  // An answer counts once: for the next start only (normally the reload it caused), however long that takes.
  const answeredAt = context.workspaceState.get<number>(KEY_ANSWERED_AT);
  if (answeredAt !== undefined) {
    await context.workspaceState.update(KEY_ANSWERED_AT, undefined);
  }
  // The prompt is about opening a project, not reloading a window: ask at most once per VS Code session.
  const promptedThisSession = context.workspaceState.get<string>(KEY_PROMPTED_SESSION) === vsCodeSession();

  const decision = decideStartup({
    hasProject: !!key,
    accountLabels: list.map((a) => a.label),
    activeLabel: active?.label,
    mode: startupMode(),
    choice,
    answeredRecently: promptedThisSession || (answeredAt !== undefined && now - answeredAt < ANSWER_MAX_AGE_MS),
    applyPending,
    onboardingJustShown,
  });
  out.info(`Startup decision: ${JSON.stringify(decision)}`);

  switch (decision.action) {
    case 'none':
      return;
    case 'apply': {
      const acct = list.find((a) => a.label === decision.account);
      if (acct) {
        await switchTo(acct, 'startup');
      }
      return;
    }
    case 'loop-guard':
      // Close the record so a later reload tries once more instead of staying stuck.
      await context.globalState.update(KEY_LAST_APPLY, undefined);
      void vscode.window.showWarningMessage(
        `Tried to switch to ${decision.account} for this project, but the setting did not stick. Another extension or a settings sync may be resetting claudeCode.environmentVariables.`
      );
      return;
    case 'ask': {
      await markPromptedThisSession();
      const choice = await askWhichAccount({ allowDisable: true });
      if (choice) {
        await handleAskChoice(choice);
      }
      return;
    }
  }
}

// ---------------------------------------------------------------- onboarding

async function openWalkthrough(): Promise<void> {
  await vscode.commands.executeCommand(
    'workbench.action.openWalkthrough',
    `${context.extension.id}#claudeAccounts.setup`,
    false
  );
}

/** Returns true when this is the first run and the welcome message was queued. */
function maybeShowWelcome(): boolean {
  if (context.globalState.get<boolean>(KEY_ONBOARDING_DONE)) {
    return false;
  }
  void context.globalState.update(KEY_ONBOARDING_DONE, true);
  void (async () => {
    const sym = checkFileSymlinks();
    const warn =
      sym.required && !sym.ok
        ? ' Windows Developer Mode is off right now, which blocks file links between accounts.'
        : '';
    const pick = await vscode.window.showInformationMessage(
      `Claude Account Switcher is ready. Set it up now? It takes about two minutes.${warn}`,
      'Start setup',
      'Later'
    );
    if (pick === 'Start setup') {
      await openWalkthrough();
    }
  })();
  return true;
}

// ---------------------------------------------------------------- commands

async function cmdSwitch(): Promise<void> {
  const list = accounts();
  if (!list.length) {
    void vscode.window.showWarningMessage('No accounts configured. Add some under claudeAccounts.accounts.');
    return;
  }
  const active = activeAccount(list);
  type SwitchItem = vscode.QuickPickItem & { account?: Account; reload?: boolean };
  const items: SwitchItem[] = [];
  if (reloadPending) {
    items.push({
      label: '$(sync) Reload window to apply the last switch',
      description: 'Open Claude chats still use the previous account',
      reload: true,
    });
  }
  items.push(
    ...list.map<SwitchItem>((a) => ({
      label: `${a === active ? '$(check) ' : ''}${a.label}`,
      description: readEmail(accountDir(a)),
      detail: accountDir(a) || 'Default folder (~/.claude)',
      account: a,
    }))
  );
  const picked = await pickOne(items, {
    placeHolder: 'Switch Claude Code account',
    active: items.find((i) => i.account && i.account === active),
  });
  if (picked?.reload) {
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  } else if (picked?.account) {
    await switchTo(picked.account, 'manual');
  }
}

async function cmdAskNow(): Promise<void> {
  if (!projectKey()) {
    void vscode.window.showInformationMessage('Open a folder or workspace first.');
    return;
  }
  const choice = await askWhichAccount({ allowDisable: false });
  if (choice) {
    await handleAskChoice(choice);
  }
}

async function cmdProjectSettings(): Promise<void> {
  const key = projectKey();
  if (!key) {
    void vscode.window.showInformationMessage('Open a folder or workspace first.');
    return;
  }
  const saved = store.get(key);
  type Item = vscode.QuickPickItem & { run?: () => Promise<void> };
  const items: Item[] = accounts().map((a) => ({
    label: `$(pin) Always use ${a.label} here`,
    description: saved?.mode === 'account' && saved.account === a.label ? 'current' : '',
    run: async () => {
      await store.set(key, { mode: 'account', account: a.label });
      refreshStatus();
      await switchTo(a, 'startup');
    },
  }));
  items.push({
    label: '$(circle-slash) Never ask in this project',
    description: saved?.mode === 'skip' ? 'current' : '',
    run: async () => {
      await store.set(key, { mode: 'skip' });
      refreshStatus();
    },
  });
  if (saved) {
    items.push({
      label: '$(trash) Forget the saved choice',
      description: 'Ask again next time this project opens',
      run: async () => {
        await store.clear(key);
        refreshStatus();
      },
    });
  }
  const picked = await vscode.window.showQuickPick(items, {
    title: `Saved account for ${projectName()}`,
    placeHolder: describeChoice(saved),
  });
  await picked?.run?.();
}

async function cmdConfigureStartup(): Promise<void> {
  const current = startupMode();
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: 'Ask me when a project has no saved account',
        description: current === 'ask' ? 'current' : '',
        value: 'ask' as const,
      },
      {
        label: 'Never ask at startup',
        description: current === 'never' ? 'current' : '',
        detail: 'Projects with a saved account still switch automatically.',
        value: 'never' as const,
      },
    ],
    { title: 'Startup prompt' }
  );
  if (picked) {
    await ownConfig().update('startupPrompt', picked.value, vscode.ConfigurationTarget.Global);
  }
}

async function cmdConfigureScope(): Promise<void> {
  const current = settingsScope();
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: 'Global (shared by all windows)',
        description: current === 'global' ? 'current' : '',
        detail: 'Simple. Two windows share one account, so use one account at a time.',
        value: 'global' as const,
      },
      {
        label: 'Per project (workspace setting)',
        description: current === 'workspace' ? 'current' : '',
        detail: 'Each project carries its own account. Needs a Claude Code version that accepts workspace-level settings, and many do not. Falls back to global if refused.',
        value: 'workspace' as const,
      },
    ],
    { title: 'Where should the account be stored?' }
  );
  if (!picked || picked.value === current) {
    return;
  }
  await ownConfig().update('settingsScope', picked.value, vscode.ConfigurationTarget.Global);
  if (picked.value === 'workspace' && context.globalState.get<string>(KEY_WORKSPACE_REFUSED) === claudeExtensionVersion()) {
    void vscode.window.showWarningMessage(
      'This Claude Code version refused workspace-level settings earlier, so the account will still be set globally until Claude Code is updated. For two windows on two accounts, use VS Code Profiles.',
      'Two windows, two accounts'
    ).then((pick) => (pick ? openProfileGuide() : undefined));
  }
  const active = activeAccount(accounts());
  if (active) {
    await switchTo(active, 'manual'); // re-applies the active account at the new scope
  }
}

async function cmdLinkShared(): Promise<void> {
  const all = accounts();
  const list = all.filter((a) => !isMain(a, all));
  if (!list.length) {
    void vscode.window.showInformationMessage(
      'Add a second account first with "Claude Accounts: Add Account".'
    );
    return;
  }
  const picked = await vscode.window.showQuickPick(
    list.map((a) => ({ label: a.label, detail: accountFolder(a), account: a })),
    { placeHolder: `Link shared folders from ${mainAccount(all)?.label ?? 'the main account'} into which account?` }
  );
  if (picked) {
    await linkAccount(picked.account, { confirm: true });
  }
}

/** Links the shared items of one account to the main folder. `confirm` asks before changing anything. */
async function linkAccount(acct: Account, opts: { confirm: boolean }): Promise<void> {
  const sym = checkFileSymlinks();
  if (sym.required && !sym.ok) {
    const choice = await vscode.window.showWarningMessage(
      'Windows Developer Mode is off, so CLAUDE.md and settings.json cannot be linked. Folders will still link.',
      'Open Developer Settings',
      'Continue'
    );
    if (choice === 'Open Developer Settings') {
      await cmdOpenDevSettings();
      return;
    }
    if (choice !== 'Continue') {
      return;
    }
  }
  if (isMain(acct, accounts())) {
    void vscode.window.showInformationMessage(`${acct.label} is the main account. The other accounts link to it.`);
    return;
  }
  const main = mainFolder();
  const target = accountFolder(acct);
  let items = sharedItems();
  const caveatItems = items.filter((i) => i in ITEM_CAVEATS);
  let toUnlink: string[] = [];
  if (caveatItems.length) {
    const health = new Map(checkLinks(main, target, caveatItems).map((h) => [h.item, h.state]));
    const chosen = await vscode.window.showQuickPick(
      caveatItems.map((i) => {
        const state = health.get(i);
        return {
          label: i,
          description:
            state === 'ok'
              ? 'Linked now (your selection)'
              : state === 'replaced'
                ? 'Not linked (a normal copy is there)'
                : 'Not linked (default)',
          detail: ITEM_CAVEATS[i],
          picked: state === 'ok',
        };
      }),
      {
        canPickMany: true,
        title: `Confirm items with caveats for ${acct.label}`,
        placeHolder: 'Ticked items are linked. Unticking an item that is linked removes its link. Escape cancels.',
        ignoreFocusOut: true,
      }
    );
    if (!chosen) {
      return;
    }
    const keep = new Set(chosen.map((c) => c.label));
    toUnlink = caveatItems.filter((i) => health.get(i) === 'ok' && !keep.has(i));
    items = items.filter((i) => !(i in ITEM_CAVEATS) || keep.has(i));
  }
  if (opts.confirm) {
    const unlinkText = toUnlink.length
      ? ` ${toUnlink.join(', ')} will be unlinked: only the link is removed, the shared data stays in ${main}.`
      : '';
    const ok = await vscode.window.showWarningMessage(
      `Link ${items.join(', ')} in ${target} to ${main}? Existing copies in the account folder are renamed to .bak, never deleted.${unlinkText} Close other Claude Code sessions first.`,
      { modal: true },
      'Link'
    );
    if (ok !== 'Link') {
      return;
    }
  }
  if (toUnlink.length) {
    const removed = unlinkShared(target, toUnlink);
    for (const r of removed) {
      out.info(`  ${r.status.padEnd(7)} ${r.item}  ${r.detail}`);
    }
    forgetLinked(acct, removed.filter((r) => r.status === 'unlinked').map((r) => r.item));
  }
  const results = linkShared(main, target, items);
  recordLinked(acct, results.filter((r) => r.status === 'linked' || r.status === 'ok').map((r) => r.item));
  out.info(`Link results for ${acct.label}:`);
  for (const r of results) {
    out.info(`  ${r.status.padEnd(7)} ${r.item}  ${r.detail}`);
  }
  const errors = results.filter((r) => r.status === 'error');
  if (errors.length) {
    out.show(true);
    void vscode.window.showErrorMessage(`${errors.length} item(s) could not be linked. See the output panel.`);
  } else {
    void vscode.window.showInformationMessage(`Linked shared folders for ${acct.label}.`);
  }
}

// ---------------------------------------------------------------- link health

function linkedMap(): Record<string, string[]> {
  return context.globalState.get<Record<string, string[]>>(KEY_LINKED) ?? {};
}

function recordLinked(acct: Account, items: string[]): void {
  if (!items.length) {
    return;
  }
  const map = { ...linkedMap() };
  map[acct.label] = Array.from(new Set([...(map[acct.label] ?? []), ...items]));
  void context.globalState.update(KEY_LINKED, map);
}

function forgetLinked(acct: Account, items: string[]): void {
  const map = { ...linkedMap() };
  map[acct.label] = (map[acct.label] ?? []).filter((i) => !items.includes(i));
  void context.globalState.update(KEY_LINKED, map);
}

interface BrokenLinks {
  account: Account;
  items: string[];
}

function findBrokenLinks(): BrokenLinks[] {
  const map = linkedMap();
  const broken: BrokenLinks[] = [];
  for (const acct of accounts()) {
    const items = map[acct.label];
    if (isMain(acct, accounts()) || !items?.length) {
      continue;
    }
    const bad = checkLinks(mainFolder(), accountFolder(acct), items)
      .filter((h) => h.state !== 'ok')
      .map((h) => h.item);
    if (bad.length) {
      broken.push({ account: acct, items: bad });
    }
  }
  return broken;
}

/** Warns when a shared item was replaced by a normal file or folder, and offers to repair it. */
async function verifyLinks(manual: boolean): Promise<void> {
  if (!manual && ownConfig().get<boolean>('verifyLinks') === false) {
    return;
  }
  const broken = findBrokenLinks();
  if (!broken.length) {
    if (manual) {
      void vscode.window.showInformationMessage('All shared links are intact.');
    }
    return;
  }
  const text = broken.map((b) => `${b.account.label}: ${b.items.join(', ')}`).join('; ');
  out.warn(`Shared links no longer in place: ${text}`);
  const pick = await vscode.window.showWarningMessage(
    `Some shared items are no longer linked (${text}). Claude Code can replace a link with a normal file, for example during claude purge. Repair renames the copy in the account folder to .bak and links it again.`,
    'Repair',
    'Not now'
  );
  if (pick !== 'Repair') {
    return;
  }
  for (const b of broken) {
    const results = linkShared(mainFolder(), accountFolder(b.account), b.items);
    for (const r of results) {
      out.info(`  repair ${b.account.label} ${r.status.padEnd(7)} ${r.item}  ${r.detail}`);
    }
    if (results.some((r) => r.status === 'error')) {
      out.show(true);
      void vscode.window.showErrorMessage(`Could not repair every item for ${b.account.label}. See the output panel.`);
      return;
    }
  }
  void vscode.window.showInformationMessage('Shared links repaired.');
}

// ---------------------------------------------------------------- main account changes

/**
 * Remembers the main folder. When it changes (a different account marked main, or the main account's
 * folder edited) and accounts were linked to the old one, offer to relink them to the new main.
 * Returns true when it asked, so the startup link check does not report the same thing again.
 */
function maybeHandleMainChange(): boolean {
  const current = mainFolder();
  const stored = context.globalState.get<string>(KEY_MAIN_DIR);
  void context.globalState.update(KEY_MAIN_DIR, current);
  if (!stored || sameDir(stored, current)) {
    return false;
  }
  const map = linkedMap();
  const items = Array.from(new Set(Object.values(map).flat()));
  if (!items.length) {
    return false;
  }
  const list = accounts();
  const main = mainAccount(list);
  const others = list.filter((a) => !isMain(a, list));
  out.info(`Main folder changed from ${stored} to ${current}.`);
  void (async () => {
    const pick = await vscode.window.showWarningMessage(
      `The main account is now ${main?.label ?? 'a different account'} (${current}). Your accounts were linked to ${stored}. Relink ${others.map((a) => a.label).join(', ')} to the new main folder? Links to the old folder are replaced, and real files in the way are renamed to .bak, never deleted. Close other Claude Code sessions first.`,
      { modal: true },
      'Relink'
    );
    if (pick !== 'Relink') {
      out.info('Relink after the main change was postponed. The link check will offer a repair.');
      return;
    }
    let failed = false;
    for (const acct of others) {
      const results = linkShared(current, accountFolder(acct), items);
      for (const r of results) {
        out.info(`  relink ${acct.label} ${r.status.padEnd(7)} ${r.item}  ${r.detail}`);
      }
      recordLinked(acct, results.filter((r) => r.status === 'linked' || r.status === 'ok').map((r) => r.item));
      failed = failed || results.some((r) => r.status === 'error');
    }
    if (main && linkedMap()[main.label]) {
      const next = { ...linkedMap() };
      delete next[main.label]; // the main account is not linked to anything
      await context.globalState.update(KEY_LINKED, next);
    }
    if (failed) {
      out.show(true);
      void vscode.window.showErrorMessage('Some items could not be relinked. See the output panel.');
    } else {
      void vscode.window.showInformationMessage(`Relinked to ${main?.label ?? 'the new main account'}.`);
    }
  })();
  return true;
}

// ---------------------------------------------------------------- add account wizard

/**
 * Add Account: name, folder, save to settings, then switch and sign in. The window reloads once
 * and the wizard resumes after the reload to link the shared folders.
 */
async function cmdAddAccount(): Promise<void> {
  const existing = accounts();
  const label = await vscode.window.showInputBox({
    title: 'Add Claude account (1 of 2)',
    prompt: 'A name for this account. It is shown in the status bar.',
    placeHolder: 'Client',
    ignoreFocusOut: true,
    validateInput: (v) => validateLabel(v, existing),
  });
  if (label === undefined) {
    return;
  }
  const dirInput = await vscode.window.showInputBox({
    title: 'Add Claude account (2 of 2)',
    prompt: 'A new folder for this account\'s login and data. It must not be used by another account.',
    value: `\${home}/.claude-${slugify(label)}`,
    ignoreFocusOut: true,
    validateInput: (v) => validateConfigDir(v, existing),
  });
  if (dirInput === undefined) {
    return;
  }
  const acct: Account = { label: label.trim(), configDir: dirInput.trim() };
  await ownConfig().update('accounts', [...existing, acct], vscode.ConfigurationTarget.Global);
  fs.mkdirSync(accountDir(acct), { recursive: true });
  out.info(`Added account ${acct.label} at ${accountDir(acct)}.`);
  refreshStatus();

  const start = await vscode.window.showInformationMessage(
    `Added "${acct.label}". Next: switch to it and sign in. The window reloads once, then you are offered to link the shared folders.`,
    'Start setup',
    'Later'
  );
  if (start === 'Start setup') {
    await beginAccountSetup(acct);
  }
}

async function beginAccountSetup(acct: Account): Promise<void> {
  if ((await confirmNoClaudeWorking(`Setting up ${acct.label}`)) === 'cancelled') {
    return;
  }
  if ((await switchTo(acct, 'api')) === 'failed') {
    return;
  }
  const go = await vscode.window.showInformationMessage(
    `Sign in to "${acct.label}". The Claude panel should now show its login screen. Click Claude.ai Subscription and sign in with the right account. If your browser is signed in to a different Claude account, use a private window. Do not start a chat. When the panel shows the right email, click Continue. The window then reloads.`,
    { modal: true },
    'Continue'
  );
  if (go !== 'Continue') {
    void vscode.window.showInformationMessage(
      `Setup paused. "${acct.label}" is selected. Run "Claude Accounts: Link Shared Folders to an Account" when you are ready.`
    );
    return;
  }
  await context.globalState.update(KEY_PENDING_SETUP, { label: acct.label, ts: Date.now() });
  await vscode.commands.executeCommand('workbench.action.reloadWindow');
}

/** After the reload that ends the sign in step, offer to link the shared folders. Returns true if it asked. */
function maybeResumeAccountSetup(): boolean {
  const pending = context.globalState.get<{ label?: string; ts?: number }>(KEY_PENDING_SETUP);
  if (!pending) {
    return false;
  }
  void context.globalState.update(KEY_PENDING_SETUP, undefined);
  const acct = accounts().find((a) => a.label === pending.label);
  if (!acct || isMain(acct, accounts()) || Date.now() - (pending.ts ?? 0) > PENDING_SETUP_MAX_AGE_MS) {
    return false;
  }
  void (async () => {
    const pick = await vscode.window.showInformationMessage(
      `Finish setting up "${acct.label}": link the shared folders so it sees the same history, project memory and settings as your main account?`,
      'Link now',
      'Skip'
    );
    if (pick === 'Link now') {
      await linkAccount(acct, { confirm: false });
    }
  })();
  return true;
}

async function cmdOpenTerminal(): Promise<void> {
  const list = accounts();
  const picked = await vscode.window.showQuickPick(
    list.map((a) => ({ label: a.label, detail: accountDir(a) || 'Default folder (~/.claude)', account: a })),
    { placeHolder: 'Open a terminal signed in as which account?' }
  );
  if (!picked) {
    return;
  }
  const dir = accountDir(picked.account);
  const term = vscode.window.createTerminal({
    name: `Claude (${picked.account.label})`,
    env: { [ENV_NAME]: dir || null },
  });
  term.show();
  term.sendText('claude', true);
}

async function cmdCheckSymlinks(): Promise<void> {
  const r = checkFileSymlinks();
  if (!r.required) {
    void vscode.window.showInformationMessage('File links work on this system. Developer Mode is not needed.');
  } else if (r.ok) {
    void vscode.window.showInformationMessage('Windows Developer Mode is on. File links work.');
  } else {
    const pick = await vscode.window.showWarningMessage(
      `Windows is blocking file links (${r.detail ?? 'unknown error'}). Turn on Developer Mode, then restart VS Code and check again.`,
      'Open Developer Settings'
    );
    if (pick) {
      await cmdOpenDevSettings();
    }
  }
}

async function cmdOpenDevSettings(): Promise<void> {
  if (process.platform !== 'win32') {
    void vscode.window.showInformationMessage('Developer Mode is a Windows setting. Nothing to do on this system.');
    return;
  }
  await vscode.env.openExternal(vscode.Uri.parse('ms-settings:developers'));
}

async function cmdOpenSettings(): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.openSettings', SELF);
}

// ---------------------------------------------------------------- forked chats

const DAY_MS = 24 * 60 * 60 * 1000;

function tidyMode(): TidyMode {
  const v = ownConfig().get<string>('tidyForks');
  return v === 'rename' || v === 'renameAndArchive' ? v : 'off';
}

function projectsDirs(): string[] {
  return accounts().map((a) => path.join(accountFolder(a), 'projects'));
}

function configDirs(): string[] {
  return accounts().map((a) => accountFolder(a));
}

function archiveRoot(): string {
  return path.join(mainFolder(), 'archived-chats');
}

function openSessionIds(): Set<string> {
  return new Set(findOpenSessions(sessionDirs()).map((s) => s.sessionId).filter((id) => id.length > 0));
}

function quoted(title: string | undefined, fallback: string): string {
  return title ? `"${title}"` : fallback;
}

function describePlan(plan: TidyPlan): string {
  const parts: string[] = [];
  if (plan.newTitle) {
    parts.push(`rename ${quoted(plan.currentTitle, 'the fork')} to "${plan.newTitle}"`);
  }
  for (const a of plan.archive) {
    parts.push(`archive ${quoted(a.title, a.sessionId)} (${a.why})`);
  }
  return parts.join('; ');
}

function describeResult(result: TidyResult): string {
  const parts: string[] = [];
  if (result.renamed) {
    parts.push(`renamed ${quoted(result.renamed.from, 'the fork')} to "${result.renamed.to}"`);
  }
  if (result.archived.length === 1) {
    parts.push(`archived ${quoted(result.archived[0].title, 'the original')}`);
  } else if (result.archived.length > 1) {
    parts.push(`archived ${result.archived.length} chats it replaces`);
  }
  return parts.join(' and ');
}

function undoTidy(result: TidyResult): void {
  for (const rec of result.archived) {
    restoreArchive(rec);
  }
  if (result.renamed?.from) {
    appendTitle(result.plan.forkFile, result.plan.forkId, result.renamed.from);
  }
}

async function showArchiveFolder(): Promise<void> {
  fs.mkdirSync(archiveRoot(), { recursive: true });
  await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(archiveRoot()));
}

async function notifyTidied(result: TidyResult): Promise<void> {
  out.info(`Fork tidy (${result.plan.forkId}): ${describeResult(result)}`);
  const pick = await vscode.window.showInformationMessage(
    `Claude Accounts: tidied a chat forked after an account switch: ${describeResult(result)}.`,
    'Undo',
    'Show Archive'
  );
  if (pick === 'Undo') {
    try {
      undoTidy(result);
      void vscode.window.showInformationMessage('Claude Accounts: undone. The chats are back as they were.');
    } catch (err) {
      void vscode.window.showErrorMessage(`Claude Accounts: could not undo: ${String((err as Error).message ?? err)}`);
    }
  } else if (pick === 'Show Archive') {
    await showArchiveFolder();
  }
}

function syncTidier(): void {
  if (!tidier) {
    return;
  }
  const want = tidyMode() !== 'off';
  if (want && !tidier.running) {
    tidier.start();
    out.info(`Fork tidy is on (${tidyMode()}). Archive: ${archiveRoot()}`);
  } else if (!want && tidier.running) {
    tidier.stop();
    out.info('Fork tidy is off.');
  }
}

async function cmdTidyForksNow(): Promise<void> {
  const open = openSessionIds();
  const plans = findRecentForks(projectsDirs(), archiveRoot(), 30 * DAY_MS, Date.now())
    .map((file) => planTidy(file, { openSessionIds: open, archiveOriginal: true }))
    .filter((p): p is TidyPlan => !!p && (!!p.newTitle || p.archive.length > 0));
  if (plans.length === 0) {
    void vscode.window.showInformationMessage(
      'Claude Accounts: no chats to tidy. Only forks made after an account switch, that have had a reply, are tidied.'
    );
    return;
  }
  const lines = plans.map((p) => `- ${describePlan(p)}${p.notes.length ? ` (${p.notes.join('; ')})` : ''}`);
  const go = await vscode.window.showWarningMessage(
    `Tidy ${plans.length} forked chat${plans.length === 1 ? '' : 's'}?`,
    {
      modal: true,
      detail: `${lines.join('\n')}\n\nArchived chats move to ${archiveRoot()} and can be restored with "Restore an Archived Chat".`,
    },
    'Tidy'
  );
  if (go !== 'Tidy') {
    return;
  }
  let done = 0;
  const problems: string[] = [];
  for (const plan of plans) {
    if (!claimFork(archiveRoot(), plan.forkId)) {
      continue;
    }
    const result = applyTidy(plan, { configDirs: configDirs(), archiveRoot: archiveRoot() });
    problems.push(...result.errors);
    if (result.renamed || result.archived.length > 0) {
      done += 1;
      out.info(`Fork tidy (${plan.forkId}): ${describeResult(result)}`);
    }
  }
  for (const p of problems) {
    out.warn(`Fork tidy: ${p}`);
  }
  void vscode.window.showInformationMessage(
    `Claude Accounts: tidied ${done} forked chat${done === 1 ? '' : 's'}.${problems.length ? ' Some steps failed; see the output log.' : ''}`
  );
}

async function cmdRestoreArchivedChat(): Promise<void> {
  const records = listArchives(archiveRoot());
  if (records.length === 0) {
    void vscode.window.showInformationMessage('Claude Accounts: there are no archived chats.');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    records.map((r) => ({
      label: r.title ?? r.sessionId,
      description: new Date(r.archivedAt).toLocaleString(),
      detail: `${r.reason}. ${path.basename(r.projectDir)}`,
      record: r,
    })),
    { placeHolder: 'Which archived chat should go back to the chat list?' }
  );
  if (!picked) {
    return;
  }
  restoreArchive(picked.record);
  void vscode.window.showInformationMessage(`Claude Accounts: restored ${quoted(picked.record.title, 'the chat')}. It is in the chat list again.`);
}

// ---------------------------------------------------------------- whose chat is this

const CHAT_STATE_KEY = 'claudeAccounts.chatState';

function knownAccounts(): KnownAccount[] {
  return accounts().map((a) => {
    const id = readIdentity(accountDir(a));
    return { label: a.label, dir: accountFolder(a), accountUuid: id?.accountUuid ?? '', organizationName: id?.organizationName ?? '' };
  });
}

/** The Claude chats open in this window, with the account each one belongs to. */
function chatsInThisWindow(): ChatInfo[] {
  const sessions = findOpenSessions(sessionDirs()).filter((s) => isVsCodeSession(s) && insideThisWindow(s.cwd));
  return describeChats(sessions, knownAccounts(), projectsDirs());
}

function describeChatLine(chat: ChatInfo): string {
  const name = chat.name || 'Untitled chat';
  return chat.canSend
    ? `${name}: ${ownerLabel(chat)}`
    : `${name}: belongs to ${ownerLabel(chat)}, runs on ${chat.runsOn}, so it cannot send`;
}

/**
 * Updates the marker in the activity bar of Claude's sidebar through the chatState context key:
 * 'none' hides it, 'ok' shows a check, 'mismatch' a warning. Title bar actions cannot show text, so the
 * accounts themselves are listed when the marker is clicked.
 */
function refreshChats(): void {
  if (!chatsReady) {
    return;
  }
  let chats: ChatInfo[] = [];
  if (ownConfig().get<boolean>('showChatAccount', true)) {
    try {
      chats = chatsInThisWindow();
    } catch (err) {
      out.warn(`Reading open chats failed: ${String(err)}`);
    }
  }
  lastChats = chats;
  const stuck = chats.filter((c) => !c.canSend);
  const state = chats.length === 0 ? 'none' : stuck.length > 0 ? 'mismatch' : 'ok';
  void vscode.commands.executeCommand('setContext', CHAT_STATE_KEY, state);
  if (state !== lastChatState) {
    lastChatState = state;
    out.info(`Chat accounts: ${state}${chats.length ? `\n${chats.map((c) => `  ${describeChatLine(c)}`).join('\n')}` : ''}`);
  }
}

async function cmdShowChatAccounts(): Promise<void> {
  refreshChats();
  if (lastChats.length === 0) {
    void vscode.window.showInformationMessage('Claude Accounts: no Claude chats are open in this window.');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    [...lastChats]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((c) => ({
        label: `${c.canSend ? '$(pass)' : '$(warning)'} ${c.name || 'Untitled chat'}`,
        description: ownerLabel(c),
        detail: c.canSend
          ? `Belongs to the account it runs on (${c.runsOn}).`
          : `Runs on ${c.runsOn} but belongs to ${ownerLabel(c)}, so Claude Code will not send from it.`,
        chat: c,
      })),
    { placeHolder: 'The account each Claude chat in this window belongs to' }
  );
  if (!picked || picked.chat.canSend) {
    return;
  }
  const chat = picked.chat;
  const ownerAcct = chat.owner ? accounts().find((a) => a.label === chat.owner) : undefined;
  const switchLabel = ownerAcct ? `Switch to ${ownerAcct.label}` : undefined;
  const choice = await vscode.window.showWarningMessage(
    `"${chat.name || 'This chat'}" belongs to ${ownerLabel(chat)}.`,
    {
      modal: true,
      detail:
        `It runs on ${chat.runsOn}, so it cannot send. Either switch to ${chat.owner ?? 'its account'} ` +
        `and reload, or type /fork in the chat to continue a copy of it on ${chat.runsOn}.`,
    },
    ...(switchLabel ? [switchLabel] : []),
    'Copy /fork'
  );
  if (choice === 'Copy /fork') {
    await vscode.env.clipboard.writeText('/fork');
    void vscode.window.showInformationMessage('Claude Accounts: copied /fork. Paste it into that chat and send it.');
  } else if (switchLabel && choice === switchLabel && ownerAcct) {
    await switchTo(ownerAcct, 'manual');
  }
}

// ---------------------------------------------------------------- lifecycle

export function activate(ctx: vscode.ExtensionContext): ExtensionApi {
  context = ctx;
  reloadPending = false; // a fresh activation means a fresh window, so nothing is pending
  store = new ProjectStore(ctx.globalState);
  out = vscode.window.createOutputChannel('Claude Account Switcher', { log: true });
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = 'claudeAccounts.switch';

  const reg = (id: string, fn: () => Promise<void>): vscode.Disposable =>
    vscode.commands.registerCommand(id, async () => {
      try {
        await fn();
      } catch (err) {
        out.error(`${id} failed: ${String(err)}`);
        void vscode.window.showErrorMessage(`Claude Accounts: ${String((err as Error).message ?? err)}`);
      }
    });

  ctx.subscriptions.push(
    out,
    statusItem,
    reg('claudeAccounts.switch', cmdSwitch),
    reg('claudeAccounts.askNow', cmdAskNow),
    reg('claudeAccounts.projectSettings', cmdProjectSettings),
    reg('claudeAccounts.configureStartup', cmdConfigureStartup),
    reg('claudeAccounts.configureScope', cmdConfigureScope),
    reg('claudeAccounts.linkShared', cmdLinkShared),
    reg('claudeAccounts.openTerminal', cmdOpenTerminal),
    reg('claudeAccounts.checkSymlinks', cmdCheckSymlinks),
    reg('claudeAccounts.openDevSettings', cmdOpenDevSettings),
    reg('claudeAccounts.openSettings', cmdOpenSettings),
    reg('claudeAccounts.openOnboarding', openWalkthrough),
    reg('claudeAccounts.openProfileGuide', openProfileGuide),
    reg('claudeAccounts.addAccount', cmdAddAccount),
    reg('claudeAccounts.verifyLinks', () => verifyLinks(true)),
    reg('claudeAccounts.tidyForksNow', cmdTidyForksNow),
    reg('claudeAccounts.restoreArchivedChat', cmdRestoreArchivedChat),
    reg('claudeAccounts.showChatAccounts', cmdShowChatAccounts),
    reg('claudeAccounts.chatAccountsOk', cmdShowChatAccounts),
    reg('claudeAccounts.chatAccountsMismatch', cmdShowChatAccounts),
    vscode.window.onDidChangeWindowState((s) => {
      if (s.focused) {
        refreshChats();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(`${CLAUDE}.${ENV_KEY}`) || e.affectsConfiguration(SELF)) {
        refreshStatus();
        refreshChats();
      }
      if (e.affectsConfiguration(`${SELF}.tidyForks`) || e.affectsConfiguration(`${SELF}.accounts`)) {
        if (tidier?.running) {
          tidier.stop(); // restart so a changed account list is watched too
        }
        syncTidier();
      }
    })
  );

  tidier = new ForkTidier({
    projectsDirs,
    configDirs,
    archiveRoot,
    openSessionIds,
    mode: tidyMode,
    log: (m) => out.info(m),
    onTidied: (r) => void notifyTidied(r),
  });
  ctx.subscriptions.push({ dispose: () => tidier?.stop() });
  syncTidier();

  chatsReady = true;
  const chatTimer = setInterval(refreshChats, 15_000);
  chatTimer.unref?.();
  ctx.subscriptions.push({ dispose: () => clearInterval(chatTimer) });
  refreshChats();

  refreshStatus();
  const firstRun = maybeShowWelcome();
  const resumedSetup = maybeResumeAccountSetup();
  if (!maybeHandleMainChange()) {
    void verifyLinks(false);
  }
  const ready = runStartup(firstRun || resumedSetup).catch((err) => {
    out.error(`Startup flow failed: ${String(err)}`);
  });
  return {
    ready,
    switchAccount: async (label: string) => {
      const acct = accounts().find((a) => a.label === label);
      return acct ? switchTo(acct, 'api') : 'failed';
    },
  };
}

export function deactivate(): void {
  /* all resources are disposed through context.subscriptions */
}

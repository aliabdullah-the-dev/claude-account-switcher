import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  Account,
  EnvVar,
  applyAccount,
  currentDir,
  expand,
  findActive,
  mainDir,
  readEmail,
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
import { describeSession, findBusySessions } from './activity';
import { ITEM_CAVEATS, checkLinks, linkShared, unlinkShared } from './linker';
import { ProjectChoice, ProjectStore } from './projectStore';

const SELF = 'claudeAccounts';
const CLAUDE = 'claudeCode';
const ENV_KEY = 'environmentVariables';
const CLAUDE_EXTENSION_ID = 'anthropic.claude-code';

const KEY_ONBOARDING_DONE = 'onboardingDone';
const KEY_LAST_APPLY = 'lastApply';
const KEY_ANSWERED_AT = 'answeredAt';
const KEY_WORKSPACE_REFUSED = 'workspaceRefusedFor';
const KEY_PENDING_SETUP = 'pendingAccountSetup';
const KEY_LINKED = 'linkedItems';
const PENDING_SETUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RECENT_MS = 20_000;
const RELOAD_DELAY_MS = 600;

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

function accountDir(a: Account): string {
  return a.configDir ? expand(a.configDir) : '';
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

/**
 * Switching changes the account for every window and reloading stops any chat that is running.
 * If Claude is working or waiting for you in any window, warn first. Returns false to stop.
 */
async function confirmNoClaudeWorking(action: string): Promise<boolean> {
  if (ownConfig().get<boolean>('warnWhenClaudeBusy') === false) {
    return true;
  }
  const dirs = accounts().map((a) => ({ account: a.label, dir: a.configDir ? accountDir(a) : mainDir() }));
  const busy = findBusySessions(dirs);
  if (!busy.length) {
    return true;
  }
  out.warn(`Claude is active: ${busy.map(describeSession).join('; ')}`);
  const list = busy.map(describeSession).join(', ');
  const pick = await vscode.window.showWarningMessage(
    `Claude is still active in ${busy.length === 1 ? 'a window' : `${busy.length} windows`} (${list}). ${action} can interrupt it and reloading the window stops the chat. Wait until it finishes, then try again.`,
    { modal: true },
    'Switch Anyway'
  );
  return pick === 'Switch Anyway';
}

async function switchTo(acct: Account, how: 'startup' | 'manual' | 'api'): Promise<SwitchOutcome> {
  if (how !== 'api') {
    const current = activeAccount(accounts());
    if (!current || current.label !== acct.label) {
      if (!(await confirmNoClaudeWorking(`Switching to ${acct.label}`))) {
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

  if (how === 'startup' && ownConfig().get<boolean>('autoReload', true)) {
    const key = projectKey();
    await context.globalState.update(KEY_LAST_APPLY, { key, ts: Date.now() });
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
  const picked = await vscode.window.showQuickPick(items, {
    title: `Claude Code: which account for ${projectName()}?`,
    placeHolder: 'Pick an account, or press Escape to decide later',
    ignoreFocusOut: true,
  });
  return picked?.choice;
}

async function markAnswered(): Promise<void> {
  await context.workspaceState.update(KEY_ANSWERED_AT, Date.now());
}

async function handleAskChoice(choice: AskChoice): Promise<void> {
  const key = projectKey();
  switch (choice.kind) {
    case 'once':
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
  const lastApply = context.globalState.get<{ key?: string; ts?: number }>(KEY_LAST_APPLY);
  const answeredAt = context.workspaceState.get<number>(KEY_ANSWERED_AT) ?? 0;
  const now = Date.now();

  const decision = decideStartup({
    hasProject: !!key,
    accountLabels: list.map((a) => a.label),
    activeLabel: active?.label,
    mode: startupMode(),
    choice: key ? store.get(key) : undefined,
    answeredRecently: now - answeredAt < RECENT_MS,
    appliedRecently: !!lastApply && lastApply.key === key && now - (lastApply.ts ?? 0) < RECENT_MS,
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
      void vscode.window.showWarningMessage(
        `Tried to switch to ${decision.account} for this project, but the setting did not stick. Another extension or a settings sync may be resetting claudeCode.environmentVariables.`
      );
      return;
    case 'ask': {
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
  const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Switch Claude Code account' });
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
  const list = accounts().filter((a) => a.configDir);
  if (!list.length) {
    void vscode.window.showInformationMessage(
      'Add a second account first with "Claude Accounts: Add Account".'
    );
    return;
  }
  const picked = await vscode.window.showQuickPick(
    list.map((a) => ({ label: a.label, detail: accountDir(a), account: a })),
    { placeHolder: 'Link shared folders into which account?' }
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
  const main = mainDir();
  const target = accountDir(acct);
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
    if (!acct.configDir || !items?.length) {
      continue;
    }
    const bad = checkLinks(mainDir(), accountDir(acct), items)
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
    const results = linkShared(mainDir(), accountDir(b.account), b.items);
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
  if (!(await confirmNoClaudeWorking(`Setting up ${acct.label}`))) {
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
  if (!acct || !acct.configDir || Date.now() - (pending.ts ?? 0) > PENDING_SETUP_MAX_AGE_MS) {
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
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(`${CLAUDE}.${ENV_KEY}`) || e.affectsConfiguration(SELF)) {
        refreshStatus();
      }
    })
  );

  refreshStatus();
  const firstRun = maybeShowWelcome();
  const resumedSetup = maybeResumeAccountSetup();
  void verifyLinks(false);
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

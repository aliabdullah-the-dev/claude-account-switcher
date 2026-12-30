/* Drives the real extension code against an in-memory fake of the VS Code API. */
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Module = require('module');

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// Never touch the real home folder: point HOME at a throwaway directory before anything reads it.
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;

const WORK_DIR = path.normalize(path.join(os.homedir(), '.claude-work'));
const WALKTHROUGH_ID = 'ali-abdullah.claude-account-switcher#claudeAccounts.setup';

interface World {
  settings: Record<string, unknown>;
  globalState: Record<string, unknown>;
  workspaceStates: Record<string, Record<string, unknown>>;
  project: { key: string; name: string; fsPath: string };
  /** Workspace-level settings, one bag per project, like each window's own .vscode/settings.json. */
  wsSettings: Record<string, Record<string, unknown>>;
  rejectWorkspaceUpdate: boolean;
  dropWorkspaceUpdate: boolean;
  workspaceAttempts: number;
  claudeVersion: string;
  warningAnswers: Array<(msg: string, buttons: string[]) => string | undefined>;
  executed: Array<[string, ...unknown[]]>;
  quickPickAnswers: Array<(items: Any[]) => Any>;
  inputAnswers: Array<(opts: Any) => string | undefined>;
  messageAnswers: Array<(msg: string, buttons: string[]) => string | undefined>;
  quickPickCalls: number;
  /** The label each account picker opened with highlighted. */
  highlighted: Array<string | undefined>;
  messages: string[];
  warnings: string[];
  commands: Record<string, () => Promise<void>>;
}

const defaults: Record<string, unknown> = {
  'claudeAccounts.accounts': [
    { label: 'Main', configDir: '' },
    { label: 'Work', configDir: '${home}/.claude-work' },
  ],
  'claudeAccounts.startupPrompt': 'ask',
  'claudeAccounts.autoReload': true,
  'claudeAccounts.reloadAfterSwitch': 'ask',
  'claudeAccounts.showStatusBar': true,
  'claudeAccounts.sharedItems': ['projects'],
};

let world: World;
let lastStatusItem: Any;

function memento(bag: Record<string, unknown>): Any {
  return {
    get: (k: string) => bag[k],
    update: async (k: string, v: unknown) => {
      bag[k] = v;
    },
  };
}

function buildVscode(w: World): Any {
  const logChannel = { info() {}, warn() {}, error() {}, show() {}, dispose() {} };
  return {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    ThemeColor: class {
      constructor(public id: string) {}
    },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    Uri: { parse: (s: string) => ({ toString: () => s }) },
    env: { openExternal: async () => true },
    extensions: { getExtension: () => ({ packageJSON: { version: w.claudeVersion } }) },
    window: {
      createOutputChannel: () => logChannel,
      createStatusBarItem: () => {
        lastStatusItem = { text: '', tooltip: '', command: '', backgroundColor: undefined, show() {}, hide() {}, dispose() {} };
        return lastStatusItem;
      },
      onDidChangeWindowState: () => ({ dispose() {} }),
      createTerminal: () => ({ show() {}, sendText() {} }),
      setStatusBarMessage: () => ({ dispose() {} }),
      showQuickPick: async (items: Any[]) => {
        w.quickPickCalls++;
        const answer = w.quickPickAnswers.shift();
        return answer ? answer(items) : undefined;
      },
      createQuickPick: () => {
        const accept: Array<() => void> = [];
        const hide: Array<() => void> = [];
        const qp: Any = {
          items: [],
          activeItems: [],
          selectedItems: [],
          onDidAccept: (fn: () => void) => (accept.push(fn), { dispose() {} }),
          onDidHide: (fn: () => void) => (hide.push(fn), { dispose() {} }),
          show() {
            w.quickPickCalls++;
            queueMicrotask(() => {
              w.highlighted.push(qp.activeItems[0]?.label);
              const answer = w.quickPickAnswers.shift();
              const chosen = answer ? answer(qp.items) : undefined;
              if (chosen) {
                qp.selectedItems = [chosen];
                accept.forEach((f) => f());
              }
              hide.forEach((f) => f());
            });
          },
          hide() {
            hide.forEach((f) => f());
          },
          dispose() {},
        };
        return qp;
      },
      showInputBox: async (opts: Any) => {
        const answer = w.inputAnswers.shift();
        const v = answer ? answer(opts) : undefined;
        return v !== undefined && opts.validateInput && opts.validateInput(v) ? undefined : v;
      },
      showInformationMessage: async (msg: string, ...buttons: Any[]) => {
        w.messages.push(msg);
        const btns = buttons.filter((b) => typeof b === 'string');
        const answer = w.messageAnswers.shift();
        return answer ? answer(msg, btns) : undefined;
      },
      showWarningMessage: async (msg: string, ...buttons: Any[]) => {
        w.warnings.push(msg);
        const answer = w.warningAnswers.shift();
        return answer ? answer(msg, buttons.filter((b) => typeof b === 'string')) : undefined;
      },
      showErrorMessage: async (msg: string) => {
        w.warnings.push(`ERROR ${msg}`);
        return undefined;
      },
    },
    workspace: {
      get workspaceFolders() {
        return [{ uri: { scheme: 'file', fsPath: w.project.fsPath, toString: () => w.project.key } }];
      },
      workspaceFile: undefined,
      get name() {
        return w.project.name;
      },
      getConfiguration: (section: string) => {
        const ws = () => (w.wsSettings[w.project.key] ??= {});
        return {
          get: (k: string, d?: unknown) => {
            const full = `${section}.${k}`;
            if (full in ws()) {
              return ws()[full];
            }
            return full in w.settings ? w.settings[full] : full in defaults ? defaults[full] : d;
          },
          inspect: (k: string) => ({
            globalValue: w.settings[`${section}.${k}`],
            workspaceValue: ws()[`${section}.${k}`],
          }),
          update: async (k: string, v: unknown, target?: number) => {
            const full = `${section}.${k}`;
            if (target === 2) {
              w.workspaceAttempts++;
              if (w.rejectWorkspaceUpdate) {
                throw new Error('Unable to write to Workspace Settings because claudeCode.environmentVariables is a machine-scoped setting');
              }
              if (w.dropWorkspaceUpdate) {
                return;
              }
              if (v === undefined) {
                delete ws()[full];
              } else {
                ws()[full] = v;
              }
              return;
            }
            if (v === undefined) {
              delete w.settings[full];
            } else {
              w.settings[full] = v;
            }
          },
        };
      },
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    commands: {
      registerCommand: (id: string, fn: () => Promise<void>) => {
        w.commands[id] = fn;
        return { dispose() {} };
      },
      executeCommand: async (...args: Any[]) => {
        w.executed.push(args as [string, ...unknown[]]);
      },
    },
  };
}

// The extension keeps the module it first required, so hand it a proxy that always reads the current world.
const worldProxy = new Proxy({} as World, {
  get: (_t, prop) => (world as Any)[prop],
  set: (_t, prop, value) => {
    (world as Any)[prop] = value;
    return true;
  },
});

const originalLoad = Module._load;
Module._load = function (request: string, ...rest: unknown[]) {
  if (request === 'vscode') {
    return buildVscode(worldProxy);
  }
  return originalLoad.call(this, request, ...rest);
};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ext = require('../src/extension') as typeof import('../src/extension');

const tempDirs: string[] = [];
function tempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-proj-'));
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function freshWorld(): World {
  return {
    wsSettings: {},
    rejectWorkspaceUpdate: false,
    dropWorkspaceUpdate: false,
    workspaceAttempts: 0,
    claudeVersion: '2.1.0',
    warningAnswers: [],
    settings: {},
    globalState: { onboardingDone: true },
    workspaceStates: {},
    project: { key: 'file:///proj-a', name: 'proj-a', fsPath: tempProject() },
    executed: [],
    quickPickAnswers: [],
    inputAnswers: [],
    messageAnswers: [],
    quickPickCalls: 0,
    highlighted: [],
    messages: [],
    warnings: [],
    commands: {},
  };
}

async function openWindow(): Promise<Any> {
  const ws = (world.workspaceStates[world.project.key] ??= {});
  const api = ext.activate({
    subscriptions: [],
    globalState: memento(world.globalState),
    workspaceState: memento(ws),
    extension: { id: 'ali-abdullah.claude-account-switcher' },
  } as Any);
  await api.ready;
  return api;
}

/** Simulates opening the project again later, in a new VS Code session. */
function expireAnswered(): void {
  delete (world.workspaceStates[world.project.key] ??= {})['answeredAt'];
  delete (world.workspaceStates[world.project.key] ??= {})['promptedSession'];
  delete world.globalState['lastApply'];
}

const pick = (match: RegExp) => (items: Any[]) => items.find((i) => i.choice && match.test(i.label));
const reloads = () => world.executed.filter((e) => e[0] === 'workbench.action.reloadWindow').length;
const envValue = () => (world.settings['claudeCode.environmentVariables'] as Any[] | undefined)?.[0]?.value;

beforeEach(() => {
  fs.rmSync(path.join(FAKE_HOME, '.claude', 'sessions'), { recursive: true, force: true });
  fs.rmSync(path.join(WORK_DIR, 'sessions'), { recursive: true, force: true });
  world = freshWorld();
});

test('asks at startup, saves "always use Work here", reloads once, then never asks again', async () => {
  world.quickPickAnswers.push(pick(/Always use Work here/));
  await openWindow();
  assert.equal(world.quickPickCalls, 1);
  assert.equal(envValue(), WORK_DIR);
  assert.equal(reloads(), 1);
  assert.deepEqual((world.globalState['projectChoices'] as Any)['file:///proj-a'], { mode: 'account', account: 'Work' });

  // The reloaded window: setting now points at Work and the choice is saved.
  expireAnswered();
  await openWindow();
  assert.equal(world.quickPickCalls, 1, 'no second prompt');
  assert.equal(reloads(), 1, 'no second reload');
});

test('"Use now" switches without saving anything for the project', async () => {
  world.quickPickAnswers.push(pick(/^\$\(account\) Work/));
  await openWindow();
  assert.equal(envValue(), WORK_DIR);
  assert.equal(world.globalState['projectChoices'], undefined);
  // Next session asks again.
  expireAnswered();
  world.quickPickAnswers.push(() => undefined);
  await openWindow();
  assert.equal(world.quickPickCalls, 2);
});

test('"Never ask in this project" saves a skip and changes nothing else', async () => {
  world.quickPickAnswers.push(pick(/Never ask in this project/));
  await openWindow();
  assert.equal(envValue(), undefined);
  assert.equal(reloads(), 0);
  expireAnswered();
  await openWindow();
  assert.equal(world.quickPickCalls, 1);
});

test('"Stop asking at startup" turns the prompt off globally, with undo', async () => {
  world.quickPickAnswers.push(pick(/Stop asking at startup/));
  await openWindow();
  assert.equal(world.settings['claudeAccounts.startupPrompt'], 'never');
  expireAnswered();
  world.project = { key: 'file:///proj-b', name: 'proj-b', fsPath: tempProject() };
  await openWindow();
  assert.equal(world.quickPickCalls, 1, 'other projects are not asked either');

  world = { ...freshWorld(), settings: {} };
  world.quickPickAnswers.push(pick(/Stop asking at startup/));
  world.messageAnswers.push(() => 'Undo');
  await openWindow();
  assert.equal(world.settings['claudeAccounts.startupPrompt'], 'ask');
});

test('escape leaves everything alone, does not ask again on a reload, and asks again next session', async () => {
  world.quickPickAnswers.push(() => undefined);
  await openWindow();
  assert.equal(envValue(), undefined);
  assert.equal(reloads(), 0);
  await openWindow(); // a window reload in the same VS Code session
  assert.equal(world.quickPickCalls, 1, 'not asked on a reload');
  expireAnswered();
  world.quickPickAnswers.push(() => undefined);
  await openWindow();
  assert.equal(world.quickPickCalls, 2, 'asked again next session');
});

test('switching from the status bar answers the question, so the reload after it does not ask', async () => {
  world.settings['claudeAccounts.reloadAfterSwitch'] = 'always';
  world.quickPickAnswers.push(() => undefined); // the first prompt when the project opens
  await openWindow();
  expireAnswered(); // even in a new session where the prompt would normally ask
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  await openWindow();
  world.settings['claudeAccounts.startupPrompt'] = 'ask';
  world.quickPickAnswers.push((items) => items.find((i: Any) => i.label === 'Work'));
  await world.commands['claudeAccounts.switch']();
  assert.equal(envValue(), WORK_DIR);
  assert.equal(reloads(), 1, 'reloaded automatically');
  const calls = world.quickPickCalls;
  await openWindow(); // the reload
  assert.equal(world.quickPickCalls, calls, 'no startup prompt after the switch');
  assert.ok(!world.messages.some((m) => /times in a row/.test(m)), 'and no offer to save');
});

test('startupPrompt=never skips the question but saved projects still switch', async () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  await openWindow();
  assert.equal(world.quickPickCalls, 0);

  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Work' } };
  await openWindow();
  assert.equal(world.quickPickCalls, 0);
  assert.equal(envValue(), WORK_DIR);
  assert.equal(reloads(), 1);
});

test('a project pinned to Main switches back from Work and removes the env var', async () => {
  world.settings['claudeCode.environmentVariables'] = [{ name: 'CLAUDE_CONFIG_DIR', value: WORK_DIR }];
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Main' } };
  await openWindow();
  assert.equal(world.settings['claudeCode.environmentVariables'], undefined);
  assert.equal(reloads(), 1);
});

test('other environment variables survive a switch', async () => {
  world.settings['claudeCode.environmentVariables'] = [{ name: 'KEEP', value: 'me' }];
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Work' } };
  await openWindow();
  const env = world.settings['claudeCode.environmentVariables'] as Any[];
  assert.deepEqual(env[0], { name: 'KEEP', value: 'me' });
  assert.equal(env[1].value, WORK_DIR);
});

test('loop guard: if the setting is reset right after an apply, warn instead of reloading forever', async () => {
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Work' } };
  await openWindow();
  assert.equal(reloads(), 1);
  delete world.settings['claudeCode.environmentVariables']; // something reset it
  await openWindow();
  assert.equal(reloads(), 1, 'no second reload');
  assert.ok(world.warnings.some((w) => /did not stick/.test(w)));
});

test('autoReload=false asks instead of reloading', async () => {
  world.settings['claudeAccounts.autoReload'] = false;
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Work' } };
  await openWindow();
  assert.equal(reloads(), 0);
  assert.ok(world.messages.some((m) => /Reload the window/.test(m)));
});

test('manual switch offers to remember the account for the project', async () => {
  await openWindow();
  world.quickPickAnswers.push((items) => items.find((i) => /Work/.test(i.label)));
  world.messageAnswers.push((_m, buttons) => buttons.find((b) => /Always use Work here/.test(b)));
  await world.commands['claudeAccounts.switch']();
  assert.equal(envValue(), WORK_DIR);
  assert.deepEqual((world.globalState['projectChoices'] as Any)['file:///proj-a'], { mode: 'account', account: 'Work' });
  assert.equal(reloads(), 1);
});

test('project settings command can forget a saved choice', async () => {
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'skip' } };
  await openWindow();
  world.quickPickAnswers.push((items) => items.find((i) => /Forget/.test(i.label)));
  await world.commands['claudeAccounts.projectSettings']();
  assert.equal((world.globalState['projectChoices'] as Any)['file:///proj-a'], undefined);
});

test('first run shows the welcome message instead of the account prompt and can open the walkthrough', async () => {
  delete world.globalState['onboardingDone'];
  world.messageAnswers.push(() => 'Start setup');
  await openWindow();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(world.quickPickCalls, 0);
  assert.ok(world.messages.some((m) => /ready/.test(m)));
  assert.equal(world.globalState['onboardingDone'], true);
  const opened = world.executed.find((e) => e[0] === 'workbench.action.openWalkthrough');
  assert.ok(opened);
  assert.equal(opened[1], WALKTHROUGH_ID);
});

test('welcome is shown only once', async () => {
  delete world.globalState['onboardingDone'];
  await openWindow();
  const first = world.messages.length;
  await openWindow();
  assert.equal(world.messages.length, first);
});

// ---------------------------------------------------------------- per-project (workspace) scope

const wsEnv = (key: string): Any[] | undefined => world.wsSettings[key]?.['claudeCode.environmentVariables'] as Any[] | undefined;
const noPrompt = () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  world.settings['claudeAccounts.settingsScope'] = 'workspace';
};

test('workspace scope stores the account per project and leaves user settings clean', async () => {
  noPrompt();
  const api = await openWindow();
  assert.equal(await api.switchAccount('Work'), 'changed');
  assert.equal(wsEnv('file:///proj-a')?.[0].value, WORK_DIR);
  assert.equal(envValue(), undefined, 'global setting untouched');
});

test('two windows can hold two different accounts at once', async () => {
  noPrompt();
  world.project = { key: 'file:///proj-a', name: 'proj-a', fsPath: tempProject() };
  let api = await openWindow();
  await api.switchAccount('Work');

  world.project = { key: 'file:///proj-b', name: 'proj-b', fsPath: tempProject() };
  api = await openWindow();
  await api.switchAccount('Work');
  await api.switchAccount('Main');

  assert.equal(wsEnv('file:///proj-a')?.[0].value, WORK_DIR, 'window A keeps Work');
  assert.equal(wsEnv('file:///proj-b'), undefined, 'window B is on Main');
  assert.equal(envValue(), undefined, 'nothing leaks into the shared user setting');
});

test('switching in workspace mode clears a leftover user-level value so Main stays Main', async () => {
  noPrompt();
  world.settings['claudeCode.environmentVariables'] = [{ name: 'CLAUDE_CONFIG_DIR', value: WORK_DIR }, { name: 'KEEP', value: '1' }];
  const api = await openWindow();
  await api.switchAccount('Work');
  assert.deepEqual(world.settings['claudeCode.environmentVariables'], [{ name: 'KEEP', value: '1' }]);
  assert.equal(wsEnv('file:///proj-a')?.[0].value, WORK_DIR);
});

test('workspace mode adds the settings file to .git/info/exclude, once, and can be turned off', async () => {
  noPrompt();
  const api = await openWindow();
  await api.switchAccount('Work');
  const exclude = path.join(world.project.fsPath, '.git', 'info', 'exclude');
  assert.match(fs.readFileSync(exclude, 'utf8'), /\.vscode\/settings\.json/);
  await api.switchAccount('Main');
  await api.switchAccount('Work');
  assert.equal(fs.readFileSync(exclude, 'utf8').split('.vscode/settings.json').length - 1, 1);

  world = freshWorld();
  noPrompt();
  world.settings['claudeAccounts.excludeFromGit'] = false;
  const api2 = await openWindow();
  await api2.switchAccount('Work');
  assert.equal(fs.existsSync(path.join(world.project.fsPath, '.git', 'info', 'exclude')), false);
});

test('falls back to the global setting, with a warning, when the workspace write is rejected', async () => {
  noPrompt();
  world.rejectWorkspaceUpdate = true;
  const api = await openWindow();
  assert.equal(await api.switchAccount('Work'), 'changed');
  assert.equal(envValue(), WORK_DIR);
  assert.ok(world.warnings.some((w) => /does not accept a workspace-level account setting/.test(w)));
});

test('falls back to the global setting when the workspace write is silently dropped', async () => {
  noPrompt();
  world.dropWorkspaceUpdate = true;
  const api = await openWindow();
  await api.switchAccount('Work');
  assert.equal(envValue(), WORK_DIR);
  assert.ok(world.warnings.some((w) => /does not accept a workspace-level account setting/.test(w)));
});

test('choosing workspace scope re-applies the active account at the new scope', async () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  world.settings['claudeCode.environmentVariables'] = [{ name: 'CLAUDE_CONFIG_DIR', value: WORK_DIR }];
  await openWindow();
  world.quickPickAnswers.push((items) => items.find((i) => i.value === 'workspace'));
  await world.commands['claudeAccounts.configureScope']();
  assert.equal(world.settings['claudeAccounts.settingsScope'], 'workspace');
  assert.equal(wsEnv('file:///proj-a')?.[0].value, WORK_DIR);
  assert.equal(world.settings['claudeCode.environmentVariables'], undefined);
});

test('a project pinned to Work applies it at workspace scope on open', async () => {
  world.settings['claudeAccounts.settingsScope'] = 'workspace';
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Work' } };
  await openWindow();
  assert.equal(wsEnv('file:///proj-a')?.[0].value, WORK_DIR);
  assert.equal(reloads(), 1);
});

test('a refusal is remembered per Claude Code version: no retry, no repeat notice, then one retry after an update', async () => {
  noPrompt();
  world.rejectWorkspaceUpdate = true;
  const api = await openWindow();
  await api.switchAccount('Work');
  assert.equal(world.workspaceAttempts, 1);
  assert.equal(world.warnings.filter((w) => /does not accept/.test(w)).length, 1);
  assert.equal(world.globalState['workspaceRefusedFor'], '2.1.0');

  await api.switchAccount('Main');
  await api.switchAccount('Work');
  assert.equal(world.workspaceAttempts, 1, 'no further workspace attempts on the same version');
  assert.equal(world.warnings.filter((w) => /does not accept/.test(w)).length, 1, 'notice is not repeated');
  assert.equal(envValue(), WORK_DIR, 'still switches, globally');

  world.claudeVersion = '2.2.0'; // Claude Code was updated, so try again once
  await api.switchAccount('Main');
  await api.switchAccount('Work');
  assert.equal(world.workspaceAttempts, 2);
  assert.equal(world.warnings.filter((w) => /does not accept/.test(w)).length, 2);
});

test('the refusal notice can switch the setting to global mode', async () => {
  noPrompt();
  world.rejectWorkspaceUpdate = true;
  world.warningAnswers.push((_m, buttons) => buttons.find((b) => /Switch to global mode/.test(b)));
  const api = await openWindow();
  await api.switchAccount('Work');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(world.settings['claudeAccounts.settingsScope'], 'global');
});

test('the refusal notice can open the profiles guide at its walkthrough step', async () => {
  noPrompt();
  world.rejectWorkspaceUpdate = true;
  world.warningAnswers.push((_m, buttons) => buttons.find((b) => /Two windows, two accounts/.test(b)));
  const api = await openWindow();
  await api.switchAccount('Work');
  await new Promise((r) => setTimeout(r, 10));
  const opened = world.executed.find((e) => e[0] === 'workbench.action.openWalkthrough');
  assert.ok(opened);
  assert.deepEqual(opened[1], {
    category: 'ali-abdullah.claude-account-switcher#claudeAccounts.setup',
    step: 'ali-abdullah.claude-account-switcher#claudeAccounts.setup#profiles',
  });
});

test('the profiles guide command opens the walkthrough step', async () => {
  await openWindow();
  await world.commands['claudeAccounts.openProfileGuide']();
  assert.ok(world.executed.some((e) => e[0] === 'workbench.action.openWalkthrough'));
});

test('picking workspace scope on a version that already refused it warns up front', async () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  world.globalState['workspaceRefusedFor'] = '2.1.0';
  await openWindow();
  world.quickPickAnswers.push((items) => items.find((i) => i.value === 'workspace'));
  await world.commands['claudeAccounts.configureScope']();
  assert.ok(world.warnings.some((w) => /refused workspace-level settings earlier/.test(w)));
});

test('reloadAfterSwitch=always reloads automatically after a manual switch', async () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  world.settings['claudeAccounts.reloadAfterSwitch'] = 'always';
  await openWindow();
  world.quickPickAnswers.push((items) => items.find((i) => /Work/.test(i.label)));
  await world.commands['claudeAccounts.switch']();
  assert.equal(envValue(), WORK_DIR);
  assert.equal(reloads(), 1);
});

test('reloadAfterSwitch=never does not prompt but marks the status bar and offers a reload in the picker', async () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  world.settings['claudeAccounts.reloadAfterSwitch'] = 'never';
  await openWindow();
  assert.ok(!/\$\(sync\)/.test(lastStatusItem.text), 'no marker before a switch');
  world.quickPickAnswers.push((items) => items.find((i) => /Work/.test(i.label)));
  await world.commands['claudeAccounts.switch']();
  assert.equal(reloads(), 0);
  assert.match(lastStatusItem.text, /\$\(sync\)/);
  assert.ok(lastStatusItem.backgroundColor, 'warning background while a reload is pending');
  assert.ok(world.messages.some((m) => /keep the previous account until you reload/.test(m)));

  world.quickPickAnswers.push((items) => items.find((i) => i.reload));
  await world.commands['claudeAccounts.switch']();
  assert.equal(reloads(), 1, 'the first picker item reloads the window');
});

test('the default asks, warns that open chats can report Not logged in, and marks the status bar', async () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  await openWindow();
  world.quickPickAnswers.push((items) => items.find((i) => /Work/.test(i.label)));
  world.messageAnswers.push((_m, buttons) => buttons.find((b) => /Reload Window/.test(b)));
  await world.commands['claudeAccounts.switch']();
  assert.ok(world.messages.some((m) => /Not logged in/.test(m)));
  assert.equal(reloads(), 1);
  assert.match(lastStatusItem.text, /\$\(sync\)/);
});

test('Add Account saves the account, creates its folder and offers setup', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cas-acct-')), 'client');
  tempDirs.push(path.dirname(dir));
  await openWindow();
  world.inputAnswers.push(() => 'Client', () => dir);
  await world.commands['claudeAccounts.addAccount']();
  const saved = world.settings['claudeAccounts.accounts'] as Any[];
  assert.equal(saved.length, 3);
  assert.deepEqual(saved[2], { label: 'Client', configDir: dir });
  assert.ok(fs.existsSync(dir));
  assert.equal(reloads(), 0, 'no reload until setup is started');
  assert.equal(world.globalState['pendingAccountSetup'], undefined);
});

test('Add Account rejects a duplicate name and the main folder', async () => {
  await openWindow();
  world.inputAnswers.push(() => 'work');
  await world.commands['claudeAccounts.addAccount']();
  assert.equal(world.settings['claudeAccounts.accounts'], undefined, 'duplicate name cancels the wizard');
  world.inputAnswers.push(() => 'Fresh', () => path.join(os.homedir(), '.claude'));
  await world.commands['claudeAccounts.addAccount']();
  assert.equal(world.settings['claudeAccounts.accounts'], undefined, 'main folder is refused');
});

test('Add Account Start setup switches, waits for sign in, then reloads with a pending marker', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cas-acct-')), 'client');
  tempDirs.push(path.dirname(dir));
  await openWindow();
  world.inputAnswers.push(() => 'Client', () => dir);
  world.messageAnswers.push((_m, b) => b.find((x) => /Start setup/.test(x)), (_m, b) => b.find((x) => /Continue/.test(x)));
  await world.commands['claudeAccounts.addAccount']();
  assert.equal(envValue(), dir, 'switched to the new account');
  assert.equal(reloads(), 1);
  const pending = world.globalState['pendingAccountSetup'] as Any;
  assert.equal(pending.label, 'Client');
});

test('after the reload the wizard offers to link and links the shared folders', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-acct-'));
  tempDirs.push(base);
  const dir = path.join(base, 'client');
  fs.mkdirSync(dir);
  world.settings['claudeAccounts.accounts'] = [
    { label: 'Main', configDir: '' },
    { label: 'Client', configDir: dir },
  ];
  world.globalState['pendingAccountSetup'] = { label: 'Client', ts: Date.now() };
  world.messageAnswers.push((_m, b) => b.find((x) => /Link now/.test(x)));
  await openWindow();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(world.globalState['pendingAccountSetup'], undefined, 'marker cleared');
  assert.ok(world.messages.some((m) => /Finish setting up "Client"/.test(m)));
  assert.equal(world.quickPickCalls, 0, 'startup ask is skipped right after setup');
  assert.ok(world.messages.some((m) => /Linked shared folders for Client/.test(m)));
});

test('a stale setup marker is ignored', async () => {
  world.settings['claudeAccounts.accounts'] = [
    { label: 'Main', configDir: '' },
    { label: 'Client', configDir: path.join(os.tmpdir(), 'cas-none') },
  ];
  world.globalState['pendingAccountSetup'] = { label: 'Client', ts: Date.now() - 48 * 3600 * 1000 };
  await openWindow();
  assert.equal(world.globalState['pendingAccountSetup'], undefined);
  assert.ok(!world.messages.some((m) => /Finish setting up/.test(m)));
});

test('items with caveats start unticked and are only linked when ticked', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-cav-'));
  tempDirs.push(base);
  const dir = path.join(base, 'client');
  fs.mkdirSync(dir);
  world.settings['claudeAccounts.accounts'] = [
    { label: 'Main', configDir: '' },
    { label: 'Client', configDir: dir },
  ];
  world.settings['claudeAccounts.sharedItems'] = ['plugins', 'history.jsonl', 'paste-cache'];
  await openWindow();
  let seen: Any[] = [];
  world.quickPickAnswers.push((items) => items.find((i) => i.label === 'Client'));
  world.quickPickAnswers.push((items) => {
    seen = items;
    return items.filter((i) => i.picked); // nothing is ticked by default
  });
  world.warningAnswers.push((_m, b) => b.find((x) => x === 'Link'));
  await world.commands['claudeAccounts.linkShared']();
  assert.deepEqual(seen.map((i) => i.label), ['plugins', 'history.jsonl', 'paste-cache']);
  assert.ok(seen.find((i) => i.label === 'history.jsonl').detail.length > 20, 'caveat text is shown');
  assert.ok(seen.every((i) => !i.picked), 'nothing is pre-ticked');
  assert.ok(/synced/.test(seen.find((i) => i.label === 'plugins').detail), 'plugins text explains synced plugins');
  assert.ok(!fs.existsSync(path.join(dir, 'plugins')), 'plugins not linked unless ticked');
  assert.ok(!fs.existsSync(path.join(dir, 'history.jsonl')), 'history not linked unless ticked');
  assert.ok(!fs.existsSync(path.join(dir, 'paste-cache')));
});

test('escaping the caveat picker cancels linking', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-cav-'));
  tempDirs.push(base);
  const dir = path.join(base, 'client');
  fs.mkdirSync(dir);
  world.settings['claudeAccounts.accounts'] = [
    { label: 'Main', configDir: '' },
    { label: 'Client', configDir: dir },
  ];
  world.settings['claudeAccounts.sharedItems'] = ['plugins'];
  await openWindow();
  world.quickPickAnswers.push((items) => items.find((i) => i.label === 'Client'));
  world.quickPickAnswers.push(() => undefined);
  await world.commands['claudeAccounts.linkShared']();
  assert.ok(!fs.existsSync(path.join(dir, 'plugins')));
});

test('a replaced shared file is detected at startup and repaired on request', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-hl-'));
  tempDirs.push(base);
  const dir = path.join(base, 'client');
  fs.mkdirSync(dir);
  const main = path.join(FAKE_HOME, '.claude');
  fs.mkdirSync(main, { recursive: true });
  fs.writeFileSync(path.join(main, 'history.jsonl'), 'shared\n');
  world.settings['claudeAccounts.accounts'] = [
    { label: 'Main', configDir: '' },
    { label: 'Client', configDir: dir },
  ];
  world.settings['claudeAccounts.sharedItems'] = ['history.jsonl'];
  await openWindow();
  world.quickPickAnswers.push((items) => items.find((i) => i.label === 'Client'));
  world.quickPickAnswers.push((items) => items); // tick history.jsonl
  world.warningAnswers.push((_m, b) => b.find((x) => x === 'Link'));
  await world.commands['claudeAccounts.linkShared']();
  assert.ok(fs.lstatSync(path.join(dir, 'history.jsonl')).isSymbolicLink());
  assert.deepEqual((world.globalState['linkedItems'] as Any)['Client'], ['history.jsonl']);

  // A healthy window says nothing.
  world.warnings.length = 0;
  await openWindow();
  assert.equal(world.warnings.length, 0);

  // claude purge replaces the link with a normal file.
  fs.rmSync(path.join(dir, 'history.jsonl'));
  fs.writeFileSync(path.join(dir, 'history.jsonl'), 'separate\n');
  world.warningAnswers.push((_m, b) => b.find((x) => x === 'Repair'));
  await openWindow();
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(world.warnings.some((m) => /no longer linked \(Client: history.jsonl\)/.test(m)));
  assert.ok(fs.lstatSync(path.join(dir, 'history.jsonl')).isSymbolicLink(), 'repaired');
  assert.ok(fs.existsSync(path.join(dir, 'history.jsonl.bak')), 'the replaced copy is kept as .bak');
});

test('verifyLinks can be turned off and the manual command reports a healthy state', async () => {
  world.settings['claudeAccounts.verifyLinks'] = false;
  world.globalState['linkedItems'] = { Work: ['rules'] };
  await openWindow();
  assert.equal(world.warnings.length, 0, 'no startup warning when disabled');
  world.settings['claudeAccounts.verifyLinks'] = undefined;
  world.globalState['linkedItems'] = {};
  await world.commands['claudeAccounts.verifyLinks']();
  assert.ok(world.messages.some((m) => /All shared links are intact/.test(m)));
});

test('the caveat list shows what is linked now, pre-ticks it, and unticking removes the link', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-pk-'));
  tempDirs.push(base);
  const dir = path.join(base, 'client');
  fs.mkdirSync(dir);
  const main = path.join(FAKE_HOME, '.claude');
  fs.mkdirSync(main, { recursive: true });
  fs.writeFileSync(path.join(main, 'history.jsonl'), 'shared\n');
  world.settings['claudeAccounts.accounts'] = [
    { label: 'Main', configDir: '' },
    { label: 'Client', configDir: dir },
  ];
  world.settings['claudeAccounts.sharedItems'] = ['history.jsonl', 'paste-cache'];
  await openWindow();
  const run = async (choose: (items: Any[]) => Any[]): Promise<Any[]> => {
    let seen: Any[] = [];
    world.quickPickAnswers.push((items) => items.find((i) => i.label === 'Client'));
    world.quickPickAnswers.push((items) => {
      seen = items;
      return choose(items);
    });
    world.warningAnswers.push((_m, b) => b.find((x) => x === 'Link'));
    await world.commands['claudeAccounts.linkShared']();
    return seen;
  };

  let seen = await run((items) => items.filter((i) => i.label === 'history.jsonl'));
  assert.ok(seen.every((i) => !i.picked && /Not linked \(default\)/.test(i.description)));
  assert.ok(fs.lstatSync(path.join(dir, 'history.jsonl')).isSymbolicLink());

  seen = await run((items) => items); // second time: history is pre-ticked and labelled
  const hist = seen.find((i) => i.label === 'history.jsonl');
  assert.equal(hist.picked, true);
  assert.match(hist.description, /Linked now \(your selection\)/);
  assert.equal(seen.find((i) => i.label === 'paste-cache').picked, false);
  assert.ok(fs.lstatSync(path.join(dir, 'paste-cache')).isSymbolicLink());

  seen = await run((items) => items.filter((i) => i.label === 'paste-cache')); // untick history
  assert.ok(!fs.existsSync(path.join(dir, 'history.jsonl')), 'history link removed');
  assert.equal(fs.readFileSync(path.join(main, 'history.jsonl'), 'utf8'), 'shared\n', 'shared file untouched');
  assert.ok(world.warnings.some((m) => /history.jsonl will be unlinked/.test(m)));
  assert.deepEqual((world.globalState['linkedItems'] as Any)['Client'], ['paste-cache']);
});

function writeSession(configDir: string, pid: number, status: string, cwd = 'C:\\Projects\\LMS'): void {
  fs.mkdirSync(path.join(configDir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'sessions', `${pid}.json`), JSON.stringify({ pid, status, cwd }));
}

test('switching warns when Claude is working in any window and stays put if you cancel', async () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  writeSession(path.join(FAKE_HOME, '.claude'), process.pid, 'busy');
  await openWindow();
  world.quickPickAnswers.push((items) => items.find((i) => /Work/.test(i.label)));
  await world.commands['claudeAccounts.switch']();
  assert.ok(world.warnings.some((m) => /still active/.test(m) && /LMS \(working\)/.test(m)));
  assert.equal(envValue(), undefined, 'not switched');
  assert.equal(reloads(), 0);
});

test('Switch Anyway goes ahead, and idle sessions do not warn', async () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  writeSession(path.join(FAKE_HOME, '.claude'), process.pid, 'busy');
  await openWindow();
  world.quickPickAnswers.push((items) => items.find((i) => /Work/.test(i.label)));
  world.warningAnswers.push((_m, b) => b.find((x) => x === 'Switch Anyway'));
  await world.commands['claudeAccounts.switch']();
  assert.equal(envValue(), WORK_DIR);

  world.settings['claudeCode.environmentVariables'] = undefined;
  world.warnings.length = 0;
  writeSession(path.join(FAKE_HOME, '.claude'), process.pid, 'idle');
  world.quickPickAnswers.push((items) => items.find((i) => /Work/.test(i.label)));
  await world.commands['claudeAccounts.switch']();
  assert.ok(!world.warnings.some((m) => /still active/.test(m)));
  assert.equal(envValue(), WORK_DIR);
});

test('the busy warning can be turned off', async () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  world.settings['claudeAccounts.warnWhenClaudeBusy'] = false;
  writeSession(path.join(FAKE_HOME, '.claude'), process.pid, 'busy');
  await openWindow();
  world.quickPickAnswers.push((items) => items.find((i) => /Work/.test(i.label)));
  await world.commands['claudeAccounts.switch']();
  assert.ok(!world.warnings.some((m) => /still active/.test(m)));
  assert.equal(envValue(), WORK_DIR);
});

// ---------------------------------------------------------------- loop guard without a time window

test('loop guard still catches a reset when the reload took a long time', async () => {
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Work' } };
  await openWindow();
  assert.equal(reloads(), 1);
  (world.globalState['lastApply'] as Any).ts = Date.now() - 5 * 60 * 1000; // a five minute reload
  delete world.settings['claudeCode.environmentVariables'];
  await openWindow();
  assert.equal(reloads(), 1, 'no second reload');
  assert.ok(world.warnings.some((w) => /did not stick/.test(w)));
  assert.equal(world.globalState['lastApply'], undefined, 'the record is closed so a later reload can retry');
});

test('once the account sticks the record is cleared, so a later re-apply is not mistaken for a loop', async () => {
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Work' } };
  await openWindow();
  await openWindow(); // the reload: Work is active now
  assert.equal(world.globalState['lastApply'], undefined);
  delete world.settings['claudeCode.environmentVariables']; // the person switched back to Main by hand
  await openWindow();
  assert.equal(reloads(), 2, 'the saved account is applied again');
  assert.ok(!world.warnings.some((w) => /did not stick/.test(w)));
});

test('an answer skips only the next start, however long the reload takes', async () => {
  world.settings['claudeAccounts.autoReload'] = false;
  world.quickPickAnswers.push(pick(/^\$\(account\) Work/));
  await openWindow();
  assert.equal(world.quickPickCalls, 1);
  await openWindow(); // the reload, whenever it happens
  assert.equal(world.quickPickCalls, 1, 'not asked again on the reload');
  delete world.settings['claudeCode.environmentVariables'];
  delete world.workspaceStates[world.project.key]['promptedSession']; // VS Code was restarted
  world.quickPickAnswers.push(() => undefined);
  await openWindow(); // a later, normal start
  assert.equal(world.quickPickCalls, 2, 'asked again next time');
});

// ---------------------------------------------------------------- offer to save a repeated "Use now"

test('picking "Use now" for the same account twice offers to save it, and saving stops the prompt', async () => {
  world.quickPickAnswers.push(pick(/^\$\(account\) Work/));
  await openWindow();
  assert.ok(!world.messages.some((m) => /times in a row/.test(m)), 'no offer after the first pick');

  expireAnswered();
  delete world.settings['claudeCode.environmentVariables'];
  world.quickPickAnswers.push(pick(/^\$\(account\) Work/));
  world.messageAnswers.push((_m, b) => b.find((x) => x === 'Always use Work here'));
  await openWindow();
  assert.ok(world.messages.some((m) => /picked Work for proj-a 2 times in a row/.test(m)));
  assert.deepEqual((world.globalState['projectChoices'] as Any)['file:///proj-a'], { mode: 'account', account: 'Work' });
  assert.equal(envValue(), WORK_DIR);
  assert.equal((world.globalState['oncePicks'] as Any)['file:///proj-a'], undefined, 'the counter is cleared');

  expireAnswered();
  await openWindow();
  assert.equal(world.quickPickCalls, 2, 'no third prompt');
});

test('"Just this time" keeps asking, and a different pick restarts the count', async () => {
  for (const label of ['Work', 'Work']) {
    expireAnswered();
    delete world.settings['claudeCode.environmentVariables'];
    world.quickPickAnswers.push(pick(new RegExp(`^\\$\\(account\\) ${label}`)));
    world.messageAnswers.push((_m, b) => b.find((x) => x === 'Just this time'));
    await openWindow();
  }
  assert.equal(world.globalState['projectChoices'], undefined);
  assert.equal(envValue(), WORK_DIR, 'still switched for this time');

  const offers = () => world.messages.filter((m) => /times in a row/.test(m)).length;
  const before = offers();
  expireAnswered();
  world.quickPickAnswers.push(pick(/^\$\(account\) Main/));
  await openWindow();
  assert.equal(offers(), before, 'switching to another account restarts the count');
});

// ---------------------------------------------------------------- other windows in global mode

function writeVsSession(configDir: string, pid: number, cwd: string, entrypoint = 'claude-vscode', status = 'idle'): void {
  fs.mkdirSync(path.join(configDir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'sessions', `${pid}.json`), JSON.stringify({ pid, status, cwd, entrypoint }));
}

test('a startup switch asks first when Claude is open in another window on a different account', async () => {
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Work' } };
  writeVsSession(path.join(FAKE_HOME, '.claude'), process.pid, 'C:\\Projects\\ERP');
  await openWindow();
  assert.ok(world.warnings.some((m) => /every VS Code window/.test(m) && /ERP on Main/.test(m)));
  assert.equal(envValue(), undefined, 'kept Main because the question was dismissed');
  assert.equal(reloads(), 0);

  world.warningAnswers.push((_m, b) => b.find((x) => x === 'Switch All Windows'));
  await openWindow();
  assert.equal(envValue(), WORK_DIR);
  assert.equal(reloads(), 1);
});

test('the other-windows question can open the profiles guide', async () => {
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Work' } };
  writeVsSession(path.join(FAKE_HOME, '.claude'), process.pid, 'C:\\Projects\\ERP');
  world.warningAnswers.push((_m, b) => b.find((x) => x === 'Two windows, two accounts'));
  await openWindow();
  assert.equal(envValue(), undefined);
  assert.ok(world.executed.some((e) => e[0] === 'workbench.action.openWalkthrough'));
});

test('no question for chats in this window, terminal sessions, the target account, or with the setting off', async () => {
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Work' } };
  const main = path.join(FAKE_HOME, '.claude');
  writeVsSession(main, process.pid, path.join(world.project.fsPath, 'sub')); // this window
  writeVsSession(main, process.ppid, 'C:\\Projects\\ERP', 'cli'); // a terminal session
  writeVsSession(WORK_DIR, process.pid, 'C:\\Projects\\LMS'); // already on the target account
  await openWindow();
  assert.ok(!world.warnings.some((m) => /every VS Code window/.test(m)));
  assert.equal(envValue(), WORK_DIR);

  world = freshWorld();
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Work' } };
  world.settings['claudeAccounts.warnOtherWindows'] = false;
  writeVsSession(main, process.pid, 'C:\\Projects\\ERP');
  await openWindow();
  assert.ok(!world.warnings.some((m) => /every VS Code window/.test(m)));
  assert.equal(envValue(), WORK_DIR);
});

test('no other-windows question when the account is stored per project', async () => {
  world.settings['claudeAccounts.settingsScope'] = 'workspace';
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Work' } };
  writeVsSession(path.join(FAKE_HOME, '.claude'), process.pid, 'C:\\Projects\\ERP');
  await openWindow();
  assert.ok(!world.warnings.some((m) => /every VS Code window/.test(m)));
});

test('a busy chat elsewhere shows only the busy warning, not both', async () => {
  world.globalState['projectChoices'] = { 'file:///proj-a': { mode: 'account', account: 'Work' } };
  writeVsSession(path.join(FAKE_HOME, '.claude'), process.pid, 'C:\\Projects\\ERP', 'claude-vscode', 'busy');
  world.warningAnswers.push((_m, b) => b.find((x) => x === 'Switch Anyway'));
  await openWindow();
  assert.equal(world.warnings.filter((m) => /still active|every VS Code window/.test(m)).length, 1);
  assert.equal(envValue(), WORK_DIR);
});

// ---------------------------------------------------------------- the main account

const same = (a: string, b: string) => fs.realpathSync(a).toLowerCase() === fs.realpathSync(b).toLowerCase();

test('the account marked main is the one the others link to, and it is not offered as a target', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-main-'));
  tempDirs.push(base);
  const personal = path.join(base, 'personal');
  const client = path.join(base, 'client');
  fs.mkdirSync(path.join(personal, 'projects', 'from-personal'), { recursive: true });
  fs.mkdirSync(client);
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  world.settings['claudeAccounts.accounts'] = [
    { label: 'Main', configDir: '' },
    { label: 'Personal', configDir: personal, main: true },
    { label: 'Client', configDir: client },
  ];
  await openWindow();
  let offered: string[] = [];
  world.quickPickAnswers.push((items) => {
    offered = items.map((i: Any) => i.label);
    return items.find((i: Any) => i.label === 'Client');
  });
  world.warningAnswers.push((_m, b) => b.find((x) => x === 'Link'));
  await world.commands['claudeAccounts.linkShared']();
  assert.deepEqual(offered, ['Main', 'Client'], 'the main account is not a link target');
  assert.ok(same(path.join(client, 'projects'), path.join(personal, 'projects')));
});

test('changing the main account offers to relink the others to it, and only once', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-main-'));
  tempDirs.push(base);
  const oldMain = path.join(FAKE_HOME, '.claude');
  const personal = path.join(base, 'personal');
  const client = path.join(base, 'client');
  fs.mkdirSync(path.join(oldMain, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(personal, 'projects', 'from-personal'), { recursive: true });
  fs.mkdirSync(client);
  fs.symlinkSync(path.join(oldMain, 'projects'), path.join(client, 'projects'), 'junction'); // linked to the old main
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  world.settings['claudeAccounts.accounts'] = [
    { label: 'Main', configDir: '' },
    { label: 'Personal', configDir: personal, main: true },
    { label: 'Client', configDir: client },
  ];
  world.globalState['mainDir'] = oldMain;
  world.globalState['linkedItems'] = { Client: ['projects'] };
  world.warningAnswers.push((_m, b) => b.find((x) => x === 'Relink'));
  try {
    await openWindow();
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(world.warnings.some((m) => /main account is now Personal/.test(m)));
    assert.ok(!world.warnings.some((m) => /no longer linked/.test(m)), 'the link check does not repeat it');
    assert.ok(same(path.join(client, 'projects'), path.join(personal, 'projects')), 'Client follows the new main');
    assert.ok(same(path.join(oldMain, 'projects'), path.join(personal, 'projects')), 'the old main account is linked too');
    assert.ok(fs.existsSync(path.join(oldMain, 'projects.bak')), 'its own data is kept as .bak');
    assert.equal(world.globalState['mainDir'], path.normalize(personal));

    const before = world.warnings.length;
    await openWindow();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(world.warnings.length, before, 'no second prompt');
  } finally {
    fs.rmSync(path.join(oldMain, 'projects'), { recursive: true, force: true });
    fs.rmSync(path.join(oldMain, 'projects.bak'), { recursive: true, force: true });
  }
});

test('the first start after an update only remembers the main folder', async () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  world.globalState['linkedItems'] = { Work: ['projects'] };
  await openWindow();
  assert.equal(world.globalState['mainDir'], path.join(FAKE_HOME, '.claude'));
  assert.ok(!world.warnings.some((m) => /main account is now/.test(m)));
});

test('a main account written as ${home}/.claude never gets CLAUDE_CONFIG_DIR written', async () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  world.settings['claudeAccounts.accounts'] = [
    { label: 'Main', configDir: '${home}/.claude' },
    { label: 'Work', configDir: '${home}/.claude-work' },
  ];
  world.settings['claudeCode.environmentVariables'] = [{ name: 'CLAUDE_CONFIG_DIR', value: WORK_DIR }];
  await openWindow();
  world.quickPickAnswers.push((items) => items.find((i: Any) => /Main/.test(i.label)));
  await world.commands['claudeAccounts.switch']();
  assert.equal(world.settings['claudeCode.environmentVariables'], undefined, 'the variable is removed, not set to ~/.claude');
  assert.match(lastStatusItem.text, /Claude: Main/, 'shown as Main, not custom');
});

// ---------------------------------------------------------------- the active account is highlighted

test('the startup prompt opens with the active account highlighted, not the first item', async () => {
  world.settings['claudeCode.environmentVariables'] = [{ name: 'CLAUDE_CONFIG_DIR', value: WORK_DIR }];
  world.quickPickAnswers.push(() => undefined);
  await openWindow();
  assert.deepEqual(world.highlighted, ['$(account) Work']);
});

test('the status bar switcher opens with the active account highlighted, even below the reload item', async () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  world.settings['claudeCode.environmentVariables'] = [{ name: 'CLAUDE_CONFIG_DIR', value: WORK_DIR }];
  await openWindow();
  world.quickPickAnswers.push(() => undefined);
  await world.commands['claudeAccounts.switch']();
  assert.deepEqual(world.highlighted, ['$(check) Work']);

  // After a switch the reload item comes first, but the active account is still the highlighted one.
  world.quickPickAnswers.push((items) => items.find((i: Any) => i.label === 'Main'));
  await world.commands['claudeAccounts.switch']();
  world.quickPickAnswers.push((items) => {
    assert.match(items[0].label, /Reload window/);
    return undefined;
  });
  await world.commands['claudeAccounts.switch']();
  assert.equal(world.highlighted[2], '$(check) Main');
});

test('with an account that is not configured, the pickers fall back to the first item', async () => {
  world.settings['claudeAccounts.startupPrompt'] = 'never';
  world.settings['claudeCode.environmentVariables'] = [{ name: 'CLAUDE_CONFIG_DIR', value: '/somewhere/else' }];
  await openWindow();
  world.quickPickAnswers.push(() => undefined);
  await world.commands['claudeAccounts.switch']();
  assert.deepEqual(world.highlighted, [undefined], 'nothing forced, VS Code highlights the first item');
});

after(() => {
  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
  for (const d of tempDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

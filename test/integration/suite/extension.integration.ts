/* Runs inside a real VS Code extension host. */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

const EXT_ID = 'ali-abdullah.claude-account-switcher';
const KEY = 'environmentVariables';
const WORK_DIR = path.normalize(path.join(os.homedir(), '.claude-work'));

interface Api {
  ready: Promise<void>;
  switchAccount(label: string): Promise<'unchanged' | 'changed' | 'failed' | 'cancelled'>;
}

type Env = Array<{ name: string; value: string }>;

const claude = () => vscode.workspace.getConfiguration('claudeCode');
const own = () => vscode.workspace.getConfiguration('claudeAccounts');
// inspect() returns an object even for a setting nobody registered, so check for the extension that registers it.
const hasClaudeSetting = () => !!vscode.extensions.getExtension('anthropic.claude-code');
const workspaceRoot = () => vscode.workspace.workspaceFolders![0].uri.fsPath;
const wsValue = () => claude().inspect<Env>(KEY)?.workspaceValue;
const globalValue = () => claude().inspect<Env>(KEY)?.globalValue;

async function reset(): Promise<void> {
  if (hasClaudeSetting()) {
    try {
      await claude().update(KEY, undefined, vscode.ConfigurationTarget.Workspace);
    } catch {
      /* versions that only allow user-level values refuse even clearing it here, and there is nothing to clear */
    }
    await claude().update(KEY, undefined, vscode.ConfigurationTarget.Global);
  }
  await own().update('settingsScope', undefined, vscode.ConfigurationTarget.Global);
  await own().update('startupPrompt', 'never', vscode.ConfigurationTarget.Global);
}

describe('Claude Account Switcher in real VS Code', function () {
  let api: Api;

  before(async () => {
    const ext = vscode.extensions.getExtension(EXT_ID);
    assert.ok(ext, `extension ${EXT_ID} is not loaded`);
    api = (await ext.activate()) as Api;
    await api.ready;
    await reset();
  });

  afterEach(reset);

  it('registers every command it declares', async () => {
    const declared = (vscode.extensions.getExtension(EXT_ID)!.packageJSON.contributes.commands as Array<{ command: string }>).map(
      (c) => c.command
    );
    const registered = await vscode.commands.getCommands(true);
    for (const id of declared) {
      assert.ok(registered.includes(id), `${id} is not registered`);
    }
  });

  it('knows the walkthrough', () => {
    const walkthroughs = vscode.extensions.getExtension(EXT_ID)!.packageJSON.contributes.walkthroughs as Array<{ id: string }>;
    assert.ok(walkthroughs.some((w) => w.id === 'claudeAccounts.setup'));
  });

  it('stores the account globally by default', async function () {
    if (!hasClaudeSetting()) {
      return this.skip();
    }
    assert.equal(await api.switchAccount('Work'), 'changed');
    assert.equal(globalValue()?.find((e) => e.name === 'CLAUDE_CONFIG_DIR')?.value, WORK_DIR);
    assert.equal(wsValue(), undefined);
    assert.equal(await api.switchAccount('Main'), 'changed');
    assert.equal(globalValue()?.find((e) => e.name === 'CLAUDE_CONFIG_DIR'), undefined);
  });

  // This is the question that decides whether per-project mode works on your Claude Code version.
  it('REAL CHECK: the Claude Code extension accepts claudeCode.environmentVariables at workspace level', async function () {
    if (!hasClaudeSetting()) {
      return this.skip();
    }
    const value: Env = [{ name: 'CLAUDE_CONFIG_DIR', value: WORK_DIR }];
    await claude().update(KEY, value, vscode.ConfigurationTarget.Workspace);
    assert.deepStrictEqual(wsValue(), value, 'workspace-level value was not stored');
    const file = path.join(workspaceRoot(), '.vscode', 'settings.json');
    assert.ok(fs.existsSync(file), '.vscode/settings.json was not created');
    assert.match(fs.readFileSync(file, 'utf8'), /CLAUDE_CONFIG_DIR/);
  });

  it('per-project mode writes workspace settings and keeps user settings clean', async function () {
    if (!hasClaudeSetting()) {
      return this.skip();
    }
    await own().update('settingsScope', 'workspace', vscode.ConfigurationTarget.Global);
    assert.equal(await api.switchAccount('Work'), 'changed');
    assert.equal(wsValue()?.find((e) => e.name === 'CLAUDE_CONFIG_DIR')?.value, WORK_DIR);
    assert.equal(globalValue()?.find((e) => e.name === 'CLAUDE_CONFIG_DIR'), undefined);

    const exclude = path.join(workspaceRoot(), '.git', 'info', 'exclude');
    assert.match(fs.readFileSync(exclude, 'utf8'), /\.vscode\/settings\.json/);

    assert.equal(await api.switchAccount('Main'), 'changed');
    assert.equal(wsValue()?.find((e) => e.name === 'CLAUDE_CONFIG_DIR'), undefined);
  });

  it('commands run without throwing', async () => {
    await vscode.commands.executeCommand('claudeAccounts.checkSymlinks');
  });
});

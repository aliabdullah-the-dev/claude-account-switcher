/**
 * Runs the integration suite inside a real VS Code (downloaded on first run) with a throwaway
 * user-data folder and extensions folder, so your own settings and extensions are never touched.
 * Usage: npm run test:integration
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
  const extensionDevelopmentPath = path.resolve(__dirname, '../../..');
  const extensionTestsPath = path.resolve(__dirname, 'suite', 'index');

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-it-'));
  const userDataDir = path.join(sandbox, 'user-data');
  const extensionsDir = path.join(sandbox, 'extensions');
  const workspace = path.join(sandbox, 'project');
  fs.mkdirSync(path.join(workspace, '.git', 'info'), { recursive: true });

  const vscodeExecutablePath = await downloadAndUnzipVSCode();
  const [cli, ...cliArgs] = resolveCliArgsFromVSCodeExecutablePath(vscodeExecutablePath);

  // The Claude Code extension registers claudeCode.environmentVariables. Without it the
  // setting does not exist and the settings tests are skipped, so try to install it.
  // On Windows the CLI is a .cmd file, which needs a shell. The shell does not quote anything, so quote
  // every part ourselves, otherwise a space in the path (for example "Claude Accounts") breaks the call.
  const win = process.platform === 'win32';
  const quote = (s: string): string => (win && /[\s&()^]/.test(s) ? `"${s}"` : s);
  const installArgs = [...cliArgs, '--extensions-dir', extensionsDir, '--user-data-dir', userDataDir, '--install-extension', 'anthropic.claude-code'];
  const install = spawnSync(quote(cli), installArgs.map(quote), { encoding: 'utf-8', stdio: 'inherit', shell: win });
  if (install.status !== 0) {
    console.warn('Could not install anthropic.claude-code. Settings tests that need it will be skipped.');
  }

  try {
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath,
      extensionTestsPath,
      launchArgs: [workspace, '--user-data-dir', userDataDir, '--extensions-dir', extensionsDir, '--disable-workspace-trust'],
    });
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Integration tests failed:', err);
  process.exit(1);
});

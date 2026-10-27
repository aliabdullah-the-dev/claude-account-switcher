import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { excludeFromGit } from '../src/gitExclude';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-'));
}

test('adds the pattern once and keeps existing content', () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, '.git', 'info'), { recursive: true });
    const file = path.join(root, '.git', 'info', 'exclude');
    fs.writeFileSync(file, '# mine\nnode_modules');
    assert.equal(excludeFromGit(root, '.vscode/settings.json'), 'added');
    assert.equal(excludeFromGit(root, '.vscode/settings.json'), 'already');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.startsWith('# mine\nnode_modules\n'));
    assert.equal(text.split('.vscode/settings.json').length - 1, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('creates info/exclude when it is missing', () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, '.git'));
    assert.equal(excludeFromGit(root, 'x'), 'added');
    assert.ok(fs.existsSync(path.join(root, '.git', 'info', 'exclude')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('skips folders without a .git directory and worktree .git files', () => {
  const root = tmp();
  try {
    assert.equal(excludeFromGit(root, 'x'), 'no-git');
    fs.writeFileSync(path.join(root, '.git'), 'gitdir: ../elsewhere');
    assert.equal(excludeFromGit(root, 'x'), 'no-git');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

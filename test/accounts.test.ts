import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyAccount, currentDir, expand, findActive, readEmail, sanitizeAccounts } from '../src/accounts';

test('applyAccount keeps other variables and swaps ours', () => {
  const env = [
    { name: 'FOO', value: '1' },
    { name: 'CLAUDE_CONFIG_DIR', value: '/a' },
  ];
  assert.deepEqual(applyAccount(env, '/b'), [
    { name: 'FOO', value: '1' },
    { name: 'CLAUDE_CONFIG_DIR', value: '/b' },
  ]);
  assert.deepEqual(applyAccount(env, ''), [{ name: 'FOO', value: '1' }]);
  assert.deepEqual(applyAccount(undefined, '/x'), [{ name: 'CLAUDE_CONFIG_DIR', value: '/x' }]);
  assert.deepEqual(applyAccount(undefined, ''), []);
});

test('applyAccount does not mutate its input', () => {
  const env = [{ name: 'CLAUDE_CONFIG_DIR', value: '/a' }];
  applyAccount(env, '/b');
  assert.deepEqual(env, [{ name: 'CLAUDE_CONFIG_DIR', value: '/a' }]);
});

test('expand handles ${home}, ~ and empty', () => {
  assert.equal(expand('${home}/.claude-work', '/h'), path.normalize('/h/.claude-work'));
  assert.equal(expand('~/x', '/h'), path.normalize('/h/x'));
  assert.equal(expand('%USERPROFILE%/x', '/h'), path.normalize('/h/x'));
  assert.equal(expand('', '/h'), '');
  assert.equal(expand(undefined, '/h'), '');
});

test('currentDir tolerates junk', () => {
  assert.equal(currentDir(undefined), '');
  assert.equal(currentDir([{ name: 'X', value: '1' }]), '');
  assert.equal(currentDir([{ name: 'CLAUDE_CONFIG_DIR', value: '/z' }]), '/z');
});

test('findActive matches default, configured and unknown folders', () => {
  const accts = [
    { label: 'Main', configDir: '' },
    { label: 'Work', configDir: '${home}/.claude-work' },
  ];
  assert.equal(findActive(accts, [], '/h')?.label, 'Main');
  assert.equal(findActive(accts, [{ name: 'CLAUDE_CONFIG_DIR', value: path.normalize('/h/.claude-work') }], '/h')?.label, 'Work');
  assert.equal(findActive(accts, [{ name: 'CLAUDE_CONFIG_DIR', value: '/elsewhere' }], '/h'), undefined);
});

test('sanitizeAccounts drops invalid and duplicate entries', () => {
  const out = sanitizeAccounts([
    { label: 'Main', configDir: '' },
    { label: ' main ', configDir: '/dup' },
    { label: '', configDir: '/x' },
    { label: 'NoDir' },
    null,
    'str',
    { label: 'Work', configDir: ' ~/w ' },
  ]);
  assert.deepEqual(out, [
    { label: 'Main', configDir: '' },
    { label: 'Work', configDir: '~/w' },
  ]);
  assert.deepEqual(sanitizeAccounts('nope'), []);
});

test('readEmail reads oauthAccount and fails quietly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-'));
  try {
    fs.writeFileSync(path.join(tmp, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'a@b.c' } }));
    assert.equal(readEmail(tmp, tmp), 'a@b.c');
    assert.equal(readEmail('', tmp), 'a@b.c');
    assert.equal(readEmail(path.join(tmp, 'missing'), tmp), '');
    fs.writeFileSync(path.join(tmp, '.claude.json'), '{ not json');
    assert.equal(readEmail(tmp, tmp), '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

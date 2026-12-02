import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { slugify, validateConfigDir, validateLabel, applyAccount, currentDir, expand, findActive, readEmail, sanitizeAccounts, accountFolder, defaultDir, envDirFor, isMain, mainAccount, mainDir } from '../src/accounts';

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

test('validateLabel', () => {
  const ex = [{ label: 'Main', configDir: '' }];
  assert.ok(validateLabel('', ex));
  assert.ok(validateLabel('  ', ex));
  assert.ok(validateLabel('main', ex), 'case-insensitive duplicate');
  assert.ok(validateLabel('x'.repeat(41), ex));
  assert.equal(validateLabel('Client', ex), undefined);
});

test('validateConfigDir', () => {
  const home = path.join(os.tmpdir(), 'cas-home');
  const ex = [{ label: 'Work', configDir: '${home}/.claude-work' }];
  assert.ok(validateConfigDir('', ex, home));
  assert.ok(validateConfigDir('relative/dir', ex, home));
  assert.ok(validateConfigDir('${home}/.claude', ex, home), 'main folder');
  assert.ok(validateConfigDir(path.join(home, '.claude-work'), ex, home), 'already used');
  assert.equal(validateConfigDir('${home}/.claude-client', ex, home), undefined);
});

test('slugify', () => {
  assert.equal(slugify('Client A'), 'client-a');
  assert.equal(slugify('  !!  '), 'account');
});

test('the default folder written out as ${home}/.claude is the same account as an empty configDir', () => {
  const home = path.join(os.tmpdir(), 'cas-h');
  const accts = [
    { label: 'Main', configDir: '${home}/.claude' },
    { label: 'Work', configDir: '${home}/.claude-work' },
  ];
  assert.equal(findActive(accts, [], home)?.label, 'Main', 'no variable means the default folder');
  assert.equal(findActive(accts, [{ name: 'CLAUDE_CONFIG_DIR', value: path.join(home, '.claude') }], home)?.label, 'Main');
  assert.equal(envDirFor(accts[0], home), '', 'never written as a variable');
  assert.equal(envDirFor(accts[1], home), path.join(home, '.claude-work'));
  assert.equal(accountFolder({ label: 'X', configDir: '' }, home), defaultDir(home));
  const both = [{ label: 'Spelled', configDir: '${home}/.claude' }, { label: 'Empty', configDir: '' }];
  assert.equal(findActive(both, [], home)?.label, 'Empty', 'an empty configDir wins a tie');
});

test('mainAccount: the flagged account, else the default folder, else the first', () => {
  const home = path.join(os.tmpdir(), 'cas-h');
  const flagged = [
    { label: 'Main', configDir: '' },
    { label: 'Personal', configDir: '${home}/.claude-personal', main: true },
  ];
  assert.equal(mainAccount(flagged, home)?.label, 'Personal');
  assert.equal(mainDir(flagged, home), path.join(home, '.claude-personal'));
  assert.ok(isMain(flagged[1], flagged, home));
  assert.ok(!isMain(flagged[0], flagged, home));

  assert.equal(mainAccount([{ label: 'A', configDir: '${home}/.a' }, { label: 'Main', configDir: '' }], home)?.label, 'Main');
  assert.equal(mainAccount([{ label: 'A', configDir: '${home}/.a' }, { label: 'B', configDir: '${home}/.b' }], home)?.label, 'A');
  assert.equal(mainDir([], home), defaultDir(home));
});

test('sanitizeAccounts keeps only the first account marked main', () => {
  const out = sanitizeAccounts([
    { label: 'A', configDir: '/a', main: true },
    { label: 'B', configDir: '/b', main: true },
    { label: 'C', configDir: '/c', main: 'yes' },
  ]);
  assert.deepEqual(out, [
    { label: 'A', configDir: '/a', main: true },
    { label: 'B', configDir: '/b' },
    { label: 'C', configDir: '/c' },
  ]);
});

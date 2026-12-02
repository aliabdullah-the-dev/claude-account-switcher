import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { checkLinks, linkShared, unlinkShared } from '../src/linker';
import { mainDir as mainDirOf } from '../src/accounts';

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-'));
  const main = path.join(tmp, '.claude');
  const work = path.join(tmp, '.claude-work');
  fs.mkdirSync(path.join(main, 'projects', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(main, 'CLAUDE.md'), 'hello');
  return { tmp, main, work, done: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

test('links folders and files, backs up existing data, never touches credentials', () => {
  const { main, work, done } = setup();
  try {
    fs.mkdirSync(path.join(work, 'projects'), { recursive: true });
    fs.writeFileSync(path.join(work, 'projects', 'old.txt'), 'old');
    fs.writeFileSync(path.join(work, '.credentials.json'), 'secret');

    const res = linkShared(main, work, ['projects', 'commands', 'CLAUDE.md', 'settings.json', '.credentials.json', '.claude.json']);
    assert.ok(res.every((r) => r.status === 'linked' || r.status === 'skipped'), JSON.stringify(res));
    assert.ok(fs.existsSync(path.join(work, 'projects', 'p1')));
    assert.equal(fs.readFileSync(path.join(work, 'CLAUDE.md'), 'utf8'), 'hello');
    assert.ok(fs.existsSync(path.join(work, 'projects.bak', 'old.txt')));
    assert.equal(fs.readFileSync(path.join(work, '.credentials.json'), 'utf8'), 'secret');
    assert.ok(!fs.lstatSync(path.join(work, '.credentials.json')).isSymbolicLink());
    assert.equal(fs.readFileSync(path.join(main, 'settings.json'), 'utf8'), '{}');

    fs.writeFileSync(path.join(work, 'projects', 'new.txt'), 'x');
    assert.ok(fs.existsSync(path.join(main, 'projects', 'new.txt')), 'writes through the link land in main');
  } finally {
    done();
  }
});

test('is idempotent', () => {
  const { main, work, done } = setup();
  try {
    linkShared(main, work, ['projects', 'CLAUDE.md']);
    const again = linkShared(main, work, ['projects', 'CLAUDE.md']);
    assert.ok(again.every((r) => r.status === 'ok'), JSON.stringify(again));
  } finally {
    done();
  }
});

test('picks a free backup name when a backup already exists', () => {
  const { main, work, done } = setup();
  try {
    fs.mkdirSync(path.join(work, 'projects.bak'), { recursive: true });
    fs.mkdirSync(path.join(work, 'projects'), { recursive: true });
    fs.writeFileSync(path.join(work, 'projects', 'a.txt'), 'a');
    linkShared(main, work, ['projects']);
    assert.ok(fs.existsSync(path.join(work, 'projects.bak1', 'a.txt')));
  } finally {
    done();
  }
});

test('main to main is a no-op and unsafe item names are rejected', () => {
  const { main, work, done } = setup();
  try {
    assert.equal(linkShared(main, main, ['projects'])[0].status, 'skipped');
    const res = linkShared(main, work, ['../evil', 'a/b', '..', '']);
    assert.ok(res.every((r) => r.status === 'error'));
    assert.ok(!fs.existsSync(path.join(path.dirname(main), 'evil')));
  } finally {
    done();
  }
});

test('a blocked rename reports that the item is in use and changes nothing', () => {
  const { main, work, done } = setup();
  const realFs = require('fs'); // eslint-disable-line @typescript-eslint/no-var-requires
  const realRename = realFs.renameSync;
  try {
    fs.mkdirSync(path.join(work, 'projects'), { recursive: true });
    fs.writeFileSync(path.join(work, 'projects', 'live.txt'), 'in use');
    realFs.renameSync = () => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    };
    const res = linkShared(main, work, ['projects']);
    assert.equal(res[0].status, 'error');
    assert.match(res[0].detail, /something is using it/);
    assert.doesNotMatch(res[0].detail, /Developer Mode/);
    assert.ok(fs.existsSync(path.join(work, 'projects', 'live.txt')));
  } finally {
    realFs.renameSync = realRename;
    done();
  }
});

test('a failed link puts the original file back', () => {
  const { main, work, done } = setup();
  const realFs = require('fs'); // eslint-disable-line @typescript-eslint/no-var-requires
  const realSymlink = realFs.symlinkSync;
  try {
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, 'CLAUDE.md'), 'mine');
    realFs.symlinkSync = () => {
      throw Object.assign(new Error('nope'), { code: 'EPERM' });
    };
    const res = linkShared(main, work, ['CLAUDE.md']);
    assert.equal(res[0].status, 'error');
    assert.match(res[0].detail, /Developer Mode/);
    assert.equal(fs.readFileSync(path.join(work, 'CLAUDE.md'), 'utf8'), 'mine', 'original restored');
    assert.ok(!fs.existsSync(path.join(work, 'CLAUDE.md.bak')));
  } finally {
    realFs.symlinkSync = realSymlink;
    done();
  }
});

test('optional files are skipped until they exist, new folders are created and linked', () => {
  const main = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-lk-'));
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-lk-'));
  try {
    const r = linkShared(main, target, ['history.jsonl', 'keybindings.json', 'rules', 'agent-memory']);
    const by = Object.fromEntries(r.map((x) => [x.item, x.status]));
    assert.equal(by['history.jsonl'], 'skipped');
    assert.equal(by['keybindings.json'], 'skipped');
    assert.ok(!fs.existsSync(path.join(main, 'keybindings.json')), 'no invalid empty keybindings file is created');
    assert.equal(by['rules'], 'linked');
    assert.equal(by['agent-memory'], 'linked');
    fs.writeFileSync(path.join(main, 'history.jsonl'), '{"a":1}\n');
    const again = linkShared(main, target, ['history.jsonl']);
    assert.ok(['linked', 'error'].includes(again[0].status));
  } finally {
    fs.rmSync(main, { recursive: true, force: true });
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('checkLinks reports ok, replaced and missing', () => {
  const main = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-ck-'));
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-ck-'));
  try {
    fs.writeFileSync(path.join(main, 'history.jsonl'), 'a\n');
    linkShared(main, target, ['history.jsonl', 'rules']);
    const state = (item: string) => checkLinks(main, target, [item])[0].state;
    assert.equal(state('history.jsonl'), 'ok');
    assert.equal(state('rules'), 'ok');
    // Simulate claude purge replacing the link with a normal file.
    fs.rmSync(path.join(target, 'history.jsonl'));
    fs.writeFileSync(path.join(target, 'history.jsonl'), 'b\n');
    assert.equal(state('history.jsonl'), 'replaced');
    fs.rmSync(path.join(target, 'rules'), { recursive: true, force: true });
    assert.equal(state('rules'), 'missing');
    assert.deepEqual(checkLinks(main, target, ['.credentials.json', '../x']), []);
  } finally {
    fs.rmSync(main, { recursive: true, force: true });
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('unlinkShared removes only links and restores a .bak copy', () => {
  const main = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-ul-'));
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-ul-'));
  try {
    fs.writeFileSync(path.join(main, 'history.jsonl'), 'shared\n');
    fs.writeFileSync(path.join(target, 'history.jsonl'), 'mine\n');
    linkShared(main, target, ['history.jsonl', 'rules']);
    fs.writeFileSync(path.join(target, 'real.txt'), 'x');
    const r = unlinkShared(target, ['history.jsonl', 'rules', 'real.txt', 'nothing']);
    const by = Object.fromEntries(r.map((x) => [x.item, x.status]));
    assert.equal(by['history.jsonl'], 'unlinked');
    assert.equal(by['rules'], 'unlinked');
    assert.equal(by['real.txt'], 'skipped');
    assert.equal(by['nothing'], 'skipped');
    assert.equal(fs.readFileSync(path.join(target, 'history.jsonl'), 'utf8'), 'mine\n', 'earlier copy restored');
    assert.equal(fs.readFileSync(path.join(main, 'history.jsonl'), 'utf8'), 'shared\n', 'shared data untouched');
    assert.ok(fs.existsSync(path.join(main, 'rules')));
    assert.ok(fs.existsSync(path.join(target, 'real.txt')));
  } finally {
    fs.rmSync(main, { recursive: true, force: true });
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('after the main account changes, items that already share the same data are left alone', () => {
  const { tmp, main, done } = setup();
  try {
    // The new main folder links to the old main folder, as happens when a linked account becomes main.
    const newMain = path.join(tmp, '.claude-personal');
    fs.mkdirSync(newMain);
    fs.symlinkSync(path.join(main, 'projects'), path.join(newMain, 'projects'), 'junction');

    const res = linkShared(newMain, main, ['projects']);
    assert.deepEqual(res.map((r) => [r.item, r.status]), [['projects', 'ok']], 'no loop, no backup');
    assert.ok(!fs.lstatSync(path.join(main, 'projects')).isSymbolicLink(), 'the real folder stays real');
    assert.ok(!fs.existsSync(path.join(main, 'projects.bak')));
    assert.deepEqual(checkLinks(newMain, main, ['projects']).map((h) => h.state), ['ok']);
  } finally {
    done();
  }
});

test('a link that points somewhere else is replaced without a backup', () => {
  const { tmp, main, work, done } = setup();
  try {
    const oldMain = path.join(tmp, '.claude-old');
    fs.mkdirSync(path.join(oldMain, 'projects'), { recursive: true });
    fs.writeFileSync(path.join(oldMain, 'projects', 'keep.txt'), 'old data');
    fs.mkdirSync(work, { recursive: true });
    fs.symlinkSync(path.join(oldMain, 'projects'), path.join(work, 'projects'), 'junction');

    const res = linkShared(main, work, ['projects']);
    assert.equal(res[0].status, 'linked', JSON.stringify(res));
    assert.ok(fs.existsSync(path.join(work, 'projects', 'p1')), 'now points at the new main');
    assert.ok(!fs.existsSync(path.join(work, 'projects.bak')), 'a link is not backed up');
    assert.equal(fs.readFileSync(path.join(oldMain, 'projects', 'keep.txt'), 'utf8'), 'old data', 'the old data is untouched');
    assert.equal(mainDirOf([{ label: 'Main', configDir: main }]), main);
  } finally {
    done();
  }
});

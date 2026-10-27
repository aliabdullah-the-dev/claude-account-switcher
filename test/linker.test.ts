import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { linkShared } from '../src/linker';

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

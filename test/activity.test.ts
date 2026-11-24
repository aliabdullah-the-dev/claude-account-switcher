import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describeSession, findBusySessions } from '../src/activity';

function setup(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-act-'));
  fs.mkdirSync(path.join(dir, 'sessions'));
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, 'sessions', name), body);
  }
  return dir;
}

test('only busy or waiting sessions with a running process are reported', () => {
  const dir = setup({
    '100.json': JSON.stringify({ pid: 100, status: 'busy', cwd: 'C:\\Projects\\LMS' }),
    '101.json': JSON.stringify({ pid: 101, status: 'waiting', cwd: '/home/a/site' }),
    '102.json': JSON.stringify({ pid: 102, status: 'idle', cwd: 'x' }),
    '103.json': JSON.stringify({ pid: 103, status: 'busy', cwd: 'dead process' }),
    '104.json': '{ not json',
    'notes.txt': 'ignored',
    '105.json': JSON.stringify({ pid: 105, cwd: 'no status field' }),
  });
  try {
    const found = findBusySessions([{ account: 'Work', dir }], (pid) => pid !== 103);
    assert.deepEqual(found.map((f) => [f.pid, f.status]), [[100, 'busy'], [101, 'waiting']]);
    assert.equal(describeSession(found[0]), 'Work: LMS (working)');
    assert.equal(describeSession(found[1]), 'Work: site (waiting for you)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing sessions folder is fine and the pid comes from the file name when absent', () => {
  const dir = setup({ '200.json': JSON.stringify({ status: 'busy' }) });
  try {
    assert.deepEqual(findBusySessions([{ account: 'A', dir: path.join(dir, 'nope') }], () => true), []);
    const f = findBusySessions([{ account: 'A', dir }], () => true);
    assert.equal(f[0].pid, 200);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

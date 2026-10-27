import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Memento, ProjectStore } from '../src/projectStore';

function memento(): Memento & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  return {
    data,
    get: <T>(k: string) => data[k] as T | undefined,
    update: async (k, v) => {
      data[k] = v;
    },
  };
}

test('set, get, overwrite and clear per project', async () => {
  const s = new ProjectStore(memento());
  assert.equal(s.get('a'), undefined);
  await s.set('a', { mode: 'account', account: 'Work' });
  await s.set('b', { mode: 'skip' });
  assert.deepEqual(s.get('a'), { mode: 'account', account: 'Work' });
  assert.deepEqual(s.get('b'), { mode: 'skip' });
  await s.set('a', { mode: 'account', account: 'Main' });
  assert.deepEqual(s.get('a'), { mode: 'account', account: 'Main' });
  await s.clear('a');
  assert.equal(s.get('a'), undefined);
  assert.deepEqual(s.get('b'), { mode: 'skip' });
});

test('ignores corrupt stored values', () => {
  const m = memento();
  m.data['projectChoices'] = { a: { mode: 'weird' }, b: { mode: 'account' }, c: 5 };
  const s = new ProjectStore(m);
  assert.equal(s.get('a'), undefined);
  assert.equal(s.get('b'), undefined);
  assert.equal(s.get('c'), undefined);
});

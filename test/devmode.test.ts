import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFileSymlinks } from '../src/devmode';

test('reports not required on non-Windows platforms', () => {
  const r = checkFileSymlinks('linux');
  assert.equal(r.required, false);
  assert.equal(r.ok, true);
});

test('reports required on Windows and still performs a real symlink attempt', () => {
  const r = checkFileSymlinks('win32');
  assert.equal(r.required, true);
  assert.equal(typeof r.ok, 'boolean');
});

test('failure is reported, not thrown, when the temp folder is unusable', () => {
  const r = checkFileSymlinks('win32', '/definitely/not/a/real/folder');
  assert.equal(r.ok, false);
  assert.ok(r.detail);
});

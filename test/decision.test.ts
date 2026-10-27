import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideStartup, StartupInput } from '../src/decision';

const base: StartupInput = {
  hasProject: true,
  accountLabels: ['Main', 'Work'],
  activeLabel: 'Main',
  mode: 'ask',
  choice: undefined,
  answeredRecently: false,
  appliedRecently: false,
  onboardingJustShown: false,
};
const d = (o: Partial<StartupInput>) => decideStartup({ ...base, ...o });

test('asks when nothing is saved', () => assert.equal(d({}).action, 'ask'));
test('does nothing without a project', () => assert.equal(d({ hasProject: false }).action, 'none'));
test('does nothing with fewer than two accounts', () => assert.equal(d({ accountLabels: ['Main'] }).action, 'none'));
test('respects startupPrompt=never when nothing is saved', () => assert.equal(d({ mode: 'never' }).action, 'none'));
test('skip choice never asks, even with prompt on', () => assert.equal(d({ choice: { mode: 'skip' } }).action, 'none'));

test('saved account is applied when different, silent when already active', () => {
  assert.deepEqual(d({ choice: { mode: 'account', account: 'Work' } }), { action: 'apply', account: 'Work' });
  assert.equal(d({ choice: { mode: 'account', account: 'Main' } }).action, 'none');
});

test('saved account still applies when startupPrompt=never', () => {
  assert.equal(d({ mode: 'never', choice: { mode: 'account', account: 'Work' } }).action, 'apply');
});

test('loop guard stops repeated apply', () => {
  assert.deepEqual(d({ choice: { mode: 'account', account: 'Work' }, appliedRecently: true }), {
    action: 'loop-guard',
    account: 'Work',
  });
});

test('saved account that no longer exists falls back to asking', () => {
  assert.equal(d({ choice: { mode: 'account', account: 'Gone' } }).action, 'ask');
  assert.equal(d({ mode: 'never', choice: { mode: 'account', account: 'Gone' } }).action, 'none');
});

test('does not re-ask right after answering or on the first-run welcome', () => {
  assert.equal(d({ answeredRecently: true }).action, 'none');
  assert.equal(d({ onboardingJustShown: true }).action, 'none');
});

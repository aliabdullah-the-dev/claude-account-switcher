import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  appendTitle,
  applyTidy,
  archiveSession,
  claimFork,
  findRecentForks,
  isForkHandled,
  latestOwner,
  latestTitle,
  listArchives,
  planIsComplete,
  planTidy,
  readForkLink,
  restoreArchive,
  stripForkSuffix,
} from '../src/forks';
import { ForkTidier } from '../src/forkWatcher';

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';
const PARENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FORK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const STUCK = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OLD = '2026-01-01T10:00:00.000Z';

const now = (): string => new Date(Date.now() + 1000).toISOString();
const owner = (account: string, id: string) => ({ type: 'session-owner', accountUuid: account, organizationUuid: ORG, via: 'login', sessionId: id });
const title = (t: string, id: string) => ({ type: 'custom-title', customTitle: t, sessionId: id });
const user = (ts: string, id: string, extra: Record<string, unknown> = {}) => ({ type: 'user', timestamp: ts, sessionId: id, message: { role: 'user', content: 'hi' }, ...extra });
const reply = (ts: string, id: string) => ({ type: 'assistant', timestamp: ts, sessionId: id, requestId: 'req_123', message: { model: 'claude-opus-5-5', stop_reason: 'end_turn' } });
const refusal = (ts: string, id: string) => ({
  type: 'assistant',
  timestamp: ts,
  sessionId: id,
  isApiErrorMessage: true,
  message: { model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'Nothing was sent' }] },
});
const forkLink = (parent: string) => ({ forkedFrom: { sessionId: parent, messageUuid: 'm-1' } });

interface World {
  root: string;
  config: string;
  project: string;
  archive: string;
}

function world(): World {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-forks-'));
  const config = path.join(root, '.claude');
  const project = path.join(config, 'projects', 'c--work');
  fs.mkdirSync(project, { recursive: true });
  return { root, config, project, archive: path.join(config, 'archived-chats') };
}

function write(w: World, id: string, entries: object[]): string {
  const file = path.join(w.project, `${id}.jsonl`);
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return file;
}

/** The usual case: a chat on account A, then a fork on account B that has replied, plus a stuck first fork. */
function switchedWorld(): { w: World; parent: string; fork: string; stuck: string } {
  const w = world();
  const parent = write(w, PARENT, [
    title('Project', PARENT),
    owner(ACCOUNT_A, PARENT),
    user(OLD, PARENT),
    reply(OLD, PARENT),
    refusal(now(), PARENT),
  ]);
  const stuck = write(w, STUCK, [
    user(OLD, STUCK, forkLink(PARENT)),
    reply(OLD, STUCK),
    title('Project (fork)', STUCK),
    owner(ACCOUNT_A, STUCK),
    refusal(now(), STUCK),
  ]);
  const fork = write(w, FORK, [
    user(OLD, FORK, forkLink(PARENT)),
    reply(OLD, FORK),
    title('Project (fork)', FORK),
    owner(ACCOUNT_B, FORK),
    user(now(), FORK),
    reply(now(), FORK),
  ]);
  fs.mkdirSync(path.join(w.project, PARENT, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(w.project, PARENT, 'subagents', 'a.jsonl'), '{}\n');
  fs.mkdirSync(path.join(w.config, 'file-history', PARENT), { recursive: true });
  fs.writeFileSync(path.join(w.config, 'file-history', PARENT, 'x'), 'snapshot');
  fs.mkdirSync(path.join(w.config, 'session-env', PARENT), { recursive: true });
  return { w, parent, fork, stuck };
}

const none = new Set<string>();

test('readForkLink finds the parent of a fork and nothing in a normal chat', () => {
  const { parent, fork } = switchedWorld();
  assert.deepEqual(readForkLink(fork), { parentId: PARENT, messageUuid: 'm-1' });
  assert.equal(readForkLink(parent), undefined);
});

test('latestTitle and latestOwner take the last entry', () => {
  const { fork } = switchedWorld();
  appendTitle(fork, FORK, 'Renamed');
  assert.equal(latestTitle(fork), 'Renamed');
  assert.equal(latestOwner(fork)?.accountUuid, ACCOUNT_B);
});

test('stripForkSuffix removes every trailing (fork)', () => {
  assert.equal(stripForkSuffix('Website redesign (fork)'), 'Website redesign');
  assert.equal(stripForkSuffix('Website redesign (fork) (Fork)'), 'Website redesign');
  assert.equal(stripForkSuffix('Fork lift notes'), 'Fork lift notes');
});

test('a fork made after an account switch is renamed and replaces its original and stuck forks', () => {
  const { fork } = switchedWorld();
  const plan = planTidy(fork, { openSessionIds: none, archiveOriginal: true });
  assert.ok(plan);
  assert.equal(plan.newTitle, 'Project');
  assert.deepEqual(plan.archive.map((a) => a.sessionId).sort(), [PARENT, STUCK].sort());
  assert.ok(planIsComplete(plan));
});

test('rename mode keeps the original', () => {
  const { fork } = switchedWorld();
  const plan = planTidy(fork, { openSessionIds: none, archiveOriginal: false });
  assert.equal(plan?.newTitle, 'Project');
  assert.deepEqual(plan?.archive, []);
});

test('a deliberate fork on the same account is left alone', () => {
  const w = world();
  write(w, PARENT, [title('Project', PARENT), owner(ACCOUNT_A, PARENT), user(OLD, PARENT), reply(OLD, PARENT)]);
  const fork = write(w, FORK, [user(OLD, FORK, forkLink(PARENT)), owner(ACCOUNT_A, FORK), user(now(), FORK), reply(now(), FORK)]);
  assert.equal(planTidy(fork, { openSessionIds: none, archiveOriginal: true }), undefined);
});

test('a fork that has not had a real reply yet waits', () => {
  const w = world();
  write(w, PARENT, [owner(ACCOUNT_A, PARENT), user(OLD, PARENT), reply(OLD, PARENT)]);
  const fork = write(w, FORK, [user(OLD, FORK, forkLink(PARENT)), reply(OLD, FORK), owner(ACCOUNT_B, FORK), refusal(now(), FORK)]);
  assert.equal(planTidy(fork, { openSessionIds: none, archiveOriginal: true }), undefined, 'copied history and refusals do not count');
});

test('an original that is still open is not archived yet', () => {
  const { fork } = switchedWorld();
  const plan = planTidy(fork, { openSessionIds: new Set([PARENT]), archiveOriginal: true });
  assert.ok(plan);
  assert.ok(!plan.archive.some((a) => a.sessionId === PARENT));
  assert.equal(planIsComplete(plan), false);
});

test('an original used again after the fork is kept', () => {
  const { fork, parent } = switchedWorld();
  fs.appendFileSync(parent, JSON.stringify(reply(new Date(Date.now() + 5000).toISOString(), PARENT)) + '\n');
  const plan = planTidy(fork, { openSessionIds: none, archiveOriginal: true });
  assert.ok(plan);
  assert.ok(!plan.archive.some((a) => a.sessionId === PARENT));
  assert.ok(plan.notes.some((n) => n.includes('used again')));
});

test('applyTidy renames the fork and archives every file of the original; restore puts them back', () => {
  const { w, fork, parent } = switchedWorld();
  const plan = planTidy(fork, { openSessionIds: none, archiveOriginal: true });
  assert.ok(plan);
  const result = applyTidy(plan, { configDirs: [w.config], archiveRoot: w.archive });
  assert.deepEqual(result.errors, []);
  assert.equal(latestTitle(fork), 'Project');
  assert.equal(fs.existsSync(parent), false);
  assert.equal(fs.existsSync(path.join(w.project, PARENT)), false, 'side folder moved');
  assert.equal(fs.existsSync(path.join(w.config, 'file-history', PARENT)), false, 'file history moved');
  assert.equal(fs.existsSync(path.join(w.project, `${STUCK}.jsonl`)), false, 'stuck fork moved');

  const archives = listArchives(w.archive);
  assert.equal(archives.length, 2);
  const original = archives.find((a) => a.sessionId === PARENT);
  assert.ok(original);
  assert.equal(original.title, 'Project');
  assert.equal(original.keptFork, FORK);

  restoreArchive(original);
  assert.equal(fs.existsSync(parent), true);
  assert.equal(fs.readFileSync(path.join(w.config, 'file-history', PARENT, 'x'), 'utf8'), 'snapshot');
  assert.equal(listArchives(w.archive).some((a) => a.sessionId === PARENT), false);
});

test('restore refuses, changing nothing, when the chat exists again', () => {
  const { w, parent } = switchedWorld();
  const rec = archiveSession({ sessionId: PARENT, projectDir: w.project, configDirs: [w.config], archiveRoot: w.archive, reason: 'test' });
  fs.writeFileSync(parent, 'new\n');
  assert.throws(() => restoreArchive(rec), /exists again/);
  assert.ok(fs.existsSync(rec.items[0].to), 'archive untouched');
});

test('only one window can claim a fork', () => {
  const w = world();
  assert.equal(claimFork(w.archive, FORK), true);
  assert.equal(claimFork(w.archive, FORK), false);
  assert.equal(isForkHandled(w.archive, FORK), true);
});

test('findRecentForks lists unhandled forks only', () => {
  const { w, fork } = switchedWorld();
  const projects = [path.join(w.config, 'projects')];
  assert.deepEqual(findRecentForks(projects, w.archive, 60_000, Date.now()).sort(), [fork, path.join(w.project, `${STUCK}.jsonl`)].sort());
  claimFork(w.archive, FORK);
  assert.ok(!findRecentForks(projects, w.archive, 60_000, Date.now()).includes(fork));
});

test('appendTitle starts a new line when the file does not end with one', () => {
  const w = world();
  const file = path.join(w.project, `${FORK}.jsonl`);
  fs.writeFileSync(file, JSON.stringify(user(OLD, FORK)));
  appendTitle(file, FORK, 'X');
  assert.equal(latestTitle(file), 'X');
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 2);
});

test('ForkTidier tidies once across two windows and keeps the new title', () => {
  const { w, fork, parent } = switchedWorld();
  const tidied: string[] = [];
  const make = () =>
    new ForkTidier({
      projectsDirs: () => [path.join(w.config, 'projects')],
      configDirs: () => [w.config],
      archiveRoot: () => w.archive,
      openSessionIds: () => new Set<string>(),
      mode: () => 'renameAndArchive',
      log: () => undefined,
      onTidied: (r) => tidied.push(r.plan.forkId),
    });
  const first = make();
  const second = make();
  try {
    first.scan();
    second.scan();
    assert.deepEqual(tidied, [FORK], 'tidied exactly once');
    assert.equal(fs.existsSync(parent), false);
    assert.equal(latestTitle(fork), 'Project');

    // The open fork writes its old title again from memory: it is put back.
    appendTitle(fork, FORK, 'Project (fork)');
    first.check(fork);
    assert.equal(latestTitle(fork), 'Project');
  } finally {
    first.stop();
    second.stop();
  }
});

test('ForkTidier does nothing when off', () => {
  const { w, fork, parent } = switchedWorld();
  const tidier = new ForkTidier({
    projectsDirs: () => [path.join(w.config, 'projects')],
    configDirs: () => [w.config],
    archiveRoot: () => w.archive,
    openSessionIds: () => new Set<string>(),
    mode: () => 'off',
    log: () => undefined,
    onTidied: () => assert.fail('must not tidy'),
  });
  tidier.start();
  tidier.check(fork);
  assert.equal(tidier.running, false);
  assert.equal(fs.existsSync(parent), true);
});

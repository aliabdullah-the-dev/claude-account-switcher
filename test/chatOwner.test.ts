import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { OpenSession } from '../src/activity';
import { KnownAccount, cachedOwner, describeChats, ownerLabel } from '../src/chatOwner';

const MAIN = '11111111-1111-4111-8111-111111111111';
const WORK = '22222222-2222-4222-8222-222222222222';
const STRANGER = '99999999-9999-4999-8999-999999999999';

function setup(): { projects: string; known: KnownAccount[]; transcript: (id: string, owner?: string) => string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-chat-'));
  const projects = path.join(root, 'projects');
  const project = path.join(projects, 'c--work');
  fs.mkdirSync(project, { recursive: true });
  const known: KnownAccount[] = [
    { label: 'Main', dir: path.join(root, '.claude'), accountUuid: MAIN, organizationName: 'Acme' },
    { label: 'Work', dir: path.join(root, '.claude-work'), accountUuid: WORK, organizationName: 'TechCo' },
  ];
  const transcript = (id: string, owner?: string): string => {
    const lines = [{ type: 'user', timestamp: '2026-01-01T00:00:00Z', sessionId: id }];
    if (owner) {
      lines.push({ type: 'session-owner', accountUuid: owner, organizationUuid: 'x', sessionId: id } as never);
    }
    const file = path.join(project, `${id}.jsonl`);
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return file;
  };
  return { projects, known, transcript };
}

const session = (sessionId: string, account: string, updatedAt: number, name = sessionId): OpenSession => ({
  account,
  pid: 1,
  status: 'idle',
  cwd: 'C:\\work',
  name,
  entrypoint: 'claude-vscode',
  sessionId,
  updatedAt,
});

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

test('a chat on the account that owns it can send; one owned by another account cannot', () => {
  const { projects, known, transcript } = setup();
  transcript(A, MAIN);
  transcript(B, WORK);
  const chats = describeChats([session(A, 'Main', 1), session(B, 'Main', 2)], known, [projects]);
  const a = chats.find((c) => c.sessionId === A);
  const b = chats.find((c) => c.sessionId === B);
  assert.equal(a?.canSend, true);
  assert.equal(a?.owner, 'Main');
  assert.equal(b?.canSend, false);
  assert.equal(b?.owner, 'Work');
  assert.equal(ownerLabel(b!), 'Work (TechCo)');
});

test('a new chat with no owner recorded yet counts as its own account', () => {
  const { projects, known, transcript } = setup();
  transcript(C);
  const [c] = describeChats([session(C, 'Work', 1)], known, [projects]);
  assert.equal(c.canSend, true);
  assert.equal(c.owner, undefined);
  assert.equal(ownerLabel(c), 'Work');
});

test('an owner that is not one of your accounts is named as such and flagged', () => {
  const { projects, known, transcript } = setup();
  transcript(D, STRANGER);
  const [d] = describeChats([session(D, 'Main', 1)], known, [projects]);
  assert.equal(d.canSend, false);
  assert.equal(ownerLabel(d), 'another account, not in your list');
});

test('cachedOwner notices when the transcript changes', () => {
  const { transcript } = setup();
  const file = transcript(A, MAIN);
  assert.equal(cachedOwner(file)?.accountUuid, MAIN);
  fs.appendFileSync(file, JSON.stringify({ type: 'session-owner', accountUuid: WORK, sessionId: A }) + '\n');
  assert.equal(cachedOwner(file)?.accountUuid, WORK);
});

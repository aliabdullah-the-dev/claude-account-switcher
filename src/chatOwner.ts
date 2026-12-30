import * as fs from 'fs';
import * as path from 'path';
import { OpenSession } from './activity';
import { Owner, latestOwner } from './forks';

/*
 * Which account each open Claude chat really belongs to.
 *
 * A chat belongs to the account that started it (the session-owner entries in its transcript). The
 * process showing it runs on whichever account was active when it started (the account folder whose
 * sessions folder lists it). When the two differ, the chat cannot send: Claude Code refuses with
 * "this session can't continue on your current sign-in". This module works that out for the chats
 * open in a window, without a vscode import so it can be unit-tested.
 */

export interface KnownAccount {
  label: string;
  /** The account's config folder. */
  dir: string;
  /** The signed-in account id from its .claude.json, '' when signed out or unreadable. */
  accountUuid: string;
  organizationName: string;
}

export interface ChatInfo {
  sessionId: string;
  name: string;
  status: string;
  updatedAt: number;
  /** The account label the chat's process runs on. */
  runsOn: string;
  /** The label of the account that owns the chat, undefined when it is not one of the known accounts. */
  owner?: string;
  ownerOrg?: string;
  /** The owner's account id, undefined when the transcript records none yet (a brand new chat). */
  ownerUuid?: string;
  /** False when the chat belongs to a different account than the one it runs on, so it cannot send. */
  canSend: boolean;
}

const transcriptCache = new Map<string, string>();
const ownerCache = new Map<string, { mtimeMs: number; size: number; owner: Owner | undefined }>();

/** The transcript of a chat: <projectsDir>/<project>/<sessionId>.jsonl in any of the given folders. */
export function findTranscript(projectsDirs: readonly string[], sessionId: string): string | undefined {
  const cached = transcriptCache.get(sessionId);
  if (cached && fs.existsSync(cached)) {
    return cached;
  }
  for (const root of projectsDirs) {
    let projects: string[];
    try {
      projects = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const project of projects) {
      const file = path.join(root, project, `${sessionId}.jsonl`);
      if (fs.existsSync(file)) {
        transcriptCache.set(sessionId, file);
        return file;
      }
    }
  }
  return undefined;
}

/** latestOwner, read again only when the transcript has changed since the last look. */
export function cachedOwner(file: string): Owner | undefined {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return undefined;
  }
  const hit = ownerCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit.owner;
  }
  const owner = latestOwner(file);
  ownerCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, owner });
  return owner;
}

/** Owner and send status for each open chat. */
export function describeChats(
  sessions: readonly OpenSession[],
  known: readonly KnownAccount[],
  projectsDirs: readonly string[]
): ChatInfo[] {
  const byUuid = new Map(known.filter((k) => k.accountUuid).map((k) => [k.accountUuid, k]));
  const byLabel = new Map(known.map((k) => [k.label, k]));
  const chats: ChatInfo[] = [];
  const seen = new Set<string>();
  for (const s of sessions) {
    if (!s.sessionId || seen.has(s.sessionId)) {
      continue;
    }
    seen.add(s.sessionId);
    const file = findTranscript(projectsDirs, s.sessionId);
    const owner = file ? cachedOwner(file) : undefined;
    const ownerAccount = owner ? byUuid.get(owner.accountUuid) : undefined;
    const runsOnUuid = byLabel.get(s.account)?.accountUuid ?? '';
    // No owner recorded yet means a new chat on the account it runs on. An account we cannot read
    // (signed out) cannot be compared, so it is not flagged.
    const canSend = !owner || !runsOnUuid || owner.accountUuid === runsOnUuid;
    chats.push({
      sessionId: s.sessionId,
      name: s.name,
      status: s.status,
      updatedAt: s.updatedAt,
      runsOn: s.account,
      owner: ownerAccount?.label,
      ownerOrg: ownerAccount?.organizationName,
      ownerUuid: owner?.accountUuid,
      canSend,
    });
  }
  return chats;
}

/** "Work (Acme)", "Main", or a fallback for an account that is not set up here. */
export function ownerLabel(chat: ChatInfo): string {
  if (chat.owner) {
    return chat.ownerOrg ? `${chat.owner} (${chat.ownerOrg})` : chat.owner;
  }
  return chat.ownerUuid ? 'another account, not in your list' : chat.runsOn;
}

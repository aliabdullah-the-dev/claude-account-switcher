import * as fs from 'fs';
import * as path from 'path';

/*
 * Tidying chats that were forked because the account changed.
 *
 * A Claude Code chat belongs to the account that started it. After an account switch, an open chat
 * refuses to send and offers /fork, which copies the whole conversation into a new chat on the
 * current account. That leaves two entries in the chat list: the stuck original and "<title> (fork)".
 * This module finds such forks and, once the fork has really worked, gives it the original's title
 * and moves the original (and any other stuck forks of it) to an archive folder. Nothing is deleted:
 * every archive has a manifest that restores it.
 *
 * Transcripts are JSON lines in <configDir>/projects/<project>/<sessionId>.jsonl. Their format is not
 * part of Claude Code's documented interface, so every read is defensive and anything unexpected means
 * "do nothing". Transcripts can be hundreds of megabytes, so only their head and tail are read.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 8 * 1024 * 1024;
/** Copied history keeps its old timestamps; allow this much clock skew around a fork's creation. */
const SKEW_MS = 5000;
/** Folders in a config folder that hold per-chat data named after the chat's id. */
const PER_SESSION_DIRS = ['file-history', 'session-env', 'tasks'];

export interface ForkLink {
  parentId: string;
  messageUuid: string;
}

export interface Owner {
  accountUuid: string;
  organizationUuid: string;
}

type Entry = Record<string, unknown>;

function readChunk(file: string, from: 'head' | 'tail', bytes: number): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(bytes, size);
    const start = from === 'head' ? 0 : size - length;
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, start);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/** Whole JSON lines from the start (last partial line dropped) or the end (first partial line dropped). */
function lines(file: string, from: 'head' | 'tail', bytes: number): string[] {
  const text = readChunk(file, from, bytes);
  const all = text.split('\n');
  if (from === 'head') {
    all.pop();
  } else if (text.length >= bytes) {
    all.shift();
  }
  return all.filter((l) => l.trim().length > 0);
}

function parse(line: string): Entry | undefined {
  try {
    const v = JSON.parse(line) as unknown;
    return v && typeof v === 'object' ? (v as Entry) : undefined;
  } catch {
    return undefined;
  }
}

/** The chat a fork was copied from, or undefined when the file is not a fork. */
export function readForkLink(file: string): ForkLink | undefined {
  for (const line of lines(file, 'head', HEAD_BYTES).slice(0, 200)) {
    if (!line.includes('"forkedFrom"')) {
      continue;
    }
    const from = parse(line)?.forkedFrom as Entry | undefined;
    if (from && typeof from.sessionId === 'string' && UUID.test(from.sessionId)) {
      return { parentId: from.sessionId, messageUuid: typeof from.messageUuid === 'string' ? from.messageUuid : '' };
    }
  }
  return undefined;
}

function lastMatching(file: string, marker: string, pick: (e: Entry) => boolean, tailBytes: number = TAIL_BYTES): Entry | undefined {
  for (const from of ['tail', 'head'] as const) {
    const found = lines(file, from, from === 'tail' ? tailBytes : HEAD_BYTES)
      .filter((l) => l.includes(marker))
      .map(parse)
      .filter((e): e is Entry => !!e && pick(e));
    if (found.length > 0) {
      return found[found.length - 1];
    }
  }
  return undefined;
}

/** The chat's current title: the last custom-title entry. */
export function latestTitle(file: string): string | undefined {
  const e = lastMatching(file, '"custom-title"', (x) => x.type === 'custom-title' && typeof x.customTitle === 'string');
  return e ? (e.customTitle as string) : undefined;
}

/**
 * The account the chat last ran on: the last session-owner entry. tailBytes limits how much of the end
 * is read before falling back to the start; a smaller value is faster for chats that are running.
 */
export function latestOwner(file: string, tailBytes: number = TAIL_BYTES): Owner | undefined {
  const e = lastMatching(
    file,
    '"session-owner"',
    (x) => x.type === 'session-owner' && typeof x.accountUuid === 'string' && UUID.test(x.accountUuid),
    tailBytes
  );
  if (!e) {
    return undefined;
  }
  return { accountUuid: e.accountUuid as string, organizationUuid: typeof e.organizationUuid === 'string' ? e.organizationUuid : '' };
}

function timestampMs(e: Entry): number {
  return typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
}

/** A reply that really came from a model: it has a request id and is not Claude Code's own error message. */
function isRealReply(e: Entry): boolean {
  if (e.type !== 'assistant' || e.isApiErrorMessage === true) {
    return false;
  }
  const msg = e.message as Entry | undefined;
  const model = msg && typeof msg.model === 'string' ? msg.model : '';
  return typeof e.requestId === 'string' && e.requestId.length > 0 && model.length > 0 && model !== '<synthetic>';
}

/** Claude Code's own "Nothing was sent" message, written when a chat cannot send. */
function isRefusal(e: Entry): boolean {
  const msg = e.message as Entry | undefined;
  return e.type === 'assistant' && e.isApiErrorMessage === true && !!msg && msg.model === '<synthetic>';
}

function anyAfter(file: string, sinceMs: number, test: (e: Entry) => boolean): boolean {
  return lines(file, 'tail', TAIL_BYTES)
    .filter((l) => l.includes('"assistant"'))
    .map(parse)
    .some((e) => !!e && test(e) && timestampMs(e) >= sinceMs - SKEW_MS);
}

/** True if the chat got a real reply at or after sinceMs. */
export function hasRealReplySince(file: string, sinceMs: number): boolean {
  return anyAfter(file, sinceMs, isRealReply);
}

/** True if the chat refused to send at or after sinceMs. */
export function hasRefusalSince(file: string, sinceMs: number): boolean {
  return anyAfter(file, sinceMs, isRefusal);
}

/** When the transcript file was created. Copied history keeps old timestamps, so this marks the fork. */
export function createdMs(file: string): number {
  try {
    const st = fs.statSync(file);
    return st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs;
  } catch {
    return NaN;
  }
}

/** "Website redesign (fork) (fork)" becomes "Website redesign". */
export function stripForkSuffix(title: string): string {
  let t = title.trim();
  while (/\s*\(fork\)$/i.test(t)) {
    t = t.replace(/\s*\(fork\)$/i, '').trim();
  }
  return t;
}

/** Every top-level transcript in a project folder, as session id to file path. */
export function listTranscripts(projectDir: string): Map<string, string> {
  const found = new Map<string, string>();
  let names: string[];
  try {
    names = fs.readdirSync(projectDir);
  } catch {
    return found;
  }
  for (const name of names) {
    const id = name.endsWith('.jsonl') ? name.slice(0, -6) : '';
    if (UUID.test(id)) {
      found.set(id, path.join(projectDir, name));
    }
  }
  return found;
}

export interface TidyPlan {
  forkId: string;
  forkFile: string;
  projectDir: string;
  /** Title to give the fork, or undefined when it already has the right one. */
  newTitle?: string;
  currentTitle?: string;
  /** Chats to move to the archive: the original and any stuck forks of it. */
  archive: { sessionId: string; file: string; title?: string; why: string }[];
  /** Why nothing (or less) will happen, for the log. */
  notes: string[];
}

export interface PlanOptions {
  /** Chat ids that a running Claude Code process has open. They are never archived while open. */
  openSessionIds: ReadonlySet<string>;
  archiveOriginal: boolean;
}

/**
 * What to do about one transcript, or undefined when it is not a fork that came from an account
 * switch, or the fork has not worked yet. Reads files only; changes nothing.
 */
export function planTidy(forkFile: string, opts: PlanOptions): TidyPlan | undefined {
  const link = readForkLink(forkFile);
  if (!link) {
    return undefined;
  }
  const projectDir = path.dirname(forkFile);
  const forkId = path.basename(forkFile, '.jsonl');
  const parentFile = path.join(projectDir, `${link.parentId}.jsonl`);
  const forkCreated = createdMs(forkFile);
  if (Number.isNaN(forkCreated) || !hasRealReplySince(forkFile, forkCreated)) {
    return undefined; // not working yet, look again later
  }

  const parentExists = fs.existsSync(parentFile);
  const forkOwner = latestOwner(forkFile);
  const parentOwner = parentExists ? latestOwner(parentFile) : undefined;
  if (parentExists) {
    if (!forkOwner || !parentOwner) {
      return undefined; // cannot tell whose chats these are, so leave them alone
    }
    if (forkOwner.accountUuid === parentOwner.accountUuid) {
      return undefined; // a deliberate fork on the same account: both chats are kept
    }
  }

  const plan: TidyPlan = { forkId, forkFile, projectDir, archive: [], notes: [] };
  const currentTitle = latestTitle(forkFile);
  const parentTitle = parentExists ? latestTitle(parentFile) : undefined;
  const wanted = stripForkSuffix(parentTitle ?? currentTitle ?? '');
  plan.currentTitle = currentTitle;
  if (wanted && wanted !== currentTitle) {
    plan.newTitle = wanted;
  }

  if (!opts.archiveOriginal) {
    return plan;
  }

  if (parentExists) {
    if (opts.openSessionIds.has(link.parentId)) {
      plan.notes.push('the original is still open in Claude Code; it is archived once it is closed');
    } else if (hasRealReplySince(parentFile, forkCreated)) {
      plan.notes.push('the original was used again after the fork, so it is kept');
    } else {
      plan.archive.push({ sessionId: link.parentId, file: parentFile, title: parentTitle, why: 'original of the fork' });
    }
  }

  for (const [id, file] of listTranscripts(projectDir)) {
    if (id === forkId || id === link.parentId) {
      continue;
    }
    const other = readForkLink(file);
    if (!other || other.parentId !== link.parentId) {
      continue;
    }
    const created = createdMs(file);
    const stuck = hasRefusalSince(file, created) && !hasRealReplySince(file, created);
    if (!stuck) {
      continue;
    }
    if (opts.openSessionIds.has(id)) {
      plan.notes.push(`stuck fork ${id} is still open; it is archived once it is closed`);
      continue;
    }
    plan.archive.push({ sessionId: id, file, title: latestTitle(file), why: 'another fork of the original that could not send' });
  }
  return plan;
}

/** True when the plan has nothing left to do, so the fork can be marked as handled. */
export function planIsComplete(plan: TidyPlan): boolean {
  return plan.notes.every((n) => !n.includes('once it is closed'));
}

// ------------------------------------------------------------------------------------------ titles

/** Adds a custom-title entry, which is how Claude Code itself stores a /rename. */
export function appendTitle(file: string, sessionId: string, title: string): void {
  const tail = readChunk(file, 'tail', 1);
  const prefix = tail && tail !== '\n' ? '\n' : '';
  fs.appendFileSync(file, `${prefix}${JSON.stringify({ type: 'custom-title', customTitle: title, sessionId })}\n`, 'utf8');
}

// ------------------------------------------------------------------------------------------ archive

export interface ArchiveItem {
  from: string;
  to: string;
}

export interface ArchiveRecord {
  sessionId: string;
  title?: string;
  projectDir: string;
  archivedAt: string;
  reason: string;
  keptFork?: string;
  items: ArchiveItem[];
  /** Where this record is stored. Filled in when read back. */
  manifest?: string;
}

const MANIFEST = 'manifest.json';

function realOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** Every file and folder that belongs to one chat, across all account folders. */
export function sessionItems(sessionId: string, projectDir: string, configDirs: readonly string[]): string[] {
  const candidates = [path.join(projectDir, `${sessionId}.jsonl`), path.join(projectDir, sessionId)];
  for (const dir of configDirs) {
    for (const sub of PER_SESSION_DIRS) {
      candidates.push(path.join(dir, sub, sessionId));
    }
  }
  const seen = new Set<string>();
  const items: string[] = [];
  for (const c of candidates) {
    if (!fs.existsSync(c)) {
      continue;
    }
    const key = realOrSelf(c).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      items.push(c);
    }
  }
  return items;
}

function stamp(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Moves a chat's files into <archiveRoot>/<date>/<sessionId>/ and writes a manifest that restores them.
 * If any move fails, the ones already made are moved back and the error is thrown.
 */
export function archiveSession(opts: {
  sessionId: string;
  projectDir: string;
  configDirs: readonly string[];
  archiveRoot: string;
  reason: string;
  title?: string;
  keptFork?: string;
  now?: Date;
}): ArchiveRecord {
  const now = opts.now ?? new Date();
  const dest = path.join(opts.archiveRoot, stamp(now), opts.sessionId);
  if (fs.existsSync(dest)) {
    throw new Error(`An archive for ${opts.sessionId} already exists at ${dest}.`);
  }
  const sources = sessionItems(opts.sessionId, opts.projectDir, opts.configDirs);
  if (sources.length === 0) {
    throw new Error(`Nothing to archive for ${opts.sessionId}.`);
  }
  fs.mkdirSync(dest, { recursive: true });

  const moved: ArchiveItem[] = [];
  try {
    sources.forEach((from, i) => {
      const to = path.join(dest, `${i + 1}-${path.basename(path.dirname(from))}-${path.basename(from)}`);
      fs.renameSync(from, to);
      moved.push({ from, to });
    });
  } catch (err) {
    for (const m of moved.reverse()) {
      try {
        fs.renameSync(m.to, m.from);
      } catch {
        /* leave it where it is; the manifest below still records it */
      }
    }
    try {
      fs.rmdirSync(dest); // only succeeds when everything went back, leaving it empty
    } catch {
      /* something is still in it: keep it */
    }
    throw err;
  }

  const record: ArchiveRecord = {
    sessionId: opts.sessionId,
    title: opts.title,
    projectDir: opts.projectDir,
    archivedAt: now.toISOString(),
    reason: opts.reason,
    keptFork: opts.keptFork,
    items: moved,
  };
  fs.writeFileSync(path.join(dest, MANIFEST), JSON.stringify(record, null, 2), 'utf8');
  return { ...record, manifest: path.join(dest, MANIFEST) };
}

/** Every archive under the root, newest first. */
export function listArchives(archiveRoot: string): ArchiveRecord[] {
  const found: ArchiveRecord[] = [];
  let days: string[];
  try {
    days = fs.readdirSync(archiveRoot);
  } catch {
    return found;
  }
  for (const day of days) {
    let ids: string[];
    try {
      ids = fs.readdirSync(path.join(archiveRoot, day));
    } catch {
      continue;
    }
    for (const id of ids) {
      const manifest = path.join(archiveRoot, day, id, MANIFEST);
      try {
        const rec = JSON.parse(fs.readFileSync(manifest, 'utf8')) as ArchiveRecord;
        if (rec && typeof rec.sessionId === 'string' && Array.isArray(rec.items)) {
          found.push({ ...rec, manifest });
        }
      } catch {
        /* not an archive */
      }
    }
  }
  return found.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));
}

/** Moves an archived chat back. Refuses, changing nothing, if anything is already back in place. */
export function restoreArchive(record: ArchiveRecord): void {
  const clash = record.items.find((i) => fs.existsSync(i.from));
  if (clash) {
    throw new Error(`Cannot restore: ${clash.from} exists again.`);
  }
  const missing = record.items.find((i) => !fs.existsSync(i.to));
  if (missing) {
    throw new Error(`Cannot restore: ${missing.to} is missing from the archive.`);
  }
  for (const item of record.items) {
    fs.mkdirSync(path.dirname(item.from), { recursive: true });
    fs.renameSync(item.to, item.from);
  }
  if (record.manifest) {
    fs.rmSync(record.manifest, { force: true });
    try {
      fs.rmdirSync(path.dirname(record.manifest)); // only removes it when empty
    } catch {
      /* keep a folder that still has something in it */
    }
  }
}

// ------------------------------------------------------------------------------------------ handled marks

/**
 * Claims a fork so only one VS Code window tidies it. Returns false if another window already did.
 * The mark is a small file in the archive root.
 */
export function claimFork(archiveRoot: string, forkId: string): boolean {
  const dir = path.join(archiveRoot, '.handled');
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(path.join(dir, `${forkId}.json`), JSON.stringify({ at: new Date().toISOString() }), { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

export function isForkHandled(archiveRoot: string, forkId: string): boolean {
  return fs.existsSync(path.join(archiveRoot, '.handled', `${forkId}.json`));
}

/** Forgets a claim, for when the tidy could not finish and should be tried again. */
export function releaseFork(archiveRoot: string, forkId: string): void {
  fs.rmSync(path.join(archiveRoot, '.handled', `${forkId}.json`), { force: true });
}

// ------------------------------------------------------------------------------------------ apply

export interface TidyResult {
  plan: TidyPlan;
  renamed?: { from?: string; to: string };
  archived: ArchiveRecord[];
  errors: string[];
}

/** Carries out a plan: rename first, then archive. Each step is independent; failures are reported. */
export function applyTidy(plan: TidyPlan, opts: { configDirs: readonly string[]; archiveRoot: string; now?: Date }): TidyResult {
  const result: TidyResult = { plan, archived: [], errors: [] };
  if (plan.newTitle) {
    try {
      appendTitle(plan.forkFile, plan.forkId, plan.newTitle);
      result.renamed = { from: plan.currentTitle, to: plan.newTitle };
    } catch (err) {
      result.errors.push(`rename failed: ${String(err)}`);
    }
  }
  for (const item of plan.archive) {
    try {
      result.archived.push(
        archiveSession({
          sessionId: item.sessionId,
          projectDir: plan.projectDir,
          configDirs: opts.configDirs,
          archiveRoot: opts.archiveRoot,
          reason: item.why,
          title: item.title,
          keptFork: plan.forkId,
          now: opts.now,
        })
      );
    } catch (err) {
      result.errors.push(`archiving ${item.sessionId} failed: ${String(err)}`);
    }
  }
  return result;
}

/**
 * Forks to look at when the window starts: transcripts with a fork link created within the last
 * lookbackMs that no window has handled yet.
 */
export function findRecentForks(projectsDirs: readonly string[], archiveRoot: string, lookbackMs: number, nowMs: number): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const root of projectsDirs) {
    let projects: string[];
    try {
      projects = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const project of projects) {
      for (const [id, file] of listTranscripts(path.join(root, project))) {
        const key = realOrSelf(file).toLowerCase();
        if (seen.has(key) || isForkHandled(archiveRoot, id)) {
          continue;
        }
        seen.add(key);
        const created = createdMs(file);
        if (!Number.isNaN(created) && nowMs - created <= lookbackMs && readForkLink(file)) {
          found.push(file);
        }
      }
    }
  }
  return found;
}

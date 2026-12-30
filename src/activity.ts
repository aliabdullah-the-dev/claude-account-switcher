import * as fs from 'fs';
import * as path from 'path';

/** A running Claude Code process that is working or waiting on the person. */
export interface BusySession {
  account: string;
  pid: number;
  status: 'busy' | 'waiting';
  cwd: string;
  name: string;
}

export interface ConfigDirRef {
  account: string;
  dir: string;
}

/** True if a process with this id exists. EPERM means it exists but belongs to someone else. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Any running Claude Code process, whatever it is doing. */
export interface OpenSession {
  account: string;
  pid: number;
  /** 'busy', 'waiting', 'idle' or whatever newer Claude Code versions write. */
  status: string;
  cwd: string;
  name: string;
  /** How it was started, for example 'claude-vscode' or 'cli'. Empty when the file does not say. */
  entrypoint: string;
  /** The chat (transcript id) this process has open. Empty when the file does not say. */
  sessionId: string;
  /** When the process last reported activity (epoch ms), 0 when the file does not say. */
  updatedAt: number;
}

/**
 * Looks in <configDir>/sessions/<pid>.json, which Claude Code keeps for each running process, and returns
 * every process that is still running. Files left by a crashed process (pid no longer running) are ignored.
 * The file format is not part of Claude Code's documented interface, so every field is read defensively.
 */
export function findOpenSessions(
  dirs: readonly ConfigDirRef[],
  alive: (pid: number) => boolean = pidAlive
): OpenSession[] {
  const found: OpenSession[] = [];
  for (const { account, dir } of dirs) {
    const sessionsDir = path.join(dir, 'sessions');
    let files: string[];
    try {
      files = fs.readdirSync(sessionsDir);
    } catch {
      continue;
    }
    for (const file of files) {
      const m = /^(\d+)\.json$/.exec(file);
      if (!m) {
        continue;
      }
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(sessionsDir, file), 'utf8')) as Record<string, unknown>;
        const pid = typeof raw.pid === 'number' ? raw.pid : Number(m[1]);
        if (!alive(pid)) {
          continue;
        }
        found.push({
          account,
          pid,
          status: typeof raw.status === 'string' ? raw.status : '',
          cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
          name: typeof raw.name === 'string' ? raw.name : '',
          entrypoint: typeof raw.entrypoint === 'string' ? raw.entrypoint : '',
          sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
          updatedAt: Math.max(
            typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
            typeof raw.statusUpdatedAt === 'number' ? raw.statusUpdatedAt : 0
          ),
        });
      } catch {
        /* unreadable or half-written file, skip it */
      }
    }
  }
  return found;
}

/** The running processes that are running a turn (busy) or waiting for permission or input (waiting). */
export function findBusySessions(
  dirs: readonly ConfigDirRef[],
  alive: (pid: number) => boolean = pidAlive
): BusySession[] {
  return findOpenSessions(dirs, alive)
    .filter((s): s is OpenSession & { status: 'busy' | 'waiting' } => s.status === 'busy' || s.status === 'waiting')
    .map(({ account, pid, status, cwd, name }) => ({ account, pid, status, cwd, name }));
}

/** Sessions started by the VS Code extension. The account setting only affects these, not terminal sessions. */
export function isVsCodeSession(s: OpenSession): boolean {
  return !s.entrypoint || s.entrypoint === 'claude-vscode';
}

/** The project folder name of a session, for messages. */
export function sessionProject(s: { cwd: string; name: string; pid: number }): string {
  return s.cwd ? s.cwd.split(/[\\/]/).filter(Boolean).pop() ?? s.cwd : s.name || `process ${s.pid}`;
}

/** A short line for a message, for example "Work: LMS (working)". */
export function describeSession(s: BusySession): string {
  return `${s.account}: ${sessionProject(s)} (${s.status === 'busy' ? 'working' : 'waiting for you'})`;
}

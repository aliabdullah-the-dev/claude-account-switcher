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

/**
 * Looks in <configDir>/sessions/<pid>.json, which Claude Code keeps for each running process, and returns
 * the processes that are running a turn (busy) or waiting for permission or input (waiting).
 * Idle sessions and files left by a crashed process (pid no longer running) are ignored.
 * The file format is not part of Claude Code's documented interface, so every field is read defensively.
 */
export function findBusySessions(
  dirs: readonly ConfigDirRef[],
  alive: (pid: number) => boolean = pidAlive
): BusySession[] {
  const found: BusySession[] = [];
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
        const status = raw.status;
        if ((status !== 'busy' && status !== 'waiting') || !alive(pid)) {
          continue;
        }
        found.push({
          account,
          pid,
          status,
          cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
          name: typeof raw.name === 'string' ? raw.name : '',
        });
      } catch {
        /* unreadable or half-written file, skip it */
      }
    }
  }
  return found;
}

/** A short line for a message, for example "Work: LMS (working)". */
export function describeSession(s: BusySession): string {
  const project = s.cwd ? s.cwd.split(/[\\/]/).filter(Boolean).pop() ?? s.cwd : s.name || `process ${s.pid}`;
  return `${s.account}: ${project} (${s.status === 'busy' ? 'working' : 'waiting for you'})`;
}

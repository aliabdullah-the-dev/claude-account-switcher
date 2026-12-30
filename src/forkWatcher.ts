import * as fs from 'fs';
import * as path from 'path';
import {
  TidyResult,
  applyTidy,
  claimFork,
  findRecentForks,
  isForkHandled,
  latestTitle,
  planIsComplete,
  planTidy,
  readForkLink,
  releaseFork,
  stripForkSuffix,
  appendTitle,
} from './forks';

export type TidyMode = 'off' | 'rename' | 'renameAndArchive';

export interface ForkTidierOptions {
  /** Every <configDir>/projects folder to watch. Linked folders may repeat; they are watched once. */
  projectsDirs(): string[];
  /** Every account's config folder, for per-chat data such as file-history. */
  configDirs(): string[];
  archiveRoot(): string;
  /** Chat ids a running Claude Code process has open. */
  openSessionIds(): Set<string>;
  mode(): TidyMode;
  log(message: string): void;
  onTidied(result: TidyResult): void;
  /** How far back the startup scan looks for unhandled forks. */
  lookbackMs?: number;
  /** How often waiting forks are looked at again. */
  recheckMs?: number;
  /** How long after a change to a transcript it is read. */
  debounceMs?: number;
  /** How long after tidying a fork its title is kept from going back to "(fork)". */
  titleGuardMs?: number;
  now?: () => number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TITLE_REPAIRS = 3;

function realOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Watches the transcript folders and tidies chats that were forked because the account changed
 * (see forks.ts). Uses Node's file watcher, so it has no VS Code dependency and can be unit-tested.
 */
export class ForkTidier {
  private watchers: fs.FSWatcher[] = [];
  private timers = new Map<string, NodeJS.Timeout>();
  /** Forks seen but not finished yet, with when they were first seen. */
  private pending = new Map<string, number>();
  /** Tidied forks whose title is guarded, with when the guard ends and how many repairs were made. */
  private guarded = new Map<string, { until: number; title: string; repairs: number }>();
  private interval: NodeJS.Timeout | undefined;
  private readonly now: () => number;

  constructor(private readonly opts: ForkTidierOptions) {
    this.now = opts.now ?? (() => Date.now());
  }

  get running(): boolean {
    return this.watchers.length > 0 || this.interval !== undefined;
  }

  start(): void {
    if (this.running || this.opts.mode() === 'off') {
      return;
    }
    const seen = new Set<string>();
    for (const dir of this.opts.projectsDirs()) {
      const real = realOrSelf(dir).toLowerCase();
      if (seen.has(real) || !fs.existsSync(dir)) {
        continue;
      }
      seen.add(real);
      try {
        const watcher = fs.watch(dir, { recursive: true }, (_event, name) => {
          if (!name) {
            return;
          }
          const rel = name.toString();
          const parts = rel.split(/[\\/]/);
          if (parts.length === 2 && parts[1].endsWith('.jsonl')) {
            this.schedule(path.join(dir, rel));
          }
        });
        watcher.on('error', (err) => this.opts.log(`Fork tidy: watching ${dir} stopped: ${String(err)}`));
        this.watchers.push(watcher);
      } catch (err) {
        this.opts.log(`Fork tidy: cannot watch ${dir}: ${String(err)}`);
      }
    }
    this.interval = setInterval(() => this.recheck(), this.opts.recheckMs ?? 60_000);
    this.interval.unref?.();
    this.scan();
  }

  stop(): void {
    for (const w of this.watchers) {
      w.close();
    }
    this.watchers = [];
    for (const t of this.timers.values()) {
      clearTimeout(t);
    }
    this.timers.clear();
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = undefined;
    }
  }

  /** Looks for forks made while no window was watching, for example in another window or while VS Code was closed. */
  scan(): void {
    const files = findRecentForks(this.opts.projectsDirs(), this.opts.archiveRoot(), this.opts.lookbackMs ?? 14 * DAY_MS, this.now());
    for (const file of files) {
      if (!this.pending.has(file)) {
        this.pending.set(file, this.now());
      }
      this.check(file);
    }
  }

  private schedule(file: string): void {
    const existing = this.timers.get(file);
    if (existing) {
      clearTimeout(existing);
    }
    const t = setTimeout(() => {
      this.timers.delete(file);
      this.check(file);
    }, this.opts.debounceMs ?? 2000);
    t.unref?.();
    this.timers.set(file, t);
  }

  private recheck(): void {
    const lookback = this.opts.lookbackMs ?? 14 * DAY_MS;
    for (const [file, firstSeen] of this.pending) {
      if (this.now() - firstSeen > lookback) {
        this.pending.delete(file);
        continue;
      }
      this.check(file);
    }
    for (const [file, guard] of this.guarded) {
      if (this.now() > guard.until) {
        this.guarded.delete(file);
      }
    }
  }

  /** Looks at one transcript and does whatever is due. Safe to call at any time. */
  check(file: string): void {
    const mode = this.opts.mode();
    if (mode === 'off') {
      return;
    }
    try {
      this.guardTitle(file);
      const forkId = path.basename(file, '.jsonl');
      const archiveRoot = this.opts.archiveRoot();
      if (isForkHandled(archiveRoot, forkId)) {
        this.pending.delete(file);
        return;
      }
      if (!fs.existsSync(file) || !readForkLink(file)) {
        this.pending.delete(file);
        return;
      }
      const plan = planTidy(file, { openSessionIds: this.opts.openSessionIds(), archiveOriginal: mode === 'renameAndArchive' });
      if (!plan) {
        this.pending.set(file, this.pending.get(file) ?? this.now()); // not working yet, or not ours to tidy
        return;
      }
      for (const note of plan.notes) {
        this.opts.log(`Fork tidy (${forkId}): ${note}`);
      }
      if (!planIsComplete(plan)) {
        // Rename now (it is harmless to repeat); archive once the original is closed.
        if (plan.newTitle) {
          const partial = applyTidy({ ...plan, archive: [] }, { configDirs: this.opts.configDirs(), archiveRoot });
          this.guard(file, plan.newTitle);
          this.report(partial);
        }
        this.pending.set(file, this.pending.get(file) ?? this.now());
        return;
      }
      if (!claimFork(archiveRoot, forkId)) {
        this.pending.delete(file); // another window took it
        return;
      }
      const result = applyTidy(plan, { configDirs: this.opts.configDirs(), archiveRoot });
      if (result.errors.some((e) => e.startsWith('archiving'))) {
        releaseFork(archiveRoot, forkId); // try the archive again later
        this.pending.set(file, this.pending.get(file) ?? this.now());
      } else {
        this.pending.delete(file);
      }
      if (plan.newTitle) {
        this.guard(file, plan.newTitle);
      }
      this.report(result);
    } catch (err) {
      this.opts.log(`Fork tidy: ${file}: ${String(err)}`);
    }
  }

  private report(result: TidyResult): void {
    for (const e of result.errors) {
      this.opts.log(`Fork tidy (${result.plan.forkId}): ${e}`);
    }
    if (result.renamed || result.archived.length > 0) {
      this.opts.onTidied(result);
    }
  }

  private guard(file: string, title: string): void {
    this.guarded.set(file, { until: this.now() + (this.opts.titleGuardMs ?? DAY_MS), title, repairs: 0 });
  }

  /**
   * A chat that is open keeps its title in memory and may write it again, which would bring back
   * "(fork)". For a while after tidying, put the new title back if that happens.
   */
  private guardTitle(file: string): void {
    const guard = this.guarded.get(file);
    if (!guard || this.now() > guard.until || guard.repairs >= MAX_TITLE_REPAIRS) {
      return;
    }
    const current = latestTitle(file);
    if (current && current !== guard.title && stripForkSuffix(current) === guard.title) {
      appendTitle(file, path.basename(file, '.jsonl'), guard.title);
      guard.repairs += 1;
      this.opts.log(`Fork tidy: "${current}" came back; set the title to "${guard.title}" again.`);
    }
  }
}

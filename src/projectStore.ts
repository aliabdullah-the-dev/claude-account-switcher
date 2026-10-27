/** Minimal slice of vscode.Memento so this module has no dependency on the vscode API. */
export interface Memento {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

/**
 * What the user decided for a project.
 * - account: always use this account here.
 * - skip: never ask here, leave whatever account is active.
 */
export type ProjectChoice = { mode: 'account'; account: string } | { mode: 'skip' };

const KEY = 'projectChoices';

export class ProjectStore {
  constructor(private readonly memento: Memento) {}

  private all(): Record<string, ProjectChoice> {
    return { ...(this.memento.get<Record<string, ProjectChoice>>(KEY) ?? {}) };
  }

  get(projectKey: string): ProjectChoice | undefined {
    const choice = this.all()[projectKey];
    if (choice && (choice.mode === 'skip' || (choice.mode === 'account' && typeof choice.account === 'string'))) {
      return choice;
    }
    return undefined;
  }

  async set(projectKey: string, choice: ProjectChoice): Promise<void> {
    const all = this.all();
    all[projectKey] = choice;
    await this.memento.update(KEY, all);
  }

  async clear(projectKey: string): Promise<void> {
    const all = this.all();
    delete all[projectKey];
    await this.memento.update(KEY, all);
  }
}

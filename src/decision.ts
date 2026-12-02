import { ProjectChoice } from './projectStore';

export type StartupPromptMode = 'ask' | 'never';

export interface StartupInput {
  hasProject: boolean;
  accountLabels: readonly string[];
  activeLabel: string | undefined;
  mode: StartupPromptMode;
  choice: ProjectChoice | undefined;
  /**
   * No need to ask: the prompt was already shown or the account was chosen by hand for this project in this
   * VS Code session, or the user answered and this is the first start since (usually the reload we caused).
   */
  answeredRecently: boolean;
  /**
   * The saved account was already applied for this project and has not been seen active since.
   * Cleared as soon as the account shows up active, so this does not depend on how long a reload takes.
   */
  applyPending: boolean;
  /** The welcome message was just shown, so do not stack another dialog on top. */
  onboardingJustShown: boolean;
}

export type StartupDecision =
  | { action: 'none'; reason: string }
  | { action: 'apply'; account: string }
  | { action: 'ask' }
  /** A saved account should be applied but we just tried and it did not stick. */
  | { action: 'loop-guard'; account: string };

/** Pure decision: what should happen when a window opens. */
export function decideStartup(i: StartupInput): StartupDecision {
  if (!i.hasProject) {
    return { action: 'none', reason: 'no folder or workspace open' };
  }
  if (i.accountLabels.length < 2) {
    return { action: 'none', reason: 'fewer than two accounts configured' };
  }
  if (i.choice?.mode === 'skip') {
    return { action: 'none', reason: 'project is set to never ask' };
  }
  if (i.choice?.mode === 'account' && i.accountLabels.includes(i.choice.account)) {
    if (i.activeLabel === i.choice.account) {
      return { action: 'none', reason: 'saved account already active' };
    }
    if (i.applyPending) {
      return { action: 'loop-guard', account: i.choice.account };
    }
    return { action: 'apply', account: i.choice.account };
  }
  // No usable saved choice (none, or it names an account that no longer exists).
  if (i.mode === 'never') {
    return { action: 'none', reason: 'startup prompt is turned off' };
  }
  if (i.answeredRecently) {
    return { action: 'none', reason: 'already asked or answered in this VS Code session' };
  }
  if (i.onboardingJustShown) {
    return { action: 'none', reason: 'first run, onboarding shown instead' };
  }
  return { action: 'ask' };
}

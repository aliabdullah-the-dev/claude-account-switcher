import { ProjectChoice } from './projectStore';

export type StartupPromptMode = 'ask' | 'never';

export interface StartupInput {
  hasProject: boolean;
  accountLabels: readonly string[];
  activeLabel: string | undefined;
  mode: StartupPromptMode;
  choice: ProjectChoice | undefined;
  /** The user answered the prompt in the last few seconds (a reload we caused). */
  answeredRecently: boolean;
  /** We already auto-applied an account for this project in the last few seconds. */
  appliedRecently: boolean;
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
    if (i.appliedRecently) {
      return { action: 'loop-guard', account: i.choice.account };
    }
    return { action: 'apply', account: i.choice.account };
  }
  // No usable saved choice (none, or it names an account that no longer exists).
  if (i.mode === 'never') {
    return { action: 'none', reason: 'startup prompt is turned off' };
  }
  if (i.answeredRecently) {
    return { action: 'none', reason: 'already answered a moment ago' };
  }
  if (i.onboardingJustShown) {
    return { action: 'none', reason: 'first run, onboarding shown instead' };
  }
  return { action: 'ask' };
}

export const SKILL_READ_CHANGED_MESSAGE =
  "This skill's folder changed while it was in use. Wait for any update to finish, open Skills, choose Refresh, and try again.";

export const SKILL_READ_UNAVAILABLE_MESSAGE =
  "This skill's folder is unavailable. Make sure it is still installed and any update has finished, open Skills, choose Refresh, and try again.";

export function isSkillReadRecoveryMessage(message: string | undefined): boolean {
  return message === SKILL_READ_CHANGED_MESSAGE || message === SKILL_READ_UNAVAILABLE_MESSAGE;
}

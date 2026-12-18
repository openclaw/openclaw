export const SKILL_READ_RECOVERY_COPY = {
  changed: {
    title: "This skill's folder changed while it was in use.",
    description: "Wait for any update to finish, open Skills, choose Refresh, and try again.",
    requiresUserAction: true as const,
  },
  unavailable: {
    title: "This skill's folder is unavailable.",
    description:
      "Make sure it is still installed and any update has finished, open Skills, choose Refresh, and try again.",
    requiresUserAction: true as const,
  },
};

export const SKILL_READ_CHANGED_MESSAGE = `${SKILL_READ_RECOVERY_COPY.changed.title} ${SKILL_READ_RECOVERY_COPY.changed.description}`;
export const SKILL_READ_UNAVAILABLE_MESSAGE = `${SKILL_READ_RECOVERY_COPY.unavailable.title} ${SKILL_READ_RECOVERY_COPY.unavailable.description}`;

export function isSkillReadRecoveryMessage(message: string | undefined): boolean {
  return message === SKILL_READ_CHANGED_MESSAGE || message === SKILL_READ_UNAVAILABLE_MESSAGE;
}

/** An account owned by another agent. Only its captured conversation grants permit posting. */
export type TelegramPostingRestriction = {
  accountId: string;
  conversations?: Record<string, boolean>;
};

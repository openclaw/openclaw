export const replyCallbackCustody = Symbol.for("openclaw.replyCallbackCustody");
export type ReplyCallbackCustodyBinding = {
  [replyCallbackCustody]?: { retain: () => () => void };
};

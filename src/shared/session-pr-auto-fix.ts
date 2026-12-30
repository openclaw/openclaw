export const SESSION_PR_AUTO_FIX_TRIGGER = `
const o = trigger.state.observation;
if (!o) throw new Error("Auto-fix requires a fresh GitHub observation");
return o.message ? { fire: true, message: o.message, state: o.state } : { fire: false, state: o.state };
`.trim();

const SESSION_PR_DECLARATION_KEY = /^session-pr:v1:[a-f0-9]{64}:(?:autoFix|autoMerge|autoArchive)$/;

export function isSessionPrDeclarationKey(key: string | undefined): boolean {
  return SESSION_PR_DECLARATION_KEY.test(key ?? "");
}

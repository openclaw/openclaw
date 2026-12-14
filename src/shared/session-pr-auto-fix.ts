// This exact condition is the auto-fix opt-in. The Gateway observes the PR and
// supplies the message; the condition only relays it into the session turn.
export const SESSION_PR_AUTO_FIX_TRIGGER = `
const o = trigger.state.observation;
if (!o) throw new Error("Auto-fix requires a fresh GitHub observation");
return o.message ? { fire: true, message: o.message, state: o.state } : { fire: false, state: o.state };
`.trim();

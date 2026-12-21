---
summary: "How Talk resolves the owning agent, session key, store, and control authority"
read_when:
  - Running Talk on a multi-agent Gateway
  - Debugging tool authority mismatches or no-active-run responses
  - Closing or replacing a Talk session
title: "Talk session ownership"
sidebarTitle: "Session ownership"
---

## Session ownership

`talk.client.create` and realtime `talk.session.create` resolve their session before
loading profile context or starting a provider. An agent-prefixed `sessionKey`
selects that agent. Otherwise, Talk uses `talk.agentId`, then the configured system
agent or an unambiguous default agent. Without an owner in a multi-agent Gateway,
set `talk.agentId` or send an agent-prefixed key.

`talk.catalog` also requires an unambiguous Talk owner.

Omitting `sessionKey` selects the same owned main session as a bare `main` key;
both enforce sharing, incognito, and operator-role restrictions. Main aliases
honor `session.scope` and the configured [main session](/concepts/main-session)
key. Conflicting explicit ownership is rejected. If routing or access changes
during startup, creation fails rather than switching sessions; retry the
request.

Starting realtime Talk from a connected client restores an archived backing
session in place, with its history. If restoration is blocked, creation fails
with restore guidance before the voice provider connects.

Agent replies stay in the same session as voice transcripts, including under
global scope. Provider-attached controls and `talk.session.steer` select only
work bound to that voice call. Reusing `voiceSessionId` to replace a browser
transport keeps control of its accepted work. `talk.client.steer` selects owned
work by `sessionKey`, not by voice call ID.

Voice sessions, including voice-only `ios-*` sessions, get an automatic title
after the first user turn; an existing title is kept.

If a config change moves the session's storage route, start a new call to use
it. Changing the default Talk agent does not change an existing call's agent,
and ending the audio transport does not cancel accepted work.

Each agent consultation checks the caller's authority when it starts. A role
change or device revocation does not cancel an admitted consultation; the next
one must pass again. Explicit Stop cancels the active run and its pending
approval.

On Gateway shutdown, Talk saves finished work, waits up to 30 seconds, then
aborts remaining work.

Steering uses the current caller's tool policy and session permissions. Changed
caller authority, tool allowlists, permission modes, or a closed or replaced
run produce `tool_authority_mismatch`. Chat-backed Talk keeps the caller's
normal chat authority but disables task suggestions. A control that arrives
before a task starts returns a no-active-run response instead of waiting.

When a spoken answer goes to a pending question and Talk cannot confirm
delivery, it says so and does not resend; check the conversation before
retrying.

Managed-room handoffs do not supply speaker tool authority, so room attachment
cannot authorize steering; status and cancellation remain available.

Keep the original `sessionKey` for client transcript, tool-call, and close requests.
`talk.client.close` requires both that exact key and the returned `voiceSessionId`;
an equivalent storage alias is not a replacement. A `talk.client.toolCall` acknowledgement
returns `agentId`, `agentSessionKey`, and `runId`; use that exact target for chat
cancellation, history, and completion events, including when the resolved key is `global`. Transcription-only sessions
without a key remain sessionless and do not select a default chat.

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

An agent-prefixed `sessionKey` selects that agent. Otherwise, Talk uses
`talk.agentId`, then the configured system agent or an unambiguous default agent. On a
multi-agent Gateway with no such agent, set `talk.agentId` or send an agent-prefixed
key. `talk.catalog` needs the same.

Omitting `sessionKey` selects the agent's [main session](/concepts/main-session), the
same as a bare `main` key. Sharing, incognito, and role restrictions apply. If routing
or access changes during startup, creation fails; retry the request.

Starting realtime Talk on an archived session restores it with its history. If it
cannot be restored, creation fails with guidance.

Agent replies stay in the same session as the voice transcripts. A session without a
title gets one after the first user turn. Changing the default Talk agent does not
affect a call in progress.

## Control a voice call

- Provider controls and `talk.session.steer` affect only work started by that call.
- `talk.client.steer` selects work by `sessionKey`, not by voice call ID.
- Steering uses the current caller's permissions. If the caller's authority, tool
  allowlist, or permission mode changed, or the run was closed or replaced, it returns
  `tool_authority_mismatch`.
- A control sent before a task starts returns a no-active-run response.
- In managed rooms, participants can request status and cancel, but cannot steer.

A role change or device revocation does not cancel work already accepted; the next
request is checked again. To cancel work and its pending approval, use Stop.

If Talk cannot confirm that a spoken answer reached a pending question, it says so and
does not resend. Check the conversation before retrying.

## Close a session

Ending the call does not cancel accepted work. On Gateway shutdown, remaining work is
aborted after 30 seconds.

Use the original `sessionKey` for transcript, tool-call, and close requests.
`talk.client.close` needs that exact key and the returned `voiceSessionId`. A
`talk.client.toolCall` acknowledgement returns `agentId`, `agentSessionKey`, and
`runId`; use those for chat cancellation, history, and completion events, even when the
key is `global`. Transcription-only sessions without a key do not select a chat.

---
summary: "Copy/paste Gateway configurations that keep the deployment private, paired, and tool-restricted"
read_when:
  - Setting up a new Gateway and wanting a safe starting config
  - Tightening an existing deployment back toward defaults
title: "Hardened baselines"
---

## Hardened baseline in 60 seconds

```json5
{
  gateway: {
    mode: "local",
    bind: "loopback",
    auth: { mode: "token", token: "replace-with-long-random-token" },
  },
  session: {
    dmScope: "per-channel-peer",
  },
  tools: {
    profile: "messaging",
    deny: ["group:automation", "group:runtime", "group:fs", "sessions_spawn", "sessions_send"],
    fs: { workspaceOnly: true },
    exec: { security: "deny", ask: "always" },
    elevated: { enabled: false },
    sessions: { visibility: "agent" },
    agentToAgent: { enabled: false },
  },
  channels: {
    whatsapp: { dmPolicy: "pairing", groups: { "*": { requireMention: true } } },
  },
}
```

This keeps the Gateway local, isolates DMs, stops agents from reaching each other's sessions, and turns off shell, file, and automation tools. Turn tools back on per trusted agent.

Senders who are not the owner can never use the `automations` (alias `cron`), `gateway`, or `plugins` tools.

### Requester-scoped controls and prompt context

`tools.toolsBySender` and owner-only tools look at who sent the current message. They do not check the rest of the prompt. Quoted text, room history, attachments, web content, or a collaboratively steered message from another person can still influence a turn that you started.

<Warning>
**Collaborative steering and `toolsBySender`:** With the default `messages.queue.allowCollaborativeSteering: true`, a message from another person that is accepted as a collaborative steer joins that turn and runs with the turn owner's tools. `toolsBySender` checks the turn *starter*, not the person who steered it. If you use `toolsBySender` to limit some members of a shared conversation, set `messages.queue.allowCollaborativeSteering: false` (optionally `collaborativeSteeringFallback: "reject"`). See [Steering scope](/concepts/queue-steering#scope).
</Warning>

To reduce this risk, filter context with [`contextVisibility`](/gateway/security/access-control#context-visibility-vs-trigger-authorization), restrict tools, and sandbox the agent. For people who do not trust each other, run separate Gateways.

## Business cases with separate IT administration

The [business-agent example](https://github.com/openclaw/openclaw/blob/main/examples/business-agent/openclaw.json5) separates two lanes on an identity-backed Gateway:

- **Case work:** caseworkers and IT assign work to the `cases` agent. It writes output in a private sandbox for each session and cannot change its instructions. Sub-agents have their own sandboxes, so they must return results to the parent.
- **Administration:** people with the `it` role manage config and secrets in the Control UI or the CLI. No agent has IT access.

To use it:

1. Merge the example with your [named roles and authentication](/gateway/operator-scopes#named-operator-roles) and model provider. Keep an owner connection while you do this, and never give caseworkers a shared owner credential.
2. Set up the sandbox backend and image.
3. Keep the instruction, output, and Gateway state directories separate. Limit host access to IT.
4. Export files before you prune a sandbox.

Do not add extra mounts, host tools, credentials, or privileged plugins to the `cases` agent. For operators who do not trust each other, use [separate Gateways](/gateway/security/trust-model).

## Secure baseline (copy/paste)

```json5
{
  gateway: {
    mode: "local",
    bind: "loopback",
    port: 18789,
    auth: { mode: "token", token: "your-long-random-token" },
  },
  channels: {
    whatsapp: {
      dmPolicy: "pairing",
      groups: { "*": { requireMention: true } },
    },
  },
}
```

This lighter config keeps the Gateway private, requires DM pairing, and answers in groups only when mentioned. It does not restrict tools. To do that, add a sandbox and tool rules; see [Per-agent access profiles](/gateway/security/tool-permissions#per-agent-access-profiles-multi-agent).

### Separate numbers (WhatsApp, Signal, Telegram)

On channels tied to a phone number, give the assistant its own number so your personal conversations stay private.

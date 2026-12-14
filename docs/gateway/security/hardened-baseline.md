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

Keeps the Gateway local-only, isolates DMs, limits session tools to the agent's own sessions, turns off ordinary cross-agent access, and disables control-plane/runtime tools by default. Re-enable tools selectively per trusted agent from there.

Built-in baseline for chat-driven agent turns: non-owner senders cannot use the `cron` or `gateway` tools regardless of config.

### Requester-scoped controls and prompt context

`tools.toolsBySender`, sender ownership, and owner-only tool inventories are evaluated against the current turn's originating requester. They do not authenticate or sanitize other content in that model prompt, including quoted text, prior shared-room history, forwarded content, fetched content, attachments, tool results, or other prompt inputs. Content from another person can therefore influence an owner-triggered turn when it is included in that turn's context.

Treat these controls as defense in depth that reduces direct capability for a requester, not as hostile multi-user isolation. Use `contextVisibility` to filter supported channel-supplied context, restrict tools and sandbox the agent, and use separate gateways and ideally separate OS users or hosts when participants are mutually adversarial.

## Business cases with separate IT administration

The [business-agent example](https://github.com/openclaw/openclaw/blob/main/examples/business-agent/openclaw.json5) separates two lanes on an identity-backed Gateway:

- **Case work:** both a caseworker and an IT operator assign work to `cases`. Its file tools can write case output in a private per-session sandbox, not the canonical instructions directory. Children run as the same agent in their own sandboxes; return results to the parent rather than assuming a shared filesystem.
- **Administration:** assign the `it` role to verified IT profiles using your existing owner connection. Manage config and secrets directly from the Control UI or administrator CLI. There is no privileged IT agent for cases to summon.

Merge the example with your existing [named roles and authentication](/gateway/operator-scopes#named-operator-roles) and model provider. Keep an owner connection while provisioning; never distribute a shared owner credential to caseworkers. Provision the sandbox backend and image before assigning cases. Keep the instruction and output roots separate from one another and from Gateway state, and restrict host access to IT. The sandbox exposes neither the canonical instruction root nor its parent; a file with the same name in case output is not a change to the canonical file. Export artifacts before pruning a sandbox.

This profile assumes no additional mounts, host-capable tools, injected credentials, or wider delegation grants. Review inherited settings when merging; do not attach privileged plugins or reroute cases into trusted projects or worktrees. For mutually untrusted operators, use [separate trust boundaries](/gateway/security/trust-model).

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

Keeps the Gateway private, requires DM pairing, and gates group replies behind a mention. Groups are fully supported - sender identity is threaded through to the agent, and per-group settings let one room run different defaults than another - so the goal here is scoping the agent's attention, not avoiding groups. For safer tool execution too, add a sandbox + deny dangerous tools for any non-owner agent (see "Per-agent access profiles" above).

### Separate numbers (WhatsApp, Signal, Telegram)

For phone-number-based channels, consider running the assistant on a separate number from your personal one, so personal conversations stay private and the bot number handles automation with its own boundaries.

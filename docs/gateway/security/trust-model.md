---
summary: "The trust boundary OpenClaw supports, the controls it does and does not provide, and how to report a vulnerability"
read_when:
  - Deciding whether one Gateway can serve a set of users
  - Triaging a security report against the documented trust boundary
  - Reporting a suspected vulnerability in OpenClaw
title: "Security trust model"
sidebarTitle: "Trust model"
---

## Scope: one trust boundary per gateway

Use one Gateway for one person, or for a team whose members trust each other. Ideally give each Gateway its own OS user, host, or VPS.

<Warning>
One Gateway cannot isolate people who do not trust each other. Run a separate Gateway for each group, ideally under separate OS users or on separate hosts.
</Warning>

Inside one Gateway:

- Everyone who can message an agent shares that agent's tool access.
- An agent without a sandbox can list, read, search, and message every agent's sessions, including other users' transcripts. To narrow this, set `tools.sessions.visibility` to `agent` or `self`, limit pairs with `tools.agentToAgent.allow`, or set `tools.agentToAgent.enabled: false`. See [`tools.sessions`](/gateway/config-tools#tools-sessions) and [`tools.agentToAgent`](/gateway/config-tools#tools-agenttoagent).
- [Send-only access](/gateway/config-tools/sessions-and-subagents#per-agent-send-only-access) lets one agent ask another for help without reading its history. The other agent can still be tricked into sharing data.
- Anyone who can change files in `~/.openclaw` is a trusted operator.
- [Operator roles](/gateway/operator-scopes#named-operator-roles) limit what teammates can do. They are guardrails, not isolation.
- A `sessionKey` selects a session. It does not grant access.

Access is checked when work starts. If you remove someone's access, a request that is already running may finish. Stop it yourself if needed. Queued and scheduled work is checked again before it starts.

Before you change remote access, DM policy, or a reverse proxy, use the [exposure runbook](/gateway/security/exposure-runbook).

## Trust boundary matrix

Use this table when you assess a security report:

| Boundary or control                                       | What it means                                                         | Common misread                                                                |
| --------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `gateway.auth` (token/password/trusted-proxy/device auth) | Authenticates callers to gateway APIs                                 | "Needs per-message signatures on every frame to be secure"                    |
| `sessionKey`                                              | Routing key for context/session selection                             | "Session key is a user auth boundary"                                         |
| Prompt/content guardrails                                 | Reduce model abuse risk                                               | "Prompt injection alone proves auth bypass"                                   |
| Browser evaluate                                          | Intentional operator capability when enabled                          | "Any JS eval primitive is automatically a vuln in this trust model"           |
| Local TUI `!` shell                                       | Explicit operator-triggered local execution                           | "Local shell convenience command is remote injection"                         |
| Node pairing and node commands                            | Operator-level remote execution on paired devices                     | "Remote device control should be treated as untrusted user access by default" |
| `gateway.nodes.pairing.autoApproveCidrs`                  | Opt-in trusted-network node enrollment policy                         | "A disabled-by-default allowlist is an automatic pairing vulnerability"       |
| `gateway.nodes.pairing.sshVerify`                         | Key-verified node enrollment over operator SSH                        | "Default-on auto-approval is an automatic pairing vulnerability"              |
| `tools.sessions.visibility` / `tools.agentToAgent`        | Session-tool reach inside one Gateway; Gateway-wide and on by default | "Default cross-agent session access is a tenant-isolation bypass"             |

## Not vulnerabilities by design

<Accordion title="Common findings closed as no-action">

- Prompt injection without a policy, auth, or sandbox bypass.
- Reports that assume hostile users share one host or config.
- Reports that only show the model reading quoted text from senders who are not on the allowlist. Use `contextVisibility` to filter it.
- Operators reading sessions through normal methods such as `sessions.list`, `sessions.preview`, or `chat.history`.
- Missing HSTS and similar findings on a loopback-only Gateway.
- Missing Discord webhook signatures. OpenClaw has no inbound Discord webhook.
- No approval for each `system.run` command after node pairing. The node command policy and the node's own exec approvals are the controls.
- `gateway.nodes.pairing.sshVerify` being on by default. It approves a node only when the Gateway can read the same device key over SSH from a host you control. Set it to `false` to turn it off.
- `gateway.nodes.pairing.autoApproveCidrs` existing. It is off by default and covers only first-time node pairing with no requested scopes, never operators or browsers.
- `sessionKey` not being an auth token.
- Default access to other agents' sessions. The audit reports it as `info`, or `warn` when the setup suggests different trust levels.

</Accordion>

## Gateway and node trust

The Gateway and its nodes are one trust domain.

- **Gateway:** checks who may connect, and applies tool policy and routing.
- **Node:** runs commands and device actions for that Gateway. Anyone with operator access to the Gateway can use its paired nodes, within their [scopes](/gateway/operator-scopes).
- Local backend clients that use the shared Gateway token or password do not need device pairing. Remote clients, browsers, and nodes do.
- Exec approvals protect you from mistakes. They cannot analyze everything a script loads, so use sandboxing or a separate host for strong isolation.
- By default, commands on the Gateway and nodes run without approval (`security="full"`, `ask="off"`). This is intended for a single trusted operator.

## Threat model

Your assistant can run commands, read and write files, use the network, and send messages. People who message it can try to trick it. Most problems are simple: someone asked the bot to do something, and it did.

Work in this order:

1. **Identity:** decide who can talk to the bot.
2. **Scope:** decide where it can act, with group allowlists, mentions, tool policy, sandboxing, and device permissions.
3. **Model:** assume the model can be tricked, and limit the damage it could do.

## Reporting security issues

Found a vulnerability in OpenClaw? Report responsibly:

1. Email: [security@openclaw.ai](mailto:security@openclaw.ai)
2. Do not post publicly until fixed.
3. We will credit you (unless you prefer anonymity).

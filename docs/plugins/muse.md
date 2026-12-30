---
summary: "Run OpenClaw embedded agent turns for Meta models through the Muse Code CLI"
title: "Muse Code agent runtime"
read_when:
  - You want an agent to run Meta Muse Spark models through the Muse Code CLI
  - You need configuration examples for the `muse` runtime
  - You are deciding between the built-in OpenClaw runtime and Muse Code for `meta/*` models
---

The external `@openclaw/muse` plugin runs agent turns for `meta/*` models through
[Muse Code](https://dev.meta.ai/docs/muse-code), Meta's coding agent CLI.

Muse Code runs the agent loop with its own shell and file tools, OS sandbox, and
session state. OpenClaw still handles chat channels, model selection, approvals,
and the visible chat transcript.

For the broader model/provider/runtime split, start with
[Agent runtimes](/concepts/agent-runtimes).

## Requirements

- OpenClaw with the `@openclaw/muse` plugin (see [Install](#install)).
- If your config uses `plugins.allow`, allow `muse` (the manifest id), not the
  npm package name.
- The Muse Code CLI installed separately, with a `muse` binary on `PATH` or a
  configured `binaryPath`. Install it with Meta's installer:

  ```bash
  curl -fsSL https://dev.meta.ai/install.sh | bash
  muse --version
  ```

- A Meta credential: a Muse Code browser sign-in, a stored key, or a `meta`
  auth profile in OpenClaw (see [Auth](#auth)).

## Install

Models installs the plugin when you choose **Muse Code**. To install it
manually instead:

```bash
openclaw plugins install @openclaw/muse
```

The plugin does not install or update the `muse` binary, and it turns off Muse's
self-update for the processes it starts. Update Muse with its own installer.

## Quickstart

1. Open **Models** (`/models`) in the Control UI.
2. In **AI Setup**, choose **Connect provider**, then **Meta → Muse Code**.
3. Start sign-in, confirm the displayed device code in the browser, and approve it.
4. Accept **Use Muse Code’s native permissions?** to finish setup for the selected
   OpenClaw agent.

Setup selects `meta/muse-spark-1.3` with the `muse` runtime by default, or the
Meta model you choose.

To connect Muse without changing the active model, choose **Meta → Muse Code** in
**Provider Access** instead. When it finishes, choose **Start a new chat with Muse
Spark 1.3**, or **Close** to stay on Provider Access.

For manual configuration, route one Meta model through the Muse runtime:

```json5
{
  agents: {
    defaults: {
      model: "meta/muse-spark-1.3",
      models: {
        "meta/muse-spark-1.3": {
          agentRuntime: { id: "muse" },
        },
      },
    },
  },
}
```

Set `agentRuntime.id` on one model entry to route only that model, or on the
`meta` provider to route every Meta model. If you set neither, a model that only
Muse offers can still use Muse when no API binding or credential for it exists.

Choosing **Muse Code** in Models writes the model entry of the agent you are setting
up and replaces any runtime choice already on it. Global defaults, other agents, and
other Meta models are unchanged.

Muse accepts only the standard `meta` provider route on Meta's official endpoint
(`https://api.meta.ai/v1`). A `meta` provider entry with another `baseUrl` or with
request transport overrides is refused.

### Model identities and names

The models you can pick come from your Muse account. OpenClaw sends the selected
model ID to Muse unchanged.

[Meta distinguishes](https://dev.meta.ai/docs/models#muse-wonder-availability)
Wonder from the higher-capability Wonder Full, and Standard from Contributor mode.
Selecting Wonder or changing reasoning effort does not select the Full or
Contributor variants.

Model IDs belong to their provider: `openrouter/meta/muse-wonder` runs OpenRouter's
`meta/muse-wonder`, while `meta/muse-wonder-1.0` with Muse runs `muse-wonder-1.0`.

## Auth

Use **Models → Meta → Muse Code** in **Provider Access** or **AI Setup** in the
Control UI for browser sign-in. It needs one browser approval. Keep the dialog open
until it shows **Muse Code is connected**.

OpenClaw saves the credential in `muse/muse/auth.json` under its state directory,
separate from the sign-in that the `muse` CLI uses on the same host. It does not use
the macOS Keychain. This sign-in authorizes the Muse runtime, not the direct Meta
API route.

<Warning>
Before the first sign-in for an agent, OpenClaw asks you to accept Muse Code's
native permissions. Muse runs on the Gateway host with its own tools, and OpenClaw's
optional native tool and sandbox restrictions do not apply to it. Tools hosted by
OpenClaw keep their policy checks.
</Warning>

OpenClaw remembers your choice for that agent, so later Muse chats do not ask again,
including your own channel chats. Other senders still need a chat set to Full access.
To revoke it, remove `muse` from the agent's **Remembered native runtime permissions**
setting.

You can also run `muse login` on the Gateway host and approve the browser code, or
store an API key with `muse auth set`. OpenClaw uses these only when no credential
file from Control UI sign-in exists.

OpenClaw picks one credential per turn, in this order:

1. The API key from the selected `meta` auth profile.
2. `META_API_KEY` in the Gateway environment.
3. The credential file from Control UI sign-in.
4. Muse's own default credential store.

The Meta provider's `MODEL_API_KEY` is not passed to Muse. Changing the credential
starts a new Muse session.

If Muse rejects the credential, or finds none, the turn fails with a generic notice
in chat. Run `openclaw logs --follow` for the cause, for example "Muse Code is not
signed in on the Gateway host ... Run `muse login` there, or set META_API_KEY for the
Gateway".

## Configuration

| Key          | Default | Purpose                                                     |
| ------------ | ------- | ----------------------------------------------------------- |
| `binaryPath` | `muse`  | Muse executable path, or a command name resolved on `PATH`. |

```json5
{
  plugins: {
    entries: {
      muse: {
        enabled: true,
        config: { binaryPath: "/opt/homebrew/bin/muse" },
      },
    },
  },
}
```

The thinking level maps to Muse's reasoning effort. `off` becomes `minimal`;
`minimal`, `low`, `medium`, `high`, `xhigh`, `max`, and `ultra` pass through.
`adaptive` is refused because Muse has no adaptive mode.

Image attachments are forwarded to Muse.

## Approvals and sandbox

OpenClaw applies `tools.exec.mode`, legacy `security`/`ask` settings, agent-specific
settings, and per-session exec overrides, in that order. Host-local exec approval
settings can only make the result stricter; `tools.exec.mode: "full"` does not bypass
them, but an explicit full-session elevation does. The result maps to Muse as follows:

| OpenClaw exec policy                 | Muse behavior                                                                                 |
| ------------------------------------ | --------------------------------------------------------------------------------------------- |
| `security: "deny"`                   | `muse serve --disable-shell --disable-write`, approval mode `denyUnmatched`.                  |
| `security: "full"` with `ask: "off"` | Approval mode `allowAll`.                                                                     |
| Default and other combinations       | Approval mode `promptUnmatched`: Muse applies its own rules and asks OpenClaw about the rest. |
| `security: "allowlist"`              | Refused. Muse cannot enforce OpenClaw's exec allowlist.                                       |
| `ask: "always"`                      | Refused. Muse cannot guarantee an approval prompt for every native command.                   |

When Muse asks for approval, OpenClaw shows its normal approval prompt with
**Allow once** and **Deny**. Each approval waits up to two minutes. An approval that
expires, is cancelled, or has nowhere to appear is denied. Persistent approvals are
not offered.

Muse cannot enforce an OpenClaw sandbox or workspace-only file access, so OpenClaw
refuses the turn when either is required. Select the `openclaw` runtime for those
agents or sessions.

<Warning>
A conversation tool policy (for example `tools.deny`) does not block Muse once you
accept the native-runtime prompt. Muse's own tools follow the approval mode above.
Without that consent, OpenClaw refuses the turn.
</Warning>

After you connect Muse through **Provider Access** or **AI Setup**, new chats using
Muse start with **Full access** and optional sandboxing off.

If you set up Muse through the CLI or manual configuration instead, the Control UI
may offer **Continue for this session** when consent is needed. That changes only the
current chat. You can also revoke remembered consent by removing `muse` from
`agents.entries.<agentId>.nativeRuntimeConsent`.

A refused turn fails with an error that names the setting.

## Sessions

OpenClaw resumes the same Muse session on the next turn. It starts a new Muse session
when the workspace, model, credential, or approval mode changes, when you use `/new`
or `/reset`, when you rewind or switch branches, or when Muse refuses to resume.

A new Muse session receives the retained OpenClaw conversation and workspace files
such as `SOUL.md`, `USER.md`, and `MEMORY.md`. If the conversation is too large to
transfer, the turn fails; compact the session or switch to the `openclaw` runtime.

If Muse reports the session as in use or overloaded, or the connection fails, the turn
fails and is not repeated.

<a id="transcript" />

## MCP servers

Muse owns its MCP configuration. Add MCP servers in Muse itself; OpenClaw's
`mcp.servers` are not passed to Muse sessions.

## Limitations

- OpenClaw's own agent tools (messaging, `sessions_spawn`, browser, and others) are
  not available to Muse. Replies go back to the channel from the final turn text.
- A message sent during an active turn waits for the turn to finish.
- No native compaction or isolated completions through Muse. `/btw` uses the
  configured model provider directly.
- No `ask_user`-style questions from Muse.
- Muse is not available with OpenClaw sandboxes or remote node execution.
- While `meta/*` models are routed to `muse`, activating a new `meta` API key in
  Models fails with "Muse Code cannot block `exec`, which this chat's tool policy
  denies". Use Muse's own sign-in instead (see [Auth](#auth)).

<a id="live-tests" />

## Related

- [Meta provider](/providers/meta)
- [Agent runtimes](/concepts/agent-runtimes)
- [Agent harness plugins](/plugins/sdk-agent-harness)

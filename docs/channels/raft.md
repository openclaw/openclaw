---
summary: "Raft External Agent support through the Raft CLI wake bridge"
read_when:
  - You want to connect OpenClaw to a Raft workspace
  - You are configuring a Raft External Agent
  - You are debugging Raft wake delivery
title: "Raft"
sidebarTitle: "Raft"
---

Raft connects an OpenClaw agent to a Raft External Agent through the local
Raft CLI. Raft wakes the agent, and the agent uses the Raft CLI to check and send
messages. Direct chat only (no groups).

## Install

Install the plugin on the Gateway host:

```bash
openclaw plugins install @openclaw/raft
```

Check the [application result](/plugins/manage-plugins#apply-changes-and-inspect) before continuing.

## Prerequisites

- A Raft workspace with an External Agent.
- The Raft CLI installed on the same host as the OpenClaw Gateway, on the
  service's `PATH`.
- A Raft CLI profile that is already signed in and associated with that
  External Agent.

The plugin does not store Raft credentials; the Raft CLI keeps that
authentication in its own profile.

## Configure

Set the profile in config:

```json5
{
  channels: {
    raft: {
      enabled: true,
      profile: "openclaw",
    },
  },
}
```

For the default account, you can instead set `RAFT_PROFILE` in the Gateway
environment:

```bash
RAFT_PROFILE=openclaw
```

Use a named account when one Gateway connects to more than one Raft External Agent:

```json5
{
  channels: {
    raft: {
      accounts: {
        support: {
          profile: "support-agent",
        },
        engineering: {
          profile: "engineering-agent",
        },
      },
    },
  },
}
```

Interactive setup records the same profile:

```bash
openclaw channels add --channel raft
```

## How it works

The plugin starts `raft --profile <profile> agent bridge` with the Gateway. Each
wake starts one agent turn. The agent is told that messages are waiting, not what
they say, so it reads and answers them with the CLI:

```bash
raft --profile openclaw message check
raft --profile openclaw message send
```

<Note>
OpenClaw does not send the agent's final text to Raft. The agent must use the Raft CLI to reply.
</Note>

## Verify

Check that OpenClaw can find the CLI and has a configured profile:

```bash
openclaw channels status --probe
openclaw plugins inspect raft --runtime --json
```

Then send a message to the Raft External Agent. The Gateway log should show
the Raft bridge starting, followed by an inbound wake. The agent should use
the configured Raft profile to check its pending messages.

## Troubleshooting

<AccordionGroup>
  <Accordion title="Raft CLI is missing">
    Install the Raft CLI on the Gateway host and make `raft` available on the
    service's `PATH`. Verify it with `raft --help`, then restart the Gateway.
  </Accordion>
  <Accordion title="The bridge exits immediately">
    Verify the configured profile is signed in and belongs to the intended
    Raft External Agent. Run `raft --profile <profile> agent bridge` directly
    to see the CLI diagnostic.
  </Accordion>
  <Accordion title="A wake arrives but no Raft response is sent">
    The agent did not use the Raft CLI. Check its tool policy, and check that it
    can run `raft --profile <profile>
    message check` and `message send`.
  </Accordion>
</AccordionGroup>

## References

- [Raft](https://raft.build/)
- [Raft documentation](https://docs.raft.build/welcome/)
- [Hermes Raft integration](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/raft)

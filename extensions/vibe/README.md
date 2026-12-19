# Mistral Vibe agent runtime (OpenClaw plugin)

External OpenClaw plugin that registers a `vibe` agent harness. It runs Mistral
models through `vibe-app-server --multiplex`. Compatible chats share a process
but keep separate sessions, tool calls and approvals.

## Install

```bash
openclaw plugins install @openclaw/vibe
```

Install Mistral Vibe separately on the Gateway host and make sure
`vibe-app-server` is on the Gateway's `PATH`. Set `agentRuntime.id: "vibe"` on a
`mistral/*` model to route it through Vibe.

See [Mistral Vibe agent runtime](https://docs.openclaw.ai/plugins/vibe) for
approvals, sessions and limitations.

## Package

- Plugin id: `vibe`
- Package: `@openclaw/vibe`
- Tested with Mistral Vibe 3.2.2 and 3.2.7 (app-server protocol 1)

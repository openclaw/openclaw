# Mistral Vibe agent runtime (OpenClaw plugin)

External OpenClaw plugin that registers a `vibe` agent harness. It runs Mistral
models through `vibe-app-server --multiplex`. Compatible chats share a process
but keep separate sessions, tool calls and approvals.

## Install

```bash
openclaw plugins install @openclaw/vibe
```

Install the latest [Mistral Vibe](https://github.com/mistralai/mistral-vibe/releases/latest)
on the Gateway host. The Gateway needs `vibe-app-server` on its `PATH` with
`--multiplex` and protocol 1 support. In **Models**, choose **Mistral AI →
Mistral Vibe**, or set `agentRuntime.id: "vibe"` on a `mistral/*` model.

See [Mistral Vibe agent runtime](https://docs.openclaw.ai/plugins/vibe) for
approvals, sessions and limitations.

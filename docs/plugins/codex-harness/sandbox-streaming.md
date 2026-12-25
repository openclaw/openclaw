---
summary: "How native Codex commands behave inside an OpenClaw sandbox"
read_when:
  - You are enabling the experimental sandbox exec-server
title: "Codex sandbox process streaming"
sidebarTitle: "Sandbox streaming"
---

How native Codex commands behave inside an OpenClaw sandbox. Part of the [Codex harness](/plugins/codex-harness) guide.

## Experimental sandbox process streaming

Turn this on with `appServer.experimental.sandboxExecServer`; see [Sandboxed native execution](/plugins/codex-harness/approval-and-sandbox#sandboxed-native-execution) for the config and limits.

- Interactive commands get a real terminal. Ctrl-C interrupts any native command.
- Only recent output is kept for polling.
- Commands end with the sandbox. If the sandbox can't be registered, the run stops and never uses the host.

A session placed on a [paired device or cloud worker](/plugins/codex-harness/placement) runs there instead and doesn't use this flag.

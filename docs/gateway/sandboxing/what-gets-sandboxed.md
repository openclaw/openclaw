---
summary: "Which tool calls move into the sandbox and which stay on the Gateway host"
title: "What gets sandboxed"
read_when: "You want to know exactly which execution moves into the sandbox."
---

## What gets sandboxed

These run in the sandbox:

- Commands and file tools: `exec`, `process`, `ls`, `read`, `write`, `edit`, `apply_patch`
- The [sandboxed browser](/gateway/sandboxing/docker-backend#sandboxed-browser), if you turn it on

These run on the host:

- The Gateway.
- Plugins and MCP tools. The [sandbox tool policy](/gateway/sandbox-vs-tool-policy-vs-elevated) decides whether a sandboxed session can use them.
- `exec` calls that you allow to leave the sandbox with [`tools.elevated`](/tools/elevated). This does not work when the creator's role requires a sandbox.

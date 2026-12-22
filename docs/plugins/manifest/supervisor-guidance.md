---
summary: "Manifest field for deployment-specific external supervisor instructions"
read_when:
  - You ship a deployment plugin for a Gateway run by an external supervisor
  - You want OpenClaw to show your supervisor's restart or update commands
title: "Supervisor guidance"
sidebarTitle: "Supervisor guidance"
---

Part of the [Plugin manifest](/plugins/manifest) reference; the [top-level field reference](/plugins/manifest#top-level-field-reference) lists every field. For external supervision itself, see [Gateway supervision](/cli/gateway/restart-and-supervision).

A deployment plugin can supply the instructions OpenClaw shows when an external
supervisor owns service management:

```json
{
  "id": "compose-deployment",
  "supervisorGuidance": {
    "version": 1,
    "name": "Docker Compose",
    "runFrom": "Docker host",
    "actions": {
      "restart": "docker compose restart gateway",
      "update": "docker compose pull gateway && docker compose up -d gateway"
    }
  },
  "configSchema": {
    "type": "object",
    "additionalProperties": false
  }
}
```

`OPENCLAW_SUPERVISOR_MODE=external` in the Gateway and CLI environment stays the
authority for external supervision; guidance is display copy only. OpenClaw never
runs the commands or adds them to the prompt, and guidance never enables self-update
or native service management. The host reads it from plugin metadata without
importing plugin runtime code.

OpenClaw uses guidance only when exactly one enabled, allowed plugin provides a
valid object that includes the requested action. Otherwise, including when several
plugins provide guidance, it keeps its built-in instructions. Gateway clients get
guidance from `update.status` and `update.run` only when they send
`includeSupervisorGuidance: true`.

| Field     | Required | Meaning                                                                                                                                      |
| --------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `version` | Yes      | `1`.                                                                                                                                         |
| `name`    | Yes      | Supervisor display name, at most 128 UTF-8 bytes.                                                                                            |
| `runFrom` | No       | Where to run commands, at most 256 UTF-8 bytes.                                                                                              |
| `actions` | Yes      | Nonempty map of `start`, `stop`, `restart`, `install`, `uninstall`, `repair`, or `update` to command strings, each at most 1024 UTF-8 bytes. |

The whole object is limited to 8192 UTF-8 bytes. Strings must be nonempty, without
surrounding whitespace, control or format characters, Unicode line or paragraph
separators, or unpaired surrogates. An unknown field or invalid value rejects the
whole object. Commands are shown as literal text, so keep secrets out of them.
Older hosts ignore `supervisorGuidance`. For the SDK types and parser, see
[Supervisor guidance contracts](/plugins/sdk-entrypoints/define-plugin-entry#supervisor-guidance-contracts).

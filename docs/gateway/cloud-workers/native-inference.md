---
doc-schema-version: 1
summary: "Worker-local inference is retired for OpenClaw sessions; move device profiles to Gateway inference"
title: "Worker-local inference"
read_when:
  - A device profile sets settings.inference to "worker"
  - Dispatch or a turn reports that OpenClaw sessions no longer support worker-local inference
---

# Worker-local inference

OpenClaw sessions on a paired device or cloud worker run every turn on the Gateway, with the Gateway's own model credentials. A device profile with `settings.inference: "worker"` is refused: dispatch and moves stop before a device is allocated, and a session already placed that way fails its next turn before any tool runs.

Other runtimes that use remote execution, such as Codex, ignore the setting.

## Select the placement on the Gateway

Keep the device profile and switch it to Gateway inference:

```json5
{
  cloudWorkers: {
    profiles: {
      "dedicated-native": {
        provider: "device",
        settings: {
          device: "PAIRED_DEVICE_ID",
          // Omit `inference` or set it to "gateway".
          inference: "gateway",
        },
      },
    },
  },
}
```

Configure the model and its credentials on the Gateway under `models.providers`. Remove model endpoints and API keys from the node if nothing else there needs them.

Then move each affected session:

1. Stop the cloud device from the session's placement chip, or run
   `openclaw gateway call sessions.reclaim --json --params '{"key":"SESSION_KEY","agentId":"AGENT_ID"}'`.
   Wait for a `reclaimed` or `local` placement.
2. Dispatch the session again to the same profile. Workspace files, history,
   and attachments carry over.

`cloudWorkers.requiredProfile` follows the same rule: the required profile must
use Gateway inference.

## Troubleshooting

| Diagnostic                                                               | What to fix                                                                                           |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `uses worker-local inference, which OpenClaw sessions no longer support` | Set `cloudWorkers.profiles.<id>.settings.inference` to `"gateway"` or remove it, then dispatch again. |
| `This session was placed with worker-local inference`                    | Stop the cloud device for that session, change the profile as above, then dispatch the session again. |
| `settings.inference must be "gateway" or "worker"`                       | Set the profile's `settings.inference` to `"gateway"`, or omit it.                                    |
| `which OpenClaw device sessions don't support yet`                       | Keep the device's isolation; choose another approved device or run the session on the Gateway.        |
| `update-required`                                                        | [Update the node by hand](/install/updating/automatic-updates#update-a-node-by-hand).                 |
| `This device runs Windows`                                               | OpenClaw device sessions need a Linux or macOS node. Pair one, or run the session on the Gateway.     |

## Upgrade and downgrade

Upgrading does not rewrite profiles. Reclaim and dispatch each session that was placed with worker inference.

Before downgrading to a build that still runs worker-local inference, reclaim
every device placement while the current Gateway and node are running. Then restore the profile and node model configuration for the older build.

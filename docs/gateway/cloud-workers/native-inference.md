---
doc-schema-version: 1
summary: "Worker-local inference is retired for OpenClaw sessions; move device profiles to Gateway inference"
title: "Worker-local inference"
read_when:
  - A device profile sets settings.inference to "worker"
  - Dispatch or a turn reports that OpenClaw sessions no longer support worker-local inference
---

# Worker-local inference

OpenClaw sessions on a paired device or cloud worker now run every turn on the
Gateway. The Gateway calls the model with its own configured credentials, and
the coding tools run on the device over the node sandbox. Worker-local
inference, where the device called the model with node-local credentials, is
no longer supported for OpenClaw sessions.

A device profile with `settings.inference: "worker"` is refused for OpenClaw
sessions:

- `sessions.dispatch`, **Move**, and required-profile admission refuse it
  before any device is allocated or the current placement is released.
- Automatic recovery of a session already placed with worker inference stops
  and asks you to dispatch again.
- A turn on an already-active worker-inference placement fails before any
  tool runs.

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

Configure the model and its credentials on the Gateway under
`models.providers`, as for any Gateway-local session. Node-local model
endpoints, API keys, and secret headers are no longer used for OpenClaw turns.
Remove them from the node configuration when nothing else on the node needs
them.

Then move each affected session:

1. Stop the cloud device from the session's placement chip, or run
   `openclaw gateway call sessions.reclaim --json --params '{"key":"SESSION_KEY","agentId":"AGENT_ID"}'`.
   Wait for a `reclaimed` or `local` placement.
2. Dispatch the session again to the same profile. Workspace files, history,
   and attachments carry over.

`cloudWorkers.requiredProfile` follows the same rule: the required profile must
use Gateway inference.

## Troubleshooting

| Diagnostic                                                               | What to fix                                                                                                                                                                                           |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `uses worker-local inference, which OpenClaw sessions no longer support` | Set `cloudWorkers.profiles.<id>.settings.inference` to `"gateway"` or remove it, then dispatch again.                                                                                                 |
| `This session was placed with worker-local inference`                    | Stop the cloud device for that session, change the profile as above, then dispatch the session again.                                                                                                 |
| `settings.inference must be "gateway" or "worker"`                       | Set the profile's `settings.inference` to `"gateway"`, or omit it.                                                                                                                                    |
| `which OpenClaw device sessions don't support`                           | Set `nodeHost.workerRuns.isolation` to `"none"` on that device, or run the session on the Gateway. A device that reports an update is required needs `openclaw update`, then `openclaw node restart`. |
| `This device runs Windows`                                               | OpenClaw device sessions need a Linux or macOS node. Pair one, or run the session on the Gateway.                                                                                                     |

## Upgrade and downgrade

Upgrading does not rewrite profiles. Active environments keep the inference
choice recorded when they were allocated, so a session placed with worker
inference before the upgrade fails its next turn with the guidance above until
you reclaim it and dispatch again.

Before downgrading to a build that still runs worker-local inference, reclaim
every device placement while the current Gateway and node are running, then
restore the profile and node-local model configuration you need on the older
build. Do not leave active placements for an older Gateway to recover.

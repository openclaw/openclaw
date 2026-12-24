---
summary: "Writing config over the gateway API: config.get, config.patch, config.apply, and replacePaths"
title: "Config RPC (programmatic updates)"
sidebarTitle: "Config RPC (programmatic updates)"
read_when:
  - Writing config from tooling instead of by hand
  - Choosing between config.patch and config.apply
  - Handling baseHash, replacePaths, and deferred reload responses
---

## Config RPC (programmatic updates)

| Method                 | Use it to                                                                                                |
| ---------------------- | -------------------------------------------------------------------------------------------------------- |
| `config.schema.lookup` | Read the docs and constraints for one path. Agents should call this before editing a field.              |
| `config.get`           | Read the current redacted config and its `hash`.                                                         |
| `config.patch`         | Change part of the config with a JSON merge patch: objects merge, `null` deletes, arrays replace.        |
| `config.set`           | Replace the entire config. Takes only `raw` and `baseHash`.                                              |
| `config.apply`         | Replace the entire config, with the options below.                                                       |
| `update.run`           | Update OpenClaw and restart.                                                                             |
| `update.status`        | Check the last update and the running version. Needs admin scope, because it can include command output. |

`config.apply`, `config.patch`, and `update.run` are each limited to 30 requests per 60 seconds per device and IP. See [Rate limiting](/gateway/security/rate-limiting). Restarts are at least 30 seconds apart.

### Patch the config

```bash
openclaw gateway call config.get --params '{}'  # capture payload.hash
openclaw gateway call config.patch --params '{
  "raw": "{ channels: { telegram: { groups: { \"*\": { requireMention: false } } } } }",
  "baseHash": "<hash>"
}'
```

| Param            | Methods                                      | Description                                                                                                     |
| ---------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `raw`            | `config.patch`, `config.apply`, `config.set` | The patch or the full config, as JSON5 text.                                                                    |
| `baseHash`       | `config.patch`, `config.apply`, `config.set` | `hash` from `config.get`. Required once a config file exists. The write is refused if the config changed since. |
| `sessionKey`     | `config.patch`, `config.apply`               | Session linked to the change.                                                                                   |
| `note`           | `config.patch`, `config.apply`               | Note recorded with the change.                                                                                  |
| `restartDelayMs` | `config.patch`, `config.apply`               | Delay before a restart, if one is needed.                                                                       |
| `replacePaths`   | `config.patch`                               | Array paths that the patch may shrink, replace, or delete.                                                      |
| `response`       | `config.patch`                               | `"summary"` leaves the full config out of the response.                                                         |

### Remove array entries

The Gateway rejects a patch that removes array entries unless the exact array path is in `replacePaths`. This stops a truncated `config.get` result from wiping an allowlist or routing table.

- Use exact keys, such as `agents.entries.main.skills`. Parent paths and `*` do not cover the arrays below them.
- For arrays inside entries that merge by ID, use `[]`, such as `models.providers.custom.models[].input`.
- To delete an object, list every array it contains, including empty ones. To delete an array, list only its own path.
- To remove an agent, set `agents.entries.<agentId>` to `null`. List the arrays inside it too.

Arrays of objects with an `id` merge by ID unless you list their path in `replacePaths`. Entries you leave out stay unchanged.

### Read the response

- `changedPaths` lists the paths that changed, without values. It is `[]` when nothing changed.
- `billingRouteWarnings` appears when the change moves a model to a different billing route, such as from a subscription to a metered API key. It never blocks the write. `models.authSetApiKey` can return it too.

The response arrives after the active Gateway applies the change. It can wait for running plugin or channel work to finish.

With `gateway.reload.mode: "off"`, a change that needs no restart is saved and applies at the next restart. A change that needs one still schedules a restart, except when you make it with `openclaw config set`, `patch`, or `unset`: the CLI saves it and prints `Restart the gateway to apply.` CLI changes can also return `restartPending: true`, which means the Gateway is already restarting.

### Handle an UNAVAILABLE error

`UNAVAILABLE` can mean that the change was saved but not applied. Do not resend the same patch: it may return a no-op and does not apply the saved config.

1. Check `details.persistedConfig`. When present, it holds the saved, redacted `config` and its `hash`. Use that hash for your next write.
2. Follow the recovery step in the error: call `config.apply` or restart the Gateway.
3. After a restart, call `config.get` and check that `appliedConfigHash` matches `configRevisionHash`.

If a channel waits for running work before it reloads, `channels.status` says so in `statusIssues`, and so does `openclaw channels status`. Wait for the work to finish and check again.

See [Config hot reload](/gateway/configuration/hot-reload) for which changes need a restart.

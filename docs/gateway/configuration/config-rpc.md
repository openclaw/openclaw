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

For tooling that writes config over the gateway API, prefer this flow:

- `config.schema.lookup` to inspect one subtree (shallow schema node + child
  summaries)
- `config.get` to fetch the current snapshot plus `hash`
- `config.patch` for partial updates (JSON merge patch: objects merge, `null`
  deletes, arrays replace when explicitly confirmed with `replacePaths` if
  entries would be removed)
- `config.apply` only when you intend to replace the entire config
- `update.run` for explicit self-update plus restart and a passive outcome report; a running session resumes through the ordinary graceful-shutdown marker
- `update.status` to inspect the latest update restart sentinel and verify the running version after a restart

Agents should treat `config.schema.lookup` as the first stop for exact
field-level docs and constraints. Use [Configuration reference](/gateway/configuration-reference)
when they need the broader config map, defaults, or links to dedicated
subsystem references.

The built-in `gateway` tool dispatches config reads directly through the Gateway
that admitted the agent run, without opening a loopback WebSocket. Standalone
local agents use the Gateway client with their configured connection. Both paths use the same config handlers and read scopes.

<Note>
Control-plane writes (`config.apply`, `config.patch`, `update.run`) are
rate-limited to 30 requests per 60 seconds, per method, per
`deviceId+clientIp`; see [Rate limiting](/gateway/security/rate-limiting). Restart
requests coalesce and then enforce a 30-second cooldown between restart cycles.
`update.status` is read-only but admin-scoped because the restart sentinel can
include update step summaries and command output tails.
</Note>

Example partial patch:

```bash
openclaw gateway call config.get --params '{}'  # capture payload.hash
openclaw gateway call config.patch --params '{
  "raw": "{ channels: { telegram: { groups: { \"*\": { requireMention: false } } } } }",
  "baseHash": "<hash>"
}'
```

`config.patch` records explicitly supplied values in the config file even when
they equal the current runtime defaults. Unchanged runtime defaults stay omitted. Its
successful response includes `changedPaths`, the effective runtime paths changed
after validation and secret restoration, or `[]` for a no-op. Adding or removing
an empty section includes its path even when no service needs to reload. These paths contain
no configuration values; clients can use them to distinguish a channel change
from an unrelated write even when secret values are redacted.

Successful `config.set`, `config.patch`, and `config.apply` responses include
`billingRouteWarnings` when the write moved a configured model consumer to
another billing route: a metered API key, a subscription/OAuth or token
profile, or a CLI runtime's own credentials. Each entry is one line naming the
consumer path, the model, and the old and new route. The field is absent when
nothing moved, and older Gateways never send it. It is advisory and never
blocks the write. Every config write logs the same lines when it commits,
including writes from other methods such as `agents.update`, whose responses
do not carry the field. Changes to saved credentials alone are not compared
by config writes; `models.authSetApiKey` compares the moves that storing its
key causes and returns those lines in its own `billingRouteWarnings` field.

`config.patch` also accepts `response: "summary"` for callers that only need a
commit acknowledgment. It omits the full config from the response. A summary
for a change requiring no runtime reload work also omits the restart sentinel.
Clients that maintain an editable config draft, including the Control UI, keep
the default full response so they can adopt the committed revision without
losing pending edits. Validation, persistence, and runtime application complete
before acknowledgment in either mode.

Both `config.apply` and `config.patch` accept `raw`, `baseHash`, `sessionKey`,
`note`, and `restartDelayMs`. `baseHash` is required for both methods once a
config file already exists (a first write with no existing config skips the check).
A `note` adds text to the restart receipt. It does not request a message in the
main conversation. To request a restart notice in a conversation, pass its
`sessionKey`. Delivery still follows the channel's policy.

For hot-applied changes, these RPCs wait until the active Gateway applies the
exact write. Channel or plugin reloads may defer for unrelated active work.
Policy-only writes covered by a plugin's dynamic-read contract, such as Discord
allowlists and DM/group policies, publish without a channel restart or drain
wait. Writes that also contain restart-required settings remain one deferred
transaction. If
the file watcher takes over the same unapplied write during that wait, the RPC stays pending
through replay; persistence alone is not an application acknowledgment. If the watcher
already applied the exact saved source before the managed notification arrives, the
RPC acknowledges that completed application without resolving secrets or scanning
skills again. Shutdown,
supersession by different content, or failed application returns `UNAVAILABLE`
with recovery guidance. With
`gateway.reload.mode: "off"`, a write that needs no restart is acknowledged once
persisted and applies at the next restart; a write that needs a restart schedules one,
except a `config.patch` from a CLI client (`openclaw config set/patch/unset` routed
through the Gateway), which keeps the offline write's contract: it persists without
a restart and the CLI prints `Restart the gateway to apply.` Likewise, when a CLI
`config.patch` is accepted for a reloader restart (for example re-enabling reload after
deferred changes), it succeeds with `restartPending: true` instead of `UNAVAILABLE`, and
the CLI prints `The Gateway is restarting to apply it.`

When a committed write cannot finish runtime application, the error's
`details.persistedConfig` contains the redacted committed `config` and its public
`hash` when available. This receipt confirms persistence, not application. Clients
can preserve unrelated draft edits and use that revision for subsequent writes;
the usual `baseHash` check still rejects intervening changes. Retrying an unchanged
patch may return a no-op, which does not reapply the saved config. Follow the error's
`config.apply` or restart guidance to recover application. Publication failures
with a rollback outcome do not include this receipt.

`channels.status` reports active-work deferrals in `statusIssues`, alongside
channel policy diagnostics shown in the Control UI and `openclaw channels status`.
`channels.start` also returns a diagnostic when that channel's reload is deferred;
manual stop/start continues to use the published runtime configuration. Wait for
active work to finish and refresh status. These diagnostics describe deferred
channel reloads, not every persisted-but-unapplied configuration state.

Once a reload has committed, it finishes its model and channel work before a
newer config is applied. If `config.patch`, `config.apply`, or `config.set` returns
`UNAVAILABLE` saying the Gateway was updated but still needs a recovery restart,
the write was saved. A later edit can cancel a deferred restart. If no restart
is scheduled, restart the Gateway manually. After restart, run `config.get` and
check that `appliedConfigHash` matches `configRevisionHash`.

`config.patch` also accepts `replacePaths`, an array of config paths whose array
replacement or deletion is intentional. If a patch removes existing array entries
or deletes an array, the Gateway rejects the write unless that exact array path
appears in `replacePaths`. Deleting a containing object requires its contained
array paths, including empty arrays. Deleting a whole array requires only its own
path, not paths to arrays nested inside its entries. Use exact record keys, such
as `agents.entries.main.skills`. For ID-merged entry updates, nested array paths
use `[]`, such as `models.providers.custom.models[].input`. Parent paths and `*`
wildcards do not authorize descendant arrays. This prevents truncated
`config.get` snapshots from silently clobbering routing or allowlist arrays. Use
`config.apply` when you intend to replace the full config.

For keyed agent rosters, setting an existing `agents.entries.<agentId>` entry to
`null` in a revision-checked patch authorizes removing that entry. Multiple entries
can be removed together; omitted siblings stay unchanged.
Arrays inside removed entries still require their exact `replacePaths` acknowledgments.

Arrays of objects with stable `id` fields merge by ID unless their path appears
in `replacePaths`. These updates preserve authored fields in untouched entries;
runtime defaults, such as model catalog compatibility and context budgets, are
not saved into sibling entries. Explicitly configured values remain authoritative.

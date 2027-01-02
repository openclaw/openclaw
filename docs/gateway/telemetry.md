---
summary: "What OpenClaw sends about your installation, how to see it, and how to turn it off"
title: "Usage telemetry and update checks"
read_when:
  - Checking what OpenClaw sends and what the receiver stores
  - Deciding whether to share anonymous feature statistics
  - Enabling or disabling anonymous feature statistics
  - Disabling all automatic update-check requests
---

OpenClaw can send four kinds of data about your installation:

| Data                                                         | Default | Contents                                                                                                     |
| ------------------------------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------ |
| [Daily update check](#daily-update-check)                    | On      | OpenClaw version, operating system, Node.js version, CPU architecture, and whether the Gateway or CLI asked. |
| [Installation count](#identifier-free-installation-counting) | On      | A count with no identifier or version.                                                                       |
| [Update outcome](#update-outcomes)                           | On      | Whether an update worked, with versions and an error category.                                               |
| [Feature statistics](#optional-feature-statistics)           | **Off** | Configured channels, providers, and public plugins, and a session count.                                     |

None of them contain messages, prompts, model names, credentials, file paths, or an identifier for you or your machine. Turning off feature statistics does not disable any OpenClaw features. Turning off the daily update check also stops automatic updates. This page does not cover requests to your model providers and channels.

The hosted service publishes a [collection disclosure](https://telemetry.openclaw.ai/).

## Telemetry controls

| To stop                                                                        | Use                                                                                                            | What stays on                                                                                     |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| All four kinds of data above                                                   | `update.checkOnStart: false`, `OPENCLAW_NO_AUTO_UPDATE=1`, or [Nix mode](/install/nix#telemetry)               | Manual updates and hosted model catalog downloads. Automatic update checks and installs stop too. |
| Feature statistics and installation counts                                     | `openclaw telemetry off`, `telemetry.enabled: false`, or `DO_NOT_TRACK=1`                                      | The daily update check, its approximate location, and update outcomes.                            |
| ClawHub install reporting, download source labels, and plugin search analytics | `CLAWHUB_DISABLE_TELEMETRY=1` in each process that uses ClawHub. See [ClawHub telemetry](/clawhub/telemetry).  | Searches and downloads still contact ClawHub.                                                     |
| Hosted model catalog downloads                                                 | `models.catalogRefresh.enabled: false`. See [Hosted catalog updates](/concepts/models#hosted-catalog-updates). | Everything above.                                                                                 |
| OpenTelemetry exports that you set up                                          | See [Disable OpenTelemetry export](/gateway/opentelemetry/setup#disable)                                       | Everything above.                                                                                 |
| OpenClaw website analytics                                                     | See the [website privacy policy](https://openclaw.ai/privacy)                                                  | Everything above.                                                                                 |

You cannot keep the hosted update check and turn off only its analytics record. Opting out does not delete past records. To set these controls in a container or in Nix, see [Docker Compose](/install/docker/environment-variables#telemetry) and [Nix](/install/nix#telemetry).

## Inspect what is sent

```bash
openclaw telemetry show
```

It shows whether feature statistics are on and why, the endpoint, the last successful check, and a local preview of the request. It sends nothing. Add `--json` for machine-readable output.

With feature statistics on, the plugin list and count can differ from what the Gateway sends. The Gateway reports enabled plugins loaded when it sends the request. Without an active plugin registry, the CLI uses plugin manifests and your configuration to determine which plugins are enabled. This lets you preview the request even when the Gateway is stopped.

The preview does not include update outcomes or the location that the service adds.

## Daily update check

Once a day, OpenClaw asks whether a newer version exists:

```http
GET https://telemetry.openclaw.ai/api/latest-version
User-Agent: openclaw/2026.8.2 (darwin; node/26.0.1; arm64; gateway)
```

The request has no body and no identifier. The service replies with the latest version and sometimes a short note, which OpenClaw shows in its update notice. If the check fails, OpenClaw keeps working.

To use your own server, set `OPENCLAW_TELEMETRY_ENDPOINT` to its full URL. The server source is at [openclaw/telemetry](https://github.com/openclaw/telemetry). Your server's own storage rules then apply.

## Identifier-free installation counting

If the server supports it, OpenClaw sends at most one extra request per day so that installations can be counted:

```http
POST https://telemetry.openclaw.ai/api/latest-version
User-Agent: openclaw-installation-count/1
OpenClaw-Installation-Count: 1;20688;31
```

The numbers are the protocol version, the server's day number, and the days since this installation was last counted, up to 31. The request has no body, version, platform, or identifier.

The service keeps daily totals only, not a history for each installation. The totals are an estimate of installations, not of people or active use.

<a id="cloudflare-derived-request-geography" />

## Approximate location

Cloudflare adds an approximate location to each recorded update check: country, region code, city, and time zone. This happens even with `DO_NOT_TRACK` set. The service does not store IP addresses or precise coordinates in analytics. Records are kept for **three months**.

<a id="optional-feature-statistics" />

## Optional anonymous feature statistics

Feature statistics are **off by default**. Interactive setup may ask once, with **No thanks** selected. When they are on, the daily request becomes a `POST` like this one:

```json
{
  "schema": 1,
  "version": "2026.8.2",
  "platform": "darwin-arm64",
  "node": "26.0.1",
  "surface": "gateway",
  "features": {
    "channels": ["discord", "telegram"],
    "providerFamilies": ["anthropic", "openai"],
    "plugins": ["codex", "diagnostics-otel"],
    "pluginsEnabled": 9,
    "sessionsLast24h": 14
  }
}
```

| Field                       | Meaning                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------- |
| `schema`                    | Payload format version, currently `1`.                                                            |
| `version`                   | Installed OpenClaw version.                                                                       |
| `platform`                  | Operating system and CPU architecture.                                                            |
| `node`                      | Running Node.js version.                                                                          |
| `surface`                   | Request surface: `gateway` or `cli`; the CLI preview uses `gateway`.                              |
| `features.channels`         | Configured, not explicitly disabled channel IDs backed by public plugins in the inventory.        |
| `features.providerFamilies` | Public provider IDs from configuration, auth profiles, and configured model references.           |
| `features.plugins`          | Public plugin IDs from the enabled inventory, sorted alphabetically.                              |
| `features.pluginsEnabled`   | Total plugins in that inventory, including plugins not named in `features.plugins`.               |
| `features.sessionsLast24h`  | Retained session-creation events timestamped within the preceding 24 hours, not session activity. |

Private plugins are never named. The reports do not show whether you used a plugin, channel, or provider.

<a id="what-is-never-collected" />

### What is not sent or stored

The update check and feature statistics never include message content, prompts, model names, API keys, credentials, secret references, file paths, hostnames, or account, user, installation, or machine identifiers.

The hosted service does not store IP addresses, coordinates, postal codes, or hardware details in analytics. Cloudflare processes connection IP addresses, and the service uses them briefly for rate limiting.

<a id="turn-feature-statistics-on-or-off" />

## Turn anonymous feature statistics on or off

```bash
openclaw telemetry on
openclaw telemetry off
```

Or set it in config:

```json5
{
  telemetry: {
    enabled: false,
  },
}
```

`DO_NOT_TRACK=1` (or `true`) turns off feature statistics and installation counting even when `telemetry.enabled` is `true`. See [Telemetry controls](#telemetry-controls) for what stays on.

## Update outcomes

After an update succeeds, fails, or rolls back, OpenClaw can send one report. This is **on by default** and only happens if the server supports it.

A report contains:

- the OpenClaw versions before and after, and the version now running
- operating system, architecture, install method, and update channel
- a rough duration
- the check result, the failed stage, an error category, and whether it rolled back

It does not contain identifiers, exact times, location, logs, paths, commands, config, plugins, providers, models, or error text. Development builds are not named.

Reports are not retried, and at most one is sent per hour. A failed report does not affect the update. Records are kept for three months.

Only the [full opt-out](#telemetry-controls) stops these reports. `openclaw telemetry off` and `DO_NOT_TRACK` do not.

## Automated environments

When the `CI` environment variable is set, OpenClaw sends nothing to the hosted service. With a custom `OPENCLAW_TELEMETRY_ENDPOINT`, the daily check still runs in CI, but update outcomes do not.

## Disable every automatic update request

```json5
{
  update: {
    checkOnStart: false,
  },
}
```

`OPENCLAW_NO_AUTO_UPDATE=1` does the same. Both also stop automatic updates, even when `update.auto.enabled` is `true`. You can still update manually.

## Related

- [Telemetry configuration](/gateway/config-observability#telemetry)
- [Update configuration](/gateway/config-runtime#update)
- [OpenTelemetry export](/gateway/opentelemetry)

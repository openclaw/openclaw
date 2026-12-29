---
summary: "`plugins marketplace` entries, list, and refresh, plus feed profiles and checksums"
title: "Marketplace feeds"
read_when:
  - You want to browse, list, or refresh an OpenClaw marketplace feed
  - You are configuring a signed feed profile or pinning a feed payload checksum
---

Browse a marketplace, or refresh the saved copy of a hosted feed.

## Marketplace

```bash
openclaw plugins marketplace entries --offline
openclaw plugins marketplace entries
openclaw plugins marketplace list <source>
openclaw plugins marketplace refresh
openclaw plugins marketplace refresh --expected-sha256 <sha256> --json
```

| Command         | Effect                                                                                                                |
| --------------- | --------------------------------------------------------------------------------------------------------------------- |
| `entries`       | List plugins from the hosted OpenClaw feed. If the feed is not reachable, uses the last saved copy or bundled data.   |
| `list <source>` | List plugins in one marketplace: a local path, a `marketplace.json` file, a GitHub `owner/repo` or URL, or a git URL. |
| `refresh`       | Download the hosted feed and save it. Reports whether it used hosted, saved, or bundled data.                         |

`refresh`, and `entries` without `--offline`, need the Gateway to be stopped.

| Flag                         | Applies to           | Effect                                                                                    |
| ---------------------------- | -------------------- | ----------------------------------------------------------------------------------------- |
| `--offline`                  | `entries`            | Read the saved copy. Works while the Gateway runs.                                        |
| `--feed-profile <name>`      | `entries`, `refresh` | Use this configured feed profile.                                                         |
| `--feed-url <url>`           | `entries`, `refresh` | Use this feed URL. It must not contain credentials, a query, or a fragment.               |
| `--expected-sha256 <sha256>` | `refresh`            | Fail unless a fresh download matches this checksum (`sha256:<hex>` or 64 hex characters). |
| `--json`                     | all                  | JSON output.                                                                              |

### Signed feeds

A custom signed profile should declare `feedId`. OpenClaw then rejects a validly signed document that
belongs to another feed. Get public keys from a trusted release or operator, never from the feed host.

The built-in `clawhub-public` profile does not yet include ClawHub's public key, so it does not
authorize installs as a signed feed.

## Related

- [Plugins CLI](/cli/plugins)
- [Install plugins](/cli/plugins/install)

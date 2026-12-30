---
summary: "Resolve a connecting client's IP address to a coarse city using a locally cached database, with no per-lookup third-party calls"
read_when:
  - You want to see where the people using your Gateway are connecting from
  - You are choosing or replacing the IP-geolocation database and need its license terms
  - A location is missing, wrong, or stuck and you need to know which layer failed
title: "Geolocation plugin"
---

The bundled `geolocation` plugin turns a connecting client's IP address into a coarse city. It ships with OpenClaw, downloads its database on first use, and answers entirely from that local copy, so a lookup never sends an address to a third party.

The Control UI uses it to label the devices on a person's [Activity](/concepts/presence) card. The `presence` tool uses it when the agent requests `include: ["location"]`. The plugin does not store results, and OpenClaw does not use them for authorization.

## Quickstart

The plugin is bundled and active by default. To see it work, open **Activity**, pick a person, and look at their device row. A remote client shows its address and the resolved city:

```
openclaw-control-ui  MacIntel · 8.8.8.8 · Europe/Vienna  Mountain View, California ⓘ
```

The first view after a fresh install shows no city while the database downloads. The row fills in when it is ready. To check the plugin directly:

```bash
curl -s "http://127.0.0.1:18789/plugins/geolocation/lookup?ip=8.8.8.8" -H "Authorization: Bearer <GATEWAY_TOKEN>"
```

```json
{
  "found": true,
  "city": "Mountain View",
  "region": "California",
  "country": "United States",
  "countryCode": "US",
  "attribution": { "text": "IP Geolocation by DB-IP", "url": "https://db-ip.com" }
}
```

Use a public address. Reserved ranges such as `203.0.113.0/24` return
`"found": false`. The first call also downloads the database and can take up to a
minute.

The HTTP lookup requires `operator.read`, or an implying `operator.write` or
`operator.admin` scope. If the caller's effective scope grant lacks read access,
the endpoint returns HTTP `403` with `{"error":"operator.read scope required"}`
before validating or looking up the address. Use a credential with read access or
ask a Gateway administrator to grant `operator.read`.

### Gateway lookup

Authenticated callers with `operator.read` can use `geolocation.lookup` with
`{"ips":["8.8.8.8"]}`. A request accepts at most 200 IPv4 or IPv6 addresses and
returns one entry per distinct address in `results`. Each entry includes `ip`,
`status` (`found`, `not-found`, or `unavailable`), the available place fields, and
`attribution`.

If the plugin is disabled or the database is unavailable, presence still works and
reports location as unavailable.

## Why some clients never show a location

A location appears only when the Gateway recorded a public address for that client:

- **Loopback, SSH tunnel, or local port forward:** the Gateway records no address.
- **Tailscale or LAN:** the address is private, so the database has no entry for it.
- **Mobile carrier, VPN, or corporate network:** the location is the operator's exit point, not the person.

The device row also shows the time zone that the client reports. Treat the city as a hint and the time zone as the more reliable signal. See [Presence](/concepts/presence).

## Configuration

Every option is optional.

| Option            | Default                       | Purpose                                                              |
| ----------------- | ----------------------------- | -------------------------------------------------------------------- |
| `databaseUrl`     | monthly DB-IP City Lite build | MMDB source. `{yyyy}` and `{mm}` expand to a release month.          |
| `attributionText` | `IP Geolocation by DB-IP`     | Credit shown next to every result.                                   |
| `attributionUrl`  | `https://db-ip.com`           | Link target for the credit.                                          |
| `refreshDays`     | `30`                          | How stale the cached database may get before it is downloaded again. |

```json5
{
  plugins: {
    entries: {
      geolocation: {
        config: {
          refreshDays: 7,
        },
      },
    },
  },
}
```

If the build for the current month is not published yet, the plugin uses the previous month.

### Using a different database

Set `databaseUrl` together with both attribution fields, so that the credit matches the data:

```json5
{
  plugins: {
    entries: {
      geolocation: {
        config: {
          databaseUrl: "https://example.internal/geoip/city.mmdb",
          attributionText: "IP data by Example",
          attributionUrl: "https://example.internal",
        },
      },
    },
  },
}
```

Any MaxMind-format city database works, including a self-hosted mirror or a commercial build you license.

## Data license

The default database is **DB-IP City Lite**, licensed **CC BY 4.0**. That license requires attribution, so every response and every displayed location includes the credit. The license applies to your deployment's use of the data, not to OpenClaw itself.

Expect city-level accuracy in the 55-80% range, and worse for the mobile, VPN, and CGNAT cases above.

## How the database is managed

The plugin downloads the database into `<state-dir>/geolocation/` on the first lookup of a public address, and again when the file is older than `refreshDays`. A Gateway reached only over loopback, a tunnel, a LAN, or a tailnet never downloads it.

If a download fails or the file is invalid, the plugin keeps using the previous copy and logs a warning.

## Troubleshooting

**No location on any device row.** Either the Gateway recorded no address, or every address is private. This is normal for tunnels, LANs, and tailnets.

**Every lookup returns 503.** The database is unavailable: it is still downloading, or every download URL failed. Look in the Gateway log for `geolocation: downloaded` or a `geolocation database download failed` line that names each URL. If the Gateway has no outbound network access, point `databaseUrl` at an internal mirror.

**A `found: false` answer.** The database has no entry for that address. This is not a failure.

**A wrong city.** Confirm the address is the person's, not a VPN or carrier exit. If it is genuinely wrong, DB-IP accepts corrections, or point `databaseUrl` at a commercial database with better coverage.

## Related

- [Presence](/concepts/presence) — how connect records the address and time zone this plugin reads
- [Manage plugins](/plugins/manage-plugins) — enabling, disabling, and configuring bundled plugins
- [Trusted proxy auth](/gateway/trusted-proxy-auth) — how the Gateway determines a client address behind a proxy

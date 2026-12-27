---
name: homer-dashboard-extension
description: When extending the Homer homelab dashboard with groups/tiles or linking new LAN services, edit config safely, add icons/status probes, and verify DNS + render.
---

# Extending the Homer homelab dashboard

Goal: new service groups/tiles appear in the live dashboard with working links and icons, without breaking the existing layout or status probes. Success = live config parses, served config contains the new entries, and the rendered page (browser DOM) shows them.

## Locate and access (verify before editing)

- Current deployment: Homer runs in LXC 105 on Proxmox `pve` (<lan-ip>), served at <lan-ip>:8010 by a custom `/opt/homer/homer_server.py` (static files + same-origin `/_health/<id>` probes). Config: `/opt/homer/assets/config.yml`. Reach it via `ssh pve-borg-ui` then `pct exec 105 -- …`; transfer files with a tar pipe through `pct exec 105 -- tar x -C …`.
- Read the live config first; the workspace copy `artifacts/homer-config.yml` is a sync artifact, not the source of truth. Back up `config.yml` (`.bak-<tag>`) before any edit.

## Config structure trap

- `config.yml` ends with top-level `defaults:` and `columns:` keys AFTER the `services:` list. Appending a new group at end-of-file lands outside `services` and breaks YAML. Insert new group blocks immediately BEFORE the `defaults:` line (e.g. python stdlib line splice), then validate by parsing the served config (`curl …/assets/config.yml` + YAML parse) and checking group/tile counts.
- Homer is an SPA: the page HTML does not contain tile links. Verify rendering with a browser snapshot/DOM query for the group heading and link URLs (and a screenshot if asked); curl of config.yml alone proves serving, not rendering.
- YAML-only changes need no service restart (config is fetched per page load). Changes to `homer_server.py` need a homer service restart.

## Tiles, icons, status chips

- Match the existing tile style: name, subtitle, tag, url, `target: _blank`, and `logo: assets/tools/<file>.svg`.
- Status chips (`type: Ping` + `endpoint: http://<lan-ip>:8010/_health/<id>`) only work for ids present in the fixed allowlist inside `homer_server.py`. Adding probes means editing that allowlist and restarting homer; if the task is config-only, add plain link tiles WITHOUT type Ping and report the missing chips as an optional follow-up.
- Icons: reuse local SVGs in `assets/tools/`; sources are homarr-labs/dashboard-icons (Apache-2.0, license file already in tools/) and simple-icons (CC0). Slug names differ from product names (node-red not nodered, anything-llm not anythingllm; some products have no icon at all) — probe candidate URLs, keep a license note for new sources, and fall back to a FontAwesome `icon:` class when no SVG exists. Never put secrets in config.yml (it is served unauthenticated).

## LAN DNS for new service hostnames

- Pi-hole v6 runs in LXC 108 „PiHoleV1" on serenity (<lan-ip>), IP <lan-ip>; reach via `ssh root@<lan-ip>` then `pct exec 108 -- …`.
- Wildcard records: `custom.list` holds plain A records only. For `*.domain` add ONE line to `/etc/pihole/pihole.toml`: `misc.dnsmasq_lines = ["address=/domain/<ip>"]` (back up the toml first). FTL reloads the config automatically; verify with `dig +short <any-sub>.domain @<lan-ip>` for several subdomains and `systemctl is-active pihole-FTL`.
- Clients with hardcoded public DNS (the gateway host itself uses 8.8.8.8/1.1.1.1) will not resolve LAN-only domains; that is expected, not a record failure. Note it instead of touching client configs.
- If the new services use a private/internal TLS CA, remind the owner that browsers show certificate warnings until the CA root is imported; keep the export path/import instructions in the project plan rather than weakening TLS.

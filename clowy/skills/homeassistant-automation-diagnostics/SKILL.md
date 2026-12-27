---
name: homeassistant-automation-diagnostics
description: Diagnose broken Home Assistant automations and blueprints over SSH/API, identify missing prerequisites and auth blocks, and verify without blind edits.
---

# Home Assistant automation diagnostics

Use this workflow when a Home Assistant automation or blueprint stops behaving correctly.

1. Retrieve the Home Assistant SSH/API credential from the approved password manager and never print it, because HA credentials must not enter chat, logs, or notes.
   - If the Bitwarden/Vaultwarden CLI reports that a server change requires logout, check its status, log out only the local CLI client, then retry the item lookup; this does not log out the user's browser session.
   - Prefer the existing HA SSH add-on when available: test root@<lan-ip> with password authentication and run a harmless identity check such as hostname.

2. Check reachability before diagnosing authentication, because a reachable web service and a valid authenticated session are separate facts.
   - Run curl -sS -i --max-time 8 http://<lan-ip>:8123/auth/providers and record the HTTP status.
   - If HA HTTP/API endpoints return 403, inspect /config/ip_bans.yaml over SSH and check whether the gateway address is banned; do not remove bans or restart HA without explicit authorization.

3. Locate the automation and its blueprint reference before changing anything, because UI names do not prove which YAML or blueprint is executing.
   - Search /config/automations.yaml for the exact alias with grep -Rni 'AUTOMATION NAME' /config.
   - Inspect the complete automation block and the referenced blueprint file under /config/blueprints/automation/.
   - Check the blueprint version and its documented prerequisites from the local file.

4. Compare blueprint prerequisites with registered config entries and entities, because a blueprint can load while remaining functionally degraded.
   - Query config entries with jq -r '.data.entries[] | [.domain,.title,.entry_id] | @tsv' /config/.storage/core.config_entries.
   - Query entities with jq -r '.data.entities[] | [.entity_id,.platform,.config_entry_id] | @tsv' /config/.storage/core.entity_registry.
   - For uptime-dependent blueprints, confirm a config-entry domain uptime and an uptime entity such as sensor.uptime; an unrelated device uptime sensor does not satisfy a blueprint that uses integration_entities('uptime').

5. Inspect current and retained logs for the blueprint logger and exact warning text, because generic HA warnings can be unrelated.
   - Use ha core logs --lines 2000 | grep -Ei 'blueprint|AUTOMATION NAME|error|warning' and, when needed, /config/home-assistant.log.old for retained history.
   - Distinguish prerequisite warnings from unrelated Bluetooth, MQTT, frontend, or custom-integration warnings.

6. Make the smallest authorized fix through the supported HA UI/API, because editing .storage or blueprint files directly can corrupt HA state.
   - For a missing built-in integration, add it through Settings → Devices & services → Add integration.
   - For a blocked API login, repair the HA login/proxy/IP-ban issue first; do not treat successful root SSH as proof that the HA web login works.
   - Back up the affected YAML/config before any authorized edit and validate/reload through Home Assistant's supported mechanism.

7. Verify the fix from both configuration and runtime evidence, because a visible integration alone does not prove the automation is healthy.
   - Confirm the expected config-entry domain and entity with the jq queries above.
   - Re-check the current HA log for absence of the specific blueprint warning.
   - Confirm both automation aliases remain present and enabled; do not claim success from a configuration file alone.

8. Record a concise result using context → evidence → decision → verification → open tasks, and omit passwords, tokens, private keys, and raw unrelated logs.

Standing preferences: keep diagnostics read-only until explicitly authorized; preserve existing HA configuration; do not restart or edit automations blindly; document relevant work in the Obsidian vault.

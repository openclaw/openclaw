---
name: homeassistant-zigbee-diagnostics
description: When Home Assistant Zigbee devices fail, migrate Z2M to ZHA, or rename devices, use read-only diagnostics, authenticated registry updates, and verification.
---

# Home Assistant Zigbee diagnostics

Keep the first pass read-only, because Zigbee changes can orphan or require re-pairing devices. Before concluding SSH is unavailable, inspect `~/.ssh/config` and the HA access note, then test the documented alias. If HAOS runs as a Proxmox VM, test the documented Proxmox SSH alias, confirm the VM ID and guest name with `qm list` and `qm guest cmd <VMID> get-host-name`, and inspect whether QEMU Guest Agent execution is available. If ordinary SSH still fails, use the authenticated Proxmox `agent/exec` path only to inspect or invoke the Supervisor-managed Terminal & SSH app. Do not change add-on options or restart services unless the user authorizes access setup. When authorized, create a dedicated Ed25519 key, read existing add-on options without exposing password/token values, merge the new public key while preserving every existing option, apply it through the Supervisor API from an authorized app container, restart only the SSH app, and verify `ssh -i <key> root@<HA-IP> 'hostname; ha core info'`. Never print or document runtime tokens or passwords.

1. Verify the host and add-on before changing anything:
   ssh homeassistant 'ha core info; ha addons info 45df7312_zigbee2mqtt'
   Confirm the Zigbee2MQTT add-on is started and record its version.

2. Read the recent Zigbee2MQTT log and filter for transport, MQTT, coordinator, and route failures:
   ssh homeassistant 'ha addons logs 45df7312_zigbee2mqtt 2>&1 | grep -Ei "(error|warn|failed|timeout|disconnect|adapter|coordinator|NwkRoute|ApsNoAck|ZCL)" | tail -220'
   Treat NwkRouteDiscoveryFailed, ApsNoAck, and No ZCL response as mesh/path evidence; treat ECONNRESET or ECONNREFUSED as MQTT/transport evidence.

3. Confirm the coordinator and RF channel without printing credentials:
   ssh homeassistant 'grep -E "^(serial:|  port:|  adapter:|advanced:|  channel:)" /homeassistant/zigbee2mqtt/configuration.yaml'
   Compare Zigbee channel to the Omada 2.4-GHz channel before proposing a channel change.

4. Use the Home Assistant host data paths read-only:
   - Zigbee2MQTT configuration: /homeassistant/zigbee2mqtt/configuration.yaml
   - Zigbee2MQTT database: /homeassistant/zigbee2mqtt/database.db
   - Home Assistant entity registry: /config/.storage/core.entity_registry
   Never edit these files directly during diagnosis.

5. For a named device, resolve its IEEE address from the entity registry and correlate it with logs and last_seen. A device can publish availability online while still failing ZCL commands, so verify command responses rather than trusting availability alone.

6. Restart Zigbee2MQTT only when explicitly requested:
   ssh homeassistant 'ha addons restart 45df7312_zigbee2mqtt'
   Verify state started, adapter discovery, coordinator firmware, zigbee-herdsman started (resumed), and Zigbee2MQTT started.

7. Do not delete or force-remove devices unless explicitly requested. Normal removal may require the device to respond; after explicit confirmation, an unreachable device can be removed through the Zigbee2MQTT bridge request with its IEEE address and force true, then discovery entities must be verified as cleared.

8. Keep conclusions evidence-based: distinguish MQTT outages, coordinator/USB faults, RF interference, missing routers, powered-off devices, and device-specific ZCL failures. Do not claim a mesh repair without a successful command/response after the suspected fault is addressed.

Before remote commands, prefer the configured `homeassistant` SSH alias and use BusyBox-compatible commands because Home Assistant OS may not provide GNU `find`, Python, or `rg`; use `ls`, `grep`, `jq`, `sqlite3`, and bounded `sed` instead.

For a named Home Assistant scene, inspect `/config/scenes.yaml` read-only and verify every referenced `light.*` entity against `/config/.storage/core.entity_registry`; distinguish a scene YAML definition from stale Matter/backup mirror data before proposing a rename. Also query the live frontend state for all `scene.*` entities and compare `entity_id`, `attributes.friendly_name`, and the YAML `name`, because a scene’s displayed name can differ from its entity ID and its YAML label. Before an explicitly requested scene repair, stop Home Assistant, create a same-host copy such as `/config/scenes.yaml.before-scene-fix-YYYYMMDD.yaml`, edit only unambiguous old-to-new entity mappings, run `ha core check`, and start Home Assistant again. Verify after startup through the live frontend state that the target scene exists, has the intended friendly name, and lists only current light entities; record the backup path.

After any explicitly requested Zigbee2MQTT restart, check both add-on startup markers and device availability; an `online` availability message alone is not proof that a light accepts commands, so require a successful ZCL state/brightness response before calling it repaired.

For a Zigbee2MQTT-to-ZHA migration, stop the old coordinator owner before starting ZHA, preserve a rollback archive and coordinator backup, and use the official ZHA backup-migration dialog rather than resetting and re-pairing devices; verify that the dialog accepted the backup before continuing. After ZHA loads, verify each affected light’s active entity platform and test a direct `light.turn_on` response before diagnosing the group or automation. If old MQTT entities remain, inspect their HA states and registry platform/unique IDs, then inspect current dashboards, groups, scenes, and automations for references to those legacy entity IDs. If the broker has a retained database, inspect retained discovery topics read-only (for Mosquitto use `mosquitto_db_dump --json <db>` and correlate retained-message store IDs with base-message topics); never purge retained topics until their entity references are identified and a broker backup is made. Treat stale MQTT UI references separately from a direct ZHA no-response, since one does not prove or rule out the other.

For migrated ZHA device names, compare the complete old Z2M IEEE/name mapping with the current ZHA device registry, and use manufacturer/model as a second identity check because devices may appear in later discovery passes. Change only unambiguous matches, then use the authenticated Home Assistant WebSocket from the logged-in frontend: `hass.callWS({type:"config/device_registry/update", device_id:<id>, name_by_user:<exact name>})`. Query `config/device_registry/list` afterward and require the returned `name_by_user` value to match exactly, including Unicode; do not treat a successful update response or an immediate `.storage` file read alone as sufficient. Reconcile the full list again before declaring devices unresolved, and leave devices without an unambiguous IEEE/name/model match unchanged.

After registry updates, verify the complete mapping through the same WebSocket list and record unresolved devices separately; check entities, automations, scenes, and groups before retiring Zigbee2MQTT.

Standing preferences: preserve device data, make no unrequested Home Assistant or Zigbee configuration changes, and report affected device names and IEEE addresses without exposing credentials.
---
summary: "Recovering from a rejected config and reading gateway check warnings"
title: "Config validation and checks"
sidebarTitle: "Config validation and checks"
read_when:
  - The Gateway rejected an invalid config and you need the recovery path
  - You need to know what the `.rejected`, `.bak`, and last-known-good copies hold
  - Gateway check warnings appear in status or doctor output
---

## Gateway rejected invalid config

Use when Gateway startup fails with `Invalid config` or hot reload logs say it skipped an invalid edit.

The Gateway does not start with an invalid config. At startup it first updates the legacy keys it can migrate safely. It does not do this for configs that use `$include`, are managed by Nix, or were written by a newer OpenClaw version. If the config is still invalid, run `openclaw doctor --fix`. If Nix or another tool manages your config, update it there and restart instead. While the Gateway is running, an invalid edit is skipped and the current config stays active.

```bash
openclaw logs --follow
openclaw config file
openclaw config validate
openclaw doctor
```

Look for:

- `Invalid config at ...`
- `config reload skipped (invalid config): ...`
- `Config write rejected: ...`
- `openclaw.json.rejected.*`: a change that OpenClaw refused to save.
- `openclaw.json.clobbered.*`: your broken file, saved by `doctor --fix` before it repaired the config. The latest 32 are kept.

<AccordionGroup>
  <Accordion title="What happened">
    - **At startup:** automatic migration was not enough, so the Gateway refuses to start and suggests `openclaw doctor --fix`.
    - **While running:** an invalid edit is ignored.
    - **When OpenClaw saves config:** an invalid or destructive change is refused and saved as `.rejected.*`.
    - **With `openclaw doctor --fix`:** Doctor updates legacy keys, removes text before the JSON, or restores the last working config. If it cannot save a `.clobbered.*` copy first, it changes nothing. Fix the storage problem and retry.

  </Accordion>
  <Accordion title="Inspect and repair">
    ```bash
    CONFIG="$(openclaw config file)"
    ls -lt "$CONFIG".clobbered.* "$CONFIG".rejected.* 2>/dev/null | head
    diff -u "$CONFIG" "$(ls -t "$CONFIG".clobbered.* 2>/dev/null | head -n 1)"
    openclaw config validate
    openclaw doctor
    ```
  </Accordion>
  <Accordion title="Common signatures">
    - `.clobbered.*` exists → Doctor repaired the config and kept your broken version.
    - `.rejected.*` exists → OpenClaw refused to save a change.
    - `Config write rejected:` → the change was invalid, or would have removed a lot of the config.
    - `config reload skipped (invalid config):` → your edit is invalid and was ignored.
    - `Invalid config at ...` → the Gateway did not start.
    - `gateway-mode-missing-vs-last-good` or `size-drop-vs-last-good:*` → the config lost `gateway.mode` or a lot of its size compared with the last working config. With `Config write rejected:`, the change was not saved. With `promotion skipped`, your edit can be in use and the previous good copy was kept.
    - `Config last-known-good promotion skipped` → the config contains redacted secrets such as `***` (put the real values back), or it lost a lot compared with the last working config. If you did not make that change, open the copy named in the message, check that it has your settings, and copy it back.

  </Accordion>
  <Accordion title="Fix options">
    In an interactive terminal, startup can offer to run the repair for you.

    1. Run `openclaw doctor --fix`.
    2. Copy only the intended keys from `.clobbered.*` or `.rejected.*`, then apply them with `openclaw config set` or `config.patch`.
    3. Run `openclaw config validate` before restarting.
    4. If you edit by hand, keep the full JSON5 config, not just the partial object you wanted to change.

  </Accordion>
</AccordionGroup>

Related:

- [Config](/cli/config)
- [Configuration: hot reload](/gateway/configuration#config-hot-reload)
- [Configuration: strict validation](/gateway/configuration#strict-validation)
- [Doctor](/gateway/doctor)

<a id="gateway-probe-warnings" />

## Gateway check warnings

Use when `openclaw gateway probe` reaches something, but still prints a warning block.

```bash
openclaw gateway probe
openclaw gateway probe --json
openclaw gateway probe --ssh user@gateway-host
```

Look for:

- `warnings[].code` and `primaryTargetId` in JSON output.
- Whether the warning is about SSH fallback, multiple gateways, missing scopes, or unresolved auth refs.

Warning meanings:

- `ssh_tunnel_failed` → the SSH tunnel failed. The command still tried direct connections.
- `multiple reachable gateway identities detected` → more than one Gateway answered, or OpenClaw could not tell whether they are the same one.
- `probe_scope_limited` → connected, but without permission to read details. Pair the device or use credentials with `operator.read`.
- `Gateway accepted the WebSocket connection, but follow-up read diagnostics failed` → the Gateway is reachable, but its diagnostics failed or timed out. Compare `connect.ok` and `connect.rpcOk` in the `--json` output.
- `Capability: pairing-pending` or `gateway closed (1008): pairing required` → the gateway answered, but this client still needs pairing/approval before normal operator access.
- Unresolved `gateway.auth.*` / `gateway.remote.*` SecretRef warning text → the command could not read the credential for that target.

Related:

- [Gateway](/cli/gateway)
- [Multiple gateways on the same host](/gateway#multiple-gateways-same-host)
- [Remote access](/gateway/remote)

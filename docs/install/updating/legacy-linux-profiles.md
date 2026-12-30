---
summary: "Update existing Linux profile services and recover when an older updater rejects their saved name"
title: "Older Linux profile services"
---

## Older Linux user services for named profiles

`openclaw --profile work update` keeps `openclaw-work.service` when the saved
name matches. Once that service has its own launcher, `openclaw --profile work --version`
shows the selected release. `openclaw --version` stays unchanged.

If `openclaw --profile work dashboard` reports a newer database schema,
check the running Gateway with `openclaw --profile work gateway status --require-rpc`.
Older npm CLIs pick up the profile's launcher after you update the npm package.

Older updaters may reject `OPENCLAW_SYSTEMD_UNIT` before reading
the new package. Unsetting it in your shell leaves the saved name unchanged.

If that happens on a standard single-user install,
[back up and reinstall the service](#recover-an-older-linux-user-service)
as `openclaw-gateway-work.service`, then retry. **This briefly stops the Gateway.**

### Recover an older Linux user service

Use these steps as the service owner only if an older updater rejects a matching
`OPENCLAW_SYSTEMD_UNIT`. Replace `work` with your profile. **The Gateway will be offline during reinstall.**

1. **Check the service.** Run `unset OPENCLAW_SYSTEMD_UNIT` and
   `systemctl --user cat openclaw-work.service`. Continue only for one enabled,
   unmodified user service in the [usual directory](/cli/gateway/service#manage-the-gateway-service)
   with no drop-ins. Confirm the saved profile and unit name. Stop if you also find
   `openclaw-gateway-work.service` or a system service under either name, including instances.
2. **Save the port and back up.** Read `--port` from the startup command before stopping.
   Set `port=19789` with your actual port. If you cannot confirm it, stop.
   Back up your state and save a copy of the unit file outside systemd’s search path.
3. **Reinstall.** Run `systemctl --user disable --now openclaw-work.service`.
   Move the original file out of the unit directory, run `systemctl --user daemon-reload`,
   then `openclaw --profile work gateway install --port "$port"`.
4. **Verify and update.** Check that only `openclaw-gateway-work.service` is installed
   and `openclaw --profile work gateway status --require-rpc` succeeds on the original port.
   Run `OPENCLAW_GATEWAY_PORT="$port" openclaw --profile work update` and repeat the status check.

#### Restore the service after a failed reinstall

**Only before the update starts**, disable and stop any replacement created by this attempt.
Even a disabled replacement takes priority. Move its file aside only if it is unchanged
and you know it belongs to this attempt. If another service took over or you are unsure, stop.
Restore the saved original to its old path, run `systemctl --user daemon-reload`, then
`systemctl --user enable --now openclaw-work.service`. Repeat the status and port checks.

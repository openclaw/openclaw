---
summary: "Recover the Gateway service, a remote Gateway, Control UI assets, and Gateway tokens"
title: "Gateway and service recovery"
read_when:
  - Doctor reports a missing, stale, or unmanaged Gateway service
  - You hit persistent unauthorized errors or missing Control UI assets
---

Fix problems with the Gateway service, its connection, the Control UI, and the Gateway token.

## Gateway service recovery

Check the service first:

```bash
openclaw gateway status --deep
```

| Problem                                        | Command                                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| The service is missing                         | `openclaw gateway install`                                                                 |
| The service is installed but not running       | `openclaw gateway start`                                                                   |
| The service uses another OpenClaw installation | `openclaw gateway install --force`, run from the installation you want. This can start it. |
| The service is outdated                        | `openclaw doctor --fix`                                                                    |
| There are old or duplicate services            | `openclaw doctor`, in a terminal, to review and confirm the cleanup                        |

`openclaw doctor --fix` stops the Gateway, repairs it, and starts it again. It keeps your supported service settings and saves a backup. It does not start a service that belongs to another installation, or a local Gateway when you use a remote one.

### If the repair stops

- **Another process uses the state:** Doctor names the process. Stop it normally and run Doctor again. Do not delete a lock file that a running Gateway can still use.
- **A stopped container left a lock:** Doctor waits up to 95 seconds and then removes it. If it does not, run Doctor again after the time it names.
- **The database is from a newer version:** use an OpenClaw version that supports it. The database is not changed.
- **The Gateway is still starting:** wait. A cold start on a slow machine can take more than ten seconds.
- **The Gateway is not healthy after the repair:** run `openclaw gateway status --deep`, or collect data with `openclaw gateway diagnostics export`.
- **Doctor was killed on Windows:** the scheduled task can stay disabled. Run `openclaw doctor --fix` again with the same profile, then `openclaw gateway start`.
- **An old lock blocks Windows:** stop all OpenClaw processes or restart Windows, then run `openclaw doctor --fix` again.

### If the service cannot be inspected

| Message                                      | Fix                                                                                                                                                                                                         |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux inspection deadline expired            | The check took too long. Run `openclaw gateway status --deep` again later.                                                                                                                                  |
| Linux user session bus unavailable           | Check `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` for the service account. On Debian and Ubuntu, install `dbus-user-session`, then run `systemctl --user start dbus.socket` in that account's session. |
| `EACCES` or `EPERM`                          | Check file and folder permissions as the service account.                                                                                                                                                   |
| macOS GUI domain unavailable                 | Sign in to the desktop as the user who owns the service.                                                                                                                                                    |
| macOS system domain or LaunchDaemon detected | OpenClaw does not manage system LaunchDaemons. Inspect it with `sudo launchctl print system/<label>` and stop it with the tool that installed it, or keep it as described below.                            |

On Linux, run Doctor with the same `XDG_CONFIG_HOME` as your systemd user services.

### Externally supervised Gateways

If your own supervisor, such as a system service or LaunchDaemon, runs the Gateway:

1. Stop the Gateway with that supervisor.
2. Run Doctor as the account that owns the state, not as root. Use the same `HOME`, `OPENCLAW_STATE_DIR`, and `OPENCLAW_CONFIG_PATH` as the service:

   ```bash
   OPENCLAW_SERVICE_REPAIR_POLICY=external openclaw doctor --fix
   ```

3. Start the Gateway with the supervisor.

Doctor run as root can create files that the Gateway cannot read. See [Existing system LaunchDaemons](/gateway#existing-system-launchdaemons).

## Remote Gateway recovery

With `gateway.mode: "remote"`, Doctor does not repair a service on this machine. Check the remote URL, the credentials, and the SSH tunnel or network. To repair the Gateway itself, run the service commands on its host. See [Remote access](/gateway/remote).

## Control UI assets

- **Source checkout:** Doctor can build missing or old Control UI files. If you do it yourself, run the complete `pnpm --dir <checkout> ui:build` command that it prints.
- **Packaged installation:** reinstall OpenClaw.

## Invalid Gateway tokens

The Gateway does not start with a token that is blank, `undefined`, `null`, or a placeholder such as `__OPENCLAW_REDACTED__`.

- **Token in the config or secret store:** run this, restart the Gateway, and reconnect your devices with the new token:

  ```bash
  openclaw doctor --fix --generate-gateway-token
  ```

- **Token from another secret source:** change it there. Doctor keeps the reference.
- **Other secrets with a placeholder:** get a new value from the provider.
- **Trusted-proxy mode:** a placeholder password does not block the proxy sign-in, but local password sign-in does not work. Replace or remove the password and restart.

## macOS: `launchctl` env overrides

A token or password that you once set with `launchctl setenv` is used when your config has none. An old value causes repeated "unauthorized" errors. Check for one and remove it:

```bash
launchctl getenv OPENCLAW_GATEWAY_TOKEN
launchctl getenv OPENCLAW_GATEWAY_PASSWORD

launchctl unsetenv OPENCLAW_GATEWAY_TOKEN
launchctl unsetenv OPENCLAW_GATEWAY_PASSWORD
```

## Related

- [Run doctor](/cli/doctor/running)
- [Gateway CLI](/cli/gateway)
- [Doctor CLI](/cli/doctor)

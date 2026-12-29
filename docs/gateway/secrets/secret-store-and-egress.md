---
summary: "The shared secret store, the optional secret egress proxy, and file-backed API keys"
read_when:
  - Storing team-wide secrets and environment values in the shared secret store
  - Letting agent commands use an API key without seeing it
  - Running a Crabbox application with a configured model credential kept on the host
title: "Shared secret store and egress proxy"
---

Store secrets for the whole Gateway, let agent commands use them without seeing the value, or read API keys from files.

## Shared secret store

Manage the store from **Settings → Secrets** in the Control UI, or on the Gateway host with `openclaw secrets store`. The CLI works while the Gateway is stopped. It has no Gateway URL or token options.

| Access mode                | Kind     | Who can read it                                                                                        |
| -------------------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| Protected secret           | `secret` | Nobody after saving. Used by a SecretRef or the [secret egress proxy](#secret-egress-proxy).           |
| Agent-readable environment | `env`    | Admins, and agent commands on the Gateway host that receive the entry. The agent can print or send it. |

- Names use uppercase letters, digits, and underscores, like environment variables.
- A value can be up to 64 KiB, so PEM keys and service-account JSON fit. Whitespace and newlines are kept.
- A `secret` entry cannot be empty. An `env` entry can.
- A new or changed `env` value applies from the next reply. Which commands get it depends on its [injection setting](#choose-what-each-command-receives).
- `env` values do not reach the Codex native shell, ACP agents such as Claude Code, sandbox exec, or `node` exec. In Codex turns, use the `gateway_exec` tool to run a command on the Gateway host.
- `env` entries that would replace a protected host variable are skipped with a warning.

Use an entry in `openclaw.json` with the `store` source:

```json5
{
  models: {
    providers: {
      openai: {
        apiKey: { source: "store", provider: "default", id: "OPENAI_API_KEY" },
      },
    },
  },
}
```

A change takes effect at once for config that references the entry. If the save succeeds but the refresh fails, fix the reported provider error and run `openclaw secrets reload`. You do not need to save the value again.

The agent can ask you for a credential with the [`secrets` tool](/tools/secrets). You type the value into a masked prompt, and it never enters the chat or the model's context.

<Warning>
Store values are not encrypted at rest. They sit in the shared state database (`state/openclaw.sqlite`), protected only by file permissions. For stronger isolation, use an external provider such as the [1Password plugin](/plugins/onepassword) or [Vault SecretRefs](/plugins/vault).
</Warning>

## Choose what each command receives

Each entry has an injection setting:

| Setting      | Which Gateway-host commands get the entry             |
| ------------ | ----------------------------------------------------- |
| `always`     | Every command.                                        |
| `on-request` | Only a command whose exec call names it in `secrets`. |

New entries are `on-request`. Entries saved before the setting existed are `always`. Change it in **Settings → Secrets**, or from the CLI:

```bash
openclaw secrets store set GITHUB_PAT --inject on-request
openclaw secrets store set TZ_NAME --inject always
```

An agent names what a command needs:

```json
{ "tool": "exec", "command": "./publish-release.sh", "secrets": ["GITHUB_PAT"] }
```

- It finds the names with the [`secrets` tool](/tools/secrets), from you, or from a skill. The exec description never lists them, so editing the store does not change the prompt.
- A protected entry can be named only while the egress proxy runs and the entry has an allowed host.
- A name saved after the run's first command works when it is named. Names the run already knew keep the values it started with.
- Once a protected entry with an allowed host is `on-request`, a command that gets no protected entry also runs without the proxy, like [`secretProxy: false`](#run-a-command-without-the-proxy). With `allowedHosts` set, every command keeps the proxy.

This narrows what an ordinary or mistaken command can use. It does not stop an agent from naming any entry it knows, so keep allowed hosts tight.

### Go back to an older version

An older build that can still open the state database ignores the setting and gives every entry to every command again, `env` values included. If that matters, delete those entries before going back. A protected value cannot be read back, so have a copy before you delete it.

## Secret egress proxy

The secret egress proxy lets agent commands on the Gateway host use `secret` entries without seeing them. The command gets a placeholder in its environment. A local proxy swaps in the real value as the request leaves, and only for hosts you allow. The proxy is off by default.

### Turn it on

Allow a host for the secret, enable the proxy, and restart:

```bash
openclaw secrets store set OPENAI_API_KEY --allow-host api.openai.com
openclaw config set secrets.egressProxy.enabled true --strict-json
openclaw gateway restart
```

An agent can now run this command with `"secrets": ["OPENAI_API_KEY"]` (or set the entry to [`always`](#choose-what-each-command-receives)):

```bash
curl -sS https://api.openai.com/v1/models -H "Authorization: Bearer $OPENAI_API_KEY"
```

`$OPENAI_API_KEY` holds an `oc-sent-v2...end` placeholder. A request to any other host is refused with `Secret "OPENAI_API_KEY" is not allowed for host "<host>". Run: openclaw secrets store set OPENAI_API_KEY --allow-host <host>`.

`curl --user "user:$TOKEN"` works too. The proxy replaces placeholders in URLs, headers, Basic auth, and request bodies.

### Set allowed hosts

In **Settings → Secrets**, open the entry's menu and choose **Edit allowed hosts**. From the CLI:

- Repeat `--allow-host` to set several hosts. This replaces the current list.
- Use `--clear-allowed-hosts` to remove them all.

Hosts are exact lowercase names. Wildcards and ports are not supported. A secret with no allowed hosts is never used by the proxy.

Running commands keep the values and hosts they started with. After a change, start a new command. To revoke access at once, stop the running command. Everything a command starts shares its access. If it leaves processes behind, that access ends when the last one OpenClaw tracks stops. If OpenClaw [tracks none of them](/gateway/background-process), it ends with the command.

### Configuration

| Key                                | Type       | Default | Meaning                                                                                                |
| ---------------------------------- | ---------- | ------- | ------------------------------------------------------------------------------------------------------ |
| `secrets.egressProxy.enabled`      | `boolean`  | `false` | Turn the proxy on.                                                                                     |
| `secrets.egressProxy.allowedHosts` | `string[]` | Unset   | Limit all proxied traffic. See [Traffic allowlist](#traffic-allowlist).                                |
| `secrets.egressProxy.bypassHosts`  | `string[]` | Unset   | Exact hosts that keep end-to-end TLS, for clients with pinned certificates. Secrets do not work there. |

Restart the Gateway after changing these keys.

The proxy sets these variables for each command: `HTTPS_PROXY`, `HTTP_PROXY`, `https_proxy`, `http_proxy`, `NODE_USE_ENV_PROXY=1`, and the certificate variables `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, and `GIT_SSL_CAINFO`. They replace your own proxy settings for the command. `NO_PROXY` is unchanged, so a client that honors it bypasses the proxy and sends the placeholder.

The proxy itself uses the Gateway's `HTTPS_PROXY`, `HTTP_PROXY`, and `NO_PROXY` for outbound connections. Restart the Gateway after changing them.

<Warning>
An allowed host can still leak a secret if it echoes request credentials back. Policy matches hostnames, not IP addresses, so DNS compromise can redirect an allowed name. Use network policy or process isolation when that matters.
</Warning>

### Traffic allowlist

By default, requests without a secret can reach any host. Set `allowedHosts` to limit them:

```bash
openclaw config set secrets.egressProxy.allowedHosts '["api.openai.com"]' --strict-json
```

The proxy then forwards only to hosts in this list, hosts allowed for one of the command's secrets, and `bypassHosts`. An empty list allows only the last two. Other requests are refused with `Host "<host>" is not in the secret egress proxy traffic allowlist.` To fix this, add the host to `secrets.egressProxy.allowedHosts`, or bind a secret to it with `openclaw secrets store set <NAME> --allow-host <host>`. Then restart the Gateway.

A command can ignore the proxy variables and connect directly, so this is not a firewall. A command that bypasses the proxy has only the placeholder, not the secret.

### Run a command without the proxy

Some programs outlive the command that starts them, for example a daemon that detaches itself. If the program needs no protected secret, the agent can start it with `secretProxy: false`:

```json
{ "tool": "exec", "command": "codex remote-control --json start", "secretProxy": false }
```

- The command keeps the Gateway's own network settings, including any `HTTPS_PROXY`. It gets no placeholders, and the secret egress proxy does not check or record its requests.
- With `background: true`, it can [survive a Gateway restart](/gateway/background-process#durable-processes).
- The approval prompt and the command result say that the proxy is off.
- It is refused while `secrets.egressProxy.allowedHosts` is set.

### Limits

- Only commands that run on the Gateway host get placeholders. Sandbox, `node`, [durable](/gateway/background-process#durable-processes), and provider-native commands do not.
- Plain HTTP is refused, except to `localhost`, `127.0.0.0/8`, and `::1`. Secrets are never sent over plain HTTP.
- Secrets work on HTTPS port 443 only.
- WebSocket handshakes can carry secrets. Messages cannot.
- Upstream connections use HTTP/1.1.
- The proxy does not follow redirects. Each redirected host needs its own permission.
- Uploads over 100 MiB, or without a known length, are sent chunked. Some servers reject that.

### Troubleshooting

| Symptom                                  | Fix                                                                                                                                                                          |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `407 Proxy Authentication Required`      | The command's access ended, for example after a Gateway restart. Start a new command. For a daemon, see [Run a command without the proxy](#run-a-command-without-the-proxy). |
| `503` on an upload                       | The proxy is busy with other uploads. Retry when they finish.                                                                                                                |
| Certificate errors in one client         | The client ignores the certificate variables. Set its proxy and trusted CA explicitly.                                                                                       |
| Certificate warning in `openclaw status` | Check the system clock and OpenSSL, then restart the Gateway. Do not turn off TLS verification.                                                                              |
| Proxy settings saved in an old service   | Run `openclaw doctor --fix`, or `openclaw gateway install --force`.                                                                                                          |

For a machine-readable check, run `openclaw doctor --lint --only core/doctor/gateway-health --json`.

## Job-scoped setup grants

Cloud worker profiles can use protected store entries during setup through `settings.setupSecrets`, a map of environment names to `store` SecretRefs. Each entry must be a protected secret with allowed hosts. A repository's devcontainer `secrets` can request names from this map only. See [cloud environment files](/gateway/cloud-workers/environment-file).

- Requires Crabbox 0.79.2 or newer and a Linux lease. It does not require `secrets.egressProxy.enabled`.
- Setup can download public packages over HTTPS. A secret is sent only to its allowed hosts.
- Changes to the store apply to the next job. Secrets are not saved in snapshots.
- If a profile still uses `setupEnv`, store the values with allowed hosts, then run `openclaw doctor --fix`.

Plugin authors: see the [SDK runtime contract](/plugins/sdk-runtime#setup-secret-egress).

## Model credentials for Crabbox commands

The Crabbox plugin lets an application in a Linux lease call an OpenAI-compatible API with a credential that stays on your host. Use it for API calls the application makes itself. Cloud agents already keep their model credentials on the Gateway.

### Requirements

- Run it on the host that has the credential, from the local project directory that owns the lease.
- Use a Linux lease that only you use, with a configured Crabbox login and no active egress session.
- Crabbox must support `egress run --upstream-proxy-env`. Use `--binary <path>` to pick another binary.
- `models.providers.<provider>.apiKey` must be an API-key SecretRef.
- The model must use `openai-responses` or `openai-completions` over HTTPS on port 443.
- OAuth, auth profiles, custom headers, and per-provider proxy or TLS settings are not supported.

### Prepare and run

Sync files and install dependencies first. The command does neither, and it can reach only the model host.

```bash
cd ~/path/to/project
crabbox run --id <lease-id> -- curl --version
openclaw crabbox run --id <lease-id> --model openai/gpt-5.6-sol -- sh -c '
  curl --fail-with-body --silent --show-error "${OPENAI_BASE_URL%/}/responses" \
    -H "Authorization: Bearer $OPENAI_API_KEY" \
    -H "Content-Type: application/json" \
    --data "{\"model\":\"$OPENAI_MODEL\",\"input\":\"Reply with OK.\"}"
'
```

Success prints the provider's JSON response. Replace `sh -c ...` with your application, such as `node test-app.js`.

| Flag                   | Meaning                                                |
| ---------------------- | ------------------------------------------------------ |
| `--id <lease-id>`      | The lease to use.                                      |
| `--model <ref>`        | The model and its provider.                            |
| `--provider <backend>` | The Crabbox backend, not the model provider.           |
| `--timeout <seconds>`  | Limit for setup and execution, 1–86400. Default `600`. |
| `--binary <path>`      | Another Crabbox binary.                                |

The application receives `OPENAI_API_KEY` (a placeholder), `OPENAI_BASE_URL`, `OPENAI_MODEL`, and proxy and certificate settings. Its HTTP client must honor them. `curl` and Python's default `urllib.request` do. For Node.js, use version 24 or newer. Configure custom clients yourself.

<Warning>
The application can use the credential for any model or operation it allows, not only the selected model. It can also open direct connections to other hosts.
</Warning>

### Lifetime and recovery

Access ends when the command ends, so keep it in the foreground while the application runs. The lease and workspace stay available. Start a new command to get access again.

- **Update message:** your Crabbox binary is too old.
- **Active-egress error:** use an idle lease, or stop a session you own.
- **Repository-claim error:** return to the project directory that owns the lease. Do not reclaim another job's lease.
- **Cleanup not confirmed:** run `crabbox egress status --id <lease-id>`, then `crabbox egress stop --id <lease-id> --session <egress-session-id>` for the reported session. Check that the remote process has stopped before you reuse the lease.

## File-backed API keys

`file:...` strings do not work in the config `env` block. Use a file SecretRef on a supported field:

```json5
{
  secrets: {
    providers: {
      xai_key_file: {
        source: "file",
        path: "~/.openclaw/secrets/xai-api-key.txt",
        mode: "singleValue",
      },
    },
  },
  models: {
    providers: {
      xai: {
        apiKey: { source: "file", provider: "xai_key_file", id: "value" },
      },
    },
  },
}
```

For `mode: "singleValue"`, the `id` is `"value"`. For `mode: "json"`, use a JSON pointer such as `"/providers/xai/apiKey"`. See [SecretRef contract](/gateway/secrets/secretref-contract#file-provider) for file rules and [SecretRef Credential Surface](/reference/secretref-credential-surface) for supported fields.

---
summary: "Set up one Linux agent from a saved API key or existing Ollama server to a verified reply"
read_when:
  - You are setting up OpenClaw on a small Linux host
  - You have an API key in a password manager or an existing Ollama server
  - Setup stopped and you want to continue without starting over
title: "Small-host setup"
---

Set up one agent on a Linux host and send your first message through its
Gateway. You need a provider API key you may use, or an existing Ollama server
with a model available. Channels and optional plugins can wait until chat works.

For an existing installation, use the [resume table](#resume-at-the-incomplete-step)
instead of installing again. Use the documentation matching your installed
release.

## Install and continue onboarding

On the Linux host that will run the Gateway, follow [Install](/install):

```bash
curl -fsSL https://openclaw.ai/install.sh | bash
```

On a fresh interactive install, the installer starts onboarding. Continue in
that wizard; do not start a second copy. If you deliberately want to configure
later, skip onboarding during installation:

```bash
curl -fsSL https://openclaw.ai/install.sh | bash -s -- --no-onboard
```

After choosing `--no-onboard`, run `openclaw onboard` when you are ready. The installer also prints the
command to finish setup when no interactive terminal is available. If the CLI
is not found, finish the installer's PATH instructions and reopen the terminal.

Choose **Quick start**, or **Custom setup** to review the agent name, access
mode, and optional settings. Quick start uses full access by default; read the
[security guide](/gateway/security) before granting access to this host.
Choose the AI connection you intend to use before its live verification;
hosted providers may charge for that request. You can skip optional setup.

Keep the selected agent ID for the steps below. On an existing installation,
inspect `openclaw agents list` rather than assuming it is `main`.

## Connect your AI

### Use a saved API key

Choose your provider and its **API key** sign-in method. Copy the saved key
from your password manager into the masked credential prompt, never into chat
or a command argument. An OpenAI API key and a ChatGPT subscription are
different connections; choose the one you have.

Select the saved connection and let onboarding's verification finish. If you
already saved a sign-in, reuse it rather than importing the key again.
If your Gateway is already running, use **Settings → Models → Set API key**;
the [running Gateway import](/cli/models#running-gateway) is the terminal option.

Already using the 1Password CLI? The
[advanced import recipe](#advanced-1password-cli-import) reads one
field into OpenClaw's credential store. It is optional; you do not need to give
the agent access to your password manager to enter a key.

### Use an existing Ollama server

Choose the detected connection. If your model is not offered, choose
**Ollama → Local only** and use the existing server's native address, such as
`http://127.0.0.1:11434`, without `/v1`. Do not reinstall Ollama because detection
did not list a model: detection considers eligible loaded models, while
explicit setup can inspect installed models that are idle.

Choose the model you want and let verification finish. A reachable server or
an installed model is not yet a verified reply. Review any offered model
download before accepting it. See [Ollama setup](/providers/ollama/setup).

## Keep the Gateway running

Accept **Keep OpenClaw running in the background?** if you want a service.
If you accepted, skip service installation below. If you chose foreground
operation, **Ctrl+C** stops the Gateway but keeps configuration. To switch to
a service later, run:

```bash
openclaw gateway install && openclaw gateway start
```

Installation installs and starts the service but returns before readiness;
`gateway start` waits for health and readiness. If either command fails, read
the reported error before continuing. If start reports `still-starting`
(exit code `2`), leave the service running and check:

```bash
openclaw gateway status --deep
```

For a Linux user service to run without an active login, see
[Linux service setup](/start/setup#linux-systemd-user-service).

## Send your first message

```bash
openclaw dashboard
```

On a headless host, connect through an [SSH tunnel](/gateway/remote). Select
the agent configured above, send a short message, and wait for its reply.
Opening the dashboard only confirms that the UI is reachable. Onboarding's
connection verification and a reply from the intended agent through the
running Gateway are separate checks.

If no reply arrives, inspect the provider error and the saved connection:

```bash
openclaw models status --agent <agent-id>
```

Status alone does not test inference. If a message times out or disconnects,
check its session transcript before resending; it may already have been
accepted. If a fallback answered, that confirms chat works through that route,
not that the primary model passed. A successful chat also does not establish
tool, plugin, failover, or reboot persistence checks.

## Resume at the incomplete step

Do not use reset, delete state, or import credentials again to retry a later
phase. Keep the same host user, state directory, and agent.

| Where setup stopped                     | Next action                                                                                               |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| CLI not found on this Linux CLI install | Finish the installer's PATH instructions; reopen the terminal                                             |
| Baseline only / **Skip for now**        | Run `openclaw onboard` and choose a connection                                                            |
| Saved sign-in, verification failed      | Choose the saved connection and retry after fixing the reported cause; do not sign in again unnecessarily |
| Service registered but still starting   | Read `openclaw gateway status --deep`; preserve the running service while it warms up                     |
| Service running, no model reply         | Inspect `openclaw models status --agent <agent-id>`, then the provider error in chat                      |
| Invalid config or an unclear failure    | Run `openclaw doctor --lint` for read-only findings; review repairs before authorizing `--fix`            |

If a credential or config write has an unknown outcome, inspect the Models page
or the specific non-secret setting before retrying. A restart may require
re-entering unsaved custom-endpoint details, but does not justify resetting
completed setup. If a chat request times out or disconnects, inspect its
session transcript before resending; the Gateway may already have accepted it.

For selected non-secret settings on another host, use the existing
[configuration patch reference](/cli/config#config-patch). Keep credentials and
machine state separate from a reusable settings patch.

## Advanced: 1Password CLI import

Use Bash on the Gateway host to import an **OpenAI API key** from 1Password
into the named profile `openai:setup`. A running Gateway that supports named
profiles can save the key without a restart. If the CLI reports that your
Gateway is too old for this operation, stop it and retry the same command
offline, then start the Gateway again.

On a fresh state directory, first run `openclaw setup --baseline` and continue
only if it succeeds. Skip this step on an existing state directory.
Baseline writes setup state and can create the default proactive automation;
it is not a read-only credential check. Inspect `openclaw agents list` for the
actual agent ID, and replace the `op://` reference with one field you may read.
In Bash:

```bash
(
  set +x
  set -o pipefail
  key=$(op read 'op://Private/OpenAI/credential') || exit
  export -n key
  builtin printf '%s\n' "$key" | \
    openclaw models auth paste-api-key --provider openai \
      --profile-id openai:setup --agent "<agent-id>"
)
```

If reading or importing fails, inspect the non-secret error before continuing.
Do not work around it by putting the key in command arguments or chat.

The subshell imports only after the secret read succeeds. It keeps the key in
a non-exported variable and uses Bash's built-in `printf`, without putting the
value in process arguments or a temporary plaintext file. Bash tracing is
disabled inside the subshell; keep command-output recording off. The import copies the key
into OpenClaw credential storage under a named profile; it does not leave the
key only in 1Password. Saving it does not prove usable inference: return to
onboarding, select the saved connection, and let verification finish. Repeating the import replaces
`openai:setup`; do not repeat it just because a later setup step failed.

This one-time copy does not require enabling an agent password-manager tool.
For ongoing resolution without copying the API key into OpenClaw storage, use
[1Password SecretRefs](/plugins/onepassword#configure-secretrefs). Other
password-manager integrations are in
[Secrets integration examples](/gateway/secrets/integration-examples).
OpenClaw's local [shared secret store](/gateway/secrets/secret-store-and-egress#shared-secret-store)
is not encrypted at rest; protected/write-only access is not disk encryption.

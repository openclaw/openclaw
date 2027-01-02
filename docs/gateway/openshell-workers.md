---
summary: "Run a paired OpenClaw device node inside an OpenShell sandbox"
title: "OpenShell worker inference"
read_when:
  - Running native worker inference with an OpenShell credential broker
  - Using a Docker- or Podman-backed OpenShell gateway
---

<a id="openshell-worker-inference" />

The OpenShell plugin can run a paired [device node](/nodes) inside an OpenShell sandbox. Session commands and file tools run on that node. The agent loop, model calls, model credentials and transcripts stay on the Gateway.

You do not need OCE or Kubernetes. To sandbox tools without a node, use the [OpenShell sandbox backend](/gateway/openshell) instead.

<Warning>
Despite the page name, models do not run on the worker. Configure the session model and its credentials on the Gateway. The `worker.model` settings below are still required to start the node. If a worker profile sets `settings.inference` to anything but `"gateway"`, `worker configure` refuses it. See [Worker-local inference](/gateway/cloud-workers/native-inference) to migrate it.
</Warning>

## Prerequisites

- OpenShell **v0.1.5 or newer**, set up for the OS user that runs OpenClaw, with a Docker- or Podman-backed gateway.
- A Linux host whose kernel supports OpenShell enforcement, including Landlock. Native Windows is not supported.
- An OpenShell source image with Node, OpenClaw, Git, `ps` and `sleep` on `PATH`. Use matching OpenClaw builds in the image and on the Gateway, newer than `v2026.10.1`. See [Node requirements](/install/node-compatibility).
- An imported OpenShell provider profile that allows the image's **actual Node executable** and the provider endpoint, with TLS inspection and credential substitution.
- A sandbox policy that permits the Gateway connection, DNS and TLS, workspace writes, and a private node-state directory.

Install OpenClaw fully while you build the image, including its lifecycle scripts. Check `openclaw --version` as the non-root runtime user.

If the join target pins the Gateway certificate, set `tls: skip` on the exact Gateway host and port rule only. TLS inspection changes the certificate and the pin check fails. Keep inspection on for model-provider endpoints.

Use the real provider endpoint and model, not OpenShell's retired `inference.local` route. Adapt OpenShell's [OpenAI profile example](https://github.com/NVIDIA/OpenShell/blob/v0.1.3/providers/openai.yaml) to your image. If you upgrade an OpenShell deployment older than v0.1.3, follow its [migration checklist](https://github.com/NVIDIA/OpenShell/blob/v0.1.3/docs/how-it-works/inference.mdx#migration-checklist) first; existing sandboxes must be replaced.

For a prepared profile with ID `openai`:

```bash
openshell --workspace workers profile lint -f /etc/openshell/openai-worker.yaml
openshell --workspace workers profile import -f /etc/openshell/openai-worker.yaml
# Reads the operator environment variable; do not paste a key into argv.
openshell --workspace workers provider create --name model-broker --type openai --credential OPENAI_API_KEY
```

Keep real keys in OpenShell providers, never in the image, sandbox environment, workspace, node config or Gateway worker profile. Workers never import host credentials, whatever `autoProviders` says.

## Configure the plugin

```json5
{
  plugins: {
    entries: {
      openshell: {
        enabled: true,
        config: {
          gateway: "local-container",
          workspace: "workers",
          from: "example/openclaw-worker:qualified-build",
          policy: "/etc/openshell/worker-policy.yaml",
          providers: ["model-broker"],
          worker: {
            nodeExecutable: "/usr/local/bin/node",
            nodeCommand: "/usr/local/bin/openclaw",
            stateDir: "/sandbox/.openclaw-node",
            model: {
              provider: "openai",
              id: "gpt-4.1-mini",
              api: "openai-responses",
              baseUrl: "https://api.openai.com/v1",
              credentialEnv: "OPENAI_API_KEY",
              contextWindow: 1047576,
              maxTokens: 32768,
              input: ["text", "image"],
              reasoning: false,
            },
          },
        },
      },
    },
  },
}
```

Settings under `plugins.entries.openshell.config.worker`:

| Key                                      | Type     | Default                   | Description                                                                          |
| ---------------------------------------- | -------- | ------------------------- | ------------------------------------------------------------------------------------ |
| `nodeExecutable`                         | string   | `node`                    | Node binary in the image                                                             |
| `nodeCommand`                            | string   | `openclaw`                | OpenClaw binary in the image                                                         |
| `stateDir`                               | string   | `/sandbox/.openclaw-node` | Private node state. Must be under `/sandbox` or `/agent` and owned by the node user. |
| `agentWorkspace`                         | object   | unset                     | [Keeps one agent's files on the node](#agent-files)                                  |
| `model.provider`, `model.id`             | string   | required                  | Provider and model ID                                                                |
| `model.api`                              | string   | required                  | `openai-completions`, `openai-responses` or `anthropic-messages`                     |
| `model.baseUrl`                          | string   | required                  | HTTPS endpoint without credentials, query or fragment                                |
| `model.credentialEnv`                    | string   | required                  | Environment variable that holds the OpenShell credential placeholder                 |
| `model.contextWindow`, `model.maxTokens` | number   | required                  | Model limits                                                                         |
| `model.input`                            | string[] | `["text"]`                | `text`, `image`                                                                      |
| `model.reasoning`                        | boolean  | `false`                   | Whether the model reasons                                                            |

The node does not start if the `credentialEnv` variable is missing or holds a literal key. It must hold an OpenShell `openshell:resolve:env:…` placeholder. If you set `NODE_EXTRA_CA_CERTS` yourself, include the OpenShell inspection CA in that bundle.

<a id="agent-files" />
<a id="bind-one-agents-canonical-files-optional" />
<a id="bind-one-agent's-canonical-files-(optional)" />

## Keep an agent's files on the OpenShell device (optional)

Use `worker.agentWorkspace` when every session for an agent should read files such as `AGENTS.md` and `SOUL.md` from the device. The Gateway doesn't mount or sync this directory.

Before you start the node, add `agentWorkspace` to the OpenShell plugin's `worker` settings. Replace `assistant` with the exact ID of a configured agent and `/agent/assistant` with the directory you'll create on the device.

```json5 validate=false
// plugins.entries.openshell.config.worker
{
  // Keep the model and node settings from the example above.
  agentWorkspace: { agentId: "assistant", remoteRoot: "/agent/assistant" },
}
```

Give the selected agent a separate Gateway workspace unless every other agent sharing it already has a File Transfer mapping with the same `nodeId` and the exact same `remoteRoot` string. For example, `/agent/assistant` and `/agent/assistant/.` do not match.

Before you start the node:

1. Create the remote directory yourself, below `/agent` or `/sandbox` and separate from `stateDir`. The node user must own it with mode `0700`. Do not use symlinks or glob characters in the path.
2. Copy the agent's files into `remoteRoot`. Setup doesn't create or overwrite them.
3. Allow these node commands on the Gateway, and keep your other grants:

   ```json5 validate=false
   // gateway.nodes.commands.allow
   [
     "file.fetch",
     "file.stat",
     "file.write",
     "file.create",
     "dir.list",
     "workspace.memory",
     "workspace.skills",
   ]
   ```

4. Keep the File Transfer plugin enabled. If the agent has a restricted tool policy, allow `file_fetch` and `file_write`. The OpenShell filesystem policy must permit the directory.

After pairing, `worker configure --apply` saves the device ID and remote directory under `plugins.entries.file-transfer.config.workspaces.<agentId>`. If the agent already points to a different device or directory, setup stops without moving the files or changing the binding.

Check that any existing [File Transfer policies](/nodes/file-transfers#gateway-workspace-files) cover this directory. Setup leaves those policies unchanged.

The agent uses `file_fetch` and `file_write` for these documents. Its ordinary `read`, `write`, `edit` and shell tools still work on the session's task workspace.

<Warning>
If the node is stopped or disconnected, access to these files fails. There is **no fallback to local files**. Concurrent writes are not merged, so read a file before you edit it.
</Warning>

Before you retire the node, stop all writers, copy the files to the new workspace and verify them. Then remove this agent's File Transfer binding and `worker.agentWorkspace`. Removing only the worker profile does not move any files.

## Create, enroll, and select

1. Create a dedicated sandbox:

   ```bash
   openclaw openshell worker create native-worker
   ```

2. Get a single-use join target from the Gateway Devices page or `openclaw devices join-code`. Save it in a private file outside your repository.

3. Run the node in its own terminal, then delete the join file:

   ```bash
   openclaw openshell worker run native-worker --target-file /private/path/join-target
   ```

4. In another terminal, preview the Gateway worker profile, then apply it:

   ```bash
   openclaw openshell worker configure native-worker --worker-profile openshell-native
   openclaw openshell worker configure native-worker --worker-profile openshell-native --apply
   ```

| `configure` flag        | Description                                                                      |
| ----------------------- | -------------------------------------------------------------------------------- |
| `--worker-profile <id>` | Required. Worker profile to create. Not the same as the global `--profile` flag. |
| `--device <id>`         | Expected device ID. Fails if the sandbox has another one.                        |
| `--required`            | Every session on this Gateway must use this worker.                              |
| `--apply`               | Saves the profile. Without it, nothing is written.                               |

**`--required` affects every session on this Gateway.** Turns are blocked while the worker or its model is unavailable. Without it, you choose the worker per session.

## Restart, rotate, and retire

To reconnect, start the stopped sandbox through OpenShell, then run the node again. You do not need a new join target:

```bash
openclaw openshell worker run native-worker
```

Use a dedicated sandbox: `worker run` stops the entire sandbox when it exits or is cancelled. If it reports that cleanup failed, the node may still be running. Inspect and stop it before you retry. Run only one node per state directory.

- **Rotate a credential:** update it in OpenShell, then restart the node.
- **Revoke a credential:** detach the provider in OpenShell. Stopping a turn does not revoke it.
- **Change the model settings:** an existing node config is not overwritten. Stop the node, then use a new private `stateDir` and pair again.
- **Retire a worker:** reclaim its active sessions, remove the paired node on the Gateway, then delete the sandbox and providers in OpenShell. Reclaiming a session does not delete the sandbox or the pairing.

<a id="compatibility-and-rollback" />

### Downgrade

Older plugin versions reject `plugins.entries.openshell.config.worker`. Before you downgrade, finish or stop turns, reclaim worker sessions, remove the worker profiles, then remove that field. Follow the [worker-local inference downgrade procedure](/gateway/cloud-workers/native-inference#upgrade-and-downgrade) while the current Gateway and node still run.

<a id="trust-and-qualification" />

## Security

- Sessions on one node share its OpenShell user and sandbox. They are not isolated from each other.
- A started node does not prove that a model call works. Test egress policy, TLS inspection and credential revocation with your own image and gateway before production.
- Never put credential placeholders into a model conversation.

## Related

- [OpenShell](/gateway/openshell)
- [Cloud workers](/gateway/cloud-workers)
- [Nodes](/nodes)

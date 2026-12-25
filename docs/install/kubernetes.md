---
summary: "Deploy OpenClaw Gateway to a Kubernetes cluster with Kustomize"
read_when:
  - You want to run OpenClaw on a Kubernetes cluster
  - You want to test OpenClaw in a Kubernetes environment
title: "Kubernetes"
---

These starter manifests use Kustomize, not Helm. Adapt them for production.

<a id="why-not-helm" />

## What you need

- Git
- `kubectl` connected to a running Kubernetes cluster
- A model provider API key

<a id="step-by-step" />
<a id="1-deploy" />
<a id="2-access-the-gateway" />

## Quick start

```bash
git clone --depth 1 --branch main https://github.com/openclaw/openclaw.git
cd openclaw

# Or export GEMINI_API_KEY, OPENAI_API_KEY, or OPENROUTER_API_KEY.
export ANTHROPIC_API_KEY="..."
./scripts/k8s/deploy.sh

kubectl port-forward svc/openclaw 18789:18789 -n openclaw
open http://127.0.0.1:18789
```

Get the Gateway token for the Control UI:

```bash
kubectl get secret openclaw-secrets -n openclaw -o jsonpath='{.data.OPENCLAW_GATEWAY_TOKEN}' | base64 -d
```

`deploy.sh` stores credentials in a Secret, preserving the token and other provider keys.

| Flag              | Does                                                                  |
| ----------------- | --------------------------------------------------------------------- |
| `--create-secret` | Creates or updates only the Secret. Run `deploy.sh` again afterwards. |
| `--show-token`    | Prints the token after the deploy. For local testing only.            |

## Local testing with Kind

If you do not have a cluster, create one locally with [Kind](https://kind.sigs.k8s.io/):

```bash
./scripts/k8s/create-kind.sh           # auto-detects docker or podman
./scripts/k8s/create-kind.sh --delete  # tear down
```

Then deploy as usual with `./scripts/k8s/deploy.sh`.

<a id="file-structure" />

## What gets deployed

```text
Namespace: openclaw (configurable via OPENCLAW_NAMESPACE)
├── Deployment/openclaw        # Single pod, init container + gateway
├── Service/openclaw           # ClusterIP on port 18789
├── PersistentVolumeClaim      # 10Gi for agent state and config
├── ConfigMap/openclaw-config  # openclaw.json + AGENTS.md
└── Secret/openclaw-secrets    # Gateway token + API keys
```

The Gateway runs as UID 1000 without capabilities on a read-only root filesystem.

<Warning>
Keep `replicas: 1` and the `Recreate` strategy. Two Gateways must never use the same state.
Use block or local storage for the PVC, not NFS, SMB, or CIFS. See
[storage requirements](/install/docker/networking-and-storage#storage-and-persistence).
</Warning>

### Health checks

The Deployment uses `/readyz` for startup and readiness, and `/healthz` for liveness. With
`/readyz`, one failing channel account can take the Gateway out of service. If your image is
`2026.8.1` or newer, use `/startupz` for startup and readiness instead.

## Customization

### Agent instructions

Edit `AGENTS.md` in `scripts/k8s/manifests/configmap.yaml`, redeploy, then [reset any saved copy](#gateway-config).

```bash
./scripts/k8s/deploy.sh
```

### Gateway config

Edit [`openclaw.json`](/gateway/configuration) in `scripts/k8s/manifests/configmap.yaml`. Redeploying preserves PVC files.

**First boot fails with `agents: Invalid input`**

1. Scale `deployment/openclaw` to zero. Wait for its pod to exit.
2. In the same namespace, run a temporary interactive `busybox:1.38` pod mounting `openclaw-home-pvc` at `/data`. Match the Deployment's UID, GID, and `fsGroup` (all 1000 by default).
3. Back up the PVC. Use `vi` to remove only `agents.entries` from `/data/openclaw.json`.
4. Delete the temporary pod before redeploying.

A **reset** discards customizations, including channels. Replacing an older starter switches `default` to `main`, which does not use sessions or state in `/home/node/.openclaw/agents/default`.

To reset `openclaw.json` or `/home/node/.openclaw/workspace/AGENTS.md`, delete that file and restart:

```bash
kubectl exec -n openclaw deploy/openclaw -- rm /home/node/.openclaw/openclaw.json
kubectl rollout restart -n openclaw deploy/openclaw
```

Keep `openclaw.json.last-good` and `openclaw.json.bak*`. For invalid config, OpenClaw restores a backup and logs where it saved yours.

### Temporary storage

`/tmp` must keep the sticky bit (mode `1777`), so keep the `gateway-tmp` setup if you change
the volumes. `fsGroup` alone does not set it.

If you mount a volume at `$HOME` and `fsGroup` leaves it group-writable (mode `2775`),
ask the volume owner to set the sticky bit on the mount root (mode `3775`). This lets
OpenClaw use the home directory for its cache and logs. Without it, SQLite snapshots
can use private space under `/tmp` when you haven't set `XDG_CACHE_HOME`, but file
logging can still fail.

For platform-assigned IDs, keep the init container and Gateway UID, GID, and `fsGroup` in sync. Check init failures with:

```bash
kubectl logs -n openclaw deploy/openclaw -c init-config
```

### Private storage after a PVC remount

Kubernetes can loosen file permissions when it mounts a volume. When the Gateway starts, it
makes its own private files private again.

If startup still reports `Client credential directory is unsafe`:

1. Stop the Gateway.
2. Check the state directory, `client/credentials.sqlite` inside it, and the
   `<stateDir>.update-captures` directory beside it.
3. The Gateway UID must own the credential directories (`0700`) and files (`0600`). Fix only
   those paths. Do not run a recursive `chmod` or `chown` over the state.

Do not share one Gateway's state between workloads. Several Gateways can use one PVC only
with separate directories, each owned by its own UID.

**Copies of state from before a repair.** Doctor saves these to
`/home/node/.openclaw.update-captures`, which the default manifest does not mount. The
Gateway works without them. To keep them, mount a second writable directory there, owned by
the Gateway UID.

<Warning>
The default manifest stores state at the root of the PVC. If you change the mount to a new
subdirectory, OpenClaw starts empty and your data is hidden. Before you change the layout,
stop the Gateway, take a [verified backup](/install/backups), and move the complete state
directory. `state/` holds only the shared database, not all state.
</Warning>

### Add providers

Re-run with additional keys exported:

```bash
export ANTHROPIC_API_KEY="..."
export OPENAI_API_KEY="..."
./scripts/k8s/deploy.sh --create-secret
./scripts/k8s/deploy.sh
```

Existing provider keys stay in the Secret unless you overwrite them.

Or patch the Secret directly:

```bash
kubectl patch secret openclaw-secrets -n openclaw \
  -p '{"stringData":{"<PROVIDER>_API_KEY":"..."}}'
kubectl rollout restart deployment/openclaw -n openclaw
```

### Custom namespace

```bash
OPENCLAW_NAMESPACE=my-namespace ./scripts/k8s/deploy.sh
```

### Custom image

Edit the `image` field in `scripts/k8s/manifests/deployment.yaml`:

```yaml
# Bump this immutable versioned tag when upgrading OpenClaw.
image: ghcr.io/openclaw/openclaw:2026.7.1-2-slim
```

<a id="architecture-notes" />

Images from `2026.8.1` onward need a writable cache. The manifest sets `XDG_CACHE_HOME` to
`/tmp/.cache`. The cache and temporary database snapshots use the pod's `/tmp` `emptyDir`,
which uses node ephemeral storage and is cleared when the pod is recreated.

To upgrade, back up the state, scale the Deployment to zero, and wait for the pod to stop.
See [container upgrades](/install/docker#upgrading-container-images).

- Repository manifests: update your checkout to get the manifests with `/tmp/.cache`, set the image in `deployment.yaml`, and rerun `./scripts/k8s/deploy.sh`.
  If you use a [custom namespace](#custom-namespace), set `OPENCLAW_NAMESPACE` to the same value when rerunning the script.
  Leave the Deployment at zero for the script to apply the local manifests, restore one replica, and request a rollout restart.
- Custom manifests: while scaled to zero, change the image and set `XDG_CACHE_HOME` to `/tmp/.cache` if it is unset or still `/home/node/.openclaw/.cache`.
  `/tmp` must be writable by the Gateway user and have the sticky bit if group or others can write to it. Keep an existing `/tmp` that meets these requirements. Otherwise add the [`gateway-tmp` setup](#temporary-storage) from `scripts/k8s/manifests/deployment.yaml` in the same change. The recipe uses `fsGroup` to give `init-config` the volume write access it needs.
  Save the same edits in your manifest, and scale back to one only after applying them. To update the live cache setting at zero, replace the Deployment, namespace, and container names in the command below with your own:

  ```bash
  kubectl set env deployment/openclaw -n openclaw --containers=gateway XDG_CACHE_HOME=/tmp/.cache
  ```

If the pod keeps restarting and logs `has no sticky bit`, check that `XDG_CACHE_HOME` is `/tmp/.cache` and that `/tmp` meets the requirement above. The same text in a `log directory unavailable` warning does not stop the Gateway.

### Expose beyond port-forward

By default, the Gateway listens only on loopback inside the pod, so only
`kubectl port-forward` reaches it. To use an Ingress or load balancer:

- Change `gateway.bind` from `loopback` to `lan`. On an existing deployment, change it in the persisted config.
- Keep Gateway authentication on and use HTTPS.
- Add your public address to `gateway.controlUi.allowedOrigins`. See [Gateway security](/gateway/security).

## Re-deploy

```bash
./scripts/k8s/deploy.sh
```

This applies all manifests and restarts the pod.

## Teardown

```bash
./scripts/k8s/deploy.sh --delete
```

<Warning>
Every option below deletes the PVC. Whether the data itself is deleted depends on your
storage reclaim policy (`Delete` or `Retain`). Back up first.
</Warning>

| Command                                        | Deletes                                                       |
| ---------------------------------------------- | ------------------------------------------------------------- |
| `--delete` in the default `openclaw` namespace | The namespace and everything in it                            |
| `--delete` in a custom namespace               | Only the OpenClaw resources                                   |
| `--delete-resources`                           | Only the OpenClaw resources, in any namespace                 |
| `--delete-namespace`                           | The namespace and everything in it, including other workloads |

For a custom namespace, set it on every command:

```bash
OPENCLAW_NAMESPACE=my-namespace ./scripts/k8s/deploy.sh --delete
```

## Related

- [Docker](/install/docker)
- [Docker VM runtime](/install/docker-vm-runtime)
- [Install overview](/install)

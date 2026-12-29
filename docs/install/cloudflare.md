---
summary: "Experimental Cloudflare Worker and Container deployment with Litestream backups to R2"
title: "Cloudflare Containers"
read_when:
  - You want to run OpenClaw on Cloudflare Containers
  - You are evaluating R2-backed SQLite recovery on ephemeral containers
  - You need to choose between webhook scale-to-zero and always-on channels
---

Run one OpenClaw Gateway in a Cloudflare Container behind a Worker. Litestream copies its SQLite databases to R2.

<Warning>
  This deployment target is experimental. Automatic recovery restores SQLite only, not file-backed trajectories or cold transcripts. Use [complete backups](/install/backups) to preserve that history. Read [Limits and recovery](#limits-and-recovery) before using production credentials.
</Warning>

## What you need

- A Cloudflare account with Workers, Containers, and R2 available
- Docker Buildx with `linux/amd64` support
- A public Docker Hub repository for the derived image, and a `docker login` session that can push to it
- An S3-compatible CLI such as the AWS CLI, to check replication
- Node.js and npm
- Provider and channel credentials for your OpenClaw setup

The template lives in [`scripts/cloudflare`](https://github.com/openclaw/openclaw/tree/main/scripts/cloudflare). It deploys a `standard-2` Container with `max_instances: 1`.

## How it works

The Worker sends every request to one Container, which runs the Gateway on port `8080`.
Litestream continuously copies the databases to R2. When a Container starts, it restores
them first, then starts the Gateway.

## Deploy

<Steps>
  <Step title="Prepare the template">
    Clone OpenClaw and enter the template directory:

    ```bash
    git clone --single-branch --filter=blob:none https://github.com/openclaw/openclaw.git
    cd openclaw/scripts/cloudflare
    npm install
    npx wrangler login
    npx wrangler whoami
    ```

    Confirm that Wrangler selected the intended Cloudflare account before creating resources.

  </Step>

  <Step title="Create R2 storage">
    Create the bucket:

    ```bash
    npx wrangler r2 bucket create openclaw-backups
    ```

    In the Cloudflare dashboard, create an R2 API token with object read/write access limited to that bucket. Keep the access key ID and secret access key out of the checkout.

    In `wrangler.jsonc`, replace `<account-id>` in the endpoint. If you use another bucket name, update both `LITESTREAM_BUCKET` and `r2_buckets[].bucket_name`.

  </Step>

  <Step title="Publish the Container image">
    Replace `<official-openclaw-image-digest>` in `Dockerfile` with an immutable digest from the official [`openclaw/openclaw`](https://hub.docker.com/r/openclaw/openclaw) Docker Hub repository.

    Build the derived image for Cloudflare's required architecture and push it to a public Docker Hub repository:

    ```bash
    docker buildx build \
      --platform linux/amd64 \
      --tag docker.io/<docker-hub-user>/openclaw-cloudflare:<version> \
      --push \
      .
    docker buildx imagetools inspect \
      docker.io/<docker-hub-user>/openclaw-cloudflare:<version>
    ```

    Replace the `containers[].image` placeholder in `wrangler.jsonc` with the resulting immutable `docker.io/...@sha256:...` reference. This template does not support GHCR images.

  </Step>

  <Step title="Deploy the Worker and Container">
    Compile the Worker and deploy it:

    ```bash
    npm run check
    npm run deploy
    ```

  </Step>

  <Step title="Set runtime secrets">
    Add the R2 and Gateway credentials through Wrangler's secret prompt:

    ```bash
    npx wrangler secret put LITESTREAM_ACCESS_KEY_ID
    npx wrangler secret put LITESTREAM_SECRET_ACCESS_KEY
    npx wrangler secret put OPENCLAW_GATEWAY_TOKEN
    ```

    Add provider and channel variables as needed. For example:

    ```bash
    npx wrangler secret put OPENAI_API_KEY
    npx wrangler secret put TELEGRAM_BOT_TOKEN
    ```

    The Container receives only the variables listed in `src/container.ts`. Add any other name there first.

  </Step>

  <Step title="Bootstrap OpenClaw">
    First boot needs one interactive session inside the Container. SSH access ships disabled. Turn it on by adding this to the container entry in `wrangler.jsonc`, then redeploy:

    ```jsonc
    "ssh": { "enabled": true }
    ```

    Open the deployed Worker URL once to start the instance. Then locate the application and instance IDs and connect:

    ```bash
    npx wrangler containers list
    npx wrangler containers instances <application-id> --json
    npx wrangler containers ssh <instance-id>
    ```

    Inside the Container, run a SecretRef-based setup. This example uses OpenAI and Telegram:

    ```bash
    cd /app
    node openclaw.mjs onboard --non-interactive --accept-risk --skip-health \
      --mode local \
      --auth-choice openai-api-key \
      --secret-input-mode ref \
      --gateway-auth token \
      --gateway-token-ref-env OPENCLAW_GATEWAY_TOKEN \
      --skip-channels \
      --no-install-daemon
    node openclaw.mjs channels add --channel telegram --use-env
    node openclaw.mjs doctor --json
    ```

    Save these exact commands in a private place. Every new Container, including after a redeploy, starts without the generated config, so you must connect and run them again. Keep the `ssh` block for that. Only Cloudflare accounts with container write access can connect.

  </Step>
</Steps>

## Verify the deployment

Check that the Gateway answers. See [Health checks](/gateway/health#http-probes) for what each endpoint means:

```bash
curl -sS https://<worker-subdomain>.workers.dev/healthz
curl -sS -H "Authorization: Bearer $OPENCLAW_GATEWAY_TOKEN" \
  https://<worker-subdomain>.workers.dev/readyz
```

Check that replicas reach R2. Use the same R2 credentials you gave Litestream, or the R2 object browser in the Cloudflare dashboard:

```bash
aws s3 ls "s3://openclaw-backups/replicas/" --recursive \
  --endpoint-url "https://<account-id>.r2.cloudflarestorage.com"
```

If the list is empty after several minutes of activity, replication is not working.

Then test recovery:

1. Send one message.
2. Wait about ten seconds for replication.
3. Delete the Container instance, or redeploy to force replacement.
4. Reopen the Worker URL, connect with SSH, and run the bootstrap commands again.
5. Confirm the conversation still exists.

If step 5 loses data, stop and fix replication before connecting production channels.

## Cost and sizing

Containers need the Workers Paid plan. The default `standard-2` instance has 1 vCPU, 6 GiB
memory, and 12 GB disk. Memory and disk are billed while the Container is awake, even when
the agent is idle.

- **Always on:** roughly 40 to 50 US dollars per month before egress. A small virtual machine is often cheaper.
- **Webhook-only:** a sleeping Container costs nothing.

These are estimates. Check [Cloudflare's pricing](https://developers.cloudflare.com/containers/pricing/).

## Observability

Stream Worker and Container logs while reproducing an issue:

```bash
npx wrangler tail
npx wrangler containers list
npx wrangler containers instances <application-id> --json
```

Gateway logs stay inside the Container and are lost with it. Read them over SSH, or forward them to your own collector.

## Choose the lifecycle mode

`OPENCLAW_WEBHOOK_ONLY` defaults to `false`, which keeps the Container running. Keep this default for channels that hold a connection open, such as Discord, Slack Socket Mode, and WhatsApp.

Set `OPENCLAW_WEBHOOK_ONLY` to `true` only when every enabled channel receives traffic through HTTP webhooks. In that mode, the Container stops after ten idle minutes and cold-starts on the next request.

<Warning>
  Each cold start has a fresh disk with only the SQLite databases restored. Enable this only if something outside the Container runs your bootstrap again to recreate `openclaw.json`, credential files, plugins, and workspaces.
</Warning>

## Limits and recovery

- **One instance only:** do not increase `max_instances` or route around the single Durable Object.
- **Data loss on a crash:** replicas are normally seconds old. A crash can lose the last writes.
- **Fresh disk every time:** each sleep, replacement, or host restart keeps only the SQLite databases. Config, credential files, workspaces, trajectories, and cold transcripts are lost unless you [take a complete backup](#take-a-complete-backup).
- **Restoring old data:** channel sign-ins, especially WhatsApp, may need linking again. Review pending approvals before you resume. See [Restore](/install/backups#restore).
- **WebSocket messages:** Cloudflare limits each received message to 32 MiB.
- **No fixed egress IP address.**
- This template is not a [`cloudWorkers`](/gateway/cloud-workers) provider.

### Take a complete backup

[Configure and initialize an R2 storage location](/plugins/cloudflare), then run
this inside the configured Container before replacing it:

```bash
openclaw backup create --to offsite --namespace cloudflare-complete
```

A restart restores only the Litestream replicas, not this archive. To recover it, follow
[Restore a full archive](/install/backups#restore-a-full-archive), and do not overwrite its
databases with newer replicas, which lack trajectories and cold transcripts. The steps for a
newer database in [Restore a database](/install/backups#restore-a-database) are for Git
backups and SQLite snapshots.

## Update

Build a new derived image from a new immutable official OpenClaw digest, push it, update the derived digest in `wrangler.jsonc`, and deploy:

```bash
npm run check
npm run deploy
```

Take a complete backup first, and test updates with a separate R2 bucket.

## Troubleshooting

**Worker returns 5xx and the Container never becomes ready** -- Rebuild with `--platform linux/amd64`, confirm the derived Docker Hub repository is public, and confirm `containers[].image` uses the pushed digest, not a tag.

**Deployment succeeds but every request times out** -- Check that the Gateway inside the Container listens on port `8080` and that no bootstrap step changed the port.

**A health check passes but the Gateway is not serving** -- The Control UI answers unknown paths with `200`. Check that the response is JSON, not HTML.

**Litestream logs authentication or signature errors** -- Use the access key ID and secret access key of an R2 API token, not a Cloudflare API token. Confirm `LITESTREAM_ENDPOINT` contains your account ID.

**First boot logs no databases to restore** -- Expected with an empty bucket.

**`/readyz` returns 503 while `/startupz` returns 200** -- A channel account is unhealthy. Check channel status; do not restart the Container.

**`wrangler containers ssh` is rejected** -- SSH ships disabled. Add `"ssh": { "enabled": true }` to the container entry, redeploy, then connect.

**Configuration disappeared after a sleep or a redeploy** -- Only SQLite databases are restored. Run your bootstrap again.

**A channel stops working after a restore** -- Link the channel again and review pending approvals.

**WebSocket connections close on large payloads** -- Cloudflare closes messages larger than 32 MiB. Send smaller attachments.

## Related

- [Backups](/install/backups)
- [Docker](/install/docker)
- [Gateway security](/gateway/security)
- [Secrets management](/gateway/secrets)

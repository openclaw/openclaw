---
summary: "Validate config, confirm the profile is advertised, and prove a new cloud worker profile end to end"
title: "Verify a cloud worker profile"
read_when: "You added or changed a cloud worker profile and want to prove it works before relying on it."
---

## Verify the profile

1. Validate the saved config and the provider plugin:

   ```bash
   openclaw config validate --json
   openclaw plugins inspect crabbox --runtime --json
   ```

2. Apply the change. Changes under `cloudWorkers` apply without a restart. With `gateway.reload.mode: "off"`, run `openclaw gateway restart` after a direct file edit. Running workers keep their old settings.

3. Check that Crabbox is new enough and the profile is listed:

   ```bash
   crabbox --version   # 0.85.1 or newer
   openclaw gateway call environments.list --params '{}'
   crabbox list --provider aws --json
   ```

   Your profile id must appear under `profiles`.

4. For Codex, enable a trusted Codex plugin on the Gateway and add `codex.exec-server.stdio.v1` to `gateway.nodes.commands.allow`. You still [approve each launch](/gateway/cloud-workers/security-model#codex-on-a-node).

5. Run a real session. This costs money at your provider.
   - Dispatch a session and run a turn with the runtime you plan to use.
   - Edit a file and check that the change reaches the Gateway.
   - Cancel a dispatch and start it again.
   - Stop the session and check that the machine is gone in your provider's console.

The checks in steps 1 to 3 do not replace step 5.

`crabbox list` is read-only. `crabbox warmup` creates a machine, and `crabbox stop` or `crabbox release` removes one. A machine missing from the list is not proof that it was deleted. Add `--retained` to find machines whose cleanup is unconfirmed.

## Related

- [Cloud worker configuration](/gateway/config-cloud-workers)
- [Troubleshooting](/gateway/cloud-workers/troubleshooting)

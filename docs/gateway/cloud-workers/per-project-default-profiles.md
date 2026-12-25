---
doc-schema-version: 1
summary: "Map a repository to a default cloud worker profile"
title: "Per-project default profiles"
read_when: "You want a repository to pick its own cloud profile, or you are reconciling an interrupted provision."
---

## Per-project default profiles

Give a repository its own cloud profile. In **Settings → Connections → Cloud environments**, select the repository, then use **Cloud device → Change**.

To set or remove a default in config, use `cloudWorkers.projectProfiles`. Each key is the lowercase `host/owner/repo` of the worktree's `origin` remote, without `.git`:

```json5 validate=false
{
  cloudWorkers: {
    projectProfiles: {
      "github.com/acme/app": "aws",
    },
  },
}
```

- An explicit `profileId` or `deviceId` in `sessions.dispatch` always wins.
- Dispatching without a target, so that this default applies, needs `operator.admin`.
- If the profile does not exist, dispatch stops and names the repository and the missing profile.
- With no `origin` or no matching entry, dispatch returns `INVALID_REQUEST` and starts nothing.
- Deleting a profile in **Advanced → Cloud devices** also removes defaults that point to it.

## If provisioning was interrupted

A Gateway restart cancels machines that are still starting and releases them. OpenClaw does not restart that dispatch by itself. Open the session and check its state before you retry, so you do not send the same message twice. Retries reuse the same lease ID, so they do not create a second machine.

A dispatch interrupted on a much older version may have left a machine with no recorded lease ID. OpenClaw cannot find it for you. Identify and release it in your cloud provider before you dispatch again.

## Related

- [Cloud worker configuration](/gateway/config-cloud-workers)
- [Troubleshooting](/gateway/cloud-workers/troubleshooting)

---
summary: "The one-time container setup hook, where it is configured, and its common pitfalls"
title: "setupCommand (one-time container setup)"
read_when: "You need to run one-time setup inside a newly created sandbox container."
---

Run a command once when a Docker or Podman sandbox is created. For packages that every sandbox
needs, a [custom image](/gateway/sandboxing/images-and-setup) is more reliable.

## setupCommand (one-time container setup)

`setupCommand` runs inside the new container with `sh -lc`. It does not run again for later
turns.

- All agents: `agents.defaults.sandbox.docker.setupCommand`
- One agent: `agents.entries.*.sandbox.docker.setupCommand`

If setup is interrupted because access was revoked, the container is kept but refuses to run.
Copy any data you need, then [recreate the sandbox](/cli/sandbox).

<AccordionGroup>
  <Accordion title="Common pitfalls">
    - **No network:** `docker.network` is `"none"` by default, so package installs fail.
    - **Read-only root:** set `readOnlyRoot: false` to install system packages.
    - **Not root:** system packages need `user: "0:0"`. With `capDrop: ["ALL"]`, root may then be unable to read a workspace that another user owns. Rootless Podman rejects user `0`. A custom image avoids both problems. See [Container user](/gateway/sandboxing/docker-backend#container-user).
    - **Missing environment variables:** sandboxes do not get the Gateway's environment. Set values in `agents.defaults.sandbox.docker.env`.
    - **Visible secrets:** anyone who can run `docker inspect` or `podman inspect` can read `docker.env`. Mount a secret file if that is a problem.
    - **Invalid environment entries:** with Docker and Podman, names must be portable and values must be one line. Validation and `openclaw doctor` report bad entries, but you must fix them yourself. Put multi-line values in a mounted file.

  </Accordion>
</AccordionGroup>

---
summary: "What `openclaw worker` is, and what its cleanup and connection errors mean"
read_when:
  - Operating or debugging gateway-launched cloud workers
  - You see a worker connection or cleanup error in the logs
title: "Worker"
---

# `openclaw worker`

You do not run this command yourself. The Gateway used it to start a restricted
agent process on a cloud or paired machine. It reads its assignment and credential
from standard input and takes no credential on the command line.

New sessions do not use it. Sessions on paired devices and cloud workers run on the
Gateway and use the machine only as a sandbox. See
[Session hosting](/nodes/session-hosting) and
[Cloud workers](/gateway/cloud-workers).

## Connection errors

A worker tries to connect for 120 seconds, then reports the Gateway address and the
last failure:

| Error                      | Meaning                                                                          |
| -------------------------- | -------------------------------------------------------------------------------- |
| `connect failed`           | The connection did not open. Check that the Gateway is reachable, and check TLS. |
| `no hello within deadline` | The connection opened, but the Gateway did not accept the worker.                |

<a id="runtime-boundary"></a>

## What a worker can access

- The coding tools `read`, `write`, `edit`, `apply_patch`, `exec`, and `process`,
  when the Gateway allows them for the turn.
- Models, through the Gateway. The worker has no provider credentials and cannot
  read the Gateway secret store.
- A temporary GitHub access token, when the Gateway has a shared GitHub identity.
  GitHub CLI (`gh`) must be installed on the worker machine.

A worker does not protect credentials from other processes of the same user.

## Cleanup warnings

`Materialized skill cleanup failed` and
`Node Claude skill session cleanup failed` mean temporary skill files may remain in
the reported directory. The turn's result is not affected. Wait until the worker
has stopped, check the permissions, then remove the directory.

## Related

- [Cloud workers](/gateway/cloud-workers)
- [Gateway protocol: worker role](/gateway/protocol/handshake#worker-role-and-closed-protocol)

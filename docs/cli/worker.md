---
summary: "`openclaw worker` is an internal command that current releases no longer start"
read_when:
  - You see `openclaw worker` in the command list or in an old log
title: "Worker"
---

# `openclaw worker`

You do not need this command. Older releases used it to run chats on cloud and paired
machines. Those chats now run on the Gateway and use the machine as a sandbox. See
[Session hosting](/nodes/session-hosting) and [Cloud workers](/gateway/cloud-workers).

<a id="runtime-boundary"></a>

If a chat from an older release refuses to run on its machine, migrate it:

```bash
openclaw doctor --fix
```

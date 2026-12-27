---
name: linux-remote-admin-access
description: When administering Linux hosts over SSH, identify the correct saved host alias and authorized account/key, make scoped changes, and verify access and outcome.
---

# Linux remote admin access

Use this procedure before declaring a remote Linux host inaccessible or lacking an administrative path.

1. Identify the target from current inventory, host aliases, and project notes. Inspect `~/.ssh/config`, relevant known-host entries, and filenames of available identities; do not print or expose private-key contents.
2. Check the user's secret manager for credentials relevant to the specific host and purpose. Treat credential titles as clues, not proof: confirm the entry is actually an SSH key/login for that host, not an unrelated service password. Never echo secrets into chat or logs.
3. Try only documented, authorized host/account/key combinations using non-interactive SSH and strict host-key checking where a trusted host key exists. Do not modify or discard known-host entries to force a connection.
4. After SSH succeeds, verify remote identity (`hostname`, `id`) and test the required privilege path (`sudo -n true` or an authorized root login). SSH connectivity alone does not establish administrative authority.
5. If the first identity fails, inspect other relevant configured identities/aliases before concluding no SSH path exists. Do not spray every key across hosts, bypass host-key checks, repurpose unrelated credentials, or use Docker/LXD membership to escape privilege boundaries.
6. Continue the requested work if any authorized admin path is available. If none is established, report exactly which host/account/access checks failed and leave protected state unchanged.
7. For completed changes, verify the live result and persistence using the host's actual configuration manager; distinguish a failed login from a permission denial after login.

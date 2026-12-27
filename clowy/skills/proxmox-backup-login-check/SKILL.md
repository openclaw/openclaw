---
name: proxmox-backup-login-check
description: When checking a Proxmox Backup Server login, retrieve its Vaultwarden credential, test the PBS ticket API without exposing secrets, and report the result.
---

# Proxmox Backup Server Login Check

1. Retrieve the exact PBS login from Vaultwarden and keep the returned password only in memory until the API request; avoid printing or logging credentials.
2. POST the username and password as form-encoded fields to `https://<pbs-host>:8007/api2/json/access/ticket`, allowing for a locally issued TLS certificate only when connecting to the known controller host.
3. Treat the login as verified only when the response is HTTP 200 and the JSON `data.ticket` is present; report authentication failure separately from network or TLS errors.
4. If using a temporary credential file because a tool boundary requires it, create it with mode 600, remove it immediately after the request, and never include its contents in output.
5. If API authentication succeeds but the browser still rejects the login, report that API verification specifically and request the browser's exact error or a sanitized screenshot; do not claim the browser session is verified.

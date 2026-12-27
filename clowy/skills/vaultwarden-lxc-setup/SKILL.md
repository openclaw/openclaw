---
name: vaultwarden-lxc-setup
description: When deploying or hardening Vaultwarden in a Proxmox LXC, verify the address and SSH access first, then audit, configure, secure, back up, and document it.
---

# Vaultwarden in a Proxmox LXC

1. Require the complete address before connecting, because a truncated IP or guessed host can target the wrong container.
   - Obtain the full IPv4 address or DNS name, SSH username, and optional SSH port.
   - Never request or transmit a private key; use an already-installed public-key login, or use an authorized credential-store login interactively to install a dedicated public key when the user requests key setup.
   - If the address is unknown, inspect Proxmox read-only with the existing administrative path: `pvesh get /cluster/resources --type vm` and `pct list`.
   - Check success by identifying exactly one intended LXC and its complete network address.

2. Test SSH without changing the host, because access must be proven before any hardening or configuration.
   - Run `ssh -o BatchMode=yes -o ConnectTimeout=8 -p PORT USER@HOST "id; hostname; cat /etc/os-release"` using the supplied non-secret connection values.
   - Check success by receiving the expected user, hostname, and OS without a password prompt.

3. Audit the LXC read-only before editing it, because the deployment method and persistent data path determine safe changes.
   - Inspect `systemctl --no-pager --type=service --state=running`, `ss -lntup`, `docker ps --format "{{.Names}}\t{{.Image}}\t{{.Ports}}"`, and `find / -maxdepth 3 -iname "*vaultwarden*" 2>/dev/null`.
   - Inspect relevant Compose files, systemd units, reverse-proxy configuration, mounted volumes, and Proxmox backup configuration without printing secrets.
   - Check success by recording the service owner, listen addresses, image/package version, persistent data directory, and backup target.

4. Keep Vaultwarden private until TLS and access controls are ready, because exposing an unprotected password manager creates avoidable risk.
   - Bind direct service ports to LAN/VPN interfaces only; do not open administrative or database ports publicly.
   - Prefer a reverse proxy with a valid HTTPS certificate and an internal DNS name; verify with `curl -fsSIL https://HOST/` and certificate inspection.
   - When Vaultwarden terminates TLS directly, back up `.env` before editing it and set `ROCKET_TLS='{certs="/PATH/fullchain.pem",key="/PATH/privkey.pem"}'`; include both certificate and key paths because a certificate-only value is incomplete.
   - Verify direct TLS with `printf "" | openssl s_client -connect IP:PORT -servername HOST 2>/dev/null | openssl x509 -noout -subject -issuer -dates -ext subjectAltName`, then verify HTTP with `curl --resolve HOST:PORT:IP -fsSIL --max-time 10 https://HOST:PORT/`; use the certificate hostname rather than the IP in browser URLs because SAN validation is hostname-based.
   - Check success by confirming the service is active, the listener is present, the presented subject/SAN and validity dates are expected, HTTPS returns a successful status, and direct backend listeners are not Internet-facing.

5. Configure the Web UI only after the service audit, because account and instance settings belong to Vaultwarden rather than the host shell.
   - Create the owner account, enable 2FA, and set a strong unique master password directly in the client.
   - Use the admin interface only over HTTPS; set the admin token through the deployment secret mechanism and never paste it into notes or chat.
   - Disable open registration after the intended accounts are created, unless a documented exception is required.
   - Check success by logging in over HTTPS, completing a 2FA challenge, and confirming registration behavior.

6. Back up the persistent Vaultwarden data and configuration, because container recreation without the data directory loses the vault.
   - Include the database, attachments, sends, icons, configuration references, reverse-proxy certificate material where appropriate, and the Proxmox LXC backup.
   - Exclude secrets from logs and documentation; store backup encryption credentials only in the approved secret store.
   - Check success by completing one backup and a documented restore test in an isolated location, without overwriting production.

7. Document the result in the Obsidian vault, because future maintenance needs an auditable record without secrets.
   - Create or update `/home/honk/obsidian-stack/vaults/OpenClaw-Memory/17-Vaultwarden-Passwortmanager.md` with: context, evidence, assumptions, options/trade-off, decision, implementation, verification, and open tasks.
   - Record the LXC ID, hostname/IP, service ports, deployment method, persistent path, TLS/access scope, backup schedule, and verification date; do not record passwords, tokens, private keys, or vault contents.
   - Link the note from `01-Projektgedaechtnis.md` and verify both files contain the update.

8. Finish only with evidence, because a running container alone does not prove a usable or recoverable password manager.
   - Recheck service status, HTTPS login, 2FA, registration policy, backup result, and the isolated restore test.
   - Report unresolved items explicitly and do not call the setup complete while the address, TLS, backup, or restore proof is missing.

## Standing preferences

- Prefer SSH with an existing public-key login for host inspection and hardening, then use the HTTPS Web UI for Vaultwarden account and instance settings.
- Preserve data, inspect before changing, use reversible changes, and verify every mutation.
- Keep personal Vaultwarden data separate from narrowly scoped automated OpenClaw secrets; never grant broad vault access by default.

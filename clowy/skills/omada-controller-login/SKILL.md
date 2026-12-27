---
name: omada-controller-login
description: When inspecting or configuring the Omada web controller, retrieve its login from Vaultwarden, authenticate in the existing browser tab, and verify the session without exposing credentials.
---

# Omada Controller Login

1. Check browser profiles and tabs; reuse the existing Omada tab and configured managed profile so login state and host context remain consistent.
2. Search the gateway-local Vaultwarden for the exact `Omada Controller` login. Read that item directly; do not ask the user to re-enter credentials when the vault can supply them.
3. Snapshot the active Omada tab and confirm it is at the controller host. If it is on the login page, fill the username and password fields directly from Vaultwarden and submit; never print, quote, log, or save credential values elsewhere.
4. Verify authentication and navigation by reading a fresh snapshot after each route change, confirming the intended controller page and controls are visible without a login form; do not infer success from a click or URL change alone. When an inventory list shows only a subset, use the UI's exact-name search to locate each known profile and inspect its detail view before concluding profiles are absent; then take a fresh snapshot after closing overlays and avoid saving settings during read-only inspection.
5. If the session later expires, retrieve the current Vaultwarden item again before retrying; do not reuse stale values or ask the user to log in if vault access works. If Vaultwarden returns no usable fields or sign-in fails, report that specific blocker and request the minimum manual action.
6. Before enabling DHCP on a VLAN, inspect its current pool and compare it with static addresses allocated by hosts, containers, or IPAM; reserve or exclude those addresses and confirm clients can actually use DHCP, because toggling the controller service alone does not migrate static assignments.
7. During network diagnosis, inspect the known-working VLAN as a template and compare its gateway, VLAN ID, and tagged/untagged port membership before creating an alternative VLAN; verify the saved configuration, then test end-to-end reachability from the affected host. Treat failed ARP/ping or UI status as insufficient to identify a specific forwarding fault: describe it as a Layer-2 reachability symptom, then correlate an authorized passive capture with a timestamped probe at both the source and successive downstream interfaces before locating where packets disappear; absence at one downstream capture only brackets the loss and does not identify a specific switch port or cause. Remove temporary diagnostic interfaces even if a probe or remote session aborts, and verify their absence separately from persistent interface state.
8. Keep the authenticated session for the requested read-only inspection or explicitly authorized configuration task. Do not change Omada settings, enable events, or create webhooks unless the user has requested that change. Never store passwords, tokens, cookies, or session material in Obsidian, workspace files, screenshots, or logs.

## Verification

- Confirm the browser URL is the intended local Omada controller.
- Confirm the authenticated site/dashboard or requested settings page is visible.
- Report only the login/verification outcome and non-secret controller facts needed for the task.

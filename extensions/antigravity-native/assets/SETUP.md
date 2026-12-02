# Managed Antigravity local account service

The bundled extension can connect to an administrator-provisioned Linux service. OpenClaw does not start, install, elevate, or configure that service. The existing Gateway stays non-root. The Gateway setup flow owns operator admission and the exact committed agent-to-generation pointer; the separate service owns the vendor HOME, browser, and pinned stock executable. Do not copy or import a user's ordinary Antigravity profile.

## Linux prerequisites

- The static unit must run as a dedicated non-login account named `openclaw-antigravity`, not the Gateway account. The connector group, `openclaw-antigravity-gateway`, is for the Gateway service account only; never add a model tool, generic worker or browser/desktop runner. The unit uses the group for its runtime directory and socket. Apart from the trusted Gateway, only the service identity should have access. Check the actual Gateway process's supplementary groups after setup. A same-UID program has the Gateway's OS authority: do not use this deployment if untrusted arbitrary programs can already run as the Gateway UID or inherit that connector group. The Antigravity turn's admitted tools must not have general filesystem, process, or network access to the connector or browser.
- Install platform-owned Node.js, TigerVNC Xvnc (with Unix-domain RFB), and Google Chrome at the unit's and service's fixed paths. The distribution must permit Chrome's normal user-namespace sandbox with `NoNewPrivileges`; no unsandboxed browser is supported. No display, VNC server, or ordinary Chrome profile is shared. RFB is Unix-only and clipboard transfer is disabled. Chrome has no remote debugging endpoint. Stock agy owns its ephemeral IPv4 callback; it and the browser share the service host's loopback. A Unix socket ACL does not itself hide the stock browser opener’s transient command line or make its callback unreachable from unrelated local processes. Do not use this deployment as isolation from untrusted same-host programs without an enforcing platform policy.
- Install all bundled `local-service*.mjs` modules into the root-owned, non-writable-by-users directory `/usr/local/lib/openclaw-antigravity/`. Install the official Linux amd64 Antigravity CLI 1.5.18 executable there as `agy`, root-owned and not group- or world-writable. The service refuses any release other than SHA-256 `7c96ad8c944c1a8d195ca34d2041a3d74d5166c96662b52183b748a3c455d52f`. Stop the service for any administrator update; do not swap the executable while it is running.
- Install the packaged unit as an administrator and start it through systemd. Do not expose the connector through a proxy or broaden file modes. The service expects `/run/openclaw-antigravity/control.sock` (mode 0660), and keeps vendor state in private `/var/lib/openclaw-antigravity` (mode 0700). Keep that state directory outside all agent workspaces and tool mounts. systemd's control group stops browser and native processes on service loss. The owner discards incomplete enrollments and retires its own stale policy before a new native process can start. Previously verified generations remain private and may be retained for rollback; do not remove a generation which the Gateway still has committed.

### Service-local Chrome guard

Install an operator-approved signed CRX of the bundled `verification-guard`
extension. Use a signing key controlled by the installer, not by OpenClaw, and
keep the private key outside the runtime filesystem. The provider package
includes the extension source; it does not contain a signing key.

Under the administrator-owned service directory, install:

- `chrome-extensions/guard.crx`: the approved signed archive.
- `chrome-extensions/<extension-id>.json`: Chrome external registration with
  `external_crx` set to `/opt/google/chrome/extensions/guard.crx` and
  `external_version` set to `1.0.0`. Do not include other extensions.
- `verification-guard.json`: JSON with `id` (the 32-character Chrome extension ID)
  and `sha256` (the lowercase SHA-256 digest of the approved CRX).

These files and directories must be owned by root and not writable by other
users. The systemd unit mounts only that registration into its private Chrome
namespace. Do not install the extension in an ordinary or shared Chrome
profile. A login refuses to start if the pinned guard cannot respond in the
private browser. No debugging interface or remote extension installer is used.

## Guarded exec on the same Gateway

Install the bundled tool client at an administrator-owned executable path and set
the Gateway service's `OPENCLAW_ANTIGRAVITY_TOOL_RUNNER` environment variable to
that exact path. Install the packaged socket and per-connection service units.
Use a separate non-login `openclaw-agy-tool` account with no supplementary
administrative groups. Only the Gateway account belongs to the tool socket's
`openclaw-agy-tool-connect` group. Keep the runner and vendor connector groups
separate. Do not grant the tool identity sudo, container administration, or
access to the sign-in display.

The packaged tool unit is read-only by default. In its local administrator
policy, grant write access only to the exact approved workspace roots (and
bind each at its original path if it is below a hidden HOME). The Gateway
and tool process must see the same canonical workspace. Keep Gateway state,
profiles, executables, and runtime sockets outside those shared roots. Do not
broaden the service's network, process, or privilege restrictions to fix a
workspace permission error.

Antigravity's initial Guarded tool surface supports foreground exec with
Gateway approval for each command. Alternate cwd/environment, PTY, durable
or detached exec, and other Gateway-user tools are not offered. This is not a
separate Gateway or a change to the permissions of other runtimes.

Rewind and branch switching start a fresh Antigravity conversation on the next
turn. OpenClaw supplies only the retained context on the active branch, leaving
the discarded branch out of the new conversation. Ordinary turns on the same
branch keep the existing native conversation.

For a personal account, Models opens Google sign-in in your browser. Enter
Google’s one-time code in the masked field in Models. The service gives that
code only to the stock Antigravity sign-in process. Business sign-in still
uses the service-local private viewer.

Models checks whether the selected model starts without sending a prompt. If
Google requires account verification for a personal account, choose **Verify
with Google**, complete Google's steps in your browser using the same account,
then return to Models and choose **Check again**. This starts a fresh stock
process on the same pending enrollment. The Google success page does not by
itself prove this model starts. The business verification viewer retains its
private profile and restricts navigation to Google Accounts. An unsupported
step leaves the pending sign-in in place and does not replace a working connection.
**Test model and finish** sends one short fixed prompt using the selected
model, with no chat history, tool bridge, or permitted native tools. This may
count toward account usage. Models activates the pending sign-in only after
this test passes. Canceling discards the pending enrollment. OpenClaw does not
accept terms or choose data-sharing settings for the account.

A startup error names the install boundary only. Operation errors are fixed categories. Browser links and one-time codes are scoped to the initiating setup connection and are not written to diagnostic logs. If the service fails, verify the system unit, the absolute dependencies, the Linux browser sandbox, and the socket's owner/group/mode. Do not add a fallback to an ordinary sign-in. No account sign-in, token export, or billing configuration is part of service installation.

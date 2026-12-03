# Managed Antigravity local account service

The bundled extension can connect to an administrator-provisioned Linux service. OpenClaw does not start, install, elevate, or configure that service. The existing Gateway stays non-root. The Gateway setup flow owns operator admission and the exact committed agent-to-generation pointer; the separate service owns the vendor HOME, browser, and pinned stock executable. Do not copy or import a user's ordinary Antigravity profile.

## Linux prerequisites

- The static unit must run as a dedicated non-login account named `openclaw-antigravity`, not the Gateway account. The connector group, `openclaw-antigravity-gateway`, is for the Gateway service account only; never add a model tool, generic worker or browser/desktop runner. The unit uses the group for its runtime directory and socket. Apart from the trusted Gateway, only the service identity should have access. Check the actual Gateway process's supplementary groups after setup. A same-UID program has the Gateway's OS authority: do not use this deployment if untrusted arbitrary programs can already run as the Gateway UID or inherit that connector group. The Antigravity turn's admitted tools must not have general filesystem, process, or network access to the connector or browser.
- Install platform-owned Node.js, Python 3 at `/usr/bin/python3`, TigerVNC Xvnc (with Unix-domain RFB), and Google Chrome at the unit's and service's fixed paths. The distribution must permit Chrome's normal user-namespace sandbox with `NoNewPrivileges`; no unsandboxed browser is supported. No display, VNC server, or ordinary Chrome profile is shared. RFB is Unix-only and clipboard transfer is disabled. Chrome has no remote debugging endpoint. Stock agy owns its ephemeral IPv4 callback; it and the browser share the service host's loopback. A Unix socket ACL does not itself hide the stock browser opener’s transient command line or make its callback unreachable from unrelated local processes. Do not use this deployment as isolation from untrusted same-host programs without an enforcing platform policy.
- Install all bundled `local-service*.mjs` modules and `local-service-owner.py` into the root-owned, non-writable-by-users directory `/usr/local/lib/openclaw-antigravity/`. Install the official Linux amd64 Antigravity CLI 1.5.18 executable there as `agy`, root-owned and not group- or world-writable. The service refuses any release other than SHA-256 `7c96ad8c944c1a8d195ca34d2041a3d74d5166c96662b52183b748a3c455d52f`. Stop the service for any administrator update; do not swap the executable while it is running.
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

## Ask me and Read only on the same Gateway

Install the bundled tool client as a root-owned executable at
`/usr/local/libexec/openclaw-antigravity-tools/tool-runner.py`. The Gateway and
service use this fixed path. Install the packaged socket and per-connection service units.
Install the bundled `full_fs.py` as a root-owned, non-writable sibling of the runner,
and stage the pinned guest described below as `fs-safe-guest.py` in that same
directory. Update these files and the unit together before using file tools.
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

**Ask me** offers workspace file reads, listings, and edits through the isolated
tool worker. File writes need the worker account's usual permissions on that
root. Foreground commands still require one-time Gateway approval. **Read only**
offers file reads and listings, not edits or command execution. Neither mode
falls back to Gateway filesystem or shell access when the runner refuses an
operation. Alternate cwd/environment, PTY, durable or detached exec, and other
Gateway-user tools are not offered. This does not change other runtimes.

Rewind and branch switching start a fresh Antigravity conversation on the next
turn. OpenClaw supplies only the retained context on the active branch, leaving
the discarded branch out of the new conversation. Ordinary turns on the same
branch keep the existing native conversation.

**Compact** uses the chat's enrolled Antigravity account and selected model
once, without tools, to summarize older context. It keeps the saved messages
and the OpenClaw chat ID. The next message starts a fresh native conversation
using the checkpoint and recent messages. If the summary fails, neither the
saved history nor the current native conversation changes.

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

## Optional Full tool transport

The separate Full worker is offline. The Gateway binds it only
for an explicit, saved Antigravity Full Access opt-in on the exact chat route,
with the workspace inside the operator export. It supplies scoped foreground
exec and uses OpenClaw's typed file tools inside that export. Ask me and Read
only use their separate runner and only their admitted workspace, not the Full
export. Never fall back to a Gateway shell or Gateway filesystem tools on
failure. No unit is automatically installed,
provisioned, or activated. Do not activate it before validating the packaged
boundary on the target Linux system.

The placement contract for a future operator qualification is fixed:

- The host client belongs at
  `/usr/local/libexec/openclaw-antigravity-tools/full-tool-runner.py`, beside the
  bundled `tool-runner.py`, both under root-owned, non-user-writable paths. Its
  arguments are `-- <approved-host-cwd> <approved-command>` for shell or
  `--filesystem <op> <canonical-host-path> [options…]` for a typed file primitive.
  The fixed socket
  is `/run/openclaw-agy-full/gateway.sock`. The client checks the root-owned
  socket path and root listener UID before sending the request. It never tries
  Guarded, the Gateway shell, or any other endpoint on failure. The Gateway
  broker must launch the fixed client with a trusted bootstrap environment,
  not environment variables supplied with a tool request.
- Only the trusted, non-root Gateway account belongs to the dedicated
  `openclaw-agy-gateway-connect` group. The socket mode is `0660`. The service
  accepts only the declared Gateway UID, not arbitrary group members. Same-UID
  processes share the Gateway's OS authority; never run untrusted programs as
  that account. The worker runs as the distinct, non-login
  `openclaw-agy-full` user and group, separate from the Gateway, vendor service,
  and Guarded runner. Do not give the worker unrelated groups or privileges.
- The separately provisioned read-only root image is at
  `/var/lib/openclaw-agy-full/root`. It contains the vetted interpreter, shell,
  runtime libraries and tools, and the root-owned worker files
  `/usr/libexec/openclaw-agy-full/{full_runner.py,tool-runner.py,full_fs.py}`.
  The worker accepts no arguments, clears the inherited environment, and
  does not inherit the control socket into any subprocess. Raw shell keeps
  a minimal environment, disposable HOME and TMPDIR, and `/dev/null` stdin.
- Only the dedicated export filesystem rooted at
  `/srv/openclaw-agy-full/projects` is bound read/write at `/projects`, without
  nested mounts. The approved host cwd must be the export root or a canonical
  descendant; for example, `/srv/openclaw-agy-full/projects/demo` maps to
  `/projects/demo`. No relative paths, traversal, alternate roots, or remapped
  chat workspace paths are accepted. The worker pins the resolved directory
  and rejects symlink indirection. This is cwd validation, not shell path
  filtering: only export data and tools the Full identity may read or change.
  Never export Gateway state, credentials, profiles, host sockets, or unvetted
  mounts. Do not bind or symlink the export, its descendants, or their Git
  metadata into ordinary Gateway workspaces or managed project sources. The
  Gateway refuses session diffs on Full export checkouts; other Git features
  assume operator-selected workspaces and Git configuration are trusted.

The root image contains a root-owned, non-user-writable
`/etc/openclaw-agy-full/placement` file under equally protected parents. It has
exactly one ASCII line with a final LF and these space-separated positive
decimal fields:

```text
openclaw-agy-full-v1 <gateway-uid> <full-uid> <full-gid> <root-st_dev> <root-st_ino> <export-st_dev> <export-st_ino>
```

Use the actual deployed root and export identities, on different devices. The
worker checks mounted identities and topology, root and runtime mount flags,
worker credentials, PID isolation, seccomp, and denial of socket creation. The
units are intentionally offline: no outbound network, DNS, or new Unix-domain
socket. One connection carries one bounded request. EOF or unexpected input
refuses a pending request; after dispatch it may be too late to cancel a file
mutation. Systemd owns hard time and resource limits and cleanup of the whole
cgroup. A dropped connection or terminal frame does not prove that no side
effect occurred or that the cgroup is empty. Do not retry or fall back.

The reference unit disables systemd log-socket binding and masks the host OS
metadata inside the service root. On systemd 259, the masked runtime can still
contain a single root-owned, dangling `/run/host/os-release` link. The worker
refuses a readable target, nested mounts, or additional runtime entries.

### Private typed filesystem contract

Both workers use the exact `GUEST_FILESYSTEM_PYTHON` export from the lockfile's
`@openclaw/fs-safe@0.28.2` for bounded reads, atomic replacement, exclusive
create, and nonrecursive removal. For private lab provisioning, extract the
verbatim export from a reviewed checkout's installed dependencies into a
staging file, for example:

```sh
node --input-type=module -e 'import {GUEST_FILESYSTEM_PYTHON} from "@openclaw/fs-safe/guest"; process.stdout.write(GUEST_FILESYSTEM_PYTHON)' > full-fs-safe-guest.py
```

The expected SHA-256 is
`9146f0728d2bf6e241ff60a615b5f49dd3e4b39f9bb764878f15a069290d3306`.
For Ask me and Read only, stage these bytes at
`/usr/local/libexec/openclaw-antigravity-tools/fs-safe-guest.py`. For Full,
stage them at `/usr/libexec/openclaw-agy-full/full-fs-safe-guest.py` within the
vetted read-only image. In both placements the file must be root-owned and not
writable by group or others.
The worker rejects missing, mutable, substituted, or mismatched guest source;
typed calls do not fall back to shell. The guest is not vendored in the extension
or copied from the Gateway at runtime. Staging and upgrading this root-image
artifact still belong to authorized operator provisioning. Change the pin only
with the matching root image and dependency update.

The TypeScript adapter must spawn the absolute fixed client above, with
`shell: false`, a trusted environment, and a bounded binary stdout collector.
Pass the operation and arguments as discrete argv elements; never interpolate
them into a shell. The host path is already admitted by Gateway tool policy
under `/srv/openclaw-agy-full/projects`. The client maps only its validated
suffix to `/projects`. Do not authorize by the worker path or by the chat cwd,
and do not resolve aliases on the Gateway filesystem. Path arguments are
canonical absolute UTF-8, at most 4096 bytes, with individual segments at
most 255 bytes, and without empty, dot, dot-dot, or backslash segments. The
worker refuses parent symlinks even when they point inside the export.

| Operation          | Path and options after op                                                                     | On status 0, stdout                                                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `canonical-parent` | Directory to check; no options                                                                | Empty. Confirms the existing prefix is a no-follow directory path; missing suffix is permitted. Keep the identical host policy path. |
| `read`             | File; `maxBytes` (0–262144)                                                                   | Raw bytes, at most `maxBytes`.                                                                                                       |
| `stat`             | Entry or export root; no options                                                              | UTF-8 JSON tuple `["file" \| "directory" \| "other", size, mtimeMs]`, at most 128 bytes.                                             |
| `create` / `write` | File; `0` or `1` for parent creation                                                          | Empty. Create is exclusive; write replaces the entry, including a final symlink, without following it.                               |
| `remove`           | Entry; no options                                                                             | Empty. Removes one file, link, or empty directory, not its link target or a subtree.                                                 |
| `list`             | Directory; `maxEntries` (1–64)                                                                | UTF-8 JSON array of sorted `[name, "file" \| "directory"]` tuples, at most 65536 bytes. No recursion or symlink/hardlink traversal.  |
| `search`           | One file; `maxBytes` (0–262144), `maxHits` (1–64), UTF-8 literal (1–1024 bytes, no CR/LF/NUL) | UTF-8 JSON array of ascending 1-based line numbers, at most `maxHits * 8 + 2` bytes. Only valid UTF-8 files are searchable.          |

All numeric options are unsigned decimal without padding. Use ignored stdin
except for `create`/`write`: send only the already-authorized mutation bytes
(0–262144 bytes, no encoding/framing), then close stdin. Authorize every
directory that could be created before sending `1`. A list result is not an
authorization grant: check the path policy per entry before disclosing
restricted names or reading/searching files. Keep the Gateway's aggregate
search limits; each worker request handles one directory or file. Gateway
edit/patch still owns expected-content checks and path admission; this is a
primitive protocol, not a transactional read/modify/write.

Read binary stdout only after a clean terminal status. Codes `2` (missing,
read/stat/remove/list/search), `17` (already exists, create only), and `27`
(bounds exceeded, read/list/search) have empty stdout. A `125`, timeout, signal,
malformed result, unexpected status, or transport failure is a hard refusal
or uncertain mutation, never a reason to repeat it on this or any other route.
No worker stderr containing file content, paths or OS errors is relayed.

### Outbound network access is unavailable

The package does not provide a network-enabled Full worker. Do not relax the
offline unit's network isolation or install an alternate service on its socket.
A pinned namespace, a running provisioner, and a reachable proxy do not show
that a default-deny firewall is enforcing policy.

Before deployment, an explicitly authorized isolated lab must verify the
installed assets and effective units (including drop-ins), real distinct UIDs
and peer credentials, export isolation, cgroup retirement, and clean install
and stable upgrade. The Gateway must have an authoritative readiness check and
fail closed when placement cannot be verified. The offline synthetic fixtures
do not establish any of those live guarantees.

Before offering outbound access, separately qualify an operator-owned policy
that restricts the worker to the approved proxy endpoint for its entire
lifetime. Test missing policy at launch and loss during active work while the
proxy and an otherwise reachable wrong-port TCP listener are both live. Prove
unapproved traffic stays blocked, new work is refused when enforcement cannot
be established, and there is no fallback. Verify the proxy's destination
checks, DNS handling, CONNECT, and redirects separately.

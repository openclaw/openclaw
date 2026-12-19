---
name: crabbox-apps
description: Use when asked to open, run, test, or show an app in Crabbox, including native desktops, web previews, and computer use on a temporary machine.
user-invocable: false
---

# Apps in Crabbox

"Open in Crabbox and show me" means launch the working application and open its
view in the requesting user's chat side panel. Finish both operations.

Use the enabled `crabbox` tool to inspect the current attachment before creating
one. Reuse that environment for follow-ups. `profiles` discovers configured
profiles; choose one compatible with the app and the requested provider and OS.
Native desktop viewing and CUA require a desktop-enabled profile. Carry placement
requirements into handoffs and replacements. If a region is required, verify it
on the exact lease (for example, its row in `crabbox list --json`) before setup or sign-in.
If placement is wrong or unverified, don't use the box; release only a box newly
allocated for this test, not an existing signed-in one.

`create` attaches the machine to this conversation without moving the agent or
its primary workspace. For an open-and-show request with the `screen` capability
available, pass `presentation: "desktop"` for a native app or
`presentation: "portal"` for a web app. This opens the right sidebar with machine
startup progress before provisioning finishes. Its result identifies the
environment. Use `exec` for commands on that environment; the ordinary shell still has its existing target.
Copy or recreate the task's required files explicitly. Do not assume the local
project was synchronized.

## Native apps

1. Install or build the app using remote `exec` as needed.
2. Launch it with `exec` and `background: true`. Retain its `processId` for
   status, logs, and stop. Do not detach a shell process to escape lifecycle ownership.
3. When the `computer` tool is available, select the returned `environmentId`
   and observe the application. CUA operates on the same desktop shown by VNC.
4. When the `screen` tool is available, call `desktop_show` with that
   `environmentId` and `dock: "right"`. Verify the app is ready before claiming
   success. An allocated machine or a blank desktop alone is insufficient.

## Existing direct native desktop (not Team-attached)

From the checkout root that claimed the lease, start the bundled helper with
ordinary `exec`, `background: true`, and no guessed `timeoutSeconds`:

```sh
node "{baseDir}/scripts/direct-portal.mjs" <provider> <canonical-lease-id>
```

Use the allocated provider and ID. The foreground bridge keeps its original exec
grant, stops at the broker’s total lease limit or confirmed release, and still
obeys any shorter caller or session limit. Use **Open VNC** on the existing
authenticated Crabbox lease page; the bridge deliberately redacts viewer URLs.
Keep the process handle to stop just the bridge. Do not use daemon mode or open a second box.

## Web apps

1. When the `portal` tool is available, open a portal for the environment and
   application's port using `environmentId`. Keep its portal ID and public URL.
2. Start the web server with remote `exec`, `background: true`, and the
   application's `PORT` and `PUBLIC_URL` set explicitly. Verify it responds.
3. When the `screen` tool is available, use `portal_show` with the returned
   `portalId` and `dock: "right"`. Show the web application directly in the portal.
4. For CUA testing, use the attached environment's browser against the same
   server. The remote browser and the user's portal have separate cookies and
   browser state; do not assume they share a login or page navigation.

If an essential tool or desktop capability is unavailable, report the missing
capability and the actual completed state. A portal that the user's browser
cannot reach is not a completed preview. Preserve the separate-origin portal
transport; never expose arbitrary application scripts on the Gateway origin.

## Apps that call a model API

Cloud-agent inference already uses Gateway-held authentication. An application
inside the lease making its own API calls needs a separate protected route.
For an exclusively owned coordinator-backed Linux lease, use the host CLI:

```sh
openclaw crabbox run --id <lease-id> --model <provider/model> -- <command> <args>
```

Run from the credential-owning host and the local project directory that owns
the lease. Prepare source and dependencies first: the command skips sync and
hydration, and its bridge permits only the model host. A lease ID does not
override Crabbox's repository claim. Require no active egress session and a
Crabbox binary supporting `egress run --upstream-proxy-env`. Crabbox owns the
foreground bridge, remote command, and session cleanup.

The provider must have a configured API-key SecretRef and an OpenAI-compatible
HTTPS endpoint on port 443. Auth-profile/OAuth credentials, custom headers, and
request transport overrides are unsupported. The CLI injects a sentinel as
`OPENAI_API_KEY`, plus `OPENAI_BASE_URL`, `OPENAI_MODEL`, proxy settings, and
public CA trust. The actual key and upstream proxy credentials stay on the host.
Use a client that honors the proxy and CA environment; Node.js needs
`NODE_USE_ENV_PROXY` support, while Python's default `urllib.request` opener
honors the environment. Custom SDK clients may need explicit proxy/trust setup.

Keep this command alive for the full app lifetime. Do not detach the app or
copy a key into the box. Ordinary tool `exec` and `background` do not acquire
this model grant. Cancellation revokes access before cleanup; if settlement is
uncertain, inspect the named session and remote process before reusing the lease.
This path needs no Gateway restart or persistent egress setting. See the
[setup, runnable example, and recovery guide](https://docs.openclaw.ai/gateway/secrets/secret-store-and-egress#model-credentials-for-crabbox-commands).

## Follow-ups and cleanup

Reopen the current environment or portal for "show me again". A viewer reconnect
must not allocate another machine. Before showing a remembered portal, confirm
it still exists with `portal list`; portal IDs can expire across Gateway restarts.
If it is gone, open a replacement for the same environment and running app port,
then show and verify that new portal. Refresh the app's `PUBLIC_URL` if it relies
on that URL for links or redirects. Use `process_status` to inspect a launched
app and `process_stop` to stop just that process. `stop` releases the entire
temporary environment. Closing the side panel only hides the view.

Observe again before CUA input. When the user takes desktop control, stop sending
input until they release control; screenshot reads may continue. Never work
around a control-ownership refusal with shell-injected clicks.

Before asking someone to sign in, check that the lease has enough time for the
test. A responsive desktop doesn't prove idle renewal is working; check the last
heartbeat if expiry is close. Heartbeats do not extend the total lifetime. If the
test won't fit, verify a permitted extension or flag the limit before sign-in.
Save requested outputs before expiry or stop; the transcript is not a backup.

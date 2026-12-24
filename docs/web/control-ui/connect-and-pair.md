---
summary: "Pair browsers and phones with the Gateway and reach the Control UI over Tailscale"
read_when:
  - Connecting a new browser or phone for the first time
  - Reaching the Control UI from outside the Gateway host
  - The dashboard loads blank or reports a protocol mismatch
title: "Connect and pair"
sidebarTitle: "Connect and pair"
---

Reach the Control UI from a new browser, phone, or network, and fix the connection when it fails.

## Device pairing (first connection)

A new browser usually needs one approval, even after you sign in. Until then it shows
`disconnected (1008): pairing required`.

If you own the Gateway, run `openclaw dashboard` on the Gateway host. It opens a one-time
link that gives this browser permanent administrator access.

To approve another browser, use the Gateway host:

<Steps>
  <Step title="List pending requests">
    ```bash
    openclaw devices list
    ```
  </Step>
  <Step title="Approve by request ID">
    ```bash
    openclaw devices approve <requestId>
    ```
  </Step>
</Steps>

Keep the page open. It connects when the request is approved. If the browser changes its
request, it gets a new `requestId`, so list the requests again before you approve.

The browser stays approved until you run
`openclaw devices revoke --device <id> --role <role>`. See [Devices CLI](/cli/devices).

<a id="sign-in-with-the-gateway-secret" />

For a named profile, add it to each command, for example
`openclaw --profile work devices approve <requestId>`. To show that profile's sign-in
token, run `openclaw --profile work gateway auth-token --show`.

### When a browser must pair again

Each browser profile is a separate device. You must pair again after you switch browsers,
clear site data, or use a private window. Remove old entries with
`openclaw devices remove <deviceId>`.

<a id="reconnect-after-the-gateway-secret-changes" />

You must also pair again after the Gateway token or password changes. Use
[a browser code](#pair-a-browser-with-a-code), or run `openclaw dashboard` on the Gateway
host. Rotating the old device token does not help.

### Connections approved automatically

| Connection                                                                                                  | Requirement                                                                      |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Direct on the Gateway host (`127.0.0.1`, `::1`, `localhost`), including a Docker port opened as `localhost` | You sign in with the Gateway token or password, and no proxy headers are present |
| Tailscale Serve                                                                                             | `gateway.auth.allowTailscale: true` and a verified Tailscale identity            |

LAN browsers and direct tailnet connections always need approval. A browser that cannot
create a device identity is refused, except with
[trusted-proxy sign-in](/gateway/trusted-proxy-auth).

To require approval for local connections too, set
`gateway.nodes.pairing.autoApproveLocal: false`.

`gateway.auth.mode: "none"` turns off Gateway sign-in. We do not recommend it for the
Control UI.

### Get administrator access

If this browser has limited access:

1. Open **Settings > Profile > Your access** and select **Request admin**.
2. Run the `openclaw devices approve <requestId>` command it shows on the Gateway host. You can also approve in **Devices** from another administrator browser with `operator.pairing`.
3. Keep the first page open until it reconnects.

**Request admin** is missing when your role does not allow administrator access. Ask an
administrator to change your role first.

If approval does not restore access, run `openclaw dashboard --json --browser-only` on the
Gateway host. Open its `browserUrl` in the same browser within ten minutes. For a remote
browser:

1. Replace a loopback base address in the link with your current Control UI address.
2. Replace the `gatewayUrl` value with your current Gateway WebSocket URL.
3. Keep the rest of the link unchanged.

Use only addresses of the same Gateway, and do not send the link to another host.

### Connection messages

| Message                               | What to do                                                                                                                                                                                                     |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **No access to this Gateway**         | Sign in as another user, or ask an administrator for operator access. Then select **Connect**.                                                                                                                 |
| **Access request declined**           | Select **Request again** to send a new request.                                                                                                                                                                |
| **Access request expired**            | Nobody answered. Select **Request again**.                                                                                                                                                                     |
| **Pairing link is no longer valid**   | Run `openclaw dashboard` again. On a host without a browser, use `openclaw dashboard --json --browser-only` and open `browserUrl` within ten minutes. You do not need to change the Gateway token or password. |
| **Protocol mismatch** after an update | Reopen with `openclaw dashboard` and hard-refresh. If that fails, clear site data for the dashboard address. This also deletes unsent drafts, and the browser must pair again.                                 |

## Pair a browser with a code

Use a code when your browser has no Gateway token and you can run a command on the Gateway
host, for example over SSH. Approval gives the browser administrator access. It is not a
guest invitation.

<Warning>
Approve only a code that you requested yourself and that matches the page in front of you.
If you run a code that someone sent you, their browser gets control of your Gateway.
</Warning>

<Steps>
  <Step title="Ask for a code">
    Open the Gateway in any browser and choose **Pair this browser**. The page shows a code such as `ABCD-EFGH` and the command to run.
  </Step>
  <Step title="Approve it on the host">
    ```bash
    openclaw pair ABCD-EFGH
    ```

    Copy the command from the page. The code includes a named profile, for example `openclaw pair work:ABCD-EFGH`. If the Gateway uses its own `OPENCLAW_STATE_DIR` or `OPENCLAW_CONFIG_PATH`, run the command with the same setting.

    Check the browser and address that the command prints, then answer.

  </Step>
  <Step title="Let the page connect">
    Keep the page open. It connects within a few seconds of approval. Do not edit the Gateway URL or choose **Connect** while you wait.
  </Step>
</Steps>

- Codes expire after ten minutes.
- **Cancel** withdraws the request. If it was already approved, remove the browser in **Devices**.
- A browser that is already paired with limited or revoked access cannot use a code. Use `openclaw dashboard`, or remove the device first.
- If the browser's saved sign-in requires a proxy, the page keeps waiting when approval fails. Try the proxy address if you know it, or follow the [pairing instructions for administrator access](/cli/pair#troubleshooting).
- Gateways with `gateway.roles`, and connections through OpenClaw ID, do not accept codes. Use the normal sign-in.
- Codes work on plain `http://` LAN addresses, but anyone on that network can read the traffic. Prefer HTTPS.
- The device token works as a bearer token on some HTTP routes. Treat it as a secret.

**No terminal access?** Do not send the code or command to anyone, including an assistant
or administrator. Choose **Cancel**, then **Back to sign-in**, and use your usual sign-in
details. If the browser then asks for device approval, approve it in **Devices** from an
administrator browser that is already signed in. Check that it is your browser first.
Codes do not appear in that list.

See [`openclaw pair`](/cli/pair) for the command's options.

## Pair a mobile device

An administrator browser can create the QR code for the iOS or Android app:

<Steps>
  <Step title="Open mobile pairing">
    Select **Devices**, then click **Connect a device** in the **Devices** card.
  </Step>
  <Step title="Connect the phone">
    In the OpenClaw mobile app, open **Settings** → **Gateway** and scan the QR code. You can copy and paste the setup code instead.
  </Step>
  <Step title="Confirm the connection">
    The official iOS/Android app connects automatically. If **Pending approval** shows a request, review its role and scopes before approving it.
  </Step>
</Steps>

Creating a setup code requires `operator.admin`. Treat the QR code and setup code like a
password while they are valid.

Outside your home network, the phone needs a `wss://` address, for example through
Tailscale Serve. Plain `ws://` works only on loopback and private LAN addresses.

A new install listens only on its own computer, so **Connect a device** shows **Set up
secure access** first. Follow one of its options on the Gateway host, such as
[Tailscale Serve](/gateway/tailscale). Restart the Gateway, reopen **Connect a device**,
and choose **Create setup code**.

See [Pairing](/channels/pairing#pair-from-the-control-ui-recommended) for security details
and other methods.

## Choose the installed app icon

Open the Gateway directly and sign in with a profile that has write access.

1. In **Settings → Appearance → Installed app icon**, choose **Use preview artwork**, **Use current agent picture** (when no custom preview is active), or **Upload custom picture** (PNG, JPEG or WebP up to 10 MB). The browser crops a centered square.
2. Select **Open install page**. There, choose **File → Add to Dock** in Safari on Mac, **Share → Add to Home Screen** on iPhone or iPad, or **Install app** in Chrome.

The app opens the normal Control UI. Existing installations and browser tabs stay unchanged. On Mac, click the icon in an installed web app's settings to replace it.

Saving uploads a copy to the Gateway. **Anyone who can reach the Gateway and has the install or image link can view it without signing in.** Signing out or switching profiles does not revoke links.

- To revoke this browser's links, replace the picture or select **Use OpenClaw default**.
- Lost a device? In any browser, sign in to the same profile and confirm **Revoke all icon links for this profile**. Downloaded copies remain.
- Database-only backups omit artwork. After a restore without the images, links expire. Choose the picture again in **Settings → Appearance → Installed app icon**.

## Tailnet access (recommended)

Keep the Gateway on loopback and let Tailscale Serve provide HTTPS:

```bash
openclaw gateway --tailscale serve
```

Open `https://<magicdns>/` (or your configured `gateway.controlUi.basePath`).

When `gateway.auth.allowTailscale` is `true`, your Tailscale identity signs you in and the
browser needs no pairing approval. To require the Gateway secret instead, set
`gateway.auth.allowTailscale: false` and `gateway.auth.mode: "token"` or `"password"`.

<Warning>
Tokenless Serve sign-in assumes that you trust the Gateway host. If untrusted local code
may run on that host, require token or password sign-in.
</Warning>

## Insecure HTTP

The dashboard works over plain HTTP (`http://<lan-ip>` or `http://<tailscale-ip>`), but
others on the network can read the Gateway token and change the page. Use HTTP only on a
LAN you trust. Some features, such as passkeys, do not work over HTTP. On a new browser,
connect one tab before you open others.

Use `https://<magicdns>/` through [Tailscale Serve](/gateway/tailscale), or
`http://127.0.0.1:18789/` on the Gateway host.

<AccordionGroup>
  <Accordion title="Trusted-proxy note">
    - [Trusted-proxy sign-in](/gateway/trusted-proxy-auth) lets **operator** sessions connect without device identity. Node sessions still need it. No setting turns device identity off.
    - A reverse proxy on the same host needs loopback in `gateway.trustedProxies` and `gateway.auth.trustedProxy.allowLoopback: true`.

  </Accordion>
</AccordionGroup>

## PWA install and web push

You can install the Control UI as an app from your browser. The installed app can receive
notifications when it is closed. See [Notifications](/web/notifications) for setup.

If Web Push asks for a migration after an upgrade, stop the Gateway and run
`openclaw doctor --fix`. Web Push does not work until you do.

OpenClaw creates its own VAPID keys. To use fixed keys, set these variables on the Gateway:

| Variable                     | Purpose                                         |
| ---------------------------- | ----------------------------------------------- |
| `OPENCLAW_VAPID_PUBLIC_KEY`  | Public key                                      |
| `OPENCLAW_VAPID_PRIVATE_KEY` | Private key                                     |
| `OPENCLAW_VAPID_SUBJECT`     | Contact URL. Defaults to `https://openclaw.ai`. |

If one installed app switches between Gateways, see
[Use more than one Gateway on one phone](/web/notifications#use-more-than-one-gateway-on-one-phone).

Gateway methods for browser subscriptions:

| Method                    | Purpose                                                                      |
| ------------------------- | ---------------------------------------------------------------------------- |
| `push.web.vapidPublicKey` | Returns the active VAPID public key.                                         |
| `push.web.subscribe`      | Registers an `endpoint` with `keys.p256dh` and `keys.auth`.                  |
| `push.web.unsubscribe`    | Removes an endpoint.                                                         |
| `push.web.test`           | Sends a test notification to all registered browsers that still have access. |

`push.test` is for the native mobile apps, not browsers.

## Runtime config endpoint

The Control UI reads its settings from `/control-ui-config.json` under the Control UI base
path. The endpoint needs a Gateway token, password, or trusted-proxy identity. Tailscale
identity does not work for it.

## Blank Control UI page

If the page says **This browser is not supported**, use an up-to-date browser or update
your system WebView.

If the page stays blank, a recovery panel appears. **Control UI is still loading** means
that downloads are still running. **Keep waiting** gives the page more time, and **Try
again** reloads it. If it stays blank:

- Turn off extensions that run on all pages.
- Try a private window, a clean browser profile, or another browser.
- Check that the Gateway is running.

## Related

- [Control UI](/web/control-ui)
- [Notifications](/web/notifications)
- [Devices CLI](/cli/devices)
- [Tailscale](/gateway/tailscale)

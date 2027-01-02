---
summary: "Give a loopback-only Gateway a stable, tailnet-only HTTPS URL with Tailscale Serve"
read_when:
  - Replacing per-client SSH tunnels with one private Gateway URL
  - Connecting macOS, iOS, or Android clients to a remote Gateway
  - Diagnosing a Tailscale Serve URL that works locally but times out remotely
title: "Give your Gateway a stable HTTPS URL"
---

Tailscale Serve gives your Gateway one HTTPS URL, `https://<host>.<tailnet>.ts.net`. Devices on your tailnet can reach it; the public internet cannot. The Gateway itself keeps listening on loopback only. The WebSocket URL is `wss://<host>.<tailnet>.ts.net`.

If you need a public URL, use [Tailscale Funnel](/gateway/tailscale#public-internet-funnel-%2B-shared-password) instead. Funnel is public, and OpenClaw requires password auth for it.

Using Headscale or your own HTTPS certificate? Follow [Headscale and external HTTPS](/gateway/tailscale#headscale-and-external-https) for a private reverse-proxy setup.

## Before you begin

You need:

- [MagicDNS](https://tailscale.com/docs/features/magicdns) enabled for your tailnet.
- [HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled in the Tailscale admin console under **DNS > HTTPS Certificates**.
- Tailscale installed and logged in on the Gateway host.
- The Gateway already configured with token, password, or trusted-proxy auth. Serve cannot be combined with `gateway.auth.mode: "none"`.

OpenClaw finds the Tailscale CLI on `PATH` or in the macOS app. You do not need to add the macOS app to `PATH`.

## 1. Enable Serve while keeping loopback bind

Run these commands on the Gateway host:

```bash
openclaw config set gateway.bind loopback
openclaw config set gateway.tailscale.mode serve
openclaw gateway restart
```

The equivalent configuration is:

```json5
{
  gateway: {
    bind: "loopback",
    tailscale: {
      mode: "serve",
    },
  },
}
```

Tailscale now serves HTTPS on port `443`. Local clients can still use `127.0.0.1:18789`.

### Optional identity-header auth

With token auth, people on your tailnet can open the Control UI without the token, because Tailscale verifies who they are. To turn this off, set `gateway.auth.allowTailscale` to `false`. With password auth it is off unless you turn it on:

```bash
openclaw config set gateway.auth.allowTailscale true
```

HTTP API requests, nodes, and device pairing still need their normal auth. See [Tailscale identity headers](/gateway/tailscale#tailscale-identity-headers-serve-only).

## 2. Allow HTTPS in your tailnet policy

If your tailnet has a restrictive policy, let your devices reach the Gateway host on TCP port `443`. Without this, the URL works on the Gateway host but times out everywhere else.

Use the form that matches your tailnet policy file.

### Modern grants policy

Add this object to the existing `grants` array:

```json
{
  "src": ["autogroup:member"],
  "dst": ["<gateway-host-or-ip>"],
  "ip": ["tcp:443"]
}
```

For example, replace `<gateway-host-or-ip>` with a host alias defined in your policy, such as `gateway-host`, or with an address such as `100.x.y.z`.

### Older ACL policy

Add this object to the existing `acls` array:

```json
{
  "action": "accept",
  "src": ["autogroup:member"],
  "dst": ["<gateway-host-or-ip>:443"]
}
```

`autogroup:member` allows every tailnet member. For a tighter policy, use a specific user, group, tag, or device. See the Tailscale documentation for [grants](https://tailscale.com/docs/features/access-control/grants) and [ACLs](https://tailscale.com/docs/features/access-control/acls).

## 3. Verify the route and loopback boundary

On the Gateway host, confirm that Serve is active:

```bash
tailscale serve status
```

The output should show `https://<host>.<tailnet>.ts.net` proxying to a local port. The port differs from the Gateway port.

From another device on the same tailnet, check the HTTPS response:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://<host>.<tailnet>.ts.net/
```

Expect `200` for the Control UI root. If this request times out but the same command returns `200` on the Gateway host, check the TCP `443` grant in the previous step first.

Finally, check that the Gateway port is not open to the network:

```bash
lsof -nP -iTCP:<port> -sTCP:LISTEN
```

For the default port, replace `<port>` with `18789`. The Gateway listener should be on `127.0.0.1:<port>`, not `0.0.0.0:<port>` or a LAN or tailnet address.

## 4. Use the URL from clients

### macOS app

In the OpenClaw macOS app:

1. Open **Settings > Connection**.
2. Set **OpenClaw runs** to **Remote (another host)**.
3. Set **Transport** to **Direct (ws/wss)**.
4. Enter `wss://<host>.<tailnet>.ts.net` in **Gateway URL**.
5. Select **Test remote**.

The app now connects directly, without an SSH tunnel.

### iOS and Android companion apps

Use the same `wss://<host>.<tailnet>.ts.net` URL when you pair or create a setup code. See [iOS app setup](/platforms/ios) and [Android connection setup](/platforms/android#connection-runbook) for their pairing steps.

## Troubleshooting

### Serve startup reports non-interactive sudo failed

The Gateway cannot answer a sudo password prompt. On the Gateway host, grant Tailscale operator access to the user that runs the Gateway. If that is your current shell user, run this once in an interactive terminal:

```bash
sudo tailscale set --operator=$USER
openclaw gateway restart
```

If the Gateway runs as a different user, replace `$USER` with that account. Then check `tailscale serve status` again. See [Tailscale prerequisites and limits](/gateway/tailscale#tailscale-prerequisites-and-limits).

### The phone cannot resolve the Serve hostname

Confirm that Tailscale is connected on the phone and that its **Use Tailscale DNS** setting is enabled, as well as MagicDNS in the tailnet admin console. Retry the full `https://<host>.<tailnet>.ts.net` URL in the phone's browser before troubleshooting OpenClaw authentication. If the hostname resolves but the request times out, allow port `443` as in step 2.

### The URL times out from other devices

Run the same `curl` command on the Gateway host. If the host returns `200` while other tailnet devices time out, allow TCP port `443` in your tailnet policy, as in step 2.

### The certificate is not issued or the first request is slow

Confirm that MagicDNS and HTTPS certificates are enabled in the Tailscale admin console. Initial certificate issuance can make the first HTTPS request take longer; let it finish, then retry.

### The serve command is unavailable

Update Tailscale. The Serve command changed in Tailscale 1.52. See the [Tailscale Serve command reference](https://tailscale.com/docs/reference/tailscale-cli/serve).

### Tailscale identity headers are not accepted

Confirm that `gateway.auth.allowTailscale` is `true` and that the request arrives through the Serve URL. Loopback, LAN, tailnet IP, and other proxy connections do not get this sign-in.

### Android says Connected (operator offline) although the browser works

Android has two connections: a node connection, and an operator connection for chat. This status means the operator connection failed. Being signed in from a browser does not sign in the app.

1. Open **Settings → Gateway** and read the authentication or pairing error for the selected Gateway.
2. For **Gateway token needed**, enter the required Gateway token or edit the connection. For an invalid saved credential or setup code, generate a fresh mobile setup code in **Control UI → Devices → Connect a device** or with `openclaw qr`, using the secure `wss://<host>.<tailnet>.ts.net` endpoint. In **Settings → Gateway → Manual Gateway → Replace setup**, paste the code, tap **Connect**, and review the confirmation. This clears saved credentials, and the node may need approval again.
3. If approval is requested, review and approve the device with the displayed instructions. Approving the node does not approve the operator connection.
4. Tap **Reconnect** and confirm that the operator connection is online.

See [Android connection setup](/platforms/android#connection-runbook) for setup codes and pairing steps.

## Related

- [Tailscale reference](/gateway/tailscale)
- [Remote access](/gateway/remote)
- [Gateway authentication](/gateway/authentication)

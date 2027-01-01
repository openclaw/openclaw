---
summary: "CLI reference for `openclaw pair` (approve a browser showing a pairing code)"
read_when:
  - A browser shows a pairing code and you need to approve it
  - You want to connect a browser without pasting a Gateway token
title: "Pair"
---

# `openclaw pair`

Approve a browser that is showing a pairing code. Choose **Pair this browser** in the Control UI to get a code. See [Pair a browser with a code](/web/control-ui/connect-and-pair#pair-a-browser-with-a-code).

```bash
openclaw pair ABCD-EFGH
openclaw pair work:ABCD-EFGH
openclaw pair dev:ABCD-EFGH --port 19002
```

A code from a Gateway with a named profile starts with that profile, such as `work:`. The command then connects to that profile. If you also pass `--profile`, it must match.

Copy the full command shown in the browser, including any `--port` option. The running Gateway can use a different port from the saved one.

The command shows the browser and asks before it approves:

```text
A browser is asking to pair with administrator access to this Gateway.

  Gateway profile     work
  Code                ABCD-EFGH
  Browser (reported)  Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ...
  Address             203.0.113.7
  Page (reported)     https://gateway.example
  Browser ID          1a2b3c4d
  Requested           just now
```

Compare **Code** with the page in front of you. Rows marked `(reported)` come from the browser and can be false.

<Warning>
Approve only a code you requested yourself. Approving a code that someone sent you gives their browser administrator control of your Gateway.
</Warning>

Codes expire after ten minutes and work once. They are not case-sensitive, and the hyphen is optional.

An approved browser appears in `openclaw devices list` and on the Devices page. To end its access, run `openclaw devices remove <deviceId>`.

## Options

| Flag                                                                                         | Effect                                               |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `--yes`                                                                                      | Approve without asking. The details are still shown. |
| `--json`                                                                                     | Print the result as JSON. Requires `--yes`.          |
| `--url <url>`, `--port <port>`, `--token <token>`, `--password <password>`, `--timeout <ms>` | Choose the Gateway connection.                       |

## Running it over SSH

Use `ssh -t host openclaw pair ABCD-EFGH`. Without `-t` there is no terminal for the question, so nothing is approved.

## Requirements

The Gateway must be running, and your connection needs `operator.admin`. A Gateway with `gateway.roles` configured refuses pairing codes. Use its sign-in method instead.

## Troubleshooting

- **No browser is waiting:** check that you reach the Gateway the browser opened. Include the profile prefix, and set the same `OPENCLAW_STATE_DIR` or `OPENCLAW_CONFIG_PATH` if that Gateway uses its own. A code also stops working when the browser cancels.
- **The browser is already paired but its access was revoked or reduced:** run [`openclaw dashboard`](/cli/dashboard) on the Gateway host and open its link in that browser. Or run `openclaw devices remove <deviceId>` and pair again.
- **The browser's saved sign-in requires a [trusted proxy](/gateway/trusted-proxy-auth).** If you know the proxy address, try opening OpenClaw there. To give this browser administrator access as the owner instead, run the `openclaw devices remove <deviceId>` command shown, then approve the same code before it expires. The browser can keep administrator access when you return through the proxy.

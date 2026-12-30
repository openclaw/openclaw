# OpenClaw Feishu/Lark

Official OpenClaw channel plugin for Feishu and Lark workplace chats. Community maintained by @m1heng.

Install from OpenClaw:

```bash
openclaw plugins install @openclaw/feishu
```

Configure the Feishu/Lark app credentials in OpenClaw, then connect the plugin to the chats where agents should receive and send messages.

## Timeouts

To change one operation, set its full key in the top-level `timeouts` map.
Values are positive integer **milliseconds**, including the WebSocket pong wait.
For example, `{"timeouts":{"plugin.feishu.media-http":180000}}` allows three minutes
for a media transfer request. This is separate from the idle time allowed between
download chunks.

| Key (prefix each with `plugin.feishu.`) | Default (ms) | What it limits                                                                                             |
| --------------------------------------- | -----------: | ---------------------------------------------------------------------------------------------------------- |
| `http`                                  |        30000 | HTTP fallback, Drive requests, comment typing reactions, and streaming-card requests                       |
| `probe`                                 |        10000 | Bot identity check when the caller supplies no budget                                                      |
| `startup-probe`                         |        30000 | Monitor startup and background identity checks                                                             |
| `ai-agent-registration`                 |        10000 | Background AI-agent registration request                                                                   |
| `app-registration`                      |        10000 | Each setup registration or owner lookup request; polling cannot exceed the provider’s device-code lifetime |
| `bot-name`                              |         1500 | Sender bot name lookup                                                                                     |
| `reaction-verify`                       |         1500 | Each message or chat lookup used to verify a reaction                                                      |
| `comment-verify`                        |         3000 | Each Drive metadata, comment, or reply page request                                                        |
| `media-http`                            |       120000 | Each media upload or resource download request                                                             |
| `media-chunk-idle`                      |       120000 | Wait for the next inbound media chunk                                                                      |
| `media-duration-probe`                  |         5000 | Media duration lookup with ffprobe                                                                         |
| `video-cover-extract`                   |         5000 | Video cover extraction with ffmpeg                                                                         |
| `video-cover-upload`                    |         5000 | Cover upload request and the time the sender waits for it before falling back to a file                    |
| `websocket.discovery`                   |        15000 | Request for the WebSocket endpoint                                                                         |
| `websocket.pong`                        |         3000 | Wait after a ping for a pong or other inbound frame before reconnecting                                    |
| `chat-task`                             |       300000 | Wait before releasing a per-chat queue slot; releasing the slot does not cancel its running task           |
| `webhook-drain`                         |         5000 | Wait on shutdown for pending webhook responses before closing them                                         |

An explicit caller budget takes precedence. Wiki links in Drive comments use the
ordinary HTTP timeout, not `comment-verify`. For ordinary HTTP, an existing
`OPENCLAW_FEISHU_HTTP_TIMEOUT_MS` or account `httpTimeoutMs` setting takes precedence
over `plugin.feishu.http`. Comment typing requests use `plugin.feishu.http` directly
(30 seconds by default). Media transfers keep their separate 120-second default.
Neither changes WebSocket endpoint discovery: use `plugin.feishu.websocket.discovery`
to override the SDK’s 15-second deadline.
`OPENCLAW_FEISHU_STARTUP_PROBE_TIMEOUT_MS` still overrides `startup-probe`.

# MiniMax (OpenClaw plugin)

Bundled MiniMax plugin for both:

- API-key provider setup (`minimax`)
- Token Plan OAuth setup (`minimax-portal`)

## Enable

```bash
openclaw plugins enable minimax
```

Restart the Gateway after enabling.

```bash
openclaw gateway restart
```

## Authenticate

OAuth:

```bash
openclaw models auth login --provider minimax-portal --set-default
```

API key:

```bash
openclaw setup --wizard --auth-choice minimax-global-api
```

## Request deadlines

Set positive millisecond values under the root `timeouts` map. These keys apply to both `minimax` and `minimax-portal`:

| Key                                  |   Default | Scope                                                                                             |
| ------------------------------------ | --------: | ------------------------------------------------------------------------------------------------- |
| `plugin.minimax.h3-image-generation` |   610,000 | H3 image generation and editing; does not change image-01                                         |
| `plugin.minimax.music-generation`    |   300,000 | Music generation including response reads and download                                            |
| `plugin.minimax.music-download`      |   120,000 | Downloading a generated music file                                                                |
| `plugin.minimax.video-generation`    | 1,200,000 | The full video job, including polling and download                                                |
| `plugin.minimax.video-request`       |   120,000 | Individual video HTTP requests, including status, metadata, and downloads                         |
| `plugin.minimax.oauth-request`       |    30,000 | One OAuth authorization, token poll, or refresh request; does not extend the device code's expiry |

An explicit call timeout takes precedence. If you set a music or video generation budget, its nested requests inherit that budget unless you also set the corresponding download or request limit. A nested request cannot outlast the time remaining for the operation.

## Notes

- MiniMax OAuth uses a user-code login flow.
- OAuth currently targets the Token Plan path.

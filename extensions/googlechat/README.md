# OpenClaw Google Chat

Official OpenClaw channel plugin for Google Chat spaces and direct messages.

Install from OpenClaw:

```bash
openclaw plugins install @openclaw/googlechat
```

Configure the Google Chat app credentials and allowed spaces in OpenClaw. The plugin lets agents receive Google Chat events and reply through the configured app.

## Operation timeouts

Set these keys in the top-level `timeouts` object. Values are positive milliseconds.

- `plugin.googlechat.api-request`: API request and response read (30,000). An explicit status probe timeout takes precedence.
- `plugin.googlechat.media-download`: media request and response read. By default, the total is 30 seconds plus the transfer time at 256 KiB/s for the allowed size, capped at 15 minutes. Setting a value replaces that estimate.
- `plugin.googlechat.response-idle`: maximum silence between response chunks, including error bodies. The default is 30,000; an API or media timeout override also sets its idle budget unless you specify this key separately.
- `plugin.googlechat.auth-request`: requests made by the Google authentication client (30,000).
- `plugin.googlechat.cert-fetch`: fetch and read signing certificates for project-number token verification (30,000). Certificate cache lifetime does not change.

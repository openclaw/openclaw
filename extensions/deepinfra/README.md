# OpenClaw DeepInfra Provider

Official OpenClaw provider plugin for DeepInfra.

Install from OpenClaw:

```bash
openclaw plugins install @openclaw/deepinfra-provider
openclaw gateway restart
```

See <https://docs.openclaw.ai/providers/deepinfra> for setup and configuration.

## Timeouts

Set these keys in the root `timeouts` map, in positive milliseconds.

- `plugin.deepinfra.model-discovery` and `plugin.deepinfra.pricing-discovery` each default to 5,000 ms. They cover separate metadata and pricing requests. The host catalog deadline still applies.
- `plugin.deepinfra.speech-synthesis` defaults to 120,000 ms. An explicit speech timeout or TTS timeout takes precedence.
- `plugin.deepinfra.video-generation` sets one deadline for submitting and polling a video job. An explicit video timeout takes precedence. With no whole-job deadline, polling keeps its existing limit of 120 attempts, five seconds apart.
- `plugin.deepinfra.video-http` defaults to 60,000 ms per submission or status request when there is no whole-job deadline. With a whole-job deadline, each request uses the time remaining.

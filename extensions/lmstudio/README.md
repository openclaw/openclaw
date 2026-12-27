# LM Studio Provider

Bundled provider plugin for LM Studio discovery, auto-load, and setup.

Set these keys in the root `timeouts` map. Values are positive integer milliseconds.

- `plugin.lmstudio.model-discovery` (default `5000`): list native models for discovery, setup, or embedding identity lookup without preloading.
- `plugin.lmstudio.model-load` (default `120000`): budget for each preflight list and load request during chat or embedding preload. An explicit request timeout wins; chat preload also honors the model or provider request timeout before this fallback.
- `plugin.lmstudio.load-error-chunk` (default `10000`): maximum idle wait for each chunk of a failed load response, within the request deadline.
- `plugin.lmstudio.embedding-inline-batch` (default `600000`): outer deadline for an inline memory embedding batch.

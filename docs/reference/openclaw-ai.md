---
summary: "The @openclaw/ai npm package: reusable model transports, isolated runtimes, and host policy ports"
title: "@openclaw/ai package"
read_when:
  - You want to reuse OpenClaw's model transports in another application
  - You want to know what the @openclaw/ai package exports
---

`@openclaw/ai` is OpenClaw's model layer as a library. It provides message, tool,
and stream types, validation, event streams, and transports for eight API families:
Anthropic Messages, OpenAI Completions, OpenAI Responses, Azure OpenAI Responses,
ChatGPT/Codex Responses, Google Generative AI, Google Vertex, and Mistral
Conversations.

It is released with the root `openclaw` package at the same version. You can depend
on it without installing OpenClaw.

## Quick start

```js
import { createLlmRuntime } from "@openclaw/ai";
import { registerBuiltInApiProviders } from "@openclaw/ai/providers";

const runtime = createLlmRuntime();
registerBuiltInApiProviders(runtime.registry);

// `model` (a model descriptor), `messages`, and `apiKey` are supplied by you;
// see `examples/ai-chat` for concrete values.
const stream = runtime.streamSimple(model, { messages }, { apiKey });
for await (const event of stream) {
  if (event.type === "text_delta") process.stdout.write(event.delta);
}
const result = await stream.result();
```

A runnable version lives in the repository at `examples/ai-chat`.

## Design contract

- **Nothing is global.** Importing the package registers nothing.
  `createApiRegistry()` and `createLlmRuntime()` return separate instances.
  `registerBuiltInApiProviders(registry)` adds the built-in transports to one of them.
- **You supply the host policy.** Request guarding (for example against SSRF),
  credential masking in diagnostics, OpenAI strict-tool defaults, and logging do
  nothing until you configure them with `configureAiTransportHost`.
- **You supply the model and credentials.** Pass a `Model` object and options. The
  package does not handle model catalogs, retries, or failover.
- **`internal/*` subpaths are not API** and carry no semver guarantee.

## Subpath exports

| Subpath          | Contents                                                                       |
| ---------------- | ------------------------------------------------------------------------------ |
| `.`              | Contracts, `createApiRegistry`, `createLlmRuntime`, `configureAiTransportHost` |
| `./providers`    | `registerBuiltInApiProviders`, `resetApiProviders`                             |
| `./types`        | Model/message/tool/stream types                                                |
| `./validation`   | Tool argument validation                                                       |
| `./diagnostics`  | Diagnostics contracts, transport logging, and sanitized URL formatting         |
| `./event-stream` | Shared `EventStream` implementation                                            |
| `./internal/*`   | OpenClaw-internal, no semver guarantee                                         |

For logging helpers only, import `emitModelTransportDebug`,
`formatModelTransportDebugUrl`, and `formatModelTransportDebugBaseUrl` from
`@openclaw/ai/diagnostics`. It does not load the provider transports.

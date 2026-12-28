---
summary: "Factory-form speech, transcription, and voice registration, and Computer Use providers"
title: "Plugin SDK native provider factories"
sidebarTitle: "Native providers"
read_when:
  - You are registering a speech, transcription, or realtime voice provider
  - You are building a node-local Computer Use plugin
---

Part of the [Plugin entry points](/plugins/sdk-entrypoints) reference.

## Native provider factories

`registerSpeechProvider`, `registerRealtimeTranscriptionProvider`, and
`registerRealtimeVoiceProvider` accept either a complete provider descriptor or
a synchronous factory receiving `PluginCapabilityCatalogContext`:

```typescript
register(api) {
  api.registerRealtimeTranscriptionProvider((context) =>
    buildRealtimeTranscriptionProvider(context),
  );
}
```

Use the same factory for full registration and an optional capability catalog.
The host supplies auth, request, and transport operations through `context`.

- Return synchronously. A thrown error or a promise fails registration.
- Do not load execution SDKs, read credentials, or start sessions while you build
  the descriptor. Do that work in its methods.
- Full registration can bind its own broker or logger in the factory closure. Do
  not replace such a descriptor with a catalog-only one.

Object registrations are also supported. Before you publish a plugin that uses
factory arguments, set its `compat.pluginApi` floor to a host release that
supports them. A lower `minHostVersion` does not override that requirement.

## Computer Use providers

**Import:** `openclaw/plugin-sdk/computer-use`

Node-local Computer Use plugins register one provider through
`registerComputerUseProvider(api, provider)`. The helper registers the
`screen.snapshot` and dangerous `computer.act` commands and the matching Gateway
invoke policy. The provider handles availability, execution, serialization, frame
state, driver lifecycle, and cleanup.

- `capabilities()` is synchronous and runs before a desktop is prepared. Do not
  start a driver or probe native availability in it. Keep the provider generation
  it reports stable while the provider is registered.
- Use `prepare`, `isAvailable`, and `openExecution` for runtime readiness and
  resources.
- A node host accepts one provider. Registering a second one is a conflict, not a
  fallback.

The same entry point exports TypeBox schemas, static types, and compiled
validators for the two command payloads and the snapshot result.

### Native desktop sharing

Set `supportsRevocableDesktop: true` only if `snapshot` and `act` call
`assertAuthority` immediately before each driver operation, including after
queueing. A snapshot outside an execution must never authorize input.

**Minimum host version:** This opt-in is unreleased. OpenClaw `2026.12.22`
and `2026.12.24-beta.2` ignore it. If your plugin requires native sharing,
wait for the first release that ships `supportsRevocableDesktop`. Set
[`openclaw.install.minHostVersion`](/plugins/manifest/package-json) to that
release or later and `openclaw.compat.pluginApi` to the SDK version you built
against. Registration alone does not establish native sharing support.

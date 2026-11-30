---
summary: "Use on-device Microsoft Foundry Local models for Utility work on a Windows Gateway"
read_when:
  - You want a free on-device Utility model on Windows
  - You are installing the Foundry Local runtime or downloading its models
  - You want an agent to delegate one bounded text turn to a local model
title: "Foundry Local"
---

The installable **Foundry Local** plugin runs Microsoft Foundry Local chat models
on the Windows machine that hosts the Gateway. It is a free on-device **Utility**
model. Setup saves it in `utilityModel` and leaves your primary conversation model
unchanged. Agents can also delegate one bounded text turn to it with the
`foundry_local_complete` tool.

The plugin uses `foundry-local-sdk` 2.5.0 inside a separate worker process. It does
not use the standalone Foundry Local CLI or service, and it does not route through
a paired node.

## Requirements

- The Gateway runs on Windows x64 or Windows arm64.
- The plugin is installed. It is not bundled with OpenClaw because its native
  runtime is too large for the core package.
- Enough disk space for the runtime (about a 210 MB download, mostly ONNX Runtime
  packages) and the models you choose.

## Install

On a compatible host:

```sh
openclaw plugins install @openclaw/foundry-local
```

The plugin requires a host that includes its runtime worker entry. Each release sets
its `pluginApi` requirement to that release's host version, so older hosts reject it
during install.

## Set up

Run `openclaw onboard` on the Windows Gateway and choose **Foundry Local
(on-device)**. Setup asks separately before each download:

1. **Runtime.** The pinned ONNX Runtime and ONNX Runtime GenAI packages for the SDK
   come from `api.nuget.org`. Each package is checked against its pinned size and
   SHA-512 hash, then published atomically into
   `<stateDir>/tools/foundry-local/`. Declining installs nothing.
2. **Model.** If no chat model is cached, setup offers the SDK catalog. Declining
   downloads nothing and setup stops. Downloaded models live in
   `<stateDir>/models/foundry-local/`.
3. **Utility model.** Pick one of the downloaded models. Setup writes the
   `foundry-local` provider and sets `utilityModel` to `foundry-local/<id>`. It
   never changes your primary model and never switches models automatically.

You can perform the same steps from the command line:

```sh
openclaw foundry-local install-runtime
openclaw foundry-local catalog
openclaw foundry-local download <model-id>
openclaw foundry-local models
```

`models` lists only cached models. `catalog` and `download` are the only commands
that contact the model catalog.

## Which models count as local

OpenClaw lists a model only when the SDK metadata shows it is a Foundry Local
registry entry for chat completion with a CPU, GPU, or NPU runtime and explicit
token limits. Registered external models, test models, other tasks, and entries
with missing or malformed metadata are never offered. Model IDs include their
version, for example `qwen2.5-0.5b-instruct-generic-cpu:4`.

## Use it

Once selected, OpenClaw sends Utility work, such as titles and summaries, to the
local model. Run one prompt directly:

```sh
openclaw infer model run --local --model foundry-local/<model-id> --prompt "Summarize this"
```

### Delegate one turn from an agent

The `foundry_local_complete` tool sends one prompt, with an optional system
message, to a Foundry Local model and returns its text:

- It uses the agent's `utilityModel` unless the call names
  `model: "foundry-local/<id>"`. Other providers are refused.
- The local model receives no tools. Tool calls it writes are returned as text and
  are never run.
- Prompts are limited to 32,000 characters and system messages to 8,000.
  `maxTokens` ranges from 1 to 2,048 and defaults to 512. Output beyond 16,000
  characters is truncated with a note.
- Each call has a 180-second limit that covers loading and generation. On failure
  or timeout the tool returns an error and does not retry. It never falls back to
  your primary model or a cloud model.

The tool is available only on Windows after Foundry Local is configured.

## Runtime and lifecycle

One worker process per plugin registration serves Utility runs, CLI runs, and the
tool. The worker loads one model at a time. Requests for another model wait until
the current generation finishes, so a model is never unloaded beneath a running
generation. Up to four requests can wait; more are rejected. Stopping the plugin
cancels queued work and stops the worker.

The SDK cannot confirm that a generation stopped when its request is aborted or
fails, so OpenClaw restarts the worker before running anything else. Models run
inside the worker process (the SDK's in-process mode, not its shared host), so
the worker's confirmed exit ends OpenClaw's use of the model. OpenClaw has not
verified whether the native runtime leaves any child processes behind.

Each request has a limit that starts when it is queued and covers waiting and
running: 2 minutes for model listings, 10 minutes for a model load, and 2 hours
for a download. A request that expires while waiting fails without being sent
and does not affect the running request. A running request that expires, or a
generation that holds its model for over 15 minutes, restarts the worker. A
cancelled caller gets its error at once; the worker gets 10 seconds to finish
the native call before it is restarted. If OpenClaw cannot confirm that a worker
it killed has exited, Foundry Local refuses all further requests until you
restart the Gateway. A worker whose Gateway disconnects kills itself after 8
seconds if a pending native call never returns. This cannot help while a native
call blocks the worker; behavior after an abrupt Gateway crash is unverified.

The SDK serves models on a loopback port it chooses. Models load on first use and
stay loaded until another model is requested or the worker stops.

If the runtime is missing, damaged, or locked by another OpenClaw process,
requests fail with a message naming the next step. A previously installed runtime
is never deleted to make room for a repair.

## Limitations

- Only text input and output are supported.
- GPU and NPU models depend on the execution providers available on your machine.
  OpenClaw does not install drivers or execution providers.
- Gateway transport, NPU generation, and Windows on Arm addon loading under every
  supported Node.js build have not yet been verified end to end.

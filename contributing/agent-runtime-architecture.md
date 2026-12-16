---
title: "Agent runtime architecture"
summary: "How OpenClaw structures the built-in agent runtime: code layout, boundaries, resource manifests, and runtime selection."
---

OpenClaw owns the built-in agent runtime. Runtime code lives under `src/agents/`, model/provider transport lives under `src/llm/`, and `openclaw/plugin-sdk/*` barrels expose the plugin-facing contracts.

## Runtime Layout

| Path                                | Owns                                                                                                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/agents/embedded-agent-runner/` | Built-in attempt loop (`run.ts`, `run/`), model selection and provider normalization (`model*.ts`), per-provider request params (`extra-params.*`), compaction, transcript and session wiring.                            |
| `src/agents/sessions/`              | Session persistence (`session-manager.ts`), resource discovery (`package-manager.ts`, `resource-loader.ts`), in-session `extensions` loading, prompt templates, skills, themes, and TUI-backed tool renderers (`tools/`). |
| `packages/agent-core/`              | Reusable agent core (`@openclaw/agent-core`): agent loop, harness types, messages, compaction helpers, prompt templates, skills, and session storage contracts.                                                           |
| `src/agents/runtime/`               | OpenClaw facade that wires `@openclaw/agent-core` to the plugin SDK LLM runtime and re-exports it plus local proxy utilities.                                                                                             |
| `src/agents/agent-tools*.ts`        | OpenClaw-owned tool definitions, parameter schemas, tool policy, before/after tool-call adapters, and host/sandbox edit tools.                                                                                            |
| `src/agents/agent-hooks/`           | Built-in runtime hooks: compaction safeguard, compaction instructions, context pruning.                                                                                                                                   |
| `src/agents/harness/`               | Harness registry, selection policy, and lifecycle for the built-in and plugin-registered harnesses.                                                                                                                       |
| `src/llm/`                          | Model/provider registry, transport helpers, and provider-specific stream implementations (`src/llm/providers/`).                                                                                                          |

## Boundaries

Core calls the built-in runtime through OpenClaw modules and SDK barrels. No external agent framework packages remain. Plugins use documented `openclaw/plugin-sdk/*` entrypoints and do not import `src/**` internals.

`@earendil-works/pi-tui` remains a third-party dependency: a terminal component toolkit used by the local TUI and session tool renderers. Internalizing it would be a separate vendoring effort.

## Streaming update ownership

Assistant `message_update` envelopes reconstructed from partial-free text deltas
are shallow-frozen and shared with the loop's current message. Later deltas create
new envelopes, preserving retained earlier text snapshots. Nested metadata is not
deep-frozen. Listeners should read updates and keep their own derived state;
terminal-message hooks retain their existing mutation behavior.

Provider-owned partial snapshots remain mutable while streaming. Agent-core
copies their top-level envelope before publication so retained updates preserve
references when a provider replaces fields such as `content` or `usage`.

## Manifests

Resource packages declare OpenClaw resources in `package.json` metadata. Entries are file paths or globs relative to the package root:

```json
{
  "openclaw": {
    "extensions": ["extensions/index.ts"],
    "skills": ["skills/*.md"],
    "prompts": ["prompts/*.md"],
    "themes": ["themes/*.json"]
  }
}
```

Resource types not listed in a manifest fall back to discovery of conventional `extensions/`, `skills/`, `prompts/`, and `themes/` directories.

## Runtime Selection

- The built-in runtime id is `openclaw`. The legacy alias `pi` normalizes to `openclaw`. The alias `codex-app-server` normalizes to `codex`.
- Plugin harnesses register additional runtime ids (for example `codex`).
- Runtime policy is model/provider-scoped `agentRuntime.id` config (model entry wins over provider entry). Unset or `default` resolves to `auto`.
- `auto` selects a registered plugin harness that supports the effective provider route, otherwise the built-in OpenClaw runtime. A provider or model prefix alone never selects a harness.
- OpenAI may select `codex` implicitly. This happens only for an exact official HTTPS Platform Responses or ChatGPT Responses route with no authored request override. Completions adapters, custom endpoints, and routes with authored request behavior stay on `openclaw`. Plaintext official HTTP endpoints are rejected. See [OpenAI implicit agent runtime](https://docs.openclaw.ai/providers/openai/runtimes#implicit-agent-runtime).

## Model Runtime Generations

Gateway startup and config, plugin, or auth publication build one prepared model runtime generation per configured agent. Each generation owns the discovered auth template, model registry, and projected model catalog as one atomic snapshot. Agent runs fork mutable auth and registry stores from that snapshot. Browse, status, cron, doctor, TUI, PDF, and image paths read the published catalog instead of repeating filesystem discovery.

Standalone embedded runtimes publish the same snapshot shape at their activation boundary. A failed or stale generation is never served alongside a newer partial generation. The lifecycle owner must publish a complete replacement first.

Runtime selections resolve in the requesting agent's scope before becoming owner keys. Lease admission carries that prepared choice forward and reads the exact owner's snapshot. Retries must observe a changed owner or publication gate; unchanged publication state fails with a retryable error instead of blocking the Gateway event loop.

If publication supersedes unfinished run preparation, admission prepares again on the current generation once before reporting a retryable error. A channel reply or Gateway agent turn whose captured dispatch generation was replaced before execution, for example while a session worktree was being prepared, discards that selection and enters current admission. An embedded run that inherits a derived plugin view it cannot reuse admits once on the configured generation that view came from, so it never leaves its admitted publication; if a newer publication has replaced that configured generation, admission still fails. These retries do not replay model requests or tools. Once execution begins, nested work stays pinned to its admitted generation; changing plugin owners at that point could mix callbacks and resources from different generations.

Auth-triggered publication allows up to two fresh-generation retries for supersession. Exhaustion remains a typed, retryable error, and a later request can recover the configured owner through normal catalog recovery. Other lifecycle failures retain their existing single fresh-generation retry.

## Compute workers

Code-mode execution, compaction planning, and file-tool planning use the reusable `WorkerTaskPool`.
Its scheduler and task protocol live in the private `@openclaw/worker-runtime`
package. The OpenClaw host adapter owns native worker creation, resource custody,
and process accounting. Plugins use the public
[worker SDK entrypoints](https://docs.openclaw.ai/plugins/sdk-overview/infrastructure#worker-task-admission).

The package keeps task results, execution settlement, and resource release as
separate facts. A retained task can return a result while its owner still holds
the worker and input charge. Native operations, database resources, and cleanup
receipts make that distinction necessary; a general-purpose task queue alone
does not replace those owners. The
[package contributor guide](https://github.com/openclaw/openclaw/blob/main/packages/worker-runtime/README.md)
explains the host boundary, async context lifetime, and reproducible benchmarks.

These compute pools share a CPU admission limit of `max(1, availableParallelism() - 1)`
within the calling isolate, reserving a CPU where possible for the Gateway. Ordered
database and model-generation workers keep their existing independent limits.

Reader pools cap at two workers even on hosts with many CPUs; extra read isolates
replicate loaded code and caches without helping workloads whose queues are already
short. Compute pools retain a four-worker cap, while writers and singletons remain
serial. Pools create workers on demand and use their existing idle retirement.
Physical session disk accounting uses the reader limit so independent stores can
scan concurrently without creating a worker for each store.
Shared-state readers retain at least two slots so a held settlement read cannot
block a fresh catalog read. Foreground transcript history and search also use the
two-worker reader cap, except that history on PostgreSQL agent stores uses two
workers per CPU above one, up to four: those workers spend most of a request
blocked on database bridge replies. The SQLite broker multiplexes independent
database owners over two writer isolates, preserving per-database ordering without
multiplying loaded backends on high-core hosts. These pools keep their existing
admission and native-resource cleanup owners.

File-tool workers perform pure edit matching, Unicode normalization, and diff
computation. One prepared patch supplies both display and unified-patch receipts,
including previews. The file-tool caller keeps the mutation queue, filesystem
access, persisted-byte verification, and authority checks; it revalidates authority
and cancellation after planning before changing files. Write receipts retain their
existing size and edit-distance limits.
The shared runtime-process registry resolves the planning worker in both the
installed package and the sealed portable-worker bundle.

Admission includes queued, preparing, and running tasks. Each pool defaults to
128 pending tasks and 256 MiB of producer-reported retained input; compute pools
also share those pending limits. Producers supply known input sizes without an
extra serialization pass. This bounds reported input retention, not total worker
heap usage. Excess work fails with `WorkerTaskError.code = "overloaded"`.
Cancellation retains the execution permit and input reservation until both the
worker stops and asynchronous input preparation settles. If the initial stop
succeeds, result rejection follows its execution receipt without waiting for
preparation. A failed stop can reject earlier while retaining native custody and
the pending receipt for retry. Successful pool closure joins the remaining
preparation and input cleanup; graceful rotation can finish before canceled
preparation settles.

Waiting compute pools request checkpoints from code-mode host exchanges so that
nested work can progress. Idle workers release CPU admission and retire after
the pool's idle timeout. Local `node:diagnostics_channel` subscribers to
`openclaw.worker.task` can observe queue, preparation, execution wall time,
message transfer time, and pending task/input counts. These events contain no
task inputs; execution wall time includes worker startup and host waits.

Model-context transcript reads have a three-minute local worker deadline to allow
for cold startup on slow hardware. Caller cancellation still stops the read.
A local worker deadline stops model fallback and does not mark provider credentials
unhealthy. Context-read failures report “Context preparation timed out locally”;
retry the request and check Gateway logs for slow context reads if it persists.
An actual provider HTTP 408 retains the provider timeout and fallback policy.

## Related

- [OpenClaw agent runtime workflow](openclaw-agent-runtime.md)
- [Agent runtimes](https://docs.openclaw.ai/concepts/agent-runtimes)

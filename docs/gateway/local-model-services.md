---
summary: "Start local model servers on demand before OpenClaw model and embedding requests"
read_when:
  - You want OpenClaw to start a local model server only when its model or embedding provider is selected
  - You run ds4, llmman, vLLM, llama.cpp, MLX, or another OpenAI-compatible local server
  - You need to control cold start, readiness, and idle shutdown for local providers
title: "Local model services"
---

`models.providers.<id>.localService` starts a provider-owned local model server on demand. When a model or embedding request selects that provider, OpenClaw checks the health endpoint, starts the process if it is down, waits for readiness, then sends the request. Use it to avoid keeping expensive local servers running all day.

## How it works

1. A model or embedding request resolves to a configured provider.
2. If that provider has `localService`, OpenClaw checks `healthUrl`.
3. On a successful check, OpenClaw uses the already-running server.
4. On a failed check, OpenClaw reuses its live managed process if another request still holds a lease on that process and no startup or stop is in progress. Otherwise, it restarts an unhealthy managed process or spawns `command` with `args`.
5. OpenClaw polls the health endpoint until `readyTimeoutMs` expires.
6. The request goes through the normal model or embedding transport.
7. If OpenClaw started the process, it stops the process once it has been idle for the unload time after the last in-flight request and agent reply: `idleStopMs` when the provider sets it, otherwise `models.localModels.unloadAfterMs` for the current power source (see [Unloading idle models](#unloading-idle-models)). Neither set means the process keeps running until OpenClaw exits.

OpenClaw does not install launchd, systemd, Docker, or any daemon for this. The server is a plain child process of whichever OpenClaw process first needed it.

Startup is serialized per configured provider and command/argument/env set, so concurrent chat and embedding requests for the same service do not spawn duplicate servers. Each request holds its own lease until response handling completes, so idle shutdown waits for every in-flight model and embedding request. An agent reply also holds its model's service while it runs tools between model requests (see [Unloading idle models](#unloading-idle-models)). Configured provider aliases remain distinct: two aliases can point at different GPU hosts without collapsing onto the same Ollama, LM Studio, or OpenAI-compatible adapter id.

A failed health check does not interrupt another request that already holds an issued lease on a live managed process. Requests still waiting to acquire a lease do not prevent recovery: concurrent requests to an idle unhealthy server share one restart. If the server is genuinely hung, it stays running while a stuck request holds a lease; that request's own timeout releases the lease. After all leases are released, the next request can restart the unhealthy server. An exited process is still replaced even if older leases have not been released. Those older leases do not prevent recovery of an idle, unhealthy replacement.

OpenClaw waits for any idle shutdown already in progress when it closes local services. A new request for the same service waits for that stop before acquiring a replacement. Shutdown errors remain visible; subsequent requests recheck the owned process before starting a replacement.

Shutdown completion requires the child and its output streams to close and pending tree-termination operations to finish. A missing PID alone does not release the service for replacement.

Final exit observation starts after bounded tree-termination helpers finish. On Windows, this lets `taskkill` complete without reporting an already-closed service as a shutdown failure.

If another OpenClaw process already has a healthy server at the same `healthUrl`, this process reuses it without adopting it (each process only manages the child it personally started). Startup and exit logs include timing and exit details.

For a child it started, OpenClaw retains the most recent 8 KiB of raw stderr in memory and exposes up to 64 recent lines with the owning request's failure. Diagnostic output is redacted before it leaves the owner, including configured environment and request credential values. This captures lazy model-load failures that occur after readiness. The output pipes remain unreferenced so they do not keep a one-shot CLI host alive.

If the server fails to start, does not become ready in time, or stops while streaming a reply, OpenClaw names the server and reports its exit code or signal when known. If the server wrote to stderr, its recent redacted output starts on the next line. OpenClaw does not repeatedly restart that server within the turn. It can still try a configured fallback.

Embedding failures also reach the existing Gateway memory diagnostics and `memory status --deep`. A separate process reusing a healthy server cannot read its owner's in-memory tail or exit status. Chat HTTP failures include the tail for bounded OpenAI-compatible JSON errors; existing SDK message limits still apply. Successful responses and service exit logs do not emit the tail.

For its pinned managed installation, llama.cpp checks for orphaned servers before
the first local-service request in a new host process. On native Apple silicon
macOS, it reclaims a launchd-adopted router only when the native executable
is exactly this state directory's managed binary and its explicit host, port,
and preset arguments match; relative presets also require the configured working
directory. It captures matching descendants, sends SIGTERM, waits up to five
seconds, then uses SIGKILL if needed. Process birth and executable identities are
rechecked before each signal. Live parents, custom binaries, other state
directories, configurations without unique explicit host/port/preset arguments,
and different ports or presets are left alone. A new managed child
then starts normally, including after a previous Gateway died from SIGHUP,
SIGKILL, or a crash. This does not change inherited `nohup` signal handling.

Update the host and plugin together to enable recovery; older compatible hosts
without the recovery capability keep their existing reuse behavior.
Hosts without native process identity support, Linux, and Windows retain
the existing reuse behavior; Linux PID 1 may itself be a live Gateway, so parent
PID alone cannot identify an orphan. On a supported host, if a matching orphan cannot be safely identified,
startup reports its PID and asks you to stop it manually before retrying.

## Managed llama.cpp

The official llama.cpp provider generates this shape automatically. Its guided
setup installs a pinned, verified `llama-server`, writes an absolute command and
router preset, selects a free loopback port, and stores the resulting `baseUrl`
and `localService` config. Chat and local embeddings lease the same managed
router through the normal OpenAI-compatible transports.

Do not copy a generated command path between machines. Run llama.cpp setup on
each Gateway host so OpenClaw selects and verifies the matching platform build.
See [llama.cpp Provider](/plugins/llama-cpp).

Setup leaves `idleStopMs` unset, so `models.localModels.unloadAfterMs` decides
when the router stops. Earlier releases wrote `idleStopMs: 600000` (10 minutes);
setup keeps an existing value, and that value still wins over
`models.localModels`. Remove it with
`openclaw config unset models.providers.llama-cpp.localService.idleStopMs` to
use the shared setting.

## Unloading idle models

`models.localModels` holds one setting for every local model server that
OpenClaw manages on this computer, with one value while plugged in and one on
battery:

```json5
{
  models: {
    localModels: {
      // Whether to load a chat's local model when you open the chat.
      preloadOnChatOpen: { pluggedIn: true, onBattery: true },
      // Unload this many milliseconds after the model was last used; 0 never unloads.
      unloadAfterMs: { pluggedIn: 0, onBattery: 900000 },
    },
  },
}
```

Both values of `unloadAfterMs` default to `0`, so a model stays loaded until
OpenClaw exits. With a value set:

- The countdown starts when the last in-flight request to the server finishes
  and no agent reply is using the model, and stops while any request or reply
  holds the server. Each new request or reply starts it again from the full
  time.
- A reply holds its model from start to end, also while it runs a tool between
  two model requests. While it waits for your approval (a command on the
  Gateway host or on a paired node, or a plugin's approval for a tool call), it
  lets go, so the wait counts toward the unload time, as after a finished
  reply. Once the approval is granted, denied or expires, the reply holds the
  model again until it ends; if the model was unloaded meanwhile, the reply's
  next request loads it again. A reply that waits for you to allow a message to
  another session (**Send messages** or **Receive messages** set to **Ask**)
  keeps its model loaded meanwhile.
- A changed setting applies right away, and a change of power source within a
  minute. Both count from the same moment; if that much time has already
  passed, the server stops at once.
- Time asleep counts. After the computer wakes, a server whose time ran out
  during sleep stops within a minute.
- A provider's own `localService.idleStopMs` replaces the setting for that
  provider and does not change with the power source. Editing it also applies
  to a loaded server while the provider still names that server: by its
  `healthUrl`, or without one by the `baseUrl` (its own or a model's) that the
  server's last request used, written the same way apart from slashes at the
  end. Any other server of the provider, such as one at an address from the
  model catalog, keeps the time it had at its last request; if it had none, it
  stays loaded while the provider sets a time of its own. Settings → Models
  names each provider that sets its own time under **Local models**, with that
  time.

OpenClaw reads the power source from `/sys/class/power_supply` on Linux (where
supplies that belong to a peripheral do not count), from `pmset -g ps` on
macOS, and from the Windows AC line status. A computer without a battery, or
one whose power source cannot be read, counts as plugged in. While a loaded
server waits to unload and the two values differ, OpenClaw checks the power
source once a minute, and once more right before it unloads the model.

With `preloadOnChatOpen` on, OpenClaw loads a chat's model before you send
anything: when you open the chat, come back to it (its tab or window shows
again), focus the window that shows it, or choose a model for a chat that's on
screen. The Control UI's New chat page does the same when it shows, when you
come back to it or focus its window, and when you choose a model or agent there,
with the model you picked or the agent's default, unless the new chat would run
on another computer or in a hosted environment. When the setting's two values
differ, OpenClaw reads the power source at that moment. OpenClaw starts the
model's server and sends it no chat request. A server that loads its model at
start, such as `llama-server -m`, is then ready. When the server is a llama.cpp
router (`--models-preset`, as llama.cpp setup writes it) on this computer's
loopback address, OpenClaw also asks it to load the chat's model
(`POST /models/load`), then waits until the router reports the model loaded
(`GET /props?model=`). The two requests together get as long as the server's
start may take (`localService.readyTimeoutMs`), counted from the load request.
OpenClaw doesn't read or change the router's preset or any model file for this. A message you send while that model loads
waits for the same load. Other servers that load a model only when a request
names it start without the model. The unload countdown starts once the server
is ready, and for the router once the model is loaded; a load that the router
refuses or that fails does not count as loaded.

OpenClaw finds the model as the chat's next reply would: the model picked for
the chat, else the one its parent chat picked, else the agent's default. It
preloads it when that reply would use a server OpenClaw manages on this
computer, and skips:

- chats whose replies run in ACP or another harness, such as Codex, including
  the harness you pick with a model on the New chat page;
- a model that your operator role can't use (`gateway.roles` model policy), as
  your messages couldn't use it either;
- a chat with no model of its own while `channels.modelByChannel` has a route
  for the channel its next reply comes from (the Control UI's, or the channel
  the chat delivers to), because the route can choose another model;
- chats in a device folder or a cloud repository workspace, and every chat
  while `cloudWorkers` is configured;
- a model chosen automatically, such as a fallback after an error;
- providers that send an API key, other credentials or headers, or set a
  `request` option other than `allowPrivateNetwork` (`auth`, `tls`, `proxy`);
- a model with its own `baseUrl`;
- a provider with `request.allowPrivateNetwork: false`, because the chat's own
  requests can't reach a server on this computer then;
- a provider whose health check (`localService.healthUrl`, or the server's
  `/models` without one) is not on this computer's loopback address;
- a model that the llama.cpp router's preset doesn't list yet, such as one added
  to the provider after setup: a preload never changes the preset, so the model
  loads with its first message.

The preload's health checks and its requests to the router follow no redirect,
and a redirect counts as a failure. A running server that fails its health
check keeps running, and the preload loads nothing into it. One preload
runs at a time; the newest chat shown meanwhile is preloaded after it if a
client still shows it then, and the chats shown before that one are skipped.
If you leave the New chat page or hide its tab while its preload waits, that
preload is skipped; one that has already started keeps running. A chat that waits for its preload uses
the settings of the moment its preload starts, so turning `preloadOnChatOpen`
off meanwhile skips it. A preload stops when the Gateway starts to close. A
server that is already running restarts its unload countdown, and the router is
asked for the model again.

The Windows app's Local AI is a llama.cpp router that the app starts and owns,
written to the config as the `llamacpp` provider without `localService`. Both
settings apply to its models when the provider is not marked `remote`, uses
`openai-completions`, points at an `http://` loopback IP address such as
`127.0.0.1` that its messages may reach (`request.allowPrivateNetwork` is not
`false`) without a proxy, and sends nothing but its credential: no `auth` mode
other than `"none"`, no headers (the provider's or the model's), and no
`request` option other than `allowPrivateNetwork`. A message reaches the router
through a proxy when `HTTP_PROXY` (or `http_proxy`) is set and `NO_PROXY` does
not name the router's address; a managed proxy sets them that way unless its
`proxy.loopbackMode` is `"gateway-only"`.

Opening a chat whose model is one of them takes the checks above, with one
difference: the router's own `/health`, sent without a key, stands in for
`healthUrl`. Once `/health` answers, OpenClaw asks the router to load the model
(`POST /models/load`) and waits until the router answers for it
(`GET /props`). These two requests carry the credential that a message of the
chat's agent sends: the provider's API key, or the key of the auth profile that
its `apiKey` names, looked up in that agent's auth profiles. `auth: "none"` and
the no-auth marker `custom-local` send no key. A credential that does not
resolve to a key, such as a profile that holds another marker, sends no
request. The two requests together get as long as a request to the provider
may take (`timeoutSeconds`, else 2 minutes), counted from the load request.
Each of these requests reads the provider and its credential as the config is
at that moment, and none is sent once the model no longer meets the rules
above, or when the config changes or a proxy appears while it is prepared.
Nothing is sent to the model, no model file or router preset is read or
written, and the unload countdown starts after that answer. A model the app's
router does not list yet is skipped and loads with its first message, and so
does the model of a chat with an auth profile of its own (chosen for the chat,
picked automatically, or named in a New chat pick as `model@profile`). A preload
that ends before its load request is sent, a message cancelled or refused before
it is sent, and a load the router refuses or redirects, give this Gateway no use
of the model: one that no request has used is left to the app, also when the
Gateway stops.

Once a model has had no request, reply or chat opening through this Gateway for
the unload time, OpenClaw asks the router to unload it (`POST /models/unload`);
the app's server keeps running, and the next use loads the model again. A chat
you open or a message you send while that unload runs waits for it to end, then
loads the model again. An unload that fails is tried again at the next check, a
minute later, until it succeeds or the model is used again. A message you send
while the router loads the model waits in the router for that load.

When the Gateway stops, it asks the router to unload each of these models that
it has loaded, is loading or has used since it started, all at once, and waits
at most 3 seconds for the answers. A preload still waiting for its model stops
first, so a model that was loading is unloaded too. An unload that is already
running for a model is its only one: the Gateway waits for it, and sends its
own only when that one fails with time left.

Each unload carries the `Authorization` header of the model's last request
through this Gateway: a message's, or a chat opening's load or readiness
request; once the provider is published with `auth: "none"`, it carries no key.
It goes to the router address that the app published when the model
was last used or the config last changed; a model the app has since moved to
another router or no longer publishes gets none. No unload is sent through a
proxy, and an idle unload is not sent when the config changes while it is
prepared.

Limits:

- Local AI does not manage a `llamacpp` provider outside the rules above, such
  as one at `localhost`, at an `https://` address, another host name or another
  computer's address, with `auth` other than `"none"`, with headers or other
  `request` options, or that messages reach through a proxy. Its models get no
  preload, countdown or unload from OpenClaw beyond the chat's own requests.
- A model that the app loaded and this Gateway has not used since it started
  has no countdown, and a Gateway stop leaves it loaded.
- Uses that do not pass through this Gateway are not counted.
- Every `llamacpp` provider without `localService` that meets the rules above
  is treated this way, whether or not the Windows app wrote it.
- A Gateway that crashes or is killed unloads nothing. A command that runs a
  model without the Gateway leaves it loaded when it ends.

## Config shape

```json5
{
  models: {
    providers: {
      local: {
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKey: "local-model",
        api: "openai-completions",
        timeoutSeconds: 300,
        localService: {
          command: "/absolute/path/to/server",
          args: ["--host", "127.0.0.1", "--port", "8000"],
          cwd: "/absolute/path/to/working-dir",
          env: { LOCAL_MODEL_CACHE: "/absolute/path/to/cache" },
          healthUrl: "http://127.0.0.1:8000/v1/models",
          readyTimeoutMs: 180000,
          idleStopMs: 0,
        },
        models: [
          {
            id: "my-local-model",
            name: "My Local Model",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 131072,
            maxTokens: 8192,
          },
        ],
      },
    },
  },
}
```

Set `timeoutSeconds` on the provider entry (not `localService`) so slow cold starts and long generations do not hit the default model request timeout. Set an explicit `healthUrl` whenever your server exposes readiness somewhere other than `/models` on the base URL.

During `memory_search`, managed embedding startup uses `readyTimeoutMs` instead of the search and query-embedding timeouts. Those timers resume after the service is ready. Embedding requests, retrieval, and result processing keep their existing time limits. Concurrent wiki searches and manager cleanup keep separate limits, and caller cancellation can still stop startup.

## Fields

| Field            | Required | Description                                                                                                                          |
| ---------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `command`        | yes      | Absolute executable path. No shell PATH lookup.                                                                                      |
| `args`           | no       | Process arguments. No shell expansion, pipes, globbing, or quoting.                                                                  |
| `cwd`            | no       | Working directory for the process.                                                                                                   |
| `env`            | no       | Environment variables merged over the OpenClaw process environment.                                                                  |
| `healthUrl`      | no       | Readiness URL. Defaults to `baseUrl` with `/models` appended (`http://127.0.0.1:8000/v1` becomes `http://127.0.0.1:8000/v1/models`). |
| `readyTimeoutMs` | no       | Startup readiness deadline. Default: `120000`.                                                                                       |
| `idleStopMs`     | no       | Idle shutdown delay for an OpenClaw-started process. `0` keeps it alive until OpenClaw exits. Omitted: `models.localModels` decides. |

## llmman example

llmman is an OpenAI-compatible `/v1` backend, so the same `localService` API works with an `llmman` provider entry. It listens on `127.0.0.1:17434` by default; `LLMMAN_HOST` overrides the bind address, while `LLMMAN_LLM_LIBRARY` overrides GPU auto-detection. Off loopback it refuses to start without `LLMMAN_API_KEYS`, so keep the default loopback bind unless you need remote access. llmman has no `/health` route; use `/v1/models` or `/api/version` as `healthUrl`.

```json5
{
  agents: {
    defaults: {
      model: { primary: "llmman/qwen3.8" },
    },
  },
  models: {
    mode: "merge",
    providers: {
      llmman: {
        baseUrl: "http://127.0.0.1:17434/v1",
        apiKey: "${LLMMAN_API_KEY}",
        api: "openai-completions",
        timeoutSeconds: 300,
        localService: {
          command: "/opt/homebrew/bin/llmman",
          args: ["serve"],
          env: { LLMMAN_CONTEXT_LENGTH: "65536" },
          healthUrl: "http://127.0.0.1:17434/v1/models",
          readyTimeoutMs: 180000,
          idleStopMs: 0,
        },
        models: [
          {
            id: "qwen3.8",
            name: "Qwen3.8 (llmman)",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 65536,
            maxTokens: 8192,
          },
        ],
      },
    },
  },
}
```

Replace `command` with the result of `which llmman` on the machine running OpenClaw, and set `LLMMAN_API_KEY=llmman-local` in `~/.openclaw/.env`. Bare `llmman serve` requires no model argument and loads the model on the first request that names it; an optional model argument preloads it instead. Daemon settings such as `LLMMAN_CONTEXT_LENGTH` go in `env`. Full llmman setup, including hybrid local + hosted routing: [llmman](/providers/llmman).

## ds4 example

```json5
{
  models: {
    providers: {
      ds4: {
        baseUrl: "http://127.0.0.1:18000/v1",
        apiKey: "ds4-local",
        api: "openai-completions",
        timeoutSeconds: 300,
        localService: {
          command: "<DS4_DIR>/ds4-server",
          args: [
            "--model",
            "<DS4_DIR>/ds4flash.gguf",
            "--host",
            "127.0.0.1",
            "--port",
            "18000",
            "--ctx",
            "32768",
            "--tokens",
            "128",
          ],
          cwd: "<DS4_DIR>",
          healthUrl: "http://127.0.0.1:18000/v1/models",
          readyTimeoutMs: 300000,
          idleStopMs: 0,
        },
        models: [],
      },
    },
  },
}
```

Full setup, context sizing, and verification commands: [ds4](/providers/ds4).

## Related

<CardGroup cols={2}>
  <Card title="Local models" href="/gateway/local-models" icon="server">
    Local model setup, provider choices, and safety guidance.
  </Card>
  <Card title="llmman" href="/providers/llmman" icon="cpu">
    Local models, hybrid local + hosted routing, and on-demand startup with llmman.
  </Card>
</CardGroup>

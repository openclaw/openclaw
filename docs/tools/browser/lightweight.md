---
summary: "Use externally managed Lightpanda and Kitesurf browser engines"
title: "Lightweight browsers"
read_when:
  - You want browser tasks to use a lightweight engine instead of Chromium
  - You run OpenClaw or its browser in Docker
  - You need the limits of the Lightpanda browser profile
---

# Lightweight browsers

Lightpanda and Kitesurf are opt-in engines for text and DOM browser tasks. You run the
engine yourself and select it through an explicitly configured profile of the normal
`browser` tool. OpenClaw does not download, launch, or bundle either engine. Keep a
Chromium profile for visual work, PDF output, and sites that need full browser support.

## Kitesurf (experimental)

[Cloudflare Kitesurf](https://github.com/cloudflare/kitesurf) runs HTML, CSS, JavaScript,
and image rendering in Workers without Chromium. It implements a subset of Chrome's
protocol. Its source has an
[Apache-2.0 root license](https://github.com/cloudflare/kitesurf/blob/main/LICENSE).

Build and start a local engine with the upstream README, then add a profile:

```json5
{
  browser: {
    profiles: {
      kitesurf: {
        engine: "kitesurf",
        cdpUrl: "ws://127.0.0.1:8787/devtools/browser",
        attachOnly: true,
      },
    },
  },
}
```

Use `profile: "kitesurf"` on browser calls. Each profile needs its own endpoint.
Disconnecting loses all pages, so do not use this profile to keep logins.

| Supported                                                          | Not supported                                           |
| ------------------------------------------------------------------ | ------------------------------------------------------- |
| Navigation, tabs, text, efficient AI snapshots with `refs: "aria"` | PDF, downloads, uploads, dialogs, emulation, logs       |
| Click, type, fill, select, press, wait, evaluate, close            | Visual actions, scoped/native snapshots, action batches |
| Screenshots (experimental; may differ from Chromium)               | —                                                       |

Deploying to Cloudflare is optional and requires the Workers Paid plan and Dynamic
Workers. Upstream has no built-in authentication, so protect a deployed endpoint. Do not
put service-token secrets in a CDP URL.

### Compare engines

The [synthetic benchmark](#verification-and-benchmarks) also runs against Kitesurf:

```bash
node --import ./scripts/tsx.mjs extensions/browser/scripts/bench-lightweight.ts --endpoint ws://127.0.0.1:8787/devtools/browser --engine kitesurf --iterations 10 --output kitesurf-benchmark.json
```

Start the **local test engine only** with `KITESURF_ALLOW_PRIVATE_NETWORK=1` (for example
pass `--var KITESURF_ALLOW_PRIVATE_NETWORK:1` to `wrangler dev`) so it can reach the local
fixture. Do not enable this on an exposed service.

## Browser plugin architecture

Chromium, Lightpanda, and Kitesurf use the same `browser` tool, profile selection, and
navigation policy. Browser status reports `availableEngines` and the selected engine's
`sessionScope` and `screenshotFidelity`.

## Licensing and distribution

OpenClaw's adapter is MIT-licensed. The Lightpanda engine is **AGPL**: its
[licensing document](https://github.com/lightpanda-io/browser/blob/c5f7bb29b127040c899d4e181b5709f76fc71a6f/LICENSING.md)
says `AGPL-3.0-only`, while its
[source notice](https://github.com/lightpanda-io/browser/blob/c5f7bb29b127040c899d4e181b5709f76fc71a6f/src/main.zig#L1)
allows later versions. If your deployment excludes copyleft software, do not select this
engine. Mirroring, bundling, or modifying it needs your own license review, including AGPL
section 13 for a modified engine served over a network. See the
[artifact and dependency review](https://github.com/openclaw/openclaw/blob/main/deploy/lightpanda/README.md).

## Alternatives reviewed

A licensing comparison as of **2026-09-21**. These options have not passed OpenClaw
integration tests.

| Option                  | Licensing                                                                                                                                                                                                                         |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chromium headless shell | Not fully permissive. `LICENSE.headless_shell` in 153.0.8010.12 includes LGPL and MPL notices.                                                                                                                                    |
| Cloudflare Kitesurf     | Reviewed only as the [hosted Browser Run engine](https://developers.cloudflare.com/browser-run/kitesurf/). Service terms are separate from client-library licenses.                                                               |
| Obscura 0.2.3           | [Apache-2.0 root license](https://github.com/h4ckf0r0day/obscura/blob/1a3169da276d7720732c7b20535474942917fb83/LICENSE), no AGPL, some MPL dependencies. The strongest standalone candidate reviewed for avoiding an AGPL engine. |

An automation client such as Playwright or Puppeteer does not change the license of the
engine it drives.

### Obscura audit boundary

[Release v0.2.3](https://github.com/h4ckf0r0day/obscura/releases/tag/v0.2.3) has five
MPL-2.0-only packages in its lockfile: `cooked-waker`, `cssparser`, `cssparser-macros`,
`dtoa-short`, and `selectors`. The Linux x86-64 archive contained no license or notice
files. Complete your own dependency, notice, and compatibility review before you deploy
it.

## Choose where the engine runs

| OpenClaw location       | Lightpanda location                              | Profile CDP URL        |
| ----------------------- | ------------------------------------------------ | ---------------------- |
| Host, including Windows | Docker/Podman with a loopback-published port     | `ws://127.0.0.1:9222`  |
| Linux or macOS host     | Native binary on the same host                   | `ws://127.0.0.1:9222`  |
| Docker Compose          | Sidecar in the same Compose project              | `ws://lightpanda:9222` |
| WSL                     | Native Linux binary in the same WSL distribution | `ws://127.0.0.1:9222`  |

Inside an OpenClaw container, `localhost` means that container; use the service name
instead. Lightpanda has no native Windows binary: use Docker Desktop in **Linux container**
mode, or run OpenClaw and the engine inside WSL. Linux and macOS have x86-64 and ARM64
binaries. See
[upstream installation](https://github.com/lightpanda-io/browser#install). The examples pin
Lightpanda **1.0.2**.

<Warning>
CDP gives a client full control of the browser, and the samples add no authentication. Do
not change the loopback binding to a public address. Use an authenticated tunnel for access
from another host.
</Warning>

## Docker with OpenClaw on the host

From the repository root:

```sh
docker compose -f deploy/lightpanda/compose.yaml -f deploy/lightpanda/compose.host.yaml up -d --wait
docker compose -f deploy/lightpanda/compose.yaml -f deploy/lightpanda/compose.host.yaml ps
docker compose -f deploy/lightpanda/compose.yaml -f deploy/lightpanda/compose.host.yaml exec lightpanda /bin/lightpanda version
```

The sample publishes CDP on `127.0.0.1:9222` only. Set `LIGHTPANDA_PORT` for another port
and update the profile URL to match.

- The sample sets no memory, CPU, or PID limits. Set them in your Compose configuration or
  with [`docker update`](https://docs.docker.com/reference/cli/docker/container/update/)
  (`--memory`, `--cpus`, `--pids-limit`).
- `restart: unless-stopped` restarts a crashed engine, not an unhealthy one that still runs.
  Monitor its health status.
- A restart loses page and login state. Do not replay clicks or submissions automatically.

To remove only this sample's container and network:

```sh
docker compose -f deploy/lightpanda/compose.yaml -f deploy/lightpanda/compose.host.yaml down
```

## Docker Compose with OpenClaw in a container

Add the sidecar to the repository's Compose project:

```sh
docker compose -f docker-compose.yml -f deploy/lightpanda/compose.yaml up -d --wait lightpanda
```

Configure the OpenClaw Gateway to reach the sidecar by its service name:

```json5
{
  browser: {
    ssrfPolicy: {
      allowedHostnames: ["lightpanda"],
    },
    profiles: {
      lightpanda: {
        engine: "lightpanda",
        cdpUrl: "ws://lightpanda:9222",
        attachOnly: true,
      },
    },
  },
}
```

The service name resolves to a private container address, which the default browser
[SSRF policy](/gateway/config-browser-ui-desktop) blocks for remote CDP endpoints;
`allowedHostnames` trusts only that exact host. The sample starts this variant with
`--advertise-host lightpanda` because Lightpanda rejects WebSocket connections whose `Host`
header names a host it does not advertise. `compose.host.yaml` removes that flag so loopback
clients keep the default `127.0.0.1` advertisement.

Use the same Compose files and project name when you start the Gateway. No browser port is
published to the host.

For Podman, verify that service names resolve before you use the sidecar URL. netavark
without its `aardvark-dns` helper leaves container DNS broken even when the engine starts.

## Native Linux and macOS

Run from the repository root. The commands download
[Lightpanda 1.0.2](https://github.com/lightpanda-io/browser/releases/tag/1.0.2), check it
against `deploy/lightpanda/SHA256SUMS`, and run it in the foreground (Ctrl+C stops it).

For Linux x86-64:

```sh
curl --fail --location --output lightpanda-x86_64-linux https://github.com/lightpanda-io/browser/releases/download/1.0.2/lightpanda-x86_64-linux &&
  sha256sum --check --ignore-missing deploy/lightpanda/SHA256SUMS &&
  chmod +x lightpanda-x86_64-linux &&
  LIGHTPANDA_DISABLE_TELEMETRY=1 LIGHTPANDA_DISABLE_CORE_DUMP=1 ./lightpanda-x86_64-linux serve --host 127.0.0.1 --port 9222
```

For macOS Apple silicon:

```sh
curl --fail --location --output lightpanda-aarch64-macos https://github.com/lightpanda-io/browser/releases/download/1.0.2/lightpanda-aarch64-macos &&
  shasum --algorithm 256 --check --ignore-missing deploy/lightpanda/SHA256SUMS &&
  chmod +x lightpanda-aarch64-macos &&
  LIGHTPANDA_DISABLE_TELEMETRY=1 LIGHTPANDA_DISABLE_CORE_DUMP=1 ./lightpanda-aarch64-macos serve --host 127.0.0.1 --port 9222
```

Use `lightpanda-aarch64-linux` for Linux ARM64 or `lightpanda-x86_64-macos` for Intel
macOS. Only run the binary after its checksum matches. Linux binaries require glibc; use
the container image on musl-based systems such as Alpine.

## Configure an opt-in profile

```json5
{
  browser: {
    profiles: {
      lightpanda: {
        engine: "lightpanda",
        cdpUrl: "ws://127.0.0.1:9222",
        attachOnly: true,
      },
    },
  },
}
```

Use `profile: "lightpanda"` on browser tool calls. To make it the default, set
`browser.defaultProfile` to `"lightpanda"`, and select your Chromium profile explicitly for
visual work. Do not set `executablePath` to Lightpanda: its CLI is not Chrome's launch CLI.

## Session and capability limits

- Page and login state lasts only for the CDP connection. Closing it or restarting the
  engine loses that state.
- One CDP connection supports one page target, not several tabs.
- After a failed action, inspect the result before you repeat it. A click or form submission
  may already have happened.
- Screenshots are text-layout previews. They cannot prove CSS, image, font, or layout
  correctness.
- Snapshots use AI format with `aria` references, selected by default. Role references,
  selector/frame-scoped snapshots, labeled screenshots, and the `aria` snapshot format are
  unsupported.
- Lightpanda 1.0.2 enforces CORS and takes its language from `--locale`.
- Not every website works. Verify the sites you use.

See [browser profiles](/tools/browser/profiles) and
[remote browsers](/tools/browser/remote).

## Page classification and judge

Browser `action="judge"` asks the calling agent's
[Decision model](/concepts/decision-models) whether a page is blocked: loading, empty
results, login, consent, bot challenge, paywall, error, or unsupported browser. It reads up
to 6,000 characters of body text from the existing tab, treats it as untrusted content, and
does not return page text to the primary model. It works with text-capable Chromium and
Lightpanda profiles.

- Page text goes to the selected Decision provider, which can be hosted and can charge. Use
  it only when the data may be sent there.
- The result is advisory. Low scores do not prove that the content is usable, especially on
  blank or truncated pages.
- Consent, login, CAPTCHA, and payment actions still need their normal authorization.

This does not use Lightpanda's own experimental `judge()` feature, which is not available
over CDP or in release 1.0.2.

## Lightpanda 1.0.2 compatibility

Snapshots, reference-based typing and clicking, waits, and text were verified with the Linux
x86-64 release binary and Playwright 1.64.0. A successful click does not prove the task
finished; wait for the expected page state first.

Clicking a button in an open shadow root fails with
`root.elementsFromPoint is not a function`. Use Chromium for affected sites; do not force
clicks.

Lightpanda's `fetch --dump structured_data`, `fetch --markdown-alternate`, and
`LP.getPageStatus` are not available through the OpenClaw browser tool.

## Verification and benchmarks

A running container or a successful `Browser.getVersion` does not prove that snapshots and
actions work through OpenClaw. The synthetic benchmark checks the full path: it serves a
local form, then navigates, takes a snapshot, types, clicks, submits exactly once, waits, and
reads the text. It uses isolated OpenClaw state and no LLM. Run it from the repository root
after you install development dependencies.

### Chromium headless shell baseline

Chromium's headless shell avoids the AGPL engine but keeps Chromium's third-party license
obligations. Install the repository-pinned version; the second command prints its directory:

```sh
node node_modules/playwright-core/cli.js install chromium-headless-shell
node node_modules/playwright-core/cli.js install --dry-run chromium-headless-shell
```

Use `chrome-headless-shell` (or `chrome-headless-shell.exe`) from that directory:

```sh
node --import ./scripts/tsx.mjs extensions/browser/scripts/bench-lightweight.ts --headless-shell "/path/to/chrome-headless-shell" --iterations 10 --output headless-shell-benchmark.json
```

Linux also needs the browser's system libraries and fonts; see
[Linux troubleshooting](/tools/browser/troubleshooting#linux).

### Native engine comparison

```sh
node --import ./scripts/tsx.mjs extensions/browser/scripts/bench-lightweight.ts --lightpanda /path/to/lightpanda --chromium /path/to/chrome --iterations 10 --output lightweight-benchmark.json
```

Each binary flag can be used alone. `--iterations` accepts 1 through 100 and counts **warm
tasks**; the first task, which includes the page open and CDP attachment, is reported
separately. On minimal Linux hosts, `LD_LIBRARY_PATH` and `FONTCONFIG_FILE` can select a
task-local installation of Chromium's libraries and fonts.

Memory values are **maximum sampled process-tree PSS/RSS** from Linux `/proc`, not true
peaks. `null` means unavailable, not zero. Use separate runs to compare startup times,
because a combined run shares one controller.

### An externally managed engine

Use a dedicated engine instance. The benchmark does not stop it:

```sh
node --import ./scripts/tsx.mjs extensions/browser/scripts/bench-lightweight.ts --endpoint ws://127.0.0.1:9222 --engine lightpanda --fixture-bind 0.0.0.0 --fixture-host host.docker.internal --iterations 10 --output lightweight-container-benchmark.json
```

This example is for a Docker Desktop engine. `--fixture-bind 0.0.0.0` exposes the test page
on the host, and `--fixture-host` must name the host as the browser sees it. Both default to
`127.0.0.1`. Linux Docker needs a reachable host address or a `host-gateway` mapping.
External engines report `null` for startup and memory.

When you compare engines, use the same iteration count, run them serially, and record engine
versions, host, and failures. Do not count failed work as a fast result, or compare
native-process memory with container memory. Do not export a logged-in browser profile for a
benchmark.

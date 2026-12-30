# Temporary dependency patches

Dependabot skips version updates for patched packages, because each patch fits one exact version. When adding or removing a patch, update the npm `ignore` list in `.github/dependabot.yml`. Upgrade a patched package by hand together with its patch, and any package that pins it (`playwright` with `playwright-core`, `@vitest/*` with `vitest`).

Keep existing insertion anchors when extending these patches: pnpm 12 can apply a zero-context, zero-length insertion one line early. After regeneration and installation, verify installed files against the patch's target blob hashes before testing.

`@discord/embedded-app-sdk@2.5.0` has an approved patch for its vendored Zod 3
runtime in both ESM and CJS. The upstream release backport is `0c38cbb44b5e`.
Configured array and set upper bounds reject before traversing elements; valid
inputs, lower bounds, and the separate installed Zod dependency are unchanged.
Remove the patch and exact-version guard once an upstream SDK passes
`test/scripts/discord-sdk-zod.test.ts`, including the browser bundle, without it.
Upgrading the workspace Zod cannot change the SDK's vendored copy. Check the
[SDK's Zod 4 migration](https://github.com/discord/embedded-app-sdk/pull/396)
or [dependency unbundling](https://github.com/discord/embedded-app-sdk/pull/225)
against those same cases.

The patch SHA-256 is
`016b529034315344702f9c7ac79ce5538b0934cf55381229946597b54343fdfd`.

| Target | Patched SHA-256 |
| --- | --- |
| `output/lib/zod/lib/index.mjs` | `c520fe1f39ce21e24425fdfc49ab7905e23a2be049450eb549649ef87faabe75` |
| `output/lib/zod/lib/index.cjs` | `a7ad12c2c2f0cf5b5435d7b4232f4c78adc19812ec9c4ddada333518e06cd92a` |

`acorn@8.19.0` has an approved optional-member token-context patch. Keywords
and contextual names (`of` and generator `yield`) after `?.` end a property
access, just as after `.`, so a following slash remains division. Both published
module formats are regenerated from upstream commit
`0e0ece7cc7202624d4aca531be4b515b0114b5d0`. In `acorn/src/tokencontext.js`,
extend the keyword property's `tt.dot` condition to `tt.questionDot`, and exclude
`tt.questionDot` alongside `tt.dot` in `tt.name.updateContext`. In
`acorn/src/expression.js`, keep `parseIdentNode` from popping a `class`/`function`
context after either member operator, since neither now pushes one. Run upstream's
`npm run build:main` with its locked Rollup 4.60.1 and
`@rollup/plugin-buble@1.0.3`, copy the two generated runtime files into a
`pnpm patch acorn@8.19.0` edit directory, then use `pnpm patch-commit`.
The unmodified build reproduces the published runtime hashes below exactly.

The published integrity is
`sha512-oJlA3XiRm7Cyk6qFD2Jn8ak9B7jSy0qy00ADO3+8dpT0LSjFihQYv4C02LFCSYJV3Q37xYwwRy5m+IpIiUzqWw==`;
the patch SHA-256 is
`2abf815a7e66bb39548d0a14081a6fde06f22eb1f6b5bd5f242d4c11a66db77a`.

| Target | Published SHA-256 | Patched SHA-256 |
| --- | --- | --- |
| `dist/acorn.js` | `b95392d79457d0357555c5ed3e56302d074b92dff119bcf3b44179500b10e9df` | `31913109325741386772ce3470877ba1ecc3d0ffb95211e34cab7c9a504c8543` |
| `dist/acorn.mjs` | `76254fc76529713b4dfd2532972d17a991ffd9aafeebb1f977445b5506b9fb0b` | `d6ec452ae1a66ac40815ddf44bb88d0c46389c14cc0d48766772f0f058a02451` |

The root package bundles Acorn so npm installations retain the patched runtime.
Codex explicitly bundles only Acorn while retaining its native-heavy full-closure
opt-out; the shared npm/ClawHub packaging owner preserves that selected patch.
Remove this patch, its registration, Acorn bundle entries, and exact-version guard when
an upstream release passes `src/agents/code-mode-engine-parity.test.ts` and the
existing syntax/module-access controls without the patch. Upstream commit
`e4516ce0f49aea06b98ae1a551644119958ed4e1` still has both ordinary-dot-only guards.
Acorn's contribution policy excludes AI-written code; do not submit this patch
upstream as a generated contribution.

`chrome-devtools-mcp@1.12.0` has an approved exact-version snapshot-identity patch, backported from [ChromeDevTools/chrome-devtools-mcp#2788](https://github.com/ChromeDevTools/chrome-devtools-mcp/pull/2788) at `06c8d4bc44f68bde8bd3fcd97dcc47375df81fe9` and forward-ported onto tag commit `af2834411a564d366f9cab63efb046d9084f4dba`. Stable IDs include the frame's captured CDP session and document generation; ambiguous IDs stay capture-local, and stale lazy handles cannot resolve into a replacement renderer. Frame-local lookup and retained extra handles preserve actions and labeled screenshots. The 1.12.0 CSS-style lookup resolves the same guarded handle and stays within its captured renderer, failing closed when the embedded DevTools target cannot represent a cross-renderer frame. Version 1.12.0 already exports its bundled `CdpFrame`, so the snapshot repair changes only the snapshot owner and its DOM-result caller. Original license notices remain intact, with modifications recorded in `build/src/OPENCLAW_PATCH_NOTICE.md`.

The published integrity is `sha512-lAGpH0zXT1ZdaPefP1KK/MvxwihOlu7VGQ7p4wbhD9OhN17vUC4KWk/ImUYR9DE4s+7r4r0ySV4xr2OkTa7ZMA==`; the patch SHA-256 is `f9f9c0151fd89225cbb58dea8b62f2b6b9a892ee02ab0115f5479314b84d2d44`.

| Target | Published SHA-256 | Patched SHA-256 |
| --- | --- | --- |
| `build/src/McpPage.js` | `70f22c6f6d4e721e001de5167d4dab7b012b4c024d5e5d89b480c85c1c2a163a` | `313ce4bfaaea85ab3c57a0bb8f4ad23c093ad33f25407170b2bef6f1654b30b8` |
| `build/src/OPENCLAW_PATCH_NOTICE.md` | Added | `de34b51e24ddabd279d69288855f365d0116b52b000d3cea8d3ddafac14bd54b` |
| `build/src/TextSnapshot.js` | `a8d830eebe70a4a0dda162d24e1ef5c83d334b09b72b6491e8ddd380da76e9c4` | `21be06826da0dafaadf712b1dc689f6f07c63042a0b6ee30c4afca9a0d616963` |
| `build/src/third_party/index.js` | `e1752f75684b672362dc3ae77a399407c509b76471fca08f967fc44fe2cb267b` | `35630b597be9cc96fa9c35700e4a181ea844523bf4ecd400a3aac3c32928e747` |
| `build/src/tools/input.js` | `7a095481e38a300e8b4688697fd94ba7eebdb0e6110d357278428d43c2e00567` | `e670219eb9982e320e6e47c40e16fcb00edb5df47899f5a11e5558e23f19a5ee` |

The root package bundles this dependency so npm and pnpm installations use the
same patched bytes. Browser runs the packaged CLI with the same runtime as
OpenClaw, either Node or Bun.

For [uploads to remote Chrome](https://crbug.com/595086002), `filePaths` names
files on the browser host. The patch adds `localFilePaths` to transfer files
from the MCP host. A successful tool response can still leave a zero-byte file
if the browser cannot read the path.

Remove the patch, registration and patch-specific checks only when a published
release passes `pnpm test:e2e:browser-mcp` and the installed-package stdio test.
Cover renderer replacement, cross-origin frames, cancellation and snapshot →
wait → action. Also run the MCP server and Chrome on separate hosts without a
shared filesystem. Check the exact bytes and metadata in the browser for both
direct inputs and file chooser triggers.

`@novnc/novnc@1.7.0` has an approved temporary patch for ignored extended-clipboard payloads. The RFB owner consumes the remaining compressed bytes before returning for view-only clients or unsupported clipboard formats. It does not inflate or publish ignored clipboard data, and controlling text clipboard handling stays unchanged. This keeps clipboard bytes from becoming the next RFB message and disconnecting WebVNC.

Track [the upstream clipboard fix](https://github.com/novnc/noVNC/pull/2090). Remove the patch, its registration, and the exact-version guard exception when an unpatched release passes the Desktop panel and document browser suites (`test/vitest/vitest.ui-e2e.config.ts`) and the live view-only selection/type stress check. In `ui/src/e2e/desktop-document-mode.e2e.test.ts`, the real noVNC parser must render a new frame after both coalesced and fragmented clipboard messages without reconnecting. Only supported text in control mode should offer a copy action.

`matrix-js-sdk@45.4.0` has two temporary verification fixes. Classic sync passes
the cache flag through client events so restoring room history does not
[reopen completed verifications](https://github.com/matrix-org/matrix-js-sdk/issues/5769).
The patch preserves sync cursors and fresh verification events. It also logs
late in-room verification failures after shutdown.

Matrix [fixed HTTP request timers upstream](https://github.com/matrix-org/matrix-js-sdk/pull/5697)
in 45.3.0. The CLI exit check now exercises the published timer code.

The published integrity is `sha512-gwOHtDC8jMfxj/aHxYXwMhEO8mY7gDsOYrQwf+z7872W6/rMwgHgvsNygA+oFqTkhrKe/8aJWJ49hshScht59w==`. The patch SHA-256 is
`7b30810df74019ad08e43c914ce3afb8bb721a1a0854194e6b80e9d1e4d6bcaa`.

Remove the Matrix patch, its registration and its exact-version guard only when
the same unpatched release passes all three checks.

- Run `node scripts/run-vitest.mjs extensions/matrix/src/matrix/client/file-sync-store.test.ts`
  to check saved-sync replay through the real SQLite store, SDK cache and crypto
  event wiring.
- Run `node scripts/run-vitest.mjs extensions/matrix/src/matrix/sdk/matrix-js-sdk-patch.sdk.test.ts`
  to check CLI exit and late verification failures.
- Run the full Matrix QA catalog, including the original DM SAS-to-QR sequence.
  Observing crypto input in a test does not prove that native verification works.

`tinyglobby@0.2.17` has an approved coordinate-matching repair in both published
module formats. Absolute include and ignore patterns match absolute filesystem
paths; relative patterns keep the caller's `cwd` as their origin. Traversal-root
selection and directory pruning preserve those origins without changing the
requested output format. POSIX backslashes remain literal filename characters.
This prevents ancestor globs from omitting files inside `cwd` and prevents
absolute exclusions from admitting files under a different discovery directory.

Remove this patch, its registration, and exact-version guard when an upstream
release passes `test/scripts/native-glob-coordinates.test.ts` without it. Preserve
the fixed filesystem expectations for sync/async discovery, CJS/ESM, both output
formats, ancestor patterns, exclusions, and literal POSIX backslashes. The native
watch cases also require the paired Vitest behavior below. Check both
[includes above the working directory](https://github.com/SuperchupuDev/tinyglobby/pull/241)
and [exclusions outside it](https://github.com/SuperchupuDev/tinyglobby/pull/229)
when reviewing an upstream release.

`vitest@5.1.2` has one approved exact-version pnpm patch. Vitest 5 bundles the
runner, so no standalone runner dependency or patch remains. The published
package integrity is
`sha512-VIa2wXV208WraXUbzH+dQUrGcFpPuaiRA8HlhXS8R6/sy9cynw6OMqGj8fmAlH1hot7huTCtWUE14+FdXU3eLw==`.
The patch SHA-256 is
`940c5f800b7a10692ce4d96a6762db9cc9651b37817ed9aa26e8a8f488f9ba64`
and it changes exactly these eleven published files:

| Target | Published SHA-256 | Patched SHA-256 |
| --- | --- | --- |
| `dist/chunks/cac.DnNTZKhD.js` | `aa4bac4020e4a3865bd2d84141a43e1278c4e1da69ccc59a5060ad502ebb9c99` | `59c45ccb054f66c39fd71f66a2267f0a17d8867b4580f7c8ad2f6934d57cfe40` |
| `dist/chunks/cli-api.9v9AxcPO.js` | `ec71037bf16a77c400fa6d0226c00d98f1960fb4de80930793c1fafeb70483ac` | `9ab37bac743098fc2e8ce01e4bacb1a4d400cb48698939a60a064019832f70c7` |
| `dist/chunks/index.6pLw0FLK.js` | `cc5776f799b5b26a95ba1c203b5f5a4f5a1dfd3cc6a7c1ea9227bc8a16c53477` | `e2c7a6963e917e33a726bfb1fef837a72557522b9c3afd1566aabb5231b7b9c6` |
| `dist/chunks/index.C7Nn66Gy.js` | `1a2d8609e46aec5834a7b8cb7e90abe8b8455d767305852d885fe3067c421ae3` | `1136ea0aa720c460b4af439ac24fdd0c2acf83c8bb78b7e2d465e985711b21ce` |
| `dist/chunks/index.D5jWOaqm.js` | `4f7bf24ce16cc35efc5a5fdd463d4357049d8af142f3e9c10c38f28d59063654` | `25f01c20fd3054d180f7d73d1cd927c067af5f9a8b4924d19c6477dfc565caa8` |
| `dist/chunks/init-forks.q4IoGYZe.js` | `e665b8262cd16ddb31f68db362673004939fbd052bc2c9890366b575468090ee` | `017cd6d236ad5314d4ac022ed6cfebae5cd2487fb0dc036e6bdfa7dd6089ee65` |
| `dist/chunks/init.dGO4K2C0.js` | `13ec59ab69989fb154d1f27eec5822d6156e2f9223fd082dd592e10b5484511b` | `9013e2ebb557e84ab05bbfa471d4481b6c4d0ed9e03f4dc61ddddd1a8dc6fccd` |
| `dist/chunks/plugin.d.Bx2wJglX.d.ts` | `c18be758e743a735f2c0cd62c440e7436f4e4030c7db7297ffce317c3ca1a27f` | `de64b1c61789bfd3feab4a58aa3e94742a26aaa7695f54b8eaa061aedd1dcd5f` |
| `dist/chunks/run.zBhXlcZQ.js` | `3cf30b3ae8d799767b7e5a5aaf911378957535ca486c55942819ee2de50d7125` | `7cac81778ba64be044c9869c47b67b9b53d66b93c689e045a87764c98801d8b1` |
| `dist/module-evaluator.js` | `867e43808cbe26b9f0becebd6369ff53c8b4b4ea0677d37cd8a4636f9577af6e` | `5f009960fc30d96d518b9ff3015531882d80b7bedb45b6e4582b3fc6d5d1a25b` |
| `dist/node.d.ts` | `42e6e145748e664e54d3c89beea04221cabdf6cc0a29e8f0482391a79c0ef4b7` | `ff8cb1299a525c2a2ad9d6dd04c4608fdb717e7f73b24900663af683d8a3910a` |

Vitest 5.1.2 writes replacement cache metadata upstream; the patch uses that
`writeMetadata` owner and retains the remaining generation and invalidation
repairs. The split runtime keeps cache integrity initialization with upstream
`VitestCache._load()`, moved before reporter imports so persisted reporter transforms
share the checked generation. The patch does not reintroduce the retired `_fsCache` owner.
Vitest 5.1.2 decodes cached source as UTF-8, serializes mock registrations,
and clears consumed task-update timers. The patch retains the exact-deadline
repair and extends the native mock resolver.
The patch owns these temporary invariants and removal gates:

- **Watch discovery coordinates (`index.6pLw0FLK.js`):** new-file matching uses
  absolute module paths for absolute patterns and discovery-directory-relative
  paths for relative patterns across include, exclude, and includeSource.
  Cached test admission, exclusion precedence, and lazy source inspection stay
  with their existing owners. Remove this hunk when unpatched Vitest passes the
  native watch cases in `test/scripts/native-glob-coordinates.test.ts`: create
  files after watcher readiness, then edit and unlink/recreate them while
  preserving exact ordinary, isolated, and Docker project ownership.
- **Mock registration (`index.C7Nn66Gy.js`):** `resolveMocks()` drains replacements
  queued during resolution before the import reads the registry. A failed
  registration rejects imports of that module until a replacement, unmock,
  or file reset. Vitest checks failures by URL and again by resolved module ID
  so a computed import through an alias also receives the original error.
  If both lookups fail, the registry keeps the specifier and importer so a
  later import, replacement, or unmock can identify the same module through
  Vite. Like ordinary imports, `vi.importMock` drains queued registrations
  before checking failures or selecting a factory. Bare requests include the
  importer, so a second installed copy cannot inherit or clear the first
  copy’s failure. Different importers that resolve to the same file still
  share the error. Computed bare imports resolve with their importer before
  Vite coalesces module fetches, so simultaneous requests for different installed
  copies cannot share an error or exports. Unresolved relative URLs also keep
  their importing file when matching or clearing failures. Resolved IDs,
  including virtual modules, remain shared; only unresolved fallback IDs are
  scoped to the importer.
  Other mocks register in queue order. Shared-worker cleanup reports failures
  even when it joins a registration with an empty queue.
  Remove this hunk when stock Vitest passes `test/scripts/vitest-mock-resolution.test.ts`
  and the cross-file checks in `test/non-isolated-runner.test.ts`.
- **Current environment deletion (`init.dGO4K2C0.js`, `dist/module-evaluator.js`):**
  string-key deletion and membership resolve the current `process.env`, just as
  existing reads and writes do. This includes `vi.stubEnv(key, undefined)` and
  `vi.unstubAllEnvs()` restoring an originally absent key after an environment
  replacement. Deleted `DEV`/`PROD`/`SSR` keys still read as `false`; non-string
  keys retain the proxy's ignored-key policy. Keep enumeration and descriptors
  target-owned: a stale non-extensible target cannot report replacement-only
  keys, and a replacement's non-configurable descriptor may conflict with the
  target. `Object.keys` and spread remain valid and read current values for
  captured keys, but do not promise the replacement's key set. Remove these
  hunks when a Vitest release forwards `deleteProperty` for this proxy and
  `test/scripts/vitest-import-meta-env.test.ts` passes unpatched.
- **CLI validation (`cac.DnNTZKhD.js`):** public `parseCLI` validates unknown
  options, required values, and required arguments without executing a command.
  Help/version and `allowUnknownOptions` retain native semantics. Check the
  [upstream CLI fix](https://github.com/vitest-dev/vitest/pull/12284) in a published
  release. Remove this hunk when stock Vitest passes the native validation cases in
  `test/scripts/run-vitest-profile.test.ts` and
  `test/scripts/vitest-report-owner.test.ts`.
- **Filesystem cache generations (`cli-api.9v9AxcPO.js`, `index.6pLw0FLK.js`):** persistence remains
  disabled until lockfile integrity completes; generation participates in cache
  keys; lock transitions rewrite metadata. Clearing the cache retires loaded
  manifests, pending entries, roots, keys and temporary transform paths so the
  next write cannot restore deleted targets. Invalidation covers the root and
  selected projects. When testing a release with [separate caches per lockfile](https://github.com/vitest-dev/vitest/pull/12186),
  check that clearing a cache also discards pending writes. Remove these hunks
  when stock Vitest passes the five cache-generation and invalidation regressions
  in `test/vitest-performance-config.test.ts`.
- **Graceful fork shutdown (`index.6pLw0FLK.js`,
  `init-forks.q4IoGYZe.js`, `plugin.d.Bx2wJglX.d.ts`, `dist/node.d.ts`):**
  built-in fork workers flush a `willExit` response, exit explicitly, and are
  joined before run completion. Deadline and abnormal-exit paths still fail and
  terminate the worker; custom transports remain parent-owned unless they opt
  into the contract. The [upstream timeout fix](https://github.com/vitest-dev/vitest/pull/12249)
  stops an unresponsive worker. Also check that the parent waits for a healthy
  worker to exit. Remove these hunks when stock Vitest passes
  `test/scripts/vitest-fork-shutdown.test.ts`,
  `test/scripts/run-vitest-state-cleanup.test.ts`, and
  `test/scripts/run-vitest-profile.test.ts`.
- **File-backed report projects (`index.6pLw0FLK.js`,
  `plugin.d.Bx2wJglX.d.ts`):** a Vitest-owned
  `{ config, root?, namePrefix? }` descriptor loads its config exactly once,
  keeps the file-owned root when omitted, preserves the explicit root when
  supplied, and derives its final name after Vite hooks. A replayed prefix
  retains the container-owned identity and marks the executed config as a
  standalone project so its children are not rediscovered. Remove these hunks
  when stock Vitest passes
  `test/scripts/vitest-report-owner.test.ts` without pre-resolving configs or
  injecting captured names and `test/vitest-ui-package-config.test.ts` without
  losing omitted or explicit project roots.
- **Trailing task updates (`run.zBhXlcZQ.js`):** the bundled runner accepts the
  exact batching deadline and clears a consumed timer before re-entering the
  throttle, so an early callback can rearm without losing the trailing update.
  Remove this hunk when stock Vitest passes
  `test/scripts/vitest-runner-task-updates.test.ts`.
- **Fake timer heap order (`index.D5jWOaqm.js`):** refresh removes a timer from
  the heap before mutating its ordering key, then reinserts it. Verify that Vitest
  bundles the [fake-timers fix](https://github.com/sinonjs/fake-timers/pull/624).
  Remove this hunk when stock Vitest passes `test/scripts/vitest-fake-timers.test.ts` and
  `extensions/telegram/src/probe.response-body-timeout.integration.test.ts`.

Generate and register dependency patches through pnpm; never edit installed
dependency files manually. A clean `pnpm install --frozen-lockfile` must apply
the recorded patch hash to the published integrity and reproduce every patched
target hash above.

`baileys@7.0.1` still needs three media repairs. Remove the patch and its
registration when one release passes all three checks on supported runtimes.

The adapter for `audio-decode@3.12.0` must
read the first decoded channel from `channelData[0]` and require the matching
3.x peer. Version 3 returns raw channel arrays instead of an AudioBuffer;
Baileys otherwise catches the missing `getChannelData()` method and silently
omits voice-note waveforms. The existing Baileys owner retains waveform
normalization, media preparation, and best-effort decoding errors.

The patch SHA-256 is
`76e91bca0dbf0f33758976821a437bd3b70f212f1ff6c7a367585d4493fadbbd`.
The regression in `extensions/whatsapp/src/baileys-audio.test.ts` prepares a
real Baileys voice-note payload from deterministic PCM and checks its complete
64-byte waveform. Isolated dependency proof also covered Buffer, file, and
stream decoding, WAV and Ogg Opus voice payloads, and malformed-audio handling.
The plugin package owner bundles patched runtime dependencies so installed
WhatsApp plugins retain the adapter. Retire the adapter when the
[upstream decoder change](https://github.com/WhiskeySockets/Baileys/pull/3086)
passes the same voice-note regression.

The [Bun upload change](https://github.com/WhiskeySockets/Baileys/pull/3256)
selects the existing Node HTTP uploader to preserve proxy agents and replayable
redirect bodies. [Baileys 7.3.1](https://github.com/WhiskeySockets/Baileys/blob/0a8550e56691ac99b1ca35d4f06cf5bd87c38132/packages/baileys/src/Utils/messages-media.ts#L1410)
still omits the error message from upload warnings when the stack is missing.
Retire the upload repair when unpatched Baileys passes
`extensions/whatsapp/src/session.media-upload.test.ts` on Node and supported Bun.

The download repair uses `pipeline()` to forward response errors to the decrypt
stream. A truncated body must fail the download and leave the Gateway running.
Retire it when the unpatched release passes the cut-short body case in
`extensions/whatsapp/src/inbound/message-enrichment.test.ts`.

Baileys now supplies the [status handler](https://github.com/WhiskeySockets/Baileys/pull/2958)
in [7.0.1](https://github.com/WhiskeySockets/Baileys/blob/v7.0.1/src/Socket/messages-recv.ts#L2014).
Run `extensions/whatsapp/src/baileys-status.test.ts` to check that a receiving
socket acknowledges an empty status and delivers the next message, both live
and after reconnecting. The directory-only check in
`extensions/whatsapp/src/session.test.ts` verifies that the listener is removed.

Before upgrading, check that the candidate connects to the
[Crabline test server](https://github.com/openclaw/crabline/pull/410#issuecomment-7904250535).
Crabline reported connection failures with 7.0.2 through 7.2.1. Check
`extensions/whatsapp/src/creds-files.ts` and the account migration tests against
the candidate’s file layout. Baileys 7.1.0 introduced
[per-file backups](https://github.com/WhiskeySockets/Baileys/blob/v7.1.0/packages/baileys/src/Utils/use-multi-file-auth-state.ts#L143-L154).
Version 7.2.0 added the
[`message-secret` category](https://github.com/WhiskeySockets/Baileys/blob/v7.2.0/packages/baileys/src/Types/Auth.ts#L120).

`ghostty-web@0.4.0` releases the selection manager’s document mousedown
listener and retained target on disposal. It also adds an optional terminal
`onCopy` callback after clipboard writing succeeds, including the fallback path.
The Control UI waits for [copy confirmation](https://github.com/coder/ghostty-web/issues/239).
Selection changes alone cannot confirm a clipboard write. The input
repair also forwards committed mobile text exactly once, including multiline
input with bracketed paste enabled. Check that shortcuts, composition and
paste do not duplicate input. Read-only and disposed terminals must send
nothing. The [upstream browser mount](https://github.com/coder/ghostty-web/pull/289) also
changes custom keyboard handler return values. Check the terminal adapter when
upgrading.

Remove the patch and its registration when the upstream release cleans up the
listener, confirms successful copies and preserves committed text input, with
`ui/src/e2e/terminal-runtime.e2e.test.ts` and
`ui/src/components/terminal/terminal-controller-lifecycle.test.ts` passing. Keep
failure, pending-copy and disposal cases; a copy-request callback is not the same
contract as clipboard completion.

`@shinyoshiaki/binary-data@0.6.1` uses ordinary closures for its finite numeric,
stream, transaction, and BufferList methods instead of compiling functions at
module initialization. This keeps the existing codec API and endian, byte-count,
fragmented-read, and transactional-consumption behavior while allowing the
OpenAI realtime WebRTC transport to load with JavaScript string compilation
disabled. No runtime globals or werift call sites are patched.

The patch SHA-256 is
`231e04c1ca6a2f66dda30dfe23c1178d2df9fbc2161d9eac7689e3a751a85a9b`.
Remove this patch and its registration when an upstream dependency release
passes `extensions/openai/realtime-binary-codecs.test.ts` unmodified. The test
covers all numeric codec wire bytes and fragmented transactional reads, plus a
real werift DTLS handshake and encrypted application-data exchange over an
in-memory datagram transport, with string compilation disabled throughout.

The owning plugin manifests bundle these patched runtime dependencies. Selected-plugin distributions carry those bundle declarations and their installed dependency closures into Docker and node artifacts; the default core package does not gain optional media or QA dependencies.
`playwright-core@1.66.0` has an approved syntax-only normalizer patch. Acorn
parses serialized callbacks in the same function-body grammar instead of
constructing a host Function. Execution remains in the target browser; ordinary
functions, method shorthand, and async methods retain Playwright's normalization.
The package extension supplies Acorn, and the root and browser plugin packages
bundle the patched runtime for npm installs. Remove the patch, extension, and
exact-version guard only after both repairs pass without the patch.
Run `pnpm test:e2e:browser-mcp` to check
[callback serialization](https://github.com/microsoft/playwright/issues/42293)
in Chromium with host string compilation disabled. The Browser MCP workflow
runs the same callbacks on the pinned Bun build.

The same Playwright patch removes graceful-fs's obsolete process-wide `cwd` and
`chdir` cache. Importing the browser runtime leaves those functions owned by the
host, and relative filesystem access continues to use the native implementation.
Other graceful-fs behavior is unchanged.
[Playwright declined to patch its bundled copy](https://github.com/microsoft/playwright/issues/44648#issuecomment-7569972569).
Track the directory cache in [graceful-fs](https://github.com/isaacs/node-graceful-fs)
and check which version Playwright bundles.
Remove this hunk when `extensions/browser/src/browser/playwright-import.test.ts`
passes with the published dependency.

`@homebridge/ciao@1.4.0` still installs `source-map-support` at its package root
and writes diagnostics to the process console. The `@homebridge/ciao/native.js`
entry skips registration. Bonjour passes its plugin logger to `getResponder`
so each advertiser owns its diagnostics. Callers without a logger still share
responders. Both entries share Ciao’s debug setup, including the empty
`DEBUG=` opt-out. The package root and conformance CLI keep stack trace handling.

When a probe fails after a name conflict, Ciao retries with the new name
but loses the pending rename event. The patch keeps the event with the
service until probing succeeds. Bonjour then updates the `lanHost` TXT
record before Ciao announces the new SRV target.

[Ciao 1.4.0](https://github.com/homebridge/ciao/releases/tag/v1.4.0) closes
sockets when shutdown overlaps binding. Its compiled service no longer
imports the root entry, and the patch no longer changes macOS Wi-Fi detection.

Keep 1.4.0 until a newer release covers [OpenClaw’s Node range](../package.json).
[1.4.1 and 1.4.2](https://github.com/homebridge/ciao/blob/v1.4.2/package.json)
exclude Node 27, so a frozen pnpm install with `engineStrict` fails before
applying the patch. The patch includes the two
[1.4.1](https://github.com/homebridge/ciao/releases/tag/v1.4.1) changes
that report reannouncement errors through the logger instead of exiting
the Gateway. Bonjour still enforces the 255-byte TXT entry limit.

The JavaScript, declarations, and source maps were regenerated from
[the published source](https://github.com/homebridge/ciao/tree/b99f900f93820967e67f5fc9953765b46abc3e51)
with its locked TypeScript 6.0.3. Check the unmodified build against npm first.
The patch SHA-256 is
`c0736bab6153d8f02386a00cc4f81007f61df30e7ac7bdfcb6a71da6f2c7fecf`.

Track [upstream support for a native entry and per-responder logging](https://github.com/homebridge/ciao/issues/87).
Remove the patch and its registration when Ciao supports both, preserves
rename events across probe retries, and passes
`extensions/bonjour/src/ciao-runtime.test.ts` and `advertiser.test.ts`
without it. Verify shutdown during binding, logger isolation, default pooling,
a failed broadcast after a conflict, and TXT entries at and above the limit.
Both the root and Bonjour packages
bundle Ciao so installed artifacts retain the same behavior as source installs.

`proper-lockfile@4.1.2` protects Crabline recorder writes and the CLI ready file.
The patch uses native `node:fs` and installs exit and signal listeners only while
locks are held. Importing it leaves graceful-fs and signal-exit's process-method
wrappers unloaded. Cleanup preserves application signal handlers, signal-exit
v3/v4 observers and vetoes, separately installed lockfile copies, and the
original termination signal. Release and compromise remove listeners when the last lock is gone.

Track the [proposal for native `node:fs` and cleanup after the last lock](https://github.com/moxystudio/node-proper-lockfile/issues/125).
Keep the custom `fs` option. Remove this patch and its registration when an
upstream version passes `extensions/qa-lab/src/proper-lockfile-runtime.test.ts`,
including Crabline recorder writes, import identity, contention, stale recovery, compromise,
normal exit, and signal cleanup. Its package file list explicitly retains the
published changelog during patch regeneration. The upstream proposal to
[defer signal listeners](https://github.com/moxystudio/node-proper-lockfile/pull/112)
addresses initial import. Also check how the last lock releases those listeners.

`@clawdbot/lobster@2026.10.1` has an approved temporary validation patch. Its two
fixed LLM payload/envelope checks are generated with Ajv at build time. A scoped
compiler callback lets the OpenClaw plugin use the shared codegen-free validator
on AOT hosts while keeping native Ajv validation on Node and JIT Bun. The scope
belongs to one async tool request; schema caches remain separate for each native
Ajv owner. No process-global engine setter or format-registry write is added.

Regenerate fixed checks inside a `pnpm patch` edit directory with
`pnpm lobster:validators:gen --package-dir <directory>`, then run
`pnpm patch-commit <directory>`. `pnpm lobster:validators:check` checks the installed
patch without editing `node_modules`. The generator owns the generated file;
never edit its patch hunk directly.
The generated header records the Ajv version and canonical Unicode helper hash;
the existing CI generated-validator gate checks both through `pnpm validators:check`.

Normalize pnpm's trailing header tabs, then refresh the native patch hash:

```sh
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const patch = "patches/@clawdbot__lobster@2026.10.1.patch";
const source = readFileSync(patch, "utf8");
writeFileSync(patch, source.replace(/^(?:---|\+\+\+) .+\t$/gm, (line) => line.slice(0, -1)));
JS
pnpm install --fix-lockfile
pnpm lobster:validators:check
```

Lobster [moved the fixed checks to build time](https://github.com/openclaw/lobster/pull/240).
Dynamic schemas still need the request-scoped compiler hook and separate caches.
Remove this patch and its exact-version guard when a published version passes the
Lobster runner validation suite and the AOT/codegen-ban probe without the patch.

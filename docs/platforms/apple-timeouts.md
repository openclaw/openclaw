---
summary: "Set local operation timeouts on Apple clients"
read_when:
  - A native Apple client stops waiting too early
  - Configuring a local deadline on a Mac, iPhone, iPad, or Apple Watch
title: "Apple client timeouts"
---

Apple clients read a device-local preference dictionary named `timeouts`. Its
keys are literal names (including the dots); its values are **positive whole
milliseconds**, up to 2,147,483,647. Missing, zero, negative, fractional, or
invalid preferences keep the original behavior. An explicit timeout on a
request takes precedence, including zero where the request supports no deadline.

## Set an override

- **iPhone or iPad:** Open **Settings → Operation timeouts** in OpenClaw. Enter a key and its duration, then tap **Save**. The Share extension uses the phone's local preferences.
- **Apple Watch:** Open the **Connection** page in the Watch app and choose **Operation timeouts**. Watch settings are local to the Watch.
- **Mac:** Quit OpenClaw and set the dictionary in its preferences domain. The release app uses `ai.openclaw.mac`; development builds can have a different bundle identifier. For a named profile, write Mac-specific keys (`macos.*`) in `ai.openclaw.mac.profile.<name>`; shared client keys use the app domain. The example below **replaces the whole timeout dictionary**. If you already have overrides, keep their entries in the dictionary.

```sh
defaults write ai.openclaw.mac timeouts \
  '<plist version="1.0"><dict><key>gateway.connect</key><integer>45000</integer></dict></plist>'
```

On managed apps, administrators can supply the same dictionary under the
`timeouts` key in managed app configuration. Managed values take precedence for
their keys. Reconnect or reopen the app for changes to apply to existing
connections. To reset one override on iPhone or Watch, select it and choose
**Use default**. On Mac, `defaults delete ai.openclaw.mac timeouts` removes all
timeout overrides, not other preferences.

## Shared operations

Diagram rendering has a total wait (`chat.mermaidWatchdog`, 20,000 ms) and separate WebView limits: `mermaid.frame-load` and `mermaid.render` (15,000 ms each), and `mermaid.image-decode` (5,000 ms). Increasing a phase limit extends the default total by the same amount. An explicit total takes precedence.

All entries below are integer milliseconds. The budgets limit waiting; they do
not extend a credential, a signed approval, a server's deadline, or a platform
background allowance. When an operation has separate phases (for example,
connection, challenge receipt, and an RPC), set the key for the phase that ends
early.

| Key                                                                                         |                                                 Default | Operation                                                                                           |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------: | --------------------------------------------------------------------------------------------------- |
| `discovery.bonjourResolve`                                                                  |                                                    2000 | Resolve a discovered Gateway service.                                                               |
| `gateway.connect`                                                                           |                                                   30000 | Establish a Gateway connection.                                                                     |
| `gateway.challenge`                                                                         |                                                    6000 | Wait for the Gateway challenge.                                                                     |
| `gateway.pathProbe` / `gateway.ping`                                                        |                                            5000 / 10000 | Probe a changed route / wait for a pong.                                                            |
| `gateway.tickWatchdog`                                                                      |                      Twice the negotiated tick interval | Wait for a heartbeat. Shorter settings cannot reduce the two-interval minimum.                      |
| `gateway.request`                                                                           |                                                   15000 | Gateway RPC without its own budget.                                                                 |
| `gateway.nodeEventResult` / `gateway.nodeInvoke`                                            |                                            8000 / 30000 | Wait for a node event result / complete a local node command.                                       |
| `gateway.surfaceRefresh`                                                                    |                                                    8000 | Refresh a plugin or canvas address.                                                                 |
| `location.current`                                                                          |                                                   10000 | Request a fresh location fix.                                                                       |
| `share.setupCode`                                                                           |                                                   20000 | Request a Share setup code; does not change its expiry.                                             |
| `storage.nativeStateBusy` / `storage.clientCredentialBusy` / `storage.shareDestinationBusy` |                                       5000 / 5000 / 500 | Wait for a busy local database.                                                                     |
| `id.http`                                                                                   |                          15000 effective resource limit | OpenClaw ID HTTP; the override applies to both the built-in request and resource timeout.           |
| `id.nodeEnrollmentWait` / `id.ownerAdmissionWait`                                           |                                        3600000 / 120000 | Wait for node enrollment / admission after owner confirmation.                                      |
| `id.tunnelDial` / `id.tunnelAdmission`                                                      |                   5000 legacy or 10000 admitted / 10000 | Connect the tunnel / wait for admission.                                                            |
| `id.tunnelPing` / `id.tunnelProbe`                                                          |                                             3000 / 1500 | Wait for activity on the current route before probing / switching.                                  |
| `id.socketUpgrade` / `id.socketClose`                                                       |                                            10000 / 1000 | Upgrade / close a tunneled WebSocket.                                                               |
| `id.httpWriteHead` / `id.httpWriteBody`                                                     |                                          10000 / 120000 | Write tunneled HTTP headers / a body frame.                                                         |
| `id.httpReadHead` / `id.httpReadBody`                                                       |                                                  120000 | Read tunneled HTTP headers / the next body frame.                                                   |
| `talk.catalog`                                                                              |                         8000 first request; 10000 total | Fetch the voice catalog, including retries.                                                         |
| `talk.session.create` / `talk.startupReady`                                                 |                                           20000 / 12000 | Create a realtime session / wait for readiness.                                                     |
| `talk.session.appendAudio`                                                                  |                                                   30000 | Send microphone audio.                                                                              |
| `talk.session.close`, `talk.session.cancelOutput`, `talk.session.acknowledgeMark`           |                                                    8000 | Close the relay, interrupt speech, or acknowledge playback.                                         |
| `talk.client.toolCall`, `talk.session.steer`, `talk.session.submitToolResult`               |                                                   30000 | Start a tool call, steer the relay, or send a tool result.                                          |
| `talk.toolChatCompletion` / `talk.voiceChange`                                              |                                          120000 / 60000 | Wait for a tool's chat result / a voice change.                                                     |
| `talk.terminalReplyWait`                                                                    |                                                   10000 | Empty final event: add `chat.agentWaitGrace`. A `talk.toolChatCompletion` override caps both waits. |
| `talk.systemSpeech`                                                                         |                            3× estimated speech duration | Stop waiting for system speech synthesis.                                                           |
| `talk.playbackStall` / `talk.chimePlayback`                                                 | Remaining audio + 2 s (2–300 s) / chime length + 200 ms | Detect stalled playback / wait for a chime completion callback.                                     |

## Additional native keys

**Shared chat.** Use `chat.rpc.<method>` for a Gateway method, for example
`chat.rpc.chat.history`. Most shared chat RPCs default to 15000. Identity,
subscriptions, typing and abort requests generally use 10000; previews use
4000, health uses 5000, and model-favorite reads/writes use 8000. Catalog and
goal operations use 30000; archiving and deletion use 600000. Chat send uses
30000 plus an allowance for encoded content size; audio admission and
operations with an explicit unlimited wait keep that behavior.

| Key                                                | Default (ms)                               | Operation                                                                                                                                                     |
| -------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway.urlSessionResource`                       | Foundation default (normally 604800000)    | Whole-resource limit for the app's Gateway URLSession. For week-long requests, both the call's budget and the session resource limit must allow the duration. |
| `chat.agentWaitGrace`                              | 5000                                       | Extra socket wait after the caller's on-wire completion timeout.                                                                                              |
| `chat.pendingRunWait` / `chat.progressCardRefresh` | 120000                                     | Observe a run / wait for a progress card refresh.                                                                                                             |
| `chat.settingsFlushBeforeSend`                     | 1500                                       | Wait for model or speed preferences before sending.                                                                                                           |
| `chat.mediaPreparation`                            | 120000                                     | Wait between rendition attempts.                                                                                                                              |
| `chat.mediaDownload` / `chat.videoDownload`        | 20000 / 60000                              | Download media or video.                                                                                                                                      |
| `chat.linkPreview`                                 | 6000                                       | Fetch link preview metadata or images.                                                                                                                        |
| `chat.widgetNavigation` / `chat.youTubePlayer`     | Foundation request default, normally 60000 | Load a widget or video player.                                                                                                                                |
| `chat.youTubeCover`                                | Foundation request/resource defaults       | Fetch a video thumbnail.                                                                                                                                      |
| `chat.mermaidWatchdog`                             | 20000                                      | Wait for native diagram rendering; the renderer can fail earlier.                                                                                             |
| `chat.sqliteBusy`                                  | 5000                                       | Wait for a busy chat database.                                                                                                                                |

Platform-specific keys follow. Each value is in milliseconds unless marked otherwise.

### iPhone, iPad, and Apple Watch

| Keys                                                                                                                  | Default (ms)                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `ios.tools.readback`                                                                                                  | 3 inventory reads 300 ms apart, plus RPC latency; override is elapsed retry budget                                                    |
| `ios.usage.refresh`                                                                                                   | 3 reads; backoff 2000, 4000 plus RPC latency (up to 30000 each by default); override bounds entire poll sequence                      |
| `ios.watch.approvalReadback`                                                                                          | 5 snapshot requests 700 ms apart, plus activation/transport latency; override bounds retry sequence, not the life of an approval      |
| `ios.chat.diff`                                                                                                       | 10 reads with 1000 ms sleeps, plus RPC latency; override sets the entire retry window                                                 |
| `ios.chat.launchRestore`                                                                                              | 250                                                                                                                                   |
| `ios.gateway.foregroundHealth`                                                                                        | 1000                                                                                                                                  |
| `ios.device.networkStatus`, `ios.notifications.status`                                                                | 1500                                                                                                                                  |
| `ios.gateway.routeProbe`, `ios.notifications.post`, `ios.talk.chime`, `ios.talk.recognitionFinalize`                  | 2000                                                                                                                                  |
| `ios.gateway.tlsProbeConnect`, `ios.talk.toolWait`                                                                    | 3000                                                                                                                                  |
| `ios.background.locationConnect`, `ios.controlUI.embedProbe`, `ios.gateway.systemInfo`, `ios.talk.abort`              | 5000                                                                                                                                  |
| `ios.talk.sessionSubscription`, `ios.talk.transcriptHold`, `ios.talk.transcriptWrite`                                 | 5000                                                                                                                                  |
| `ios.talk.toolHistory`                                                                                                | 5000 to start reads. Only an override also caps in-flight reads. The consult deadline always applies.                                 |
| `ios.watch.voiceClose`                                                                                                | 5000                                                                                                                                  |
| `ios.node.pending`                                                                                                    | 6000                                                                                                                                  |
| `ios.background.beaconPublish`, `ios.background.outboxDrain`, `ios.chat.pullRequestPreview`, `ios.gateway.agentsList` | 8000                                                                                                                                  |
| `ios.gateway.branding`, `ios.node.agentRequest`, `ios.notifications.sessionResolve`, `ios.push.gatewayIdentity`       | 8000                                                                                                                                  |
| `ios.share.linkPreview`, `ios.sidebar.pins`, `ios.talk.config`, `ios.talk.mode`                                       | 8000                                                                                                                                  |
| `ios.voiceWake.read`                                                                                                  | 8000                                                                                                                                  |
| `ios.watch.directHTTP`                                                                                                | 8000 command / 25000 poll; session request/resource 30000/35000; edits apply to the next request without interrupting active requests |
| `ios.chat.sessionLink`, `ios.chat.viewerUpdate`, `ios.gateway.tlsProbeHandshake`, `ios.plugins.list`                  | 10000                                                                                                                                 |
| `ios.push.challenge`, `ios.share.sessionsList`, `ios.talk.sessionClose`                                               | 10000                                                                                                                                 |
| `ios.approvals.request`, `ios.background.beaconConnect`, `ios.chat.pullRequestDetail`, `ios.sidebar.cronList`         | 12000                                                                                                                                 |
| `ios.sidebar.observe`, `ios.talk.pushToTalk`, `ios.talk.sessionCreate`, `ios.talk.toolCall`                           | 12000                                                                                                                                 |
| `ios.watch.operatorConnect`, `ios.workspace.filesList`                                                                | 12000                                                                                                                                 |
| `ios.talk.history`                                                                                                    | 12000 after final; 25000 during recovery. By default an in-flight read keeps its own 15000 ms. An override also caps that read.       |
| `ios.gateway.accessRequest`, `ios.media.read`, `ios.search.read`, `ios.talk.toolWaitGrace`                            | 15000                                                                                                                                 |
| `ios.watch.activation`                                                                                                | 15000                                                                                                                                 |
| `ios.device.setupCode`, `ios.esp.exchange`, `ios.push.register`, `ios.watch.mediaReady`                               | 20000                                                                                                                                 |
| `ios.workspace.fileRead`                                                                                              | 20000                                                                                                                                 |
| `ios.watch.voiceHTTP`                                                                                                 | 20000, 25000                                                                                                                          |
| `ios.background.reconnectGrace`, `ios.share.send`                                                                     | 25000                                                                                                                                 |
| `ios.chat.dictationCapture`, `ios.esp.connect`, `ios.talk.mediaReady`                                                 | 30000                                                                                                                                 |
| `ios.usage.read`                                                                                                      | 30000 per report/model/plan read; explicit plan refresh window observes any shorter configured read deadline                          |
| `ios.talk.toolResult`                                                                                                 | 45000 for live events. An override also caps the separate 3000 receipt wait plus 15000 response allowance.                            |
| `ios.chat.speech`, `ios.chat.transcript`                                                                              | 60000                                                                                                                                 |
| `ios.talk.voiceSelection`                                                                                             | 70000                                                                                                                                 |
| `ios.watch.replyObservation`                                                                                          | 75000 per observation. Overrides reserve time for the response and history after the server wait.                                     |
| `ios.media.upload`, `ios.watch.spokenReply`                                                                           | 90000                                                                                                                                 |
| `ios.plugins.install`                                                                                                 | 120000                                                                                                                                |
| `ios.talk.speech`                                                                                                     | 125000                                                                                                                                |
| `ios.gateway.accessSignIn`                                                                                            | 300000 or 10 attempts by default. An override sets the total. Each poll uses `ios.gateway.accessRequest` (60000 here).                |
| `ios.model.signIn`                                                                                                    | 1560000                                                                                                                               |
| `ios.talk.offerHTTP`                                                                                                  | Foundation request default (normally 60000)                                                                                           |
| `ios.controlUI.navigation`                                                                                            | WebKit URLRequest default (normally 60000)                                                                                            |

### Mac

Cloudflare Access allows 300 seconds for sign-in (`macos.cloudflare.login`), 15 seconds per request (`macos.cloudflare.request`) and 30 seconds for the full transfer (`macos.cloudflare.resource`). Node runtime commands use `macos.node.runtime` (30 seconds) and pairing commands use `macos.node.pairing-command` (8 seconds). Enter overrides in milliseconds.

| Keys                                                                                                     | Default (ms)                                                                                   |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `macos.process.terminateGrace`                                                                           | 100 for bounded/shell; 250 for managed subprocess                                              |
| `macos.discovery.dnsQuery`                                                                               | 200; DNS utility uses ceiling in whole seconds; subprocess obeys fractional remaining time     |
| `macos.discovery.status`                                                                                 | 700 DNS-SD / 1000 Serve per candidate. A configured scan deadline also limits status checks.   |
| `macos.cua.stop`, `macos.port.processExit`, `macos.quickChat.activate`, `macos.quickChat.listWindows`    | 1000                                                                                           |
| `macos.quickChat.axMessage`                                                                              | 1000 per AX element (Float seconds)                                                            |
| `macos.camera.exposure`, `macos.voice.finalTranscript`                                                   | 1500                                                                                           |
| `macos.gateway.readinessProbe`                                                                           | 1500 or remaining outer readiness window, whichever is shorter                                 |
| `macos.cli.discovery`, `macos.cua.drain`, `macos.discovery.wideArea`, `macos.microphone.finalize`        | 2000                                                                                           |
| `macos.port.health`, `macos.process.signal`                                                              | 2000                                                                                           |
| `macos.service.launchctl`                                                                                | 2000 stale-check / 5000 management                                                             |
| `macos.discovery.serve`                                                                                  | 2400 scheduled; 3000 direct, after status. An override includes status.                        |
| `macos.gateway.suspend`                                                                                  | 3000                                                                                           |
| `macos.gateway.health`                                                                                   | 3000 menu/dashboard, 5000 reconnect, 8000 healthOK, 15000 health refresh                       |
| `macos.gateway.lease`                                                                                    | 3000 reconciliation subprobe; 5000 same-route reacquire; 15000 normal acquire                  |
| `macos.quickChat.capture`                                                                                | 3000 walk, 4000 outer; setting replaces both                                                   |
| `macos.gateway.sessionPreview`                                                                           | 4000; same duration passed to RPC and caller watchdog                                          |
| `macos.port.command`, `macos.update.status`                                                              | 5000                                                                                           |
| `macos.tailscale.api`                                                                                    | 5000 inactivity; platform-default resource timeout unless configured                           |
| `macos.discovery.refresh`                                                                                | 5000 manual. A Serve override includes status; a per-call window starts after status.          |
| `macos.app.handoffLock`                                                                                  | 5000 on replacement; 0 otherwise                                                               |
| `macos.gateway.usage`                                                                                    | 5000 status; 7000 cost                                                                         |
| `macos.browser.status`                                                                                   | 5000 when warming                                                                              |
| `macos.cli.version`                                                                                      | 5000, 10000, 15000 by probe                                                                    |
| `macos.remote.sshConnect`                                                                                | 5000; SSH rounds up to whole seconds                                                           |
| `macos.gateway.ready`, `macos.remote.tunnelReady`                                                        | 6000                                                                                           |
| `macos.gateway.attach`                                                                                   | 6500 with listener; 2000 otherwise                                                             |
| `macos.gateway.nodes`, `macos.gateway.widget`, `macos.remote.sshCheck`, `macos.talk.config`              | 8000                                                                                           |
| `macos.gateway.config`                                                                                   | 8000–15000 by operation (8000 read/preferences, 10000 write, 15000 session-key fetch)          |
| `macos.chat.bridgeReady`, `macos.cloudWorker.stop`, `macos.cua.start`, `macos.gateway.agentIdentity`     | 10000                                                                                          |
| `macos.gateway.sessions`, `macos.microphone.listen`, `macos.remote.gatewayProbe`, `macos.talk.voiceWake` | 10000                                                                                          |
| `macos.wizard.cancel`                                                                                    | 10000                                                                                          |
| `macos.chat.subscription`                                                                                | 10000 (unsubscribe; subscribe owned by shared ChatUI)                                          |
| `macos.service.status`                                                                                   | 10000 node; 15000 gateway                                                                      |
| `macos.talk.history`                                                                                     | 12000 to start reads. An override also limits in-flight reads and fetching the full reply.     |
| `macos.chat.bridgeCommand`, `macos.cli.connect`, `macos.cli.control`, `macos.gateway.agents`             | 15000                                                                                          |
| `macos.gateway.models`, `macos.gateway.sourcePreview`, `macos.onboarding.probe`                          | 15000                                                                                          |
| `macos.node.rpc`                                                                                         | 15000 (JSON transport forwards exact milliseconds)                                             |
| `macos.service.action`                                                                                   | 15000 stop / 20000 other                                                                       |
| `macos.app.handoff`                                                                                      | 15000–60000; adaptive to host load; explicit setting is the absolute wait                      |
| `macos.onboarding.detect`                                                                                | 40000                                                                                          |
| `macos.onboarding.reconcile`                                                                             | 45000                                                                                          |
| `macos.browser.extensionSetup`, `macos.chat.speech`, `macos.node.threadCatalog`                          | 60000                                                                                          |
| `macos.browser.import`, `macos.dashboard.documentLoad`, `macos.gateway.startup`                          | 120000                                                                                         |
| `macos.onboarding.verify`                                                                                | 150000 normally, 40000 when reconciling after restart, capped by time left for reconciliation. |
| `macos.gateway.coldStart`, `macos.node.startup`                                                          | 300000                                                                                         |
| `macos.cli.gatewayConnect`                                                                               | 310000 (caller deadline wins for saved gateway connection)                                     |
| `macos.wizard.start`                                                                                     | 600000; start RPC only                                                                         |
| `macos.cli.updateStep`                                                                                   | 900000 per CLI step, rounded up to whole seconds                                               |
| `macos.wizard.next`                                                                                      | 1200000; next RPC and its same-route not-dispatched retry, not approval lifetime               |
| `macos.service.replacement`                                                                              | 1260000                                                                                        |
| `macos.chat.backgroundRequest`                                                                           | 1560000                                                                                        |
| `macos.cli.update`                                                                                       | 7200000 aggregate                                                                              |
| `macos.cli.install`                                                                                      | 7200000 dev; 900000 otherwise                                                                  |
| `macos.talk.synthesis`                                                                                   | clamp(120ms × characters, 20000, 90000); 90000 standalone MLX stall                            |
| `macos.discovery.serveProbe`                                                                             | min(1600,max(500,45% of scan)); capped by remaining scan                                       |
| `macos.service.nodeReady`                                                                                | no independent timer by default: 20 status attempts (10000 each) with up to 19 × 250ms between |
| `macos.service.restartVerification`                                                                      | no independent timer by default: 20 status probes (15000 each), 150ms cadence                  |

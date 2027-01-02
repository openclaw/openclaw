export const AUTOMATION_FIELD_HELP: Record<string, string> = {
  session:
    "Global session routing, reset, delivery policy, and maintenance controls for conversation history behavior. Keep defaults unless you need stricter isolation, retention, or delivery constraints.",
  "session.scope":
    'Sets base session grouping strategy: "per-sender" isolates by sender and "global" shares one session per channel context. Keep "per-sender" for safer multi-user behavior unless deliberate shared context is required.',
  "session.dmScope":
    'DM session scoping: "main" keeps continuity, while "per-peer", "per-channel-peer", and "per-account-channel-peer" increase isolation. Use isolated modes for shared inboxes or multi-account deployments.',
  "session.groupScope":
    'Group/channel session scoping: "per-group" keeps rooms separate while the agent main session ambiently watches them, independently of dmScope; "main" merges room context into main and needs no watch. Use "main" only for trusted rooms.',
  "session.notifyOnCreate":
    "Queue a system notice in the owning agent's Home session when a session is created (default: true). Notices include available title and creator metadata and are read on the next Home turn or scheduled automation. Set false to disable; drafts, incognito, internal sessions, and scheduled cron runs are excluded.",
  "session.refineTitles":
    "Check an automatic title once more when the chat has seven user messages with text and replace it only if the subject changed (default: false). Applies to Dashboard chats. Manual names are never changed. A check normally makes one extra title-model request; like the first title, it asks the agent's main model if the utility model returns nothing.",
  "session.identityLinks":
    "Maps shared identities to provider-prefixed peer IDs so equivalent users resolve to one DM thread (example: telegram:123456). Use this when the same human appears across multiple channels or accounts.",
  "session.resetTriggers":
    "Lists message triggers that force a session reset when matched in inbound content. Use sparingly for explicit reset phrases so context is not dropped unexpectedly during normal conversation.",
  "session.reset":
    "Defines the default reset policy object used when no type-specific or channel-specific override applies. By default sessions do not reset automatically; use daily or idle schedules to opt in, while /new and /reset remain available at any time.",
  "session.reset.mode":
    'Selects reset strategy: "none" disables automatic reset (the default), "daily" resets at a configured hour, and "idle" resets after inactivity. /new and /reset remain available in every mode.',
  "session.reset.atHour":
    "Sets local-hour boundary (0-23) for daily reset mode so sessions roll over at predictable times. Use with mode=daily and align to operator timezone expectations for human-readable behavior.",
  "session.reset.idleMinutes":
    "Sets inactivity window before reset for idle mode and can also act as secondary guard with daily mode. Use larger values to preserve continuity or smaller values for fresher short-lived threads.",
  "session.resetByType":
    "Overrides reset behavior by chat type (direct, group, thread) when defaults are not sufficient. Use this when group/thread traffic needs different reset cadence than direct messages.",
  "session.resetByType.direct":
    "Defines reset policy for direct chats and supersedes the base session.reset configuration for that type. Use this as the current direct-message override instead of the legacy dm alias.",
  "session.resetByType.group":
    "Defines reset policy for group chat sessions where continuity and noise patterns differ from DMs. Use shorter idle windows for busy groups if context drift becomes a problem.",
  "session.resetByType.thread":
    "Defines reset policy for thread-scoped sessions, including focused channel thread workflows. Use this when thread sessions should expire faster or slower than other chat types.",
  "session.resetByChannel":
    "Provides channel-specific reset overrides keyed by provider/channel id for fine-grained behavior control. Use this only when one channel needs exceptional reset behavior beyond type-level policies.",
  "session.store":
    "Sets the session storage file path used to persist session records across restarts. Use an explicit path only when you need custom disk layout, backup routing, or mounted-volume storage.",
  "session.transcriptStorage":
    'Selects how transcripts are stored: "v1" (default) or experimental "v2", which lets forks share history. With v2 on, an existing transcript converts the first time a fork shares its history, and switching back to v1 does not convert it back. Once v2 is on, older OpenClaw versions can no longer open this agent\'s chats, even after switching back to v1, so make a backup first.',
  "session.mainKey":
    'Accepted but ignored: the per-agent main session suffix is always "main". Omit this field; global session scope uses "global" instead.',
  "session.sendPolicy":
    "Controls session delivery using allow/deny rules evaluated against channel, chatType, and key prefixes. This is separate from incoming and outgoing peer-message admission; use session.communication for those defaults.",
  "session.communication":
    "Defaults for new messages between sessions. Each direction accepts always, ask, or never and defaults to always. Sessions inherit these values until a human selects an override; existing access restrictions still apply.",
  "session.communication.send":
    "Default for initiating messages to other sessions: always permits, ask requires human approval before sending, and never blocks. Requested replies and authorized delegated-task communication keep their existing authority.",
  "session.communication.receive":
    "Default for accepting new messages from other sessions: always permits, ask requires human approval before model input or new work, and never blocks. This does not change history visibility or human access.",
  "session.sendPolicy.default":
    'Sets fallback action when no sendPolicy rule matches: "allow" or "deny". Keep "allow" for simpler setups, or choose "deny" when you require explicit allow rules for every destination.',
  "session.sendPolicy.rules":
    'Ordered allow/deny rules evaluated before the default action, for example `{ action: "deny", match: { channel: "discord" } }`. Put most specific rules first so broad rules do not shadow exceptions.',
  "session.sendPolicy.rules[].action":
    'Defines rule decision as "allow" or "deny" when the corresponding match criteria are satisfied. Use deny-first ordering when enforcing strict boundaries with explicit allow exceptions.',
  "session.sendPolicy.rules[].match":
    "Defines optional rule match conditions that can combine channel, chatType, and key-prefix constraints. Keep matches narrow so policy intent stays readable and debugging remains straightforward.",
  "session.sendPolicy.rules[].match.channel":
    "Matches rule application to a specific channel/provider id (for example discord, telegram, slack). Use this when one channel should permit or deny delivery independently of others.",
  "session.sendPolicy.rules[].match.chatType":
    "Matches rule application to chat type (direct, group, thread) so behavior varies by conversation form. Use this when DM and group destinations require different safety boundaries.",
  "session.sendPolicy.rules[].match.keyPrefix":
    "Matches a normalized session-key prefix after internal key normalization steps in policy consumers. Use this for general prefix controls, and prefer rawKeyPrefix when exact full-key matching is required.",
  "session.sendPolicy.rules[].match.rawKeyPrefix":
    "Matches the raw, unnormalized session-key prefix for exact full-key policy targeting. Use this when normalized keyPrefix is too broad and you need agent-prefixed or transport-specific precision.",
  "session.threadBindings":
    "Shared defaults for thread-bound session spawning and routing across supported channels. Configure global defaults here and override per channel only when behavior differs.",
  "session.threadBindings.enabled":
    "Global master switch for thread-bound session spawning, routing, and delivery. Disable to turn off thread binding globally.",
  "session.threadBindings.idleHours":
    "Default inactivity window in hours for thread-bound sessions across providers/channels (0 disables idle expiry). Default: 24.",
  "session.threadBindings.maxAgeHours":
    "Optional hard max age in hours for thread-bound sessions across providers/channels (0 disables hard cap). Default: 0.",
  "session.threadBindings.spawnSessions":
    "Global default gate for creating thread-bound work sessions from sessions_spawn and ACP thread spawns. Default: true when thread bindings are enabled.",
  "session.threadBindings.defaultSpawnContext":
    'Default native subagent context for thread-bound spawns. Use "fork" to start from the requester chat or "isolated" for a clean child. Default: "fork".',
  "session.sharing":
    "Controls which collaboration modes session owners and administrators may select. Omitted booleans default to enabled; set a mode false to remove it from the picker and reject new selections.",
  "session.sharing.readOnly":
    "Allows sessions to be made read-only for non-participants. Default: true.",
  "session.sharing.suggest":
    "Allows suggest visibility. In this phase it enforces the same admission policy as read-only; suggestion queues are configured by a later feature. Default: true.",
  "session.sharing.drafts":
    "Allows draft visibility, which hides sessions from non-owner, non-admin operators. Default: true.",
  "session.maintenance":
    "Automatic session-store maintenance controls for app-session archiving, pruning age, entry caps, reset archive retention, and disk budget cleanup. Use Doctor or status to check overages in warn mode, then enforce once thresholds are tuned.",
  "session.maintenance.mode":
    'Skips automatic SQLite age, count, and disk-budget cleanup in "warn" mode or applies it in "enforce" mode. Doctor and status show when a warn-mode SQLite store exceeds its entry or disk limit. Cold storage is enabled by default and has its own opt-out setting.',
  "session.maintenance.coldStorage":
    "Moves inactive chats into compressed JSONL archives while retaining session metadata. Archive files become required history and must be included in backups. Changes apply without restarting the Gateway.",
  "session.maintenance.coldStorage.enabled":
    "Enables background chat archival (default true). Set false to disable future extraction. A worker checks for eligible chats every minute. This archive policy is separate from deletion and disk-budget cleanup.",
  "session.maintenance.coldStorage.afterDays":
    "Archive chats after this many inactive days (positive integer, default 30). Active work is protected; changing the cutoff takes effect on the next worker pass without a Gateway restart.",
  "session.maintenance.coldStorage.detachArchivedAfterDays":
    "Detach archived chats whose complete history is already in cold files. The age threshold starts at the latest of chat archiving, last session or transcript activity, and original cold-archive creation. Unset by default. Detached chats disappear from the Gateway and cannot be restored online; use a full-state backup to keep the manifest and transcript files.",
  "session.maintenance.pruneAfter":
    "Archives eligible durable conversations and removes disposable automation entries older than this duration (default `30d`; for example `12h`). Archived conversations retain their history and can be restored; protected or routable conversations remain active.",
  "session.maintenance.archiveDashboardAfter":
    "Archives inactive sessions started in the OpenClaw app after this duration (for example `7d`) so they remain available without crowding the active session list. Set `false` or `0` to disable this automatic archiving.",
  "session.maintenance.maxEntries":
    "Caps unarchived session entries (default 5000). Eligible durable overflow conversations are archived with their history; disposable automation entries are removed. Existing archives do not consume the cap. Protected active entries still count and can keep the store above the limit.",
  "session.maintenance.preserveRecent":
    "Protects interactive sessions active within this duration (for example `7d`) from automatic age, count, and disk-budget history eviction. Unset or `false` keeps the normal oldest-first policy. Synthetic model-run, cron, hook, heartbeat, ACP, and sub-agent rows remain eligible for bounded cleanup.",
  "session.maintenance.resetArchiveRetention":
    "Age-based retention for archived chats (`*.reset.<timestamp>` and `*.deleted.<timestamp>`). Defaults to keeping archives until the disk budget evicts them oldest-first; set a duration (for example `30d`) to opt into wall-clock deletion, or `false` to disable it explicitly.",
  "session.maintenance.maxDiskBytes":
    'Per-agent physical disk budget covering SQLite main/WAL and counted session-directory artifacts (for example `500mb`). Defaults to `10gb`; protected data can keep usage above the target. Doctor and status show overages in warn mode. Enforce mode removes old reset/delete artifacts, unreferenced history, then cap-created archives. Manual, age-retention, app-session, recovery, and legacy archives remain protected. Set `false`, `0`, or `"0"` to disable.',
  "session.maintenance.highWaterBytes":
    "Target size after disk-budget cleanup (high-water mark). Defaults to 80% of maxDiskBytes; set explicitly for tighter reclaim behavior on constrained disks. A value that resolves to zero falls back to the default; negative values are invalid. Disable the budget with maxDiskBytes instead.",
  "session.maintenance.trajectoryArchiveGuard":
    "Keep SQLite trajectory runs until an owner acknowledges upload of their archive. When enabled, missing acknowledgments can allow the per-agent budget and per-session window to grow; monitor archive lag and free disk space. Explicit session deletion is not guarded.",
  "session.maintenance.trajectoryMaxBytes":
    "Per-agent retention budget for logical, uncompressed trajectory event bytes (default 512 MiB). Set a positive byte count or a size like `2gb`. This does not limit physical disk usage or change the 14-day trajectory age limit.",
  cron: "Global scheduler settings for stored automations, run concurrency, delivery fallback, and run-session retention. Keep defaults unless you are scaling automation volume or integrating external webhook receivers.",
  "cron.enabled":
    "Enables automation execution for stored schedules managed by the gateway. Keep enabled for normal reminder/automation flows, and disable only to pause all automation execution without deleting jobs.",
  "cron.defaultTools":
    'Tools added when the automations tool creates or explicitly revises a nonempty toolsAllow list, before creator-policy checks and approval. Unset adds nothing. Use toolsAllowMode: "exact" on that request to opt out; [] remains tool-less. Existing jobs and unrelated edits are unchanged.',
  "cron.skipMissedJobs":
    "Skips missed recurring cron/every slots at Gateway startup and schedules their next future occurrence instead of catching up. Default: false. Enable to avoid stale reminders after downtime; one-shot at jobs still catch up.",
  "cron.labelResults":
    "Opens each announced automation result with a `[job name]` line (the job id when unnamed) so the chat shows which automation produced it. Default: false.",
  "cron.webhookToken":
    "Bearer token attached to automation webhook POST deliveries when webhook mode is used. Prefer secret/env substitution and rotate this token regularly if shared webhook endpoints are internet-reachable.",
  "cron.webhookSsrfPolicy":
    "SSRF policy applied to every outbound automation webhook. Private, loopback, link-local, and internal targets stay blocked unless this policy explicitly allows them. Keep unset for strict delivery.",
  "cron.webhookSsrfPolicy.dangerouslyAllowPrivateNetwork":
    "Allows automation webhooks to private and internal network targets. Keep disabled unless every configured webhook destination is trusted.",
  "cron.webhookSsrfPolicy.allowedHostnames":
    "Exact hostnames or IP literals allowed for automation webhook delivery, including otherwise blocked targets. Keep the list minimal.",
  "cron.webhookSsrfPolicy.blockedHostnames":
    'Hostname patterns denied before DNS and allow rules for automation webhook delivery. Supports exact hosts and "*.example.com" for subdomains only; add "example.com" separately to block the apex. Empty or unset adds no denials.',
  "cron.webhookSsrfPolicy.allowRfc2544BenchmarkRange":
    "Allows automation webhooks to RFC 2544 benchmark-range IPs (198.18.0.0/15). Use only with trusted fake-IP proxy environments.",
  "cron.webhookSsrfPolicy.allowIpv6UniqueLocalRange":
    "Allows automation webhooks to IPv6 Unique Local Addresses (fc00::/7). Use only with trusted fake-IP proxy environments.",
  "cron.delivery":
    "Gateway-wide default announce destination for automations that name no route of their own (no channel other than `last`, `to`, `threadId`, `accountId`, or owner targeting). It replaces the remembered session route at run time and never applies to `none` or `webhook` delivery. A `cron.creators.<profileId>.delivery` or `cron.agents.<agentId>.delivery` default wins over this one.",
  "cron.delivery.channel":
    "Channel for the default destination, such as `telegram`. Omit to use `last` resolution against the default recipient.",
  "cron.delivery.to":
    "Recipient for the default destination, in the channel's target syntax (for example a Telegram chat id such as `-100123456789`).",
  "cron.delivery.threadId":
    "Optional thread or forum topic for the default destination, such as a Telegram topic id.",
  "cron.delivery.accountId":
    "Optional channel account for the default destination when the channel has several accounts.",
  "cron.agents":
    "Per-agent automation defaults keyed by agent id. Each automation uses the entry for its effective agent (its agentId, else the agent in its session key, else the default agent).",
  "cron.agents.*.delivery":
    "Default announce destination for this agent's automations that name no route. Replaces `cron.delivery` whole for this agent; fields are not merged. A creator default for the job's human creator wins over it.",
  "cron.agents.*.failureAlert":
    "Default failure-alert route (`mode`, `channel`, `to`, `threadId`, `accountId`) for this agent's automations. Replaces the `cron.failureAlert` route fields whole; `enabled`, `after`, `cooldownMs`, and `includeSkipped` stay Gateway-wide.",
  "cron.creators":
    "Per-creator automation defaults keyed by the Gateway profile id of the human who created the automation. Applies only when the automation records a human profile creator (directly, or as the profile that delegated creation to an agent); legacy automations and channel-only, unknown, agent, or system creators use no creator entry. Keys match exactly.",
  "cron.creators.*.delivery":
    "Default announce destination for this person's automations that name no route. Wins over `cron.agents.<agentId>.delivery` and `cron.delivery`; replaces them whole.",
  "cron.creators.*.failureAlert":
    "Default failure-alert route (`mode`, `channel`, `to`, `threadId`, `accountId`) for this person's automations. Wins over the owner agent's route and replaces the `cron.failureAlert` route fields whole; `enabled`, `after`, `cooldownMs`, and `includeSkipped` stay Gateway-wide.",
  "cron.retiredJobRetention":
    "How long to keep a temporary automation after retirement (positive duration, default: `30d`). Does not remove paused or lasting automations or change run history retention.",
  "cron.sessionRetention":
    "Controls how long completed automation run sessions are kept before pruning (`24h`, `7d`, `1h30m`, or `false` to disable pruning; a zero duration such as `0h` also disables; default: `24h`). Use shorter retention to reduce storage growth on high-frequency schedules.",
  transcripts:
    "Core transcript capture settings for meeting notes, recording-capable agent tools, and configured live meeting auto-start sources. Meeting plugins capture durable notes by default; set enabled to false to opt out globally.",
  "transcripts.enabled":
    "Enables durable automatic meeting notes, the transcripts agent tool, and configured auto-start sources. Default: true. Set false to disable persistence and the tool; explicit meeting transcribe mode retains its bounded live tail.",
  "transcripts.autoStart":
    "Live transcript sources managed automatically from gateway startup. Each entry is enabled by being present; remove an entry to disable that source. Sources capture continuously unless whenOccupied is enabled.",
  "transcripts.autoStart[].providerId":
    "Transcript source provider id, such as a Discord voice or future Slack huddle provider. Use the exact id exposed by the provider plugin.",
  "transcripts.autoStart[].sessionId":
    "Optional fixed transcript session id for this auto-start source. Ignored when whenOccupied is true. Leave unset for generated ids unless you need a stable daily selector and can avoid same-day collisions.",
  "transcripts.autoStart[].whenOccupied":
    "Start a fresh transcript session each time humans are present in the source and stop it (generating notes) after the last human leaves. Requires a provider that reports occupancy, such as discord-voice. Default: false (capture continuously from gateway start).",
  "transcripts.autoStart[].title":
    "Optional title for future transcript captures. Changing only titles keeps current captures running and does not rename their admitted title or saved notes. Other source changes retain their normal restart handling.",
  "transcripts.autoStart[].accountId":
    "Optional provider account or workspace identifier for transcript sources that need account disambiguation. Use the provider's documented account id format.",
  "transcripts.autoStart[].guildId":
    "Optional Discord guild id for Discord voice transcript sources. Configure this with the matching channelId when the provider needs guild-scoped voice channel lookup.",
  "transcripts.autoStart[].channelId":
    "Provider channel id for the live transcript source, such as a Discord voice channel or Slack huddle channel. Verify provider-specific id semantics before enabling auto-start.",
  "transcripts.autoStart[].meetingUrl":
    "Optional meeting URL for providers that join by URL instead of channel id. Use only trusted meeting links because auto-start may join and capture that meeting.",
  hooks:
    "Inbound webhook automation surface for mapping external events into wake or agent actions in OpenClaw. Keep this locked down with explicit token/session/agent controls before exposing it beyond trusted networks.",
  "hooks.enabled":
    "Enables the hooks endpoint and mapping execution pipeline for inbound webhook requests. Keep disabled unless you are actively routing external events into the gateway.",
  "hooks.path":
    "HTTP path used by the hooks endpoint (for example `/hooks`) on the gateway control server. Use a non-guessable path and combine it with token validation for defense in depth.",
  "hooks.token":
    "Shared bearer token checked by hooks ingress for request authentication before mappings run. Treat holders as full-trust callers for the hook ingress surface, not as a separate non-owner role. Use environment substitution and rotate regularly when webhook endpoints are internet-accessible.",
  "hooks.defaultSessionKey":
    "Fallback session key used for hook deliveries when a request does not provide one through allowed channels. Use a stable but scoped key to avoid mixing unrelated automation conversations.",
  "hooks.allowRequestSessionKey":
    "Allows callers to supply a session key in hook requests when true, enabling caller-controlled routing. Keep false unless trusted integrators explicitly need custom session threading.",
  "hooks.allowedSessionKeyPrefixes":
    "Allowlist of accepted session-key prefixes for inbound hook requests when caller-provided keys are enabled. Use narrow prefixes to prevent arbitrary session-key injection.",
  "hooks.allowedAgentIds":
    "Allowlist of effective agent IDs that hook requests and mappings are allowed to target, including default-agent routing when agentId is omitted. Use this to constrain automation events to dedicated service agents and limit the damage if a hook token is exposed.",
  "hooks.presets":
    "Named hook preset bundles applied at load time to seed standard mappings and behavior defaults. Keep preset usage explicit so operators can audit which automations are active.",
  "hooks.transformsDir":
    "Base directory for hook transform modules referenced by mapping transform.module paths. Use a controlled repo directory so dynamic imports remain reviewable and predictable.",
  "hooks.mappings":
    "Ordered mapping rules that match inbound hook requests and choose wake or agent actions with optional delivery routing. Use specific mappings first to avoid broad pattern rules capturing everything.",
  "hooks.mappings[].id":
    "Optional stable identifier for a hook mapping entry used for auditing, troubleshooting, and targeted updates. Use unique IDs so logs and config diffs can reference mappings unambiguously.",
  "hooks.mappings[].match":
    "Grouping object for mapping match predicates such as path and source before action routing is applied. Keep match criteria specific so unrelated webhook traffic does not trigger automations.",
  "hooks.mappings[].match.path":
    "Path match condition for a hook mapping, usually compared against the inbound request path. Use this to split automation behavior by webhook endpoint path families.",
  "hooks.mappings[].match.source":
    "Source match condition for a hook mapping, typically set by trusted upstream metadata or adapter logic. Use stable source identifiers so routing stays the same across retries.",
  "hooks.mappings[].action":
    'Mapping action type: "wake" queues a notice for the owning session, while "agent" starts an independent agent turn. Session notices do not interrupt active work.',
  "hooks.mappings[].wakeMode":
    'Wake scheduling mode: "now" queues a session turn immediately, while "next-heartbeat" assigns the notice to the next eligible scheduled automation for that session. Deferred wakes require an enabled automation that can receive the notice.',
  "hooks.mappings[].name":
    "Human-readable mapping display name used in diagnostics and operator-facing config UIs. Keep names concise and descriptive so routing intent is obvious during incident review.",
  "hooks.mappings[].agentId":
    "Target agent ID for mapping execution when action routing should not use defaults. Use dedicated automation agents to isolate webhook behavior from interactive operator sessions.",
  "hooks.mappings[].sessionKey":
    "Explicit session key override for mapping-delivered messages to control thread continuity. Use stable scoped keys so repeated events correlate without leaking into unrelated conversations.",
  "hooks.mappings[].sessionMode":
    'Controls mapping session continuity: "isolated" starts a fresh run session, while "persistent" reuses the resolved sessionKey. Keep isolated unless the integration intentionally needs durable context.',
  "hooks.mappings[].messageTemplate":
    "Template for synthesizing structured mapping input into the final message content sent to the target action path. Make the same inputs produce the same message so downstream parsing and behavior remain stable.",
  "hooks.mappings[].textTemplate":
    "Text-only fallback template used when rich payload rendering is not desired or not supported. Use this to provide a concise, consistent summary string for chat delivery surfaces.",
  "hooks.mappings[].forEach":
    "Top-level payload array key the mapping fans out over: each element dispatches its own action, and templates or transforms see a payload whose array holds only the current element. The Gmail preset uses forEach: messages so batched pushes dispatch one run per email.",
  "hooks.mappings[].deliver":
    "Controls whether mapping execution results are delivered back to a channel destination versus being processed silently. Disable delivery for background automations that should not post user-facing output.",
  "hooks.mappings[].allowUnsafeExternalContent":
    "When true, mapping content may include less-sanitized external payload data in generated messages. Keep false by default and enable only for trusted sources with reviewed transform logic.",
  "hooks.mappings[].channel":
    'Delivery channel override for mapping outputs (for example "last", "telegram", "discord", "slack", "signal", "imessage", or "msteams"). Keep channel overrides explicit to avoid accidental cross-channel sends.',
  "hooks.mappings[].to":
    "Destination identifier inside the selected channel when mapping replies should route to a fixed target. Verify provider-specific destination formats before enabling production mappings.",
  "hooks.mappings[].model":
    "Optional model override for mapping-triggered runs when automation should use a different model than agent defaults. Use this sparingly so behavior remains predictable across mapping executions.",
  "hooks.mappings[].thinking":
    "Optional thinking-effort override for mapping-triggered runs to tune latency versus reasoning depth. Keep low or minimal for high-volume hooks unless deeper reasoning is clearly required.",
  "hooks.mappings[].timeoutSeconds":
    "Maximum runtime allowed for mapping action execution before timeout handling applies. Use tighter limits for high-volume webhook sources to prevent queue pileups.",
  "hooks.mappings[].transform":
    "Transform configuration block defining module/export preprocessing before mapping action handling. Use transforms only from reviewed code paths and keep behavior repeatable for repeatable automation.",
  "hooks.mappings[].transform.module":
    "Relative transform module path loaded from hooks.transformsDir to rewrite incoming payloads before delivery. Keep modules local, reviewed, and free of path traversal patterns.",
  "hooks.mappings[].transform.export":
    "Named export to invoke from the transform module; defaults to module default export when omitted. Set this when one file hosts multiple transform handlers.",
  "hooks.gmail":
    "Gmail push integration settings used for Pub/Sub notifications and optional local callback serving. Keep this scoped to dedicated Gmail automation accounts where possible.",
  "hooks.gmail.account":
    "Google account identifier used for Gmail watch/subscription operations in this hook integration. Use a dedicated automation mailbox account to isolate operational permissions.",
  "hooks.gmail.label":
    "Optional Gmail label filter limiting which labeled messages trigger hook events. Keep filters narrow to avoid flooding automations with unrelated inbox traffic.",
  "hooks.gmail.topic":
    "Google Pub/Sub topic name used by Gmail watch to publish change notifications for this account. Check that the topic IAM grants Gmail publish access before enabling watches.",
  "hooks.gmail.subscription":
    "Pub/Sub subscription consumed by the gateway to receive Gmail change notifications from the configured topic. Keep subscription ownership clear so multiple consumers do not race unexpectedly.",
  "hooks.gmail.hookUrl":
    "Public callback URL Gmail or intermediaries invoke to deliver notifications into this hook pipeline. Keep this URL protected with token validation and restricted network exposure.",
  "hooks.gmail.includeBody":
    "When true, fetch and include email body content for downstream mapping/agent processing. Keep false unless body text is required, because this increases payload size and sensitivity.",
  "hooks.gmail.allowUnsafeExternalContent":
    "Allows less-sanitized external Gmail content to pass into processing when enabled. Keep disabled for safer defaults, and enable only for trusted mail streams with controlled transforms.",
  "hooks.gmail.serve":
    "Local callback server settings block for directly receiving Gmail notifications without a separate ingress layer. Enable only when this process should terminate webhook traffic itself.",
  "hooks.gmail.pushToken":
    "Shared secret token required on Gmail push hook callbacks before processing notifications. Use env substitution and rotate if callback endpoints are exposed externally.",
  "hooks.gmail.maxBytes":
    "Maximum Gmail payload bytes processed per event when includeBody is enabled. Keep conservative limits to reduce oversized message processing cost and risk.",
  "hooks.gmail.renewEveryMinutes":
    "Renewal cadence in minutes for Gmail watch subscriptions to prevent expiration. Set below provider expiration windows and monitor renew failures in logs.",
  "hooks.gmail.serve.bind":
    "Bind address for the local Gmail callback HTTP server used when serving hooks directly. Keep loopback-only unless external ingress is intentionally required.",
  "hooks.gmail.serve.port":
    "Port for the local Gmail callback HTTP server when serve mode is enabled. Use a dedicated port to avoid collisions with gateway/control interfaces.",
  "hooks.gmail.serve.path":
    "HTTP path on the local Gmail callback server where push notifications are accepted. Keep this consistent with subscription configuration to avoid dropped events.",
  "hooks.gmail.tailscale.mode":
    'Tailscale exposure mode for Gmail callbacks: "off", "serve", or "funnel". Use "serve" for private tailnet delivery and "funnel" only when public internet ingress is required.',
  "hooks.gmail.tailscale":
    "Tailscale exposure configuration block for publishing Gmail callbacks through Serve/Funnel routes. Use private tailnet modes before enabling any public ingress path.",
  "hooks.gmail.tailscale.path":
    "Path published by Tailscale Serve/Funnel for Gmail callback forwarding when enabled. Keep it aligned with Gmail webhook config so requests reach the expected handler.",
  "hooks.gmail.tailscale.target":
    "Local service target forwarded by Tailscale Serve/Funnel (for example http://127.0.0.1:8787). Use explicit loopback targets to avoid ambiguous routing.",
  "hooks.gmail.model":
    "Optional model override for Gmail-triggered runs when mailbox automations should use dedicated model behavior. Keep unset to inherit agent defaults unless mailbox tasks need specialization.",
  "hooks.gmail.thinking":
    'Thinking effort override for Gmail-driven agent runs: "off", "minimal", "low", "medium", or "high". Keep modest defaults for routine inbox automations to control cost and latency.',
  "hooks.internal":
    "Internal hook runtime settings for bundled/custom event handlers loaded from module paths. Use this for trusted in-process automations and keep handler loading tightly scoped.",
  "hooks.internal.enabled":
    "Enables processing for internal hooks and configured entries in the internal hook runtime. Keep disabled unless internal hooks are intentionally configured.",
  "hooks.internal.entries":
    "Configured internal hook entry records used to register concrete runtime handlers and metadata. Keep entries explicit and versioned so production behavior is auditable.",
  "hooks.internal.load":
    "Internal hook loader settings controlling where handler modules are discovered at startup. Use constrained load roots to reduce accidental module conflicts or shadowing.",
  "hooks.internal.load.extraDirs":
    "Additional directories searched for internal hook modules beyond default load paths. Keep this minimal and controlled to reduce accidental module shadowing.",
  messages:
    "Message infrastructure and cross-agent defaults. Root siblings own infrastructure and cross-agent defaults; agents.defaults owns agent-loop behavior; agent entries may override either where supported.",
  "messages.visibleReplies":
    'Controls model-authored source replies across direct, group, and channel conversations. "message_tool" requires message(action=send) for normal assistant output and generic tool media; explicitly host-owned runtime output remains deliverable except for ambient room events. "automatic" posts normal replies as before.',
  "messages.usageTemplate":
    "Custom /usage full footer template, either an inline object or a JSON file path. Invalid or unavailable templates fall back to the built-in usage line.",
  "messages.responseUsage":
    'Default per-reply usage footer mode ("off"|"tokens"|"full") seeded into sessions that have not chosen one via /usage. Also accepts "on" as a legacy alias for "tokens". Accepts a bare mode or a per-channel map with a "default" fallback. Precedence: session value -> channel entry -> default -> off; an explicit /usage choice (including off) is persisted and overrides the default. Use /usage reset (aliases: inherit, clear, default) to clear a session override and re-inherit this configured default.',
  "messages.groupChat":
    "Group-message handling controls including mention triggers and history window sizing. Keep mention patterns narrow so group channels do not trigger on every message.",
  "messages.groupChat.mentionPatterns":
    "Safe case-insensitive regex patterns used to detect explicit mentions/trigger phrases in group chats. Use precise patterns to reduce false positives in high-volume channels; invalid or unsafe nested-repetition patterns are ignored.",
  "messages.groupChat.historyLimit":
    "Maximum number of prior group messages loaded as context per turn for group sessions. Use higher values for richer continuity, lower values for faster and cheaper responses, or 0 to disable group history context. Automatic prompt history is capped at 200 messages. The JSON integer maximum selects the channel default window (50 for shared group history), not an unlimited window.",
  "messages.groupChat.unmentionedInbound":
    'Controls how unmentioned always-on group chatter is submitted. "user_request" treats it as a user request; "room_event" submits it as quiet context where visible output requires the message tool.',
  "messages.groupChat.visibleReplies":
    'Overrides model-authored source replies for group/channel conversations. Defaults to "automatic" when no global visible reply policy is set. "message_tool" requires message(action=send) for normal assistant output and generic tool media; explicitly host-owned runtime output remains deliverable except for ambient room events. "automatic" posts normal replies as before.',
  "messages.modelFallbackNotices":
    'Controls fallback and Ultrafast status notices: "direct" (default) keeps the existing owner-only direct-chat audience, "all" includes groups, channels, and non-owner members, and "off" hides them.',
  "messages.providerErrorDetails":
    "Controls which audiences receive the provider error details line. Credentials and recognizable account identifiers are stripped; free-form provider text may still contain sensitive information.",
  "messages.providerErrorDetails.direct":
    "Show provider error details in direct replies and live Control UI failure notices (default: true).",
  "messages.providerErrorDetails.group":
    "Show a short provider error detail in group and channel replies (default: false). Overrides messages.groupChat.providerErrorDetails when set.",
  "messages.providerErrorDetails.history":
    "Keep provider error details in newly saved failure notices and session snapshots (default: true). Independent of the direct and group settings: true saves details even when live replies hide them, and false saves generic notices without the details line. Existing saved notices are unchanged.",
  "messages.providerErrorDetails.cronWebhooks":
    "Include provider error details in cron completion and failure webhooks (default: true). Does not change local cron run history.",
  "messages.groupChat.providerErrorDetails":
    "Compatibility alias for messages.providerErrorDetails.group. The new setting takes precedence. Default false keeps group and channel failure replies generic; true adds the first sentence of the provider message, up to 200 characters, with credentials and recognizable identifiers stripped.",
  "messages.queue":
    "Queue strategy for inbound messages that arrive while a session run is active. Use this to tune steering, deferred followups, batching, or interruption.",
  "messages.queue.mode":
    'Queue mode for active runs. Use "steer" to inject prompts into the active run, "followup" to run later, "collect" to batch compatible messages later, or "interrupt" to abort the active run before starting the newest prompt.',
  "messages.queue.allowCollaborativeSteering":
    "Allow admitted human input in the same conversation to steer under the active turn's unchanged identity and prepared permissions, even when its author has fewer permissions (default: true). Shared-credential WebUI and channel input can also continue the exact same active session. When false, that exception requires current WebUI admin and channel-owner authority; verified personal continuity also remains available. Otherwise collaborativeSteeringFallback selects a quiet requester-owned queued turn (queue) or strict refusal (reject). Current access, live execution authority, execution-setting checks, queue modes, and cross-session steering authorization still apply.",
  "messages.queue.collaborativeSteeringFallback":
    'What happens when another person cannot steer because collaborative steering is disabled: "queue" (default) runs their input as a separate turn without a status notice; "reject" preserves strict refusal and requires a fresh /followup request. Does not enable collaborative steering or bypass access checks.',
  "messages.queue.byChannel":
    "Per-channel queue mode overrides keyed by channel ID, including plugin channels (for example discord, telegram, x). Use this when one channel's traffic pattern needs different behavior than global defaults.",
  "messages.queue.debounceMsByChannel":
    "Per-channel debounce overrides for queue behavior keyed by channel ID, including plugin channels. Use this to tune burst handling independently for chat surfaces with different pacing.",
  "messages.queue.cap":
    "Maximum number of queued inbound items before drop policy applies. Default is 20.",
  "messages.queue.drop":
    'Drop strategy when queue cap is exceeded. "summarize" moves the oldest entries into one combined turn that keeps every message whole; "old" drops oldest entries; "new" rejects the newest item. Use "summarize" so no message is lost.',
  "messages.inbound":
    "Direct inbound debounce settings used before queue/turn processing starts. Configure this for provider-specific rapid message bursts from the same sender.",
  "messages.inbound.byChannel":
    "Per-channel inbound debounce overrides keyed by provider id in milliseconds. Use this where some providers send message fragments more aggressively than others.",
  tts: "Text-to-speech policy for reading agent replies aloud on supported voice or audio surfaces. Keep disabled unless voice playback is part of your operator/user workflow.",
  "tts.persona":
    "Default TTS persona id. Local TTS persona preferences can override this per host.",
  "tts.personas":
    "Named TTS personas that define stable spoken identity plus provider-specific speech bindings.",
  "tts.personas.*":
    "One TTS persona. Use provider-specific bindings for exact voices/models and prompt templates.",
  "tts.personas.*.providers":
    "Provider-specific TTS persona bindings keyed by speech provider id. These merge over tts.providers for the active persona.",
  "tts.providers":
    "Provider-specific TTS settings keyed by speech provider id. Use this instead of bundled provider-specific top-level keys so speech plugins stay decoupled from core config schema.",
  "tts.providers.*":
    "Provider-specific TTS configuration for one speech provider id. Keep fields scoped to the plugin that owns that provider.",
  "tts.providers.*.apiKey":
    "Provider API key used by that speech provider when its plugin requires authenticated TTS access.", // pragma: allowlist secret
  channels:
    "Channel provider configurations plus shared defaults that control access policies and per-surface behavior. Keep defaults centralized and override per provider only where required.",
  "channels.defaults":
    "Default channel behavior applied across providers when provider-specific settings are not set. Use this to enforce consistent baseline policy before per-provider tuning.",
  "channels.defaults.groupPolicy":
    'Default group policy across channels: "open", "disabled", or "allowlist". Keep "allowlist" for safer production setups unless broad group participation is intentional.',
  "channels.defaults.contextVisibility":
    'Default supplemental context visibility for fetched quote/thread/history content: "all" (keep all context), "allowlist" (only allowlisted senders), or "allowlist_quote" (allowlist + keep explicit quotes).',
  "channels.defaults.implicitMentions":
    "Default policy for whether reply-to-bot, quoted-bot, and bot-participated-thread facts activate supporting message channels without an explicit mention.",
  "channels.defaults.implicitMentions.replyToBot":
    "Treat replies to the bot's own messages as implicit mentions by default. Defaults to true for backward compatibility.",
  "channels.defaults.implicitMentions.quotedBot":
    "Treat quoted bot messages as implicit mentions by default. Defaults to true for backward compatibility.",
  "channels.defaults.implicitMentions.threadParticipation":
    "Treat follow-ups in threads where the bot participated as implicit mentions by default. Defaults to true for backward compatibility.",
  "channels.defaults.botLoopProtection":
    "Default pair loop protection settings for channel providers that support bot-to-bot loop guards. Use provider-specific overrides only when one channel needs a different budget.",
  "channels.defaults.botLoopProtection.enabled":
    "Enables pair loop protection by default for supporting channels when bot-authored messages can reach dispatch. Providers may still disable the guard when bots are ignored.",
  "channels.defaults.botLoopProtection.maxEventsPerWindow":
    "Maximum events a sender/receiver pair may exchange within the configured window before suppression starts. Default for supporting channels is 20.",
  "channels.defaults.botLoopProtection.windowSeconds":
    "Sliding window length in seconds for pair loop budgets. Default for supporting channels is 60.",
  "channels.defaults.botLoopProtection.cooldownSeconds":
    "Cooldown seconds applied to a pair after it exceeds the loop budget. Default for supporting channels is 60.",
  "channels.modelByChannel":
    "Map provider -> channel id / DM peer id -> model override (values are provider/model or aliases).",
  "messages.ackReaction": "Emoji reaction used to acknowledge inbound messages (empty disables).",
  "messages.ackReactionScope":
    'When to send ack reactions ("group-mentions", "group-all", "direct", "all", "off", "none"). "group-mentions" acks group messages that mention the agent, whether or not the group requires mentions; "group-all" acks every group message. "off"/"none" disables ack reactions entirely.',
  "messages.statusReactions":
    "Lifecycle status reactions that update the emoji on the trigger message as the agent progresses (queued → thinking → tool → done/error).",
  "messages.statusReactions.enabled":
    "Enable lifecycle status reactions on supported channels. Discord treats unset as enabled when ack reactions are active; Slack, Signal, Telegram, and WhatsApp require this to be true before lifecycle reactions are used. Slack uses native assistant thread status for progress by default.",
  "messages.inbound.debounceMs":
    "Quiet window (ms) for batching rapid inbound messages from the same sender. Telegram defaults to 300ms when neither a global nor channel override is set; other channels default to 0. Zero disables ordinary burst batching, but Telegram still reassembles near-limit long-message chunks.",
};

export const AGENT_FIELD_HELP: Record<string, string> = {
  ui: "UI presentation settings for accenting and operator display preferences. Use this for readability customization without changing runtime behavior.",
  "ui.seamColor":
    "Primary accent color used by UI surfaces for emphasis, badges, and visual identity cues. Use high-contrast values that remain readable across light/dark themes.",
  "ui.tui": "Terminal UI presentation preferences.",
  "ui.tui.screenReader":
    "Use text labels and a selection-following cursor in the terminal UI. The --screen-reader flag also enables this mode. Default: false.",
  "ui.prefs.accent":
    "Web app accent: #RRGGBB for a custom color, or 'theme' for the selected theme’s palette. Overrides ui.seamColor; clear it to inherit the configured accent color or theme default.",
  "ui.prefs.locale":
    "Language for the web app, as a supported locale id such as en, de, or zh-CN. Leave unset to follow the browser or system language. Set it from Settings → Appearance → Language. It does not set the assistant's timezone (agents.defaults.userTimezone).",
  tui: "Terminal UI display settings. Use this section for terminal-only presentation preferences without changing Gateway or other UI behavior.",
  "tui.footer":
    "Terminal UI footer display settings. Keep optional context compact so session, model, goal, and token information stay readable.",
  plugins:
    "Plugin system controls for enabling extensions, constraining load scope, configuring entries, and tracking installs. Keep plugin policy explicit and least-privilege in production environments.",
  "plugins.enabled":
    "Enable or disable plugin/extension loading globally during startup and config reload (default: true). Keep enabled only when extension capabilities are required by your deployment.",
  "plugins.allow":
    "Optional allowlist of plugin IDs; a non-empty list restricts loading, except for the selected memory plugin (including the default memory-core selection), equal-ID context-engine plugins, and explicitly enabled bundled chat channels. Differently named context-engine owners must be independently enabled or allowlisted and included in any non-empty allowlist. Plugin-owned tools outside the allowlist remain unavailable. Use plugins.deny or plugins.entries.<id>.enabled: false to block a plugin regardless of slot selection.",
  "plugins.deny":
    "Optional denylist of plugin IDs that are blocked even if allowlists or paths include them. Use deny rules for emergency rollback and hard blocks on risky plugins.",
  "plugins.load":
    "Plugin loader configuration group for specifying filesystem paths where plugins are discovered. Keep load paths explicit and reviewed to avoid accidental untrusted extension loading.",
  "plugins.load.paths":
    "Additional plugin files or directories scanned by the loader beyond built-in defaults. Use dedicated extension directories and avoid broad paths with unrelated executable content.",
  "plugins.slots":
    "Selects which plugins own exclusive runtime slots such as memory so only one plugin provides that capability. Use explicit slot ownership to avoid overlapping providers with conflicting behavior.",
  "plugins.slots.memory":
    'Select the active memory plugin by id (default: memory-core), or "none" to disable memory plugins. The selected plugin can load even when plugins.allow omits it; plugins.deny and explicit per-plugin disable still take precedence.',
  "plugins.slots.contextEngine":
    "Selects the registered context engine ID. Plugins with different plugin and engine IDs declare contextEngineIds in their manifest so OpenClaw can load the owner.",
  "plugins.entries":
    "Per-plugin settings keyed by plugin ID including enablement and plugin-specific runtime configuration payloads. Use this for scoped plugin tuning without changing global loader policy.",
  "plugins.entries.*.enabled":
    "Per-plugin enablement override for a specific entry, applied on top of global plugin policy. With the default hybrid reload mode, changes hot-reload the plugin runtime for new agent turns without restarting the Gateway unless the plugin requires a restart for this path. Use this to stage plugin rollout gradually across environments.",
  "plugins.entries.*.allowMetrics":
    "Allow this plugin to publish its own metric families through an enabled diagnostics exporter. Off by default. Does not enable the plugin or the exporter.",
  "plugins.entries.*.memoryBackend":
    'Load this memory plugin as a passive backend that the selected memory slot owner can list and query through its provider runtime. Defaults to the slot owner manifest: true when the owner declares memoryBackends, otherwise false. Set false to keep this plugin out of an owner that requests backends. The backend registers only its memory provider runtime: no tools, hooks, services, prompt or recall contributions. Has no effect on the slot owner, when plugins.slots.memory is "none", or on plugins that are not memory plugins. Does not enable the plugin.',
  "plugins.entries.*.hooks":
    "Per-plugin typed hook policy controls for core-enforced safety gates. Use this to constrain high-impact hook categories without disabling the entire plugin.",
  "plugins.entries.*.hooks.allowPromptModification":
    "Allows this plugin to add or change the context and instructions sent to the model, which can influence its responses. Only allow this for plugins you trust. Allowed by default. Set false to block prompt-modifying hooks, tool prompt guidance, next-turn prompt contributions, and active-run steering.",
  "plugins.entries.*.hooks.allowConversationAccess":
    "Controls whether this plugin may read raw conversation content from typed hooks such as `before_agent_run`, `before_model_resolve`, `before_agent_reply`, `llm_input`, `llm_output`, `before_agent_finalize`, and `agent_end`. Non-bundled plugins must opt in explicitly.",
  "plugins.entries.*.hooks.allowModelRequest":
    "Allows this plugin's `before_model_request` hook to rewrite or withhold the final provider request body of embedded model calls and the prompt text handed to CLI-backed runtimes. Off by default for every plugin, bundled ones included; when off, the hook registration is ignored with a plugin warning. The hook also needs conversation access and prompt modification. Only enable it for plugins you trust.",
  "plugins.entries.*.hooks.timeoutMs":
    "Default timeout in milliseconds for this plugin's typed hooks, capped at 600000. When unset, each hook uses the plugin's declared timeout or the Gateway's per-hook policy; there is no single fixed default. Per-hook values in hooks.timeouts take precedence.",
  "plugins.entries.*.hooks.timeouts":
    "Per-hook timeout overrides in milliseconds keyed by typed hook name, capped at 600000. Use narrow overrides for known slow hooks such as before_prompt_build or agent_end instead of raising every hook timeout.",
  "plugins.entries.*.subagent":
    "Per-plugin subagent runtime controls for model override trust and allowlists. Keep this unset unless a plugin must explicitly steer subagent model selection.",
  "plugins.entries.*.subagent.allowModelOverride":
    "Explicitly allows this plugin to request provider/model overrides in background subagent runs. Keep false unless the plugin is trusted to steer model selection.",
  "plugins.entries.*.subagent.allowedModels":
    'Allowed override targets for trusted plugin subagent runs as full "provider/model" references. Use "*" only when you intentionally allow any model.',
  "plugins.entries.*.llm":
    "Per-plugin api.runtime.llm.complete controls for model and agent override trust. Keep this unset unless a plugin must explicitly steer host-owned completion calls.",
  "plugins.entries.*.llm.allowModelOverride":
    "Explicitly allows this plugin to request model overrides in api.runtime.llm.complete. Keep false unless the plugin is trusted to steer model selection.",
  "plugins.entries.*.llm.allowedModels":
    'Allowed override targets for trusted plugin LLM calls as full "provider/model" references. Use "*" only when you intentionally allow any model override.',
  "plugins.entries.*.llm.allowedCompletionModels":
    'Allowed targets for every plugin LLM completion as full "provider/model" references, including host-resolved defaults and overrides. Use "*" only when you intentionally allow any model.',
  "plugins.entries.*.llm.allowAuthProfileOverride":
    "Allows this plugin to select a non-default auth profile for isolated agent-runtime completions. Keep false unless the plugin is trusted for explicit isolated credential routing.",
  "plugins.entries.*.llm.allowAgentIdOverride":
    "Explicitly allows this plugin to request api.runtime.llm.complete against a non-default agent id. Keep false unless the plugin is trusted for cross-agent model access.",
  "plugins.entries.*.apiKey":
    "Optional API key field consumed by plugins that accept direct key configuration in entry settings. Use secret/env substitution and avoid committing real credentials into config files.",
  "plugins.entries.*.env":
    "Per-plugin environment variable map injected for that plugin runtime context only. Use this to scope provider credentials to one plugin instead of sharing global process environment.",
  "plugins.entries.*.config":
    "Plugin-defined configuration payload interpreted by that plugin's own schema and validation rules. Use only documented fields from the plugin to prevent ignored or invalid settings.",
  "agents.entries.*.description":
    "Optional agent purpose shown on the Control UI chat welcome screen.",
  "agents.entries.*.recommendedPrompts":
    "Optional plain-text prompts on the agent chat welcome when no recent chats are available. Up to three entries, each at most 128 Unicode code points after whitespace normalization. Clicking a prompt submits it; omitted or empty uses defaults.",
  "agents.entries.*.publicCard":
    "Set an optional background color or public illustration for this agent’s session previews. This does not publish a session.",
  "agents.entries.*.publicCard.backgroundColor":
    "Optional solid background in #RRGGBB format instead of the default dark gradient. Text switches between light and dark for contrast.",
  "agents.entries.*.publicCard.artwork":
    "Public artwork for the right side of the card. Use a base64 PNG data URI up to 256 KiB and 2048 pixels per side, not a path or URL.",
  "agents.entries.*.identity.avatar":
    "Agent avatar (workspace-relative path, http(s) URL, or data URI).",
  "agents.entries.*.nativeRuntimeConsent":
    "Harness IDs allowed to use their native permissions for this agent. New chats use Full access with sandbox off. Remove an ID to revoke remembered consent immediately; explicit per-chat consent is unchanged. Required sandbox and workspace boundaries still apply.",
  "agents.defaults.cliLiveSessionMinFreeMiB":
    "Minimum available host memory in MiB before starting a new CLI live session (default: 1024). Set to 0 to disable the memory check. Lower values increase the risk of running out of memory.",
  "agents.defaults.model.primary": "Primary model (provider/model).",
  "agents.defaults.model.fallbacks":
    "Ordered fallback models (provider/model). Used when the primary model fails.",
  "agents.defaults.embeddedAgent.cyberFailover":
    "Automatic recovery from replay-safe provider safety refusals in the embedded runtime: the next configured fallback model for safety-classifier refusals (bio and cyber included), then same-model Daybreak escalation for an OpenAI cyber-policy refusal no fallback answered.",
  "agents.defaults.embeddedAgent.cyberFailover.mode":
    'Enable automatic refusal recovery ("auto", default) or keep provider refusals terminal ("off").',
  "agents.defaults.embeddedAgent.cyberFailover.cooloffMs":
    "How long unavailable Daybreak access for the active model is skipped for the current session.",
  "agents.defaults.utilityModel":
    "Optional lower-cost model (provider/model, alias, or { primary, fallbacks }) for short internal tasks such as generated titles and progress narration. Utility fallbacks use the same retry, alias resolution, and model-selection policy as configured model fallbacks, independently of model.fallbacks. Unset derives the primary provider's declared small model when available (otherwise the primary model); set to an empty string to disable utility routing.",
  "agents.defaults.utilityModel.primary": "Primary utility model (provider/model or alias).",
  "agents.defaults.utilityModel.fallbacks":
    "Ordered utility fallback models (provider/model or alias), independent of the main model fallback list.",
  "agents.entries.*.utilityModel":
    "Per-agent utility model string or { primary, fallbacks }. Unset inherits agents.defaults.utilityModel. An explicit primary without fallbacks clears inherited fallbacks; an empty string disables utility routing.",
  "agents.entries.*.utilityModel.primary":
    "Per-agent utility primary. Omit to inherit the default utility primary.",
  "agents.entries.*.utilityModel.fallbacks":
    "Ordered per-agent utility fallback models. An empty list clears inherited utility fallbacks.",
  "agents.defaults.voice":
    "Voice pass: a second model rewrites the finished answer in this agent's own wording while the primary model keeps doing the work. Fail-open: an error, timeout or unusable reply leaves the original answer untouched. Unset keeps it off.",
  "agents.defaults.voice.mode":
    'Set to "voice" to rewrite the final answer through voice.model before it is delivered, or "off" (default) to disable the pass.',
  "agents.defaults.voice.model":
    "Voice model as provider/model, for example ollama/clowy-lora:latest. Unset or empty disables the pass even when mode is set.",
  "agents.defaults.voice.budgetMs":
    "Time budget for one voice pass in milliseconds (default: 6000). When it elapses, the original answer is delivered unchanged.",
  "agents.defaults.voice.maxRewriteChars":
    "Longest answer that may be rewritten (default: 1500). Longer answers, code blocks, tables and link lists are delivered verbatim.",
  "agents.entries.*.voice":
    "Per-agent voice settings. Unset inherits agents.defaults.voice; an explicit mode of off disables the pass for this agent.",
  "agents.entries.*.voice.mode": "Per-agent voice mode; unset inherits the default mode.",
  "agents.entries.*.voice.model": "Per-agent voice model; unset inherits the default voice model.",
  "agents.entries.*.voice.budgetMs": "Per-agent time budget for one voice pass in milliseconds.",
  "agents.entries.*.voice.maxRewriteChars": "Per-agent limit for answers that may be rewritten.",
  "agents.defaults.activityRecapTimeoutSeconds":
    "Seconds allowed for each Activity recap attempt, including model preparation (default: 20). Longer limits can delay queued recaps.",
  "agents.entries.*.activityRecapTimeoutSeconds":
    "Seconds allowed for this agent's Activity recap attempts. Unset inherits agents.defaults.activityRecapTimeoutSeconds.",
  "agents.defaults.decisionModel":
    "Optional provider/model for typed choices, scores, and boolean probabilities. Unset or empty disables decision calls. Supporting plugins send bounded task evidence to this provider; chat and utility models are unchanged.",
  "agents.entries.*.decisionModel":
    "Per-agent decision model. Unset inherits agents.defaults.decisionModel; an empty string disables decision calls for this agent.",
  "agents.entries.*.models": "Per-agent model catalog overrides keyed by full provider/model IDs.",
  "agents.entries.*.modelProfile":
    'Per-agent model behavior profile. Omit to inherit agents.defaults.modelProfile; "auto" selects automatically even when the default names a profile. Missing or incompatible profiles fail selection.',
  "agents.entries.*.modelPolicy":
    "Per-agent model override policy. An explicit allow list replaces the default policy for this agent.",
  "agents.entries.*.modelPolicy.allow":
    'Allowed model override refs for this agent. Accepts aliases, full "provider/model" refs, and trailing prefix wildcards such as "provider/*", "provider/namespace/*" or "provider/family-*"; empty permits any model.',
  "agents.entries.*.models.*.agentRuntime":
    "Optional per-model runtime policy for this agent. Use this for agent-specific model exceptions instead of setting a whole-agent runtime.",
  "agents.entries.*.models.*.agentRuntime.id":
    'Per-agent model runtime id: "openclaw", "auto", a registered plugin harness id such as "codex", or a supported CLI backend alias such as "claude-cli".',
  "agents.entries.*.models.*.codeMode":
    "OpenClaw Code Mode for this agent and exact provider/model: On forces it on, Off disables it, and Default inherits the agent activation setting, then the shared model override, then tools.codeMode.enabled. This does not change the selected runtime or Codex native Code Mode.",
  "agents.defaults.imageModel.primary":
    "Optional image model (provider/model) used when the primary model lacks image input.",
  "agents.defaults.imageModel.fallbacks": "Ordered fallback image models (provider/model).",
  "agents.defaults.mediaModels.image.primary":
    "Optional image-generation model (provider/model) used by the shared image generation capability.",
  "agents.defaults.mediaModels.image.fallbacks":
    "Ordered fallback image-generation models (provider/model).",
  "agents.defaults.mediaModels.image.timeoutMs":
    "Default provider request timeout in milliseconds for image_generate calls. Per-call timeoutMs overrides this.",
  "agents.defaults.mediaModels.video.primary":
    "Optional video-generation model (provider/model) used by the shared video generation capability.",
  "agents.defaults.mediaModels.video.timeoutMs":
    "Default provider request timeout in milliseconds for video_generate calls. Per-call timeoutMs overrides this, and this value overrides provider-authored defaults.",
  "agents.defaults.mediaModels.video.fallbacks":
    "Ordered fallback video-generation models (provider/model).",
  "agents.defaults.mediaModels.music.primary":
    "Optional music-generation model (provider/model) used by the shared music generation capability.",
  "agents.defaults.mediaModels.music.fallbacks":
    "Ordered fallback music-generation models (provider/model).",
  "agents.defaults.voiceModel.primary":
    "Optional voice model (provider/model) used by speech, transcription, and realtime voice capabilities.",
  "agents.defaults.voiceModel.fallbacks": "Ordered fallback voice models (provider/model).",
  "agents.defaults.voiceModel.timeoutMs":
    "Default provider request timeout in milliseconds for voice model operations when the caller supports timeouts.",
  "agents.defaults.pdfModel.primary":
    "Optional PDF model (provider/model) for the PDF analysis tool. Defaults to imageModel, then session model.",
  "agents.defaults.pdfModel.fallbacks": "Ordered fallback PDF models (provider/model).",
  "agents.defaults.pdfMaxMb": "Maximum PDF file size in megabytes for the PDF tool (default: 10).",
  "agents.defaults.pdfMaxPages":
    "Maximum number of PDF pages to process for the PDF tool (default: 20).",
  "agents.defaults.imageMaxDimensionPx":
    "Max image side length in pixels when sanitizing chat and tool-result image payloads (default: 1200).",
  "agents.defaults.imageQuality":
    'Image-tool media compression preference: "auto" adapts to provider/model limits and image count, "efficient" saves tokens and bytes, "balanced" keeps the current middle ground, and "high" preserves more detail for screenshots and document images.',
  "agents.defaults.contextHandoff":
    "Controls the bounded history cap sent when switching models, falling back, or resuming a large session after prompt cache expiry.",
  "agents.defaults.contextHandoff.maxBytes":
    'Fixed context handoff limit in bytes or a size string such as "256kb" or "1mb". By default, windowShare limits history to 8% of the target context window. Set to 0 with windowShare unset to keep full history, subject to compaction.maxActiveTranscriptBytes.',
  "agents.defaults.contextHandoff.windowShare":
    "Maximum share of the target model context window (0 < share <= 1, at 4 bytes per token) that a context handoff view may use (default: 0.08 when maxBytes is unset). When set without maxBytes, only this share and compaction.maxActiveTranscriptBytes bound the handoff.",
  "agents.defaults.compaction":
    "Compaction behavior for when context nears token limits, including the pre-compaction memory flush. Compaction replaces older history with one checkpoint that has fixed sections, a stated size budget, and the user's own messages quoted verbatim.",
  "agents.defaults.compaction.enabled":
    "Enable automatic compaction before a request that would not fit (default: true). Set false to stop threshold-driven compaction while keeping overflow recovery and manual /compact.",
  "agents.defaults.compaction.idle":
    "On by default: writes compaction summaries in the background, so you do not wait for them. A session within 60,000 tokens of its compaction limit (15% of the window if that is smaller) gets one after a reply and uses it at the limit. An idle session of at least 150,000 prompt tokens gets one after two keep-warm prewarms and uses it if it returns after its prompt cache expired. The pre-compaction memory flush runs once the summary is ready. Each summary is an extra model request. Needs prompt cache keep-warm (promptCacheKeepWarm) and compaction.enabled. Set false to turn it off.",
  "agents.defaults.compaction.keepRecentTokens":
    "Minimum token budget preserved from the most recent conversation window during compaction. Use higher values to protect immediate context continuity and lower values to keep more long-tail history.",
  "agents.defaults.compaction.postIndexSync":
    'Controls post-compaction session memory reindex mode: "off", "async", or "await" (default: "async"). Use "await" for strongest freshness, "async" for lower compaction latency, and "off" only when session-memory sync is handled elsewhere.',
  "agents.defaults.compaction.timeoutSeconds":
    "Seconds a built-in compaction model request may go without progress (default: 180). Each request start and each streamed output token refreshes the window, so a slow request that keeps streaming is not cut off; the complete compaction stops after 10 windows. Plugin-owned compaction receives one window unless the engine explicitly declares onProgress in info.acceptedHostParams and reports progress; the same 10-window ceiling applies.",
  "agents.defaults.compaction.maxActiveTranscriptBytes":
    'History seed bound for runtimes that start a fresh thread from OpenClaw history, such as Codex app-server, and for the history a direct API model receives after a model switch or fallback (bytes or strings like "20mb"). The host summarizes once only when unsummarized history would otherwise be omitted, never on ordinary turns or after native /compact. Set to 0 or leave unset to disable.',
  "agents.defaults.compaction.notifyUser":
    "When enabled, sends brief context-maintenance notices to the user: when compaction starts and completes (for example, '🧹 Compacting context...' and '🧹 Compaction complete'), and when a pre-compaction memory flush is exhausted so the reply continues in a degraded state (for example, '⚠️ Memory maintenance temporarily failed; continuing your reply.'). Disabled by default to keep context maintenance silent and non-intrusive.",
  "agents.defaults.compaction.memoryFlush":
    "Pre-compaction memory flush settings that run an agentic memory write with the active session model and its normal fallback chain before heavy compaction. Keep enabled for long sessions so salient context is persisted before aggressive trimming.",
  "agents.defaults.compaction.memoryFlush.enabled":
    "Enables pre-compaction memory flush before the runtime performs stronger history reduction near token limits. Keep enabled unless you intentionally disable memory side effects in constrained environments.",
  "agents.defaults.compaction.memoryFlush.softThresholdTokens":
    "Threshold distance to compaction (in tokens) that triggers pre-compaction memory flush execution. Use earlier thresholds for safer persistence, or tighter thresholds for lower flush frequency.",
  "agents.defaults.compaction.memoryFlush.forceFlushTranscriptBytes":
    'Forces pre-compaction memory flush when the model-visible chat history reaches this threshold (bytes or strings like "2mb"). After compaction, this includes the retained tail and subsequent turns rather than discarded history. Use this to prevent long-session hangs even when token counters are stale; set to 0 to disable.',
  "agents.defaults.embeddedAgent":
    "Embedded OpenClaw runner hardening controls for how workspace-local agent settings are trusted and applied in OpenClaw sessions.",
  "agents.defaults.embeddedAgent.projectSettingsPolicy":
    'How embedded OpenClaw handles workspace-local `.openclaw/settings.json`: "sanitize" (default) strips shellPath/shellCommandPrefix, "ignore" disables project settings entirely, and "trusted" applies project settings as-is.',
  "agents.defaults.embeddedAgent.executionContract":
    'Embedded OpenClaw execution contract: "default" keeps the standard runner behavior, while "strict-agentic" enables structured plan tracking and non-visible turn recovery for supported OpenAI/OpenAI Codex GPT-5-family runs.',
  "agents.entries.*.embeddedAgent":
    "Optional per-agent embedded OpenClaw overrides. Use this to opt specific agents into stricter GPT-5 execution behavior without changing the global default.",
  "agents.entries.*.embeddedAgent.executionContract":
    'Optional per-agent embedded OpenClaw execution contract override. Set "strict-agentic" to enable structured plan tracking and non-visible turn recovery for that agent on supported OpenAI/OpenAI Codex GPT-5-family runs, or "default" to inherit the standard runner behavior.',
  "agents.defaults.humanDelay.mode": 'Delay style for block replies ("off", "natural", "custom").',
  "agents.defaults.humanDelay.minMs": "Minimum delay in ms for custom humanDelay (default: 800).",
  "agents.defaults.humanDelay.maxMs": "Maximum delay in ms for custom humanDelay (default: 2500).",
  "agents.defaults.typingMode":
    'Controls when typing starts for agents: "never", "instant", "thinking", or "message". Per-agent typingMode overrides this default.',
  "agents.defaults.typingIntervalSeconds":
    "Controls typing-indicator keepalive cadence in seconds for every agent. Increase it to reduce update frequency across all typing-capable channels.",
  "agents.entries.*.typingMode":
    "Overrides the default typing start policy for one agent without changing other agents.",
  commands:
    "Controls chat command surfaces, owner gating, and elevated command access behavior across providers. Keep defaults unless you need stricter operator controls or broader command availability.",
  "commands.native":
    "Registers native slash/menu commands with channels that support command registration (Discord, Slack, Telegram). Keep enabled for discoverability unless you intentionally run text-only command workflows.",
  "commands.nativeSkills":
    "Registers native skill commands so users can invoke skills directly from provider command menus where supported. Keep aligned with your skill policy so exposed commands match what operators expect.",
  "commands.text":
    "Enables text-command parsing in chat input in addition to native command surfaces where available. Keep this enabled for compatibility across channels that do not support native command registration.",
  "commands.bash":
    "Allow bash chat command (`!`; `/bash` alias) to run host shell commands (default: false; requires tools.elevated).",
  "commands.bashForegroundMs":
    "How long bash waits before backgrounding (default: 2000; 0 backgrounds immediately).",
  "commands.config": "Allow /config chat command to read/write config on disk (default: false).",
  "commands.mcp":
    "Allow /mcp chat command to manage OpenClaw MCP server config under mcp.servers (default: false).",
  "commands.plugins":
    "Allow /plugins chat command to list discovered plugins and toggle plugin enablement in config (default: false).",
  "commands.debug": "Allow /debug chat command for runtime-only overrides (default: false).",
  "commands.restart":
    "Allow /restart, /update, and external SIGUSR2 restart requests (default: true).",
  "commands.ownerAllowFrom":
    "Explicit owner allowlist for owner-scoped commands. Use account:<channelId>:<accountId>:<senderId> to scope an owner to one configured account. Bare and channel-prefixed IDs (like \"whatsapp:+15551234567\") grant ownership across accounts. '*' is ignored.",
  "commands.allowFrom":
    "Defines elevated command allow rules by channel and sender for owner-level command surfaces. Use narrow provider-specific identities so privileged commands are not exposed to broad chat audiences.",
  mcp: "Global MCP server definitions managed by OpenClaw. Embedded OpenClaw and other runtime adapters can consume these servers without storing them inside runtime-owned project settings.",
  "mcp.sessionIdleTtlMs":
    "Optional idle eviction for OpenClaw session MCP runtimes in milliseconds. Unset or 0 keeps runtimes alive until session cleanup or Gateway shutdown. Positive values round down; active leases and pending acquisitions prevent eviction. Run-owned runtimes still retire when their one-shot run ends.",
  "mcp.servers":
    "Named MCP server definitions. OpenClaw stores them in its own config and runtime adapters decide which transports are supported at execution time.",
  "mcp.traceContextTargets":
    "Map each trusted Gateway MCP server name to its HTTP(S) origin or the launch fingerprint from mcp show --trace-target to share sampled trace IDs and vendor trace state. Overrides traceparentOrigins for that server. Off by default.",
  "mcp.traceparentOrigins":
    "Map each trusted Gateway MCP server name to the HTTP(S) origin allowed to receive sampled trace and span IDs on resource POSTs. No servers are opted in by default.",
  "mcp.servers.*.codex":
    "OpenClaw projection metadata for Codex app-server threads only. It does not affect ACP sessions or generic Codex harness config. Omit this block to keep the server available to every Codex app-server agent with Codex's default MCP approval behavior.",
  "mcp.servers.*.toolFilter":
    "Per-server MCP tool selection. Use include to expose only selected MCP tool names, or exclude to hide selected MCP tool names. Entries accept exact names and simple '*' globs.",
  "mcp.servers.*.toolFilter.include":
    "Exact MCP tool names or simple '*' globs to expose from this server. When omitted, all server tools remain eligible unless excluded.",
  "mcp.servers.*.toolFilter.exclude":
    "Exact MCP tool names or simple '*' globs to hide from this server.",
  "mcp.servers.*.oauth.identity":
    'OAuth credential ownership for this server. Omit this field or use "shared" for operator-managed credentials; use "per-requester" to let each authenticated sender connect their own account.',
  "mcp.servers.*.oauth.authProfileId":
    "Refresh-capable auth profile id used to inject the current bearer token into this remote MCP server. When set, OpenClaw resolves and refreshes the profile at runtime and does not project refresh material downstream.",
  "mcp.servers.*.codex.agents":
    "Optional non-empty OpenClaw agent ids that should receive this MCP server in Codex app-server thread config. Lists with no valid agent IDs grant no access; when omitted, the server is projected for all Codex app-server agents.",
  "mcp.servers.*.codex.defaultToolsApprovalMode":
    'Optional Codex MCP tool approval mode for this server: "auto", "prompt", or "approve". Use only for MCP servers you intentionally trust.',
  "mcp.servers.*.codex.default_tools_approval_mode":
    "Codex-native spelling for the same per-server MCP tool approval mode. Prefer defaultToolsApprovalMode in OpenClaw config.",
};

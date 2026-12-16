import { META_FIELD_HELP } from "./schema.meta.js";
import { describeTalkSilenceTimeoutDefaults } from "./talk-defaults.js";
import { CLOUD_WORKER_FIELD_HELP } from "./zod-schema.cloud-workers.js";
import { DATABASE_FIELD_HELP } from "./zod-schema.database.js";
import { DESKTOP_FIELD_HELP } from "./zod-schema.desktop.js";
import { STORAGE_FIELD_HELP } from "./zod-schema.storage.js";
import { TELEMETRY_FIELD_HELP } from "./zod-schema.telemetry.js";

export const CORE_FIELD_HELP: Record<string, string> = {
  repositoryBranchPrefix:
    "Prefix for new remote repository session branches. Defaults to openclaw; branches use <prefix>/<workspace GUID>. Existing branches are unchanged.",
  worktreeRoot:
    "Global directory for new managed worktrees. Use an absolute path or ~ for your home directory; defaults to <state-dir>/worktrees. Existing worktrees keep their recorded paths when this changes.",
  worktreeAcceleration:
    "Use filesystem acceleration for new managed worktrees when supported (default: true). Set false to use normal Git checkout and file copying. Applies only to new worktrees.",
  worktreeMaxCount:
    "Maximum live managed worktrees across all agents and repositories (default: 4096). Evicts merged or squashed branches first, then oldest idle worktrees, including unsaved data. Live runs are protected; raise this value if they occupy the cap. Disk-space admission still applies.",
  ...META_FIELD_HELP,
  env: "Environment import and override settings used to supply runtime variables to the gateway process. Use this section to control shell-env loading and explicit variable injection behavior.",
  "env.shellEnv":
    "Shell environment import controls for loading variables from your login shell during startup. Keep this enabled when you depend on profile-defined secrets or PATH customizations.",
  "env.shellEnv.enabled":
    "Enables loading environment variables from the user shell profile during startup initialization. Keep enabled for developer machines, or disable in locked-down service environments with explicit env management.",
  "env.shellEnv.timeoutMs":
    "Maximum time in milliseconds allowed for shell environment resolution before fallback behavior applies. Use tighter timeouts for faster startup, or increase when shell initialization is heavy.",
  "env.vars":
    "Explicit key/value environment variable overrides merged into runtime process environment for OpenClaw. Use this for predictable environment configuration instead of relying only on shell profile side effects.",
  secrets:
    "Secret reference providers, shared-store behavior, and optional subprocess egress protection.",
  "secrets.egressProxy":
    "Gateway-owned loopback proxy that replaces shared-store secret sentinels only at outbound request time. Restart the Gateway after changing this startup-scoped section.",
  "secrets.egressProxy.enabled":
    "Enables secret egress substitution for Gateway-hosted agent subprocesses. Default: false.",
  "secrets.egressProxy.allowedHosts":
    "Opt-in traffic allowlist for requests and CONNECT tunnels. When present, destinations must appear in this list, a per-secret host binding, or bypassHosts. An empty list permits only bound or bypassed hosts. Restart the Gateway after changing it.",
  "secrets.egressProxy.bypassHosts":
    "Exact hostnames that use authenticated blind CONNECT tunnels for certificate-pinned clients. Sentinels remain ciphertext and will fail vendor authentication instead of exposing plaintext.",
  "security.audit.suppressions":
    "Accepted security audit findings to omit from the active summary and findings list. Matching findings remain available under suppressedFindings in JSON output.",
  "security.installPolicy.enabled":
    "Enable a trusted local policy command for skill and plugin installs and updates. When enabled without a configured command, supported install targets are blocked.",
  "security.installPolicy.targets":
    'Apply the install policy to "skill", "plugin", or both. Omit this list to cover every supported target.',
  "security.installPolicy.exec":
    'Trusted local command that returns an "allow", "warn", or "block" install decision. Set an absolute executable path; OpenClaw runs it without a shell.',
  wizard:
    "User-owned setup preferences. Machine-owned wizard history and acknowledgement state live in the shared state database.",
  "wizard.accessMode":
    'Discovery consent for guided setup: "full" scans silently while "guarded" asks before inspecting local applications.',
  "wizard.appRecommendations":
    "Controls whether guided setup may use installed-application labels to recommend relevant plugins and skills.",
  "wizard.lastRunAt": "Timestamp of the last successfully committed wizard run.",
  "wizard.lastRunVersion": "OpenClaw version used by the last wizard run.",
  "wizard.lastRunCommit": "Source commit used by the last development wizard run.",
  "wizard.lastRunCommand": "Command that invoked the last wizard run.",
  "wizard.lastRunMode": 'Whether the last wizard run targeted "local" or "remote" setup.',
  "wizard.securityAcknowledgedAt":
    "Timestamp of the setup security acknowledgement, committed with the target config.",
  "logging.audit":
    "Bounded metadata-only audit history for operator review. Run and tool records are enabled by default; message lifecycle metadata is a separate privacy-sensitive opt-in. The background writer is best-effort rather than a lossless compliance archive.",
  "logging.audit.enabled":
    "Records new run, tool, and enabled message audit events. Default: true. Changes apply immediately; accepted writes finish and retained rows remain queryable until they expire.",
  "logging.audit.executionIdentity":
    "Retains bounded execution-identity attribution for exact-run inspection. Default: false. Requires logging.audit.enabled and applies to newly admitted runs; existing contexts remain unchanged.",
  "logging.audit.messages":
    'Controls content-free message lifecycle records: "off" (default), "direct" for known direct conversations only, or "all" for direct, group, channel, and unknown conversation kinds. Requires logging.audit.enabled. Changes apply to subsequent lifecycle events.',
  diagnostics:
    "Diagnostics controls for targeted tracing, telemetry export, and cache inspection during debugging. Keep baseline diagnostics minimal in production and enable deeper signals only when investigating issues.",
  "diagnostics.otel":
    "OpenTelemetry export settings for traces, metrics, and logs emitted by gateway components. Use this when integrating with centralized observability backends and distributed tracing pipelines.",
  "diagnostics.cacheTrace":
    "Cache-trace logging settings for observing cache decisions and payload context in embedded runs. Enable this temporarily for debugging and disable afterward to reduce sensitive log footprint.",
  logging:
    "Logging behavior controls for severity, output destinations, formatting, and sensitive-data redaction. Keep levels and redaction strict enough for production while preserving useful diagnostics.",
  "logging.level":
    'Primary log level threshold for runtime logger output: "silent", "fatal", "error", "warn", "info", "debug", or "trace". Keep "info" or "warn" for production, and use debug/trace only during investigation.',
  "logging.file":
    "Optional file path for persisted log output in addition to or instead of console logging. Use a managed writable path and align retention/rotation with your operational policy.",
  "logging.consoleLevel":
    'Console-specific log threshold: "silent", "fatal", "error", "warn", "info", "debug", or "trace" for terminal output control. Use this to keep local console quieter while retaining richer file logging if needed.',
  "logging.consoleStyle":
    'Console output format style: "pretty" or "json". Use json for machine parsing pipelines and pretty for human-first terminal workflows.',
  "logging.redactPatterns":
    "Custom regex strings replace the default string list for logs and diagnostics. Built-in form-body, structured-auth, and AWS bare-key protections always apply. Tool arguments, results, and chat history are not redacted. Use this to mask deployment-specific tokens and identifiers in diagnostic output.",
  update:
    "Update-channel and startup-check behavior for keeping OpenClaw runtime versions current. Use conservative channels in production and more experimental channels only in controlled environments.",
  "update.channel":
    'Update channel for git + npm installs ("stable", "extended-stable", "beta", or "dev"). Extended-stable is package-only: installation is foreground-only, with optional read-only startup hints.',
  "update.checkOnStart":
    "Checks for updates when the Gateway starts, including read-only extended-stable hints (default: true). Set false to disable automatic Gateway and headless-node update checks, applies, and anonymous update pings.",
  "update.auto.enabled":
    "Enable background auto-update for stable and beta package installs; extended-stable never auto-applies (default: false).",
  "update.auto.schedule":
    "Optional cron expression for Gateway automatic-update campaign starts, in the Gateway host timezone. Omit for the existing hourly cadence. Rollout delays and idle countdowns still apply; missed windows are skipped.",
  telemetry:
    "Explicit consent for anonymous feature statistics attached to the daily update check. Feature statistics are disabled by default and never include messages, credentials, or identifiers.",
  ...TELEMETRY_FIELD_HELP,
  cloudWorkers:
    "Opt-in cloud worker profiles for disposable remote environments. When this section is omitted or has no profiles, cloud worker creation remains unavailable and existing gateway/node status behavior is unchanged.",
  ...CLOUD_WORKER_FIELD_HELP,
  ...DATABASE_FIELD_HELP,
  ...STORAGE_FIELD_HELP,
  ...DESKTOP_FIELD_HELP,
  gateway:
    "Gateway runtime surface for bind mode, auth, web app, remote transport, and operational safety controls. Keep conservative defaults unless you intentionally expose the gateway beyond trusted local interfaces.",
  "gateway.resources": "Gateway resource profile selection. Changes require a Gateway restart.",
  "gateway.resources.memoryBudgetMiB":
    "Lean only: worker memory budget in MiB. Extra workers beyond each pool's minimum start only while measured memory stays under it. Overrides the default of 85% of a cgroup-v2 memory.max, or 40% of host RAM without a container limit. Changes require a Gateway restart.",
  "gateway.resources.profile":
    "Resource profile: auto (default), standard, or lean. Auto selects lean below 8 GiB effective memory (the minimum of host RAM and visible cgroup-v2 memory.max limits); exactly 8 GiB selects standard. CPU count does not affect selection. Cgroup v1 limits are not detected; host RAM is used. Explicit profiles override detection. Lean starts extra workers only within a memory budget (gateway.resources.memoryBudgetMiB).",
  "gateway.port":
    "TCP port used by the gateway listener for API, web app, and channel-facing ingress paths. Use a dedicated port and avoid collisions with reverse proxies or local developer services.",
  "gateway.mode":
    'Gateway operation mode: "local" runs channels and agent runtime on this host, while "remote" connects through remote transport. Keep "local" unless you intentionally run a split remote gateway topology.',
  "gateway.bind":
    'Network bind profile: "auto", "lan", "loopback", "custom", or "tailnet" to control interface exposure. Keep "loopback" for local-only operation; "auto" can expose all interfaces.',
  "gateway.customBindHost":
    "IPv4 address used for a custom bind. Specific IPv4s also require the same Gateway port on 127.0.0.1; avoid 0.0.0.0 unless all-interface exposure is required.",
  "gateway.controlUi":
    "Web app hosting settings including enablement, pathing, and browser-origin/auth hardening behavior. Keep UI exposure minimal and pair with strong auth controls before internet-facing deployments.",
  "gateway.controlUi.enabled":
    "Enables serving the web app from the gateway HTTP process when true. Keep enabled for local administration, and disable when an external control surface replaces it.",
  "gateway.uploads":
    "Client file and image upload policy for the Gateway and web app. Downloads and agent-generated media remain available.",
  "gateway.uploads.enabled":
    "Allows client file and image uploads (default: true). Set false to reject attachments, workspace/terminal uploads, avatar uploads, and archive imports at the Gateway, including direct API requests. Changes apply without restarting. This is not a sandbox or a restriction on channel media, agent tools, or operator shell access.",
  "gateway.openclawId":
    "Experimental OpenClaw ID remote access (Labs). When enabled, the Gateway supervises a tunnel child that accepts iroh connections from admitted devices and proxies them to this Gateway. Off by default; while off the Gateway starts no child process, opens no tunnel sockets, and contacts no OpenClaw ID, Discovery or relay service.",
  "gateway.openclawId.enabled":
    "Turns on experimental OpenClaw ID remote access (default: false). Changes apply without restarting the Gateway. Remote access also needs relayUrl or relayUrls; linking a claw additionally needs issuerUrl, discoveryUrl and loaderDomain.",
  "gateway.openclawId.issuerUrl":
    "OpenClaw ID issuer used to sign in for identity only while linking a claw. It is never trusted for membership, device approval or which server a client dials.",
  "gateway.openclawId.clientId":
    "Public OAuth client (authorization code with PKCE) the web app uses for Sign in with OpenClaw ID in its account menu. Its redirect URI is <web app origin>/openclaw-id/callback. On this machine sign-in uses that redirect; a web app reached through a personal sign-in such as Tailscale uses the issuer's device grant.",
  "gateway.openclawId.discoveryUrl":
    "Discovery service that mirrors the claw descriptor and membership snapshot and relays mailbox messages. It is untrusted: every statement it returns is verified against the claw's pinned owner root.",
  "gateway.openclawId.relayUrl":
    "Single iroh relay used when relayUrls is unset (no public n0 relays, DNS or pkarr).",
  "gateway.openclawId.relayUrls":
    "Nonempty list of iroh relays; overrides relayUrl. iroh selects a home relay and Discovery follows home changes. The first entry is published until a home is known.",
  "gateway.openclawId.loaderDomain":
    "Bare DNS domain of the OpenClaw ID loader; a linked claw is reachable at https://<name>-<account tag>.<loaderDomain> and its server binding is signed for that hostname.",
  "gateway.openclawId.ownerDeviceInactivityDays":
    "Days an owner device may go without reaching this claw before the claw removes it from its allowlist (default: 90). Devices it approved stay.",
  "gateway.openclawId.memberDeviceInactivityDays":
    "Days a member's browser may go without reaching this claw before the claw removes it (default: 30). The member stays listed.",
  "gateway.sessionControl":
    "Explicit opt-ins for session control surfaces. Authentication and saved device grants do not enable publication or active steering.",
  "gateway.sessionControl.publicationWriteEnabled":
    "Allows restricted publication-writer connections only when true (default: false). Independent of publication reads and host steering. Source plugins still require their own opt-in and device grant. Checked at each request admission; disabling denies new requests without revoking admitted work.",
  "gateway.sessionControl.publicationReadEnabled":
    "Allows restricted publication-reader connections only when true (default: false). Source plugins still require their own publication settings and device grants. Checked when each connection or read request starts; disabling denies new requests without revoking an already admitted read.",
  "gateway.sessionControl.steeringEnabled":
    "Allows authenticated people to steer an existing run only when true (default: false). Independent of publication reads and writer transport. Checked when each request starts; disabling denies new requests without revoking one already admitted.",
  "gateway.cliAgents":
    "Web app discovery for external CLI session engines exposed by the Gateway session catalog. Enabled by default; disable to prevent starting those engines from the new-session model picker.",
  "gateway.cliAgents.enabled":
    "Shows catalog-backed CLI agents in the web app new-session model picker when true (default: true). Set false to disable CLI agents and native CLI session creation. Only catalogs that advertise session creation are listed, and the picker stays hidden when the Gateway does not advertise session catalog support.",
  "gateway.terminal":
    "Operator terminal served to web app and mobile clients: a PTY-backed shell on the gateway host, restricted to admin-scope operator sessions. It starts in the target agent's workspace and is refused for fully-sandboxed agents (sandbox.mode 'all') rather than handing back an unconfined host shell.",
  "gateway.terminal.enabled":
    "Enables the operator terminal for admin-scope clients (default: true). This exposes a browser/mobile shell with the gateway process environment; set false to opt out on deployments where admin operators should not get a host shell. Changes apply without restarting the Gateway.",
  "gateway.terminal.shell":
    "Shell executable the operator terminal launches. Leave unset to use the host login shell ($SHELL on Unix, %ComSpec% on Windows), or pin an explicit interpreter for a consistent operator environment.",
  "gateway.terminal.detachedSessionTimeoutSeconds":
    "Seconds a terminal session survives after its connection drops (laptop sleep, page reload), staying reattachable via terminal.attach with its recent output replayed. Set 0 to kill sessions the moment the connection drops. Default: 300 (5 minutes). Detached sessions keep running their commands, so shorten this on shared or exposed hosts.",
  "gateway.repositoryIntegration":
    "Plugin ID required to admit worker repository source access, including native, GitHub App, and managed OAuth or PAT credentials. Missing, disabled or unloaded owners deny admission. Omit to use native repository behavior; enabling a plugin alone does not select it.",
  "gateway.auth":
    "Authentication policy for gateway HTTP/WebSocket access including mode, credentials, trusted-proxy behavior, and rate limiting. Keep auth enabled for every non-loopback deployment.",
  "gateway.auth.mode":
    'Gateway auth mode: "none", "token", "password", or "trusted-proxy" depending on your edge architecture. Token/password mode selects the configured secret (gateway.auth.token or gateway.auth.password); clients may send it in either connect auth field. Use token/password for direct exposure, and trusted-proxy only behind hardened identity-aware proxies.',
  "gateway.auth.allowTailscale":
    "Allows trusted Tailscale identity paths to satisfy gateway auth checks when configured. Use this only when your tailnet identity posture is strong and operator workflows depend on it.",
  "gateway.auth.identityScopes":
    "Maps verified trusted-proxy or Tailscale identities to connection-only operator scope grants. Email keys match case-insensitively; grants augment device scopes before the connection scope cap is applied.",
  "gateway.auth.rateLimit":
    "Login/auth attempt throttling controls to reduce credential brute-force risk at the gateway boundary. Keep enabled in exposed environments and tune thresholds to your traffic baseline.",
  "gateway.auth.trustedProxy":
    "Trusted-proxy auth header mapping for upstream identity providers that inject user claims. Use only with known proxy CIDRs and strict header allowlists to prevent spoofed identity headers.",
  "gateway.auth.trustedProxy.delegation":
    "Accept revision-scoped OCE browser identity and scope grants through the private trusted proxy. Delegated profiles do not use email aliases or device grants.",
  "gateway.auth.trustedProxy.delegation.credentialFile":
    "Absolute path to a private file containing the revision's 32-byte credential as 64 lowercase hexadecimal characters. File replacement or removal invalidates existing grants.",
  "gateway.auth.trustedProxy.cloudflareAccessJwt":
    "Opt-in check that each request's cf-access-jwt-assertion is signed by your Cloudflare Access team, is for this application, and has not expired. The user header must match the signed email claim. Without it, the Gateway trusts the identity headers from any trusted proxy source, including other local processes.",
  "gateway.auth.trustedProxy.cloudflareAccessJwt.issuer":
    "Exact HTTPS origin of your Cloudflare Access team, such as https://example.cloudflareaccess.com, without a trailing slash. Signing keys are fetched from its /cdn-cgi/access/certs endpoint.",
  "gateway.auth.trustedProxy.cloudflareAccessJwt.audience":
    "Application Audience (AUD) tag from the Access application's overview page. Assertions issued for other applications are rejected.",
  "gateway.auth.trustedProxy.cloudflareAccessOidc":
    "Optional verified GitHub identity from a selected Cloudflare Access OIDC provider. Requires the standard Access email and assertion headers. Missing claims keep email-only profiles; existing profile roles and co-author preferences are preserved.",
  "gateway.auth.trustedProxy.gitCoauthor":
    "Optional organization co-author defaults from authenticated proxy headers. The proxy must overwrite these fields. They do not verify GitHub identity or grant permissions; supplied email addresses require saved consent before appearing in commit history.",
  "gateway.auth.trustedProxy.gitCoauthor.nameHeader":
    "Header containing the organization's co-author name for the authenticated principal.",
  "gateway.auth.trustedProxy.gitCoauthor.emailHeader":
    "Header containing the organization's commit credit email for the authenticated principal.",
  "gateway.auth.trustedProxy.gitCoauthor.emailVerifiedHeader":
    "Optional header that must equal true before organization defaults are imported. Omit only when the proxy's email assertion is sufficient for your policy.",
  "gateway.auth.trustedProxy.cloudflareAccessOidc.issuer":
    "Exact HTTPS origin of the trusted Cloudflare Access team, such as https://example.cloudflareaccess.com, without a trailing slash. Claims from other issuers do not supply GitHub identity.",
  "gateway.auth.trustedProxy.cloudflareAccessOidc.providerId":
    "Exact Access identity-provider ID for the trusted OIDC integration. A provider display name or a matching claim name alone does not establish trust.",
  "gateway.auth.trustedProxy.cloudflareAccessOidc.githubAccountIdClaim":
    "Exact forwarded OIDC claim whose value is a verified positive decimal-string GitHub account ID. Configure Access to forward it, then inspect the authenticated Access identity response. OpenClaw reads oidc_fields, or custom when oidc_fields is absent. Never use an unverified user-editable claim.",
  "gateway.auth.trustedProxy.deviceAutoApprove":
    "Optional policy for automatically approving new browser and native UI operator devices and same-key scope upgrades after trusted-proxy authentication. Grants are capped by deviceAutoApprove.scopes and the proxy's x-openclaw-scopes header when present.",
  "gateway.auth.trustedProxy.deviceAutoApprove.enabled":
    "Automatically approves new browser and native UI operator devices and same-key scope upgrades after the reverse proxy authenticates an allowed user. Default: false. Enable only when the proxy identity boundary is strong enough to replace manual device pairing.",
  "gateway.auth.trustedProxy.deviceAutoApprove.scopes":
    "Maximum scopes granted to auto-approved operator devices. Defaults to operator.read, operator.write, operator.approvals, and operator.questions. Requested scopes are capped to this list; requests without scopes receive this list. When unset, auto-approval also adds operator.questions for older UI clients; an explicit list is never widened. Explicitly listing operator.admin lets every proxy-authenticated user auto-approve full admin and makes scope-less requests receive full admin automatically; it also triggers a critical security audit finding and Gateway startup warning.",
  "gateway.auth.trustedProxy.narrowToDeviceGrant":
    "When true, an approved CLI or TUI device behind the trusted proxy that requests more than its paired scopes connects within them instead of filing a scope-upgrade request, and the TUI receives a device token. Browser clients are unaffected. Default false.",
  "gateway.roles":
    "Named operator-role catalog. A default enables enforcement for all identified profiles. Without a default, only current linked OpenClaw ID members use their profile role across sign-in routes. Enforced profiles without a resolvable role cannot connect.",
  "gateway.roles.default":
    "Optional installation-wide enforcement switch and fallback for authenticated profiles without a valid explicit or GitHub login assignment. Its name must match a configured definition. Without a default, only current linked OpenClaw ID members need a resolvable assignment.",
  "gateway.roles.assignments":
    "Optional declarative role assignments for authenticated profiles. A valid explicit assignment made with users.setRole takes precedence over these mappings, followed by the default role.",
  "gateway.roles.assignments.byGithubLogin":
    "Requires gateway.roles.default, even for an empty mapping. Maps cached GitHub identity logins to configured role names, matching case-insensitively after trimming. Invalid logins, duplicate normalized logins, and unknown roles are rejected. Profiles without a cached GitHub identity use their explicit assignment or default role.",
  "gateway.roles.assignments.byGithubLogin.*":
    "Configured role name for this GitHub login. Applies when the profile has a matching cached GitHub identity and no valid explicit role assignment. Changes hot-apply when config reload is enabled.",
  "gateway.roles.definitions":
    "Nonempty administrator-named role catalog bundling session-sharing, sandbox-isolation, agent-access, and operator-scope policies. Current linked OpenClaw ID members use explicit profile assignments without gateway.roles.default; other profiles require the default switch.",
  "gateway.roles.definitions.*":
    "One named operator role. Every definition must explicitly provide its session-sharing policy, allowed session and run agents, and operator-scope ceiling, and can require sandbox isolation for newly created sessions and a plugin access policy.",
  "gateway.roles.definitions.*.sessions":
    "Session-sharing permissions granted to this role for sessions created by other authenticated people; a person's own sessions remain owner-accessible.",
  "gateway.roles.definitions.*.sessions.others":
    'Access to other people\'s sessions: "none" hides them even with explicit session membership, "invited" requires explicit membership, "view" allows reading, "suggest" permits the suggestion flow, and "write" permits participation without membership. Explicit session membership can raise "view" or "suggest" access for a specific session. Session creators and connections holding operator.admin retain their session access. A creator or admin can invite an explicitly configured "invited" profile, or a "view" or "suggest" profile whose role sets sessions.maxInvitedAccess, with a selected human @mention; connection scopes and draft/incognito restrictions still apply.',
  "gateway.roles.definitions.*.sessions.maxInvitedAccess":
    'Opt-in Participate ceiling for explicit session invitations: "read", "suggest", or "send". Requires sessions.others="invited", "view", or "suggest". With "view" or "suggest", it applies only to sessions where the person is a member; other sessions keep the role-wide access. Unspecified member levels resolve to "read"; omitting this setting preserves existing membership behavior. Connection scopes and draft/incognito restrictions remain independent.',
  "gateway.roles.definitions.*.sessions.invitedPermission":
    "Permission ceiling for invited-session participant turns: read-only, guarded, workspace (default), or full. Requires sessions.others=invited or sessions.maxInvitedAccess. Intersects the session permission mode, model ceilings and host policy. Captured at admission; queued and recovered inputs cannot gain authority after a config change. Files remain inside the session root even in full mode. Approvals route only to the session creator or admins.",
  "gateway.roles.definitions.*.sessions.invitedTools":
    "Replaces the invited participant tool defaults; an empty list permits no tools. Requires sessions.maxInvitedAccess. Cannot coexist with invitedAlsoAllow, even as empty lists. Accepts ordinary tool names, groups, and wildcards for otherwise offered and authorized core, plugin, and MCP tools. Defaults: read, write, edit, apply_patch, ls, exec, process, sessions_spawn, sessions_yield, session_project, github_publish, skills_search, skills_read, web_search, web_fetch, tool_search, tool_describe, dispatch_action, view_image, progress_card. Explicit tools delegate agent/Gateway capabilities, not sandbox isolation. Existing role/scopes use the admitted participant. The openclaw tool and Gateway config, role, membership, and restart mutations remain denied even with wildcards. Agent policy, approvals, sandbox and root boundaries still apply; children remain hidden, same-agent, Gateway-local OpenClaw sessions. Queued and recovered inputs must satisfy retained and current tool policies independently.",
  "gateway.roles.definitions.*.sessions.invitedAlsoAllow":
    "Adds to the invited participant tool defaults; an empty list keeps the defaults. Requires sessions.maxInvitedAccess. Cannot coexist with invitedTools, even as empty lists. Uses the same tool names, groups, wildcards, authorization checks, and self-authority restrictions as invitedTools. Explicit tools may use agent-owned or shared plugin, MCP, desktop, or channel resources; this is not sandbox isolation. Captured per input; queued and recovered work cannot gain tools from a wider role policy. For different per-person policies, duplicate the role.",
  "gateway.roles.definitions.*.sandbox":
    'Execution isolation for newly created sessions: "inherit" (default) uses the agent policy; "required" permanently requires a sandbox, even when the agent sandbox mode is off, and blocks execution if the backend is unavailable.',
  "gateway.roles.definitions.*.agents":
    'Agents available when this role creates sessions or starts runs: set "*" to allow every agent, list agent IDs to allow only those agents, or use an empty list to disable both.',
  "gateway.roles.definitions.*.modelPolicy":
    "Optional model ceiling for this role's requests and descendants. An empty object allows only the source agent's configured primary and fallback models; omitting the policy leaves model access unchanged. Model aliases resolve before enforcement, and denied models cannot be used by retries or fallbacks. With config reload enabled, changes confined to existing roles' model policies or project grants apply when committed without restarting permitted work. Other role changes hot-apply and reconnect clients with current authority.",
  "gateway.roles.definitions.*.modelPolicy.sourceAgent":
    "Agent whose primary, fallbacks, and model aliases supply this role's model policy. Defaults to the configured system/default agent or the sole agent. Set this explicitly when a multi-agent Gateway has no ambient owner.",
  "gateway.roles.definitions.*.modelPolicy.allow":
    'Optional replacement allowlist of model references, configured aliases, or trailing prefix wildcards such as "provider/*" or "provider/family-*". Omitted uses the source agent primary and fallbacks; an empty list denies all models. The first permitted source model remains Default, followed by explicit allowed models.',
  "gateway.roles.definitions.*.modelPolicy.deny":
    'Model references, source-agent aliases, or trailing prefix wildcards excluded from this role. A pattern such as "provider/family-*" excludes future members of that family too. Exclusions match resolved model identities and take precedence over allowed and source-agent models.',
  "gateway.roles.definitions.*.scopes":
    "Closed list of operator scopes granted as this role's maximum connection authority. Requested, paired, identity-granted, and upgraded scopes are intersected with this list.",
  "gateway.roles.definitions.*.projects":
    'Registered projects this role may discover and open in addition to public GitHub repositories: set "*" for every registered project or list project IDs. Local and non-GitHub projects are admitted as granted. A private GitHub repository is reachable this way only for people whose verified GitHub account can read it, checked with the Gateway GitHub service credential; no verified account, no credential, or no answer from GitHub denies. Callers with operator.write already reach every project. Sessions and spawns reach a project granted only this way through an isolated managed worktree. Unknown IDs are ignored; folder browsing, repository URLs, and remote search stay unchanged. Grant edits apply to the next request without reconnecting clients or stopping runs.',
  "gateway.roles.definitions.*.workerProfiles":
    "Cloud worker profiles this role may explicitly dispatch its own sessions to. Omitted or empty denies cloud dispatch; administrators retain access. Setup and moves to cloud profiles remain administrator-only.",
  "gateway.roles.definitions.*.accessPolicyPlugin":
    "Optional exact plugin ID whose Gateway access policy must authorize this role. Access is denied when the plugin is missing, disabled, fails to load, or supplies no current authority. Unavailable plugin IDs remain valid configuration so independent staff roles and the Gateway owner can repair access. Omitting this field adds no plugin dependency.",
  "gateway.trustedProxies":
    "CIDR/IP allowlist of upstream proxies permitted to provide forwarded client identity headers. Keep this list narrow so untrusted hops cannot impersonate users.",
  "gateway.allowRealIpFallback":
    "Enables x-real-ip fallback when x-forwarded-for is missing in proxy scenarios. Keep disabled unless your ingress stack requires this compatibility behavior.",
  "gateway.tools":
    "Gateway-level tool exposure allow/deny policy that can restrict runtime tool availability independent of agent/tool profiles. Use this for coarse emergency controls and production hardening.",
  "gateway.tools.allow":
    "Explicit gateway-level tool allowlist when you want a narrow set of tools available at runtime. Use this for locked-down environments where tool scope must be tightly controlled.",
  "gateway.tools.deny":
    "Explicit gateway-level tool denylist to block risky tools even if lower-level policies allow them. Use deny rules for emergency response and defense-in-depth hardening.",
  "gateway.tailscale":
    "Tailscale integration settings for Serve/Funnel exposure and lifecycle handling on gateway start/exit. Keep off unless your deployment intentionally relies on Tailscale ingress.",
  "gateway.tailscale.mode":
    'Tailscale publish mode: "off", "serve", or "funnel" for private or public exposure paths. Use "serve" for tailnet-only access and "funnel" only when public internet reachability is required.',
  "gateway.tailscale.preserveFunnel":
    "Deprecated migration guard for mode='serve'. If an external Funnel still targets the ordinary Gateway listener, OpenClaw leaves exposure unchanged and warns that only plugin-authenticated webhooks remain usable until password auth is configured and mode is migrated to 'funnel'.",
  "gateway.remote":
    "Remote gateway connection settings for direct or SSH transport when this instance proxies to another runtime host. Use remote mode only when split-host operation is intentionally configured.",
  "gateway.remote.transport":
    'Remote connection transport: "direct" uses configured URL connectivity, while "ssh" tunnels through SSH. Use SSH when you need encrypted tunnel semantics without exposing remote ports.',
  "gateway.reload":
    "Live config-reload policy for how edits are applied and when full restarts are triggered. Keep hybrid behavior for safest operational updates unless debugging reload internals.",
  "gateway.tls":
    "TLS certificate and key settings for terminating HTTPS directly in the gateway process. Use explicit certificates in production and avoid plaintext exposure on untrusted networks.",
  "gateway.tls.enabled":
    "Enables TLS termination at the gateway listener so clients connect over HTTPS/WSS directly. Keep enabled for direct internet exposure or any untrusted network boundary.",
  "gateway.tls.autoGenerate":
    "Auto-generates a local TLS certificate/key pair when explicit files are not configured. Use only for local/dev setups and replace with real certificates for production traffic.",
  "gateway.tls.certPath":
    "Filesystem path to the TLS certificate file used by the gateway when TLS is enabled. Use managed certificate paths and keep renewal automation aligned with this location.",
  "gateway.tls.keyPath":
    "Filesystem path to the TLS private key file used by the gateway when TLS is enabled. Keep this key file permission-restricted and rotate per your security policy.",
  "gateway.tls.caPath":
    "Optional CA bundle path for client verification or custom trust-chain requirements at the gateway edge. Use this when private PKI or custom certificate chains are part of deployment.",
  "gateway.http":
    "Gateway HTTP API configuration grouping endpoint toggles and transport-facing API exposure controls. Keep only required endpoints enabled to limit what remote callers can access.",
  "gateway.http.endpoints":
    "HTTP endpoint feature toggles under the gateway API surface for compatibility routes and optional integrations. Enable endpoints intentionally and monitor access patterns after rollout.",
  "gateway.http.securityHeaders":
    "Optional HTTP response security headers applied by the gateway process itself. Prefer setting these at your reverse proxy when TLS terminates there.",
  "gateway.http.securityHeaders.strictTransportSecurity":
    "Value for the Strict-Transport-Security response header. Set only on HTTPS origins that you fully control; use false to explicitly disable.",
  "gateway.remote.url": "Remote Gateway WebSocket URL (ws:// or wss://).",
  "gateway.remote.token":
    "Shared secret sent in the token field to authenticate this client to a remote gateway. The server's gateway.auth.mode selects its configured secret; either client token or password field is accepted. Store via secret/env substitution and rotate alongside remote gateway auth changes.",
  "gateway.remote.password":
    "Shared secret sent in the password field to authenticate this client to a remote gateway. The server's gateway.auth.mode selects its configured secret; either client token or password field is accepted. Keep this secret managed externally and avoid plaintext values in committed config.",
  "gateway.remote.edgeAuth":
    "Secret-backed HTTP headers presented to an identity-aware proxy in front of the configured remote Gateway. Headers are sent only to the exact gateway.remote.url origin over WSS and never follow redirects.",
  "gateway.remote.tlsFingerprint":
    "Expected sha256 TLS fingerprint for the remote gateway (pin to avoid MITM).",
  "gateway.remote.sshTarget":
    "Remote gateway over SSH (tunnels the gateway port to localhost). Format: user@host or user@host:port.",
  "gateway.remote.sshIdentity": "Optional SSH identity file path (passed to ssh -i).",
  "gateway.remote.sshHostKeyPolicy":
    'macOS SSH host-key verification policy. "strict" requires an already trusted host key; "openssh" explicitly delegates to effective OpenSSH configuration.',
  "talk.provider": 'Active Talk provider id (for example "acme-speech").',
  "talk.providers":
    "Provider-specific Talk settings keyed by provider id. During migration, prefer this over legacy talk.* keys.",
  "talk.providers.*": "Provider-owned Talk config fields for the matching provider id.",
  "talk.providers.*.apiKey": "Provider API key for Talk mode.", // pragma: allowlist secret
  "talk.realtime":
    "Realtime Talk provider, model, voice, mode, transport, and brain strategy. Keep speech/TTS provider config in talk.provider and talk.providers.",
  "talk.realtime.provider": "Active realtime voice provider id, such as openai or google.",
  "talk.realtime.providers": "Provider-specific realtime voice settings keyed by provider id.",
  "talk.realtime.providers.*": "Provider-owned realtime voice config for the matching provider id.",
  "talk.realtime.providers.*.apiKey": "Provider API key for realtime Talk.", // pragma: allowlist secret
  "talk.realtime.model":
    "Realtime provider model id override for browser or Gateway-owned Talk sessions.",
  "talk.realtime.speakerVoice":
    "Realtime provider speaker voice name override for browser or Gateway-owned Talk sessions.",
  "talk.realtime.speakerVoiceId":
    "Realtime provider speaker voice id override for browser or Gateway-owned Talk sessions.",
  "talk.realtime.instructions":
    "Additional system instructions appended to OpenClaw's built-in realtime Talk prompt. Use this for voice style, tone, and other provider-facing realtime behavior while keeping agent-consult guidance intact.",
  "talk.realtime.mode": "Talk execution mode: realtime, stt-tts, or transcription.",
  "talk.realtime.transport":
    "Talk byte/session transport: webrtc, provider-websocket, gateway-relay, or managed-room.",
  "talk.realtime.vadThreshold":
    "Realtime voice activity detection threshold from 0 (most sensitive) to 1 (least sensitive).",
  "talk.realtime.silenceDurationMs":
    "Milliseconds of silence before a realtime Talk user turn is committed.",
  "talk.realtime.prefixPaddingMs":
    "Milliseconds of audio retained before realtime voice activity is detected.",
  "talk.realtime.reasoningEffort":
    "Provider-specific reasoning effort for realtime Talk sessions, such as minimal, low, medium, or high.",
  "talk.realtime.brain":
    "Talk reasoning strategy: agent-consult for Gateway-mediated agent help, direct-tools for local tool calls, or none.",
  "talk.realtime.consultRouting":
    "Gateway relay fallback for final user transcripts when the realtime provider skips openclaw_agent_consult. provider-direct preserves provider replies; force-agent-consult routes through OpenClaw.",
  "talk.transcription.provider":
    'Talk speech-to-text provider. Set to "media-understanding" to use configured audio models instead of streaming. Leave unset to keep automatic selection.',
  "talk.consultThinkingLevel":
    "Use this to override the thinking level for the agent run behind Talk realtime consults and speech-to-text plus voice replies.",
  "talk.consultFastMode":
    "Use this to set true or false fast mode for the agent run behind Talk realtime consults and speech-to-text plus voice replies.",
  "talk.speechLocale":
    'BCP 47 locale id for Talk speech recognition on device nodes and the iOS system-voice fallback, for example "ru-RU". Leave unset to use each device default.',
  "talk.interruptOnSpeech":
    "If true (default), stop assistant speech when the user starts speaking in Talk mode. Keep enabled for conversational turn-taking.",
  "talk.silenceTimeoutMs": `Milliseconds of user silence before Talk mode finalizes and sends the current transcript. Leave unset to keep the platform default pause window (${describeTalkSilenceTimeoutDefaults()}).`,
  acp: "ACP runtime controls for enabling dispatch, selecting backends, constraining allowed agent targets, and selecting streamed turn projection behavior.",
  "acp.enabled":
    "Global ACP feature gate. Keep disabled unless ACP runtime + policy are configured.",
  "acp.dispatch.enabled":
    "Independent dispatch gate for ACP session turns (default: true). Set false to keep ACP commands available while blocking ACP turn execution.",
  "acp.backend":
    "Default ACP runtime backend id (for example: acpx). Must match a registered ACP runtime plugin backend.",
  "acp.fallbacks":
    "Ordered list of fallback ACP backend ids tried when the primary backend fails with UNAVAILABLE (for example: rate-limit / quota exhausted). Each entry must match a registered ACP runtime plugin backend.",
  "acp.defaultAgent":
    "Fallback ACP target agent id used when ACP spawns do not specify an explicit target.",
  "acp.allowedAgents":
    "Allowlist of ACP target agent ids permitted for ACP runtime sessions. Empty means no additional allowlist restriction.",
  "acp.pathScopeEnforcingAgents":
    'ACP agent ids whose own harness enforces the requester\'s tools.pathScopes (for example a sandboxed launcher). A session with active path rules may start these ACP children only when tools.pathScopes.byModel["acp-<id>"] covers every path it hides; other ACP children stay refused.',
  "acp.enforcePathScopesOnSpawn":
    'When true, a session with active tools.pathScopes may start an ACP child only when the harness is listed in acp.pathScopeEnforcingAgents and tools.pathScopes.byModel["acp-<id>"] covers every path it hides. Default false: an ACP spawn is admitted from any session, because the ACP runtime does not carry the requester\'s path rules.',
  "acp.stream":
    "ACP streaming projection controls for chunk sizing, metadata visibility, and deduped delivery behavior.",
  "acp.stream.repeatSuppression":
    "When true (default), suppress repeated ACP status/tool projection lines in a turn while keeping raw ACP events unchanged.",
  "acp.stream.deliveryMode":
    "ACP delivery style: live streams projected output incrementally, final_only buffers all projected ACP output until terminal turn events.",
  "acp.stream.tagVisibility":
    "Per-sessionUpdate visibility overrides for ACP projection (for example usage_update, available_commands_update).",
  "acp.runtime.installCommand":
    "Optional operator install/setup command shown by `/acp install` and `/acp doctor` when ACP backend wiring is missing.",
  surfaces:
    "Per-surface message policy overrides keyed by the resolved delivery surface id. Use this only when one deployed surface needs stricter silent-reply handling than the agent default.",
  "surfaces.*.silentReply":
    "Overrides group silent-reply policy for one resolved delivery surface. Unset fields inherit agents.defaults.silentReply. Direct chats and internal sessions always require a reply.",
  "agents.entries.*.skills":
    "Optional allowlist of skills for this agent. If omitted, the agent inherits agents.defaults.skills when set; otherwise skills stay unrestricted. Set [] for no skills. An explicit list fully replaces inherited defaults instead of merging with them.",
  agents:
    "Agent runtime configuration root. Root siblings own infrastructure and cross-agent defaults; agents.defaults owns agent-loop behavior; agent entries may override either where supported.",
  "agents.ownership":
    'Durable multi-agent ownership generation marker. "explicit" means ambient channels, system-agent consults, Talk, cron, and bare CLI operations must resolve a surface-specific owner or stop when no owner can be identified. OpenClaw stamps this automatically when creating or migrating a fleet; omit it for a sole agent.',
  "agents.defaults":
    "Shared default settings inherited by agents unless overridden per entry in agents.entries. Use defaults to enforce consistent baseline behavior and reduce duplicated per-agent configuration.",
  "agents.defaults.skills":
    "Optional default skill allowlist inherited by agents that omit agents.entries.*.skills. Omit for unrestricted skills, set [] to give inheriting agents no skills, and remember explicit agents.entries.*.skills replaces this default instead of merging with it.",
  "agents.defaults.subagents.delegationMode":
    'Prompt-only sub-agent delegation strength. Defaults to "prefer" in each agent\'s main session and "suggest" elsewhere; "prefer" strongly instructs the agent to delegate non-trivial work via sessions_spawn.',
  "agents.defaults.subagents.thinkingByModel":
    'Per-model sub-agent thinking default keyed by model id, e.g. {"vendor/model": "max", "*": "low"}. Matches an exact provider/model ref first, then a bare model id, then the "*" wildcard, and beats the generic agents.defaults.subagents.thinking default. An explicit sessions_spawn thinking value still wins; an unmapped model falls back to the generic sub-agent default.',
  "agents.entries.*.subagents.thinkingByModel":
    'Per-agent per-model sub-agent thinking default keyed by model id (with an optional "*" wildcard). Omit to inherit agents.defaults.subagents.thinkingByModel. Model-scoped entries beat any generic agents.entries.*.subagents.thinking value; an explicit sessions_spawn thinking value always wins.',
  "agents.defaults.subagents.messageTool.enabled":
    "Default for whether hidden native sub-agents get the message tool (default: false). An explicit sessions_spawn allowMessaging value wins; agents.entries.*.subagents.messageTool.enabled of the spawning agent wins over this default. tools.subagents.tools.deny and inherited requester denies still apply, collect=true children never get it, and a sub-agent can only pass it on if its own session has it.",
  "agents.entries.*.subagents.messageTool.enabled":
    "Per-agent override for whether sub-agents spawned by this agent get the message tool. Omit to inherit agents.defaults.subagents.messageTool.enabled (default: false); an explicit sessions_spawn allowMessaging value always wins.",
  "agents.entries.*.subagents.delegateToolsTo":
    "Exact configured native target agents that may omit this requester agent’s tools.deny at spawn. Requires allowAgents independently. Deny-only handoffs preserve all nonlocal restrictions; restrictive initial profiles/allowlists or unsupported transports refuse the handoff instead of widening them. Same-target native helpers preserve their own additional ceilings. Sender-restricted and ACP requests never use this grant. Revocation restores the original requester snapshot.",
  "agents.entries.*.subagents.delegationMode":
    'Per-agent override for sub-agent delegation strength. Omit to use "prefer" in this agent\'s main session and "suggest" elsewhere; explicit "prefer" or "suggest" always wins.',
  "agents.entries.*.contextInjection":
    "Per-agent override for workspace bootstrap-file injection in the embedded runtime. Omit to inherit agents.defaults.contextInjection. Does not control CLI-backed prompt preparation.",
  "agents.entries.*.cwd":
    "Working directory for this agent's reply runs. Overrides agents.defaults.cwd but not session-spawned cwd; bootstrap and memory files stay in workspace. Supports ~ and relative paths; a distinct cwd requires an unsandboxed run.",
  "agents.entries.*.bootstrapMaxChars":
    "Per-agent override for max characters of each workspace bootstrap file injected into this agent's system prompt. Omit to inherit agents.defaults.bootstrapMaxChars.",
  "agents.entries.*.bootstrapTotalMaxChars":
    "Per-agent override for max total characters across all workspace bootstrap files injected into this agent's system prompt. Omit to inherit agents.defaults.bootstrapTotalMaxChars.",
  "agents.entries.*.sharedUserDir":
    "Directory holding a USER.md that several agents share. When set, this agent loads that USER.md in place of its workspace's own; personal USER.md overlays still apply. The directory stays outside the workspace path guard, so workspace file tools neither read nor edit it. Omit to keep the workspace USER.md.",
  "agents.entries.*.experimental":
    "Per-agent experimental flags. Omitted fields inherit agents.defaults.experimental.",
  "agents.entries.*.experimental.localModelLean":
    "Per-agent troubleshooting override for lean local-model mode. Enable it only when restricting optional tools resolves a demonstrated model failure, without trimming tools from every agent.",
  "agents.defaults.contextLimits":
    "Focused per-agent-context budget defaults for selected high-volume excerpts and injected prompt blocks. Use this to tune bounded read/injection sizes without reopening any unbounded call paths.",
  "agents.defaults.contextLimits.memoryGetMaxChars":
    "Default max characters returned by memory_get before truncation metadata and continuation notice are added. Increase to approximate older larger excerpts, but keep it bounded.",
  "agents.entries":
    "Explicit list of configured agents with IDs and optional overrides for model, tools, identity, and workspace. Keep IDs stable over time so bindings, approvals, and session routing remain consistent.",
  "agents.entries.*.skillsLimits":
    "Optional per-agent overrides for skills subsystem budgets. Use this when an agent needs a different skills prompt budget without introducing a second generic context-limits path.",
  "agents.entries.*.skillsLimits.maxSkillsPromptChars":
    "Per-agent override for the skills prompt character budget. This extends the existing skills.limits.maxSkillsPromptChars path instead of routing the same budget through contextLimits.",
  "agents.entries.*.contextLimits":
    "Optional per-agent overrides for the focused context budget knobs. Omitted fields inherit agents.defaults.contextLimits.",
  "agents.entries.*.contextLimits.memoryGetMaxChars":
    "Per-agent override for the default memory_get max character budget.",
  "agents.entries.*.thinkingDefault":
    "Optional per-agent default thinking level. Overrides agents.defaults.thinkingDefault for this agent when no per-message or session override is set.",
  "agents.entries.*.reasoningDefault":
    "Optional per-agent default reasoning visibility (on|off|stream). Applies when no per-message or session reasoning override is set.",
  "agents.entries.*.newSessionPermissionMode":
    "Permission mode saved on new attended, profiled operator sessions when no explicit mode is supplied. Does not change existing, forked, delegated, or autonomous sessions. Full still requires operator.admin.",
  "agents.entries.*.fastModeDefault":
    'Optional per-agent default for fast mode ("auto", "ultrafast", true, or false). Applies when no per-message or session fast-mode override is set.',
  "agents.defaults.fastModeDefault":
    'Default fast-mode policy for the agent loop ("auto", "ultrafast", true, or false). Individual agent entries override it.',
  "agents.entries.*.runtime":
    "Optional runtime descriptor for this agent. Use embedded for default OpenClaw execution or acp for external ACP harness defaults.",
  "agents.entries.*.runtime.type":
    'Runtime type for this agent: "embedded" (default OpenClaw runtime) or "acp" (ACP harness defaults).',
  "agents.entries.*.runtime.acp":
    "ACP runtime defaults for this agent when runtime.type=acp. Binding-level ACP overrides still take precedence per conversation.",
  "agents.entries.*.runtime.acp.agent":
    "Optional ACP harness agent id to use for this OpenClaw agent (for example codex, claude, cursor, gemini, openclaw).",
  "agents.entries.*.runtime.acp.backend":
    "Optional ACP backend override for this agent's ACP sessions (falls back to global acp.backend).",
  "agents.entries.*.runtime.acp.mode":
    "Optional ACP session mode default for this agent (persistent or oneshot).",
  "agents.entries.*.runtime.acp.cwd":
    "Optional default working directory for this agent's ACP sessions.",
  "agents.defaults.systemAgent":
    "Target settings for ambient OpenClaw system-agent and Custodian inference plus selected unscoped operator reads.",
  "agents.defaults.systemAgent.agentId":
    "Agent whose model and credentials own ambient system-agent and Custodian consults. Also used when models.list, models.authStatus, skills.status, doctor.memory.status, or an infer CLI command that resolves agent-owned model or auth state omits agentId or --agent; explicit request agentId always wins.",
  "agents.defaults.authInheritance":
    "Upgrade compatibility owner for the inherited credential store until credentials are relocated per agent.",
  "agents.defaults.authInheritance.agentId":
    "Agent whose legacy credential store remains the inheritance source after default-marker retirement. Written automatically during upgrade when the former owner was not main.",
  "agents.defaults.sessionStore":
    "Upgrade compatibility owner for retired main-agent rows and fixed legacy session stores.",
  "agents.defaults.sessionStore.agentId":
    "Agent that owns retired main-agent rows or unscoped rows in a fixed legacy session store after default-marker retirement. Written automatically during upgrade when the former owner was not main or the sole agent.",
  "talk.agentId":
    "Agent that owns Talk sessions created without an explicit agent-scoped session key.",
};

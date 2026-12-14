---
summary: "Share native Codex threads, supervise sessions, and enable native plugins and Computer Use"
read_when:
  - You want OpenClaw to share the native Codex home
  - You want to use your existing local Codex config.toml and login
  - You are enabling Codex supervision
  - You are enabling native Codex plugins or Computer Use
title: "Native Codex state and features"
sidebarTitle: "Native state and features"
---

Opt-in features that connect an OpenClaw agent to native Codex state and Codex-owned capabilities. Part of the [Codex harness](/plugins/codex-harness) guide; [Where each section moved](/plugins/codex-harness#where-each-section-moved) lists every section.

## Share threads with Codex Desktop and CLI

The default `appServer.homeScope: "agent"` isolates each OpenClaw agent from
the operator's native Codex state. To let an owner inspect and manage the
same native threads shown by Codex Desktop and the Codex CLI, opt into the
user Codex home:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          appServer: {
            homeScope: "user",
          },
        },
      },
    },
  },
}
```

User-home mode supports a local managed stdio process or the shared Unix-socket
transport. It uses `$CODEX_HOME` when set and `~/.codex` otherwise, including
that home's native Codex auth, config, plugins, and thread store. OpenClaw does
not inject an OpenClaw auth profile into this app-server, even when the agent's
model route has a stored OpenAI profile. The native account is verified against
the route instead, in both directions:

- A subscription route requires the native home to be signed in to ChatGPT. Run
  `codex login` in that home if a turn reports missing subscription credentials.
- A Platform (API-key) route refuses a native home signed in with a ChatGPT
  subscription, so an API-billed route never silently spends the plan. Sign that
  home in with `codex login --with-api-key`, or switch to `homeScope: "agent"`
  and let OpenClaw inject the key it already holds.

A stored OpenAI profile is fine alongside `homeScope: "user"`; OpenClaw keeps it
for agent-scoped connections and simply does not hand it to the native home. Use
`openclaw models auth list --provider openai` to inspect stored profiles and
`openclaw models auth logout <profileId> --yes` to remove one you no longer want.

The session retains the `codex_threads` declaration across owner and completion
turns; only owner-authorized calls can list, search, read, fork, rename, archive,
or restore native threads. Native plugin discovery and supervision tools keep
the same declaration and execution boundary. Fork a thread to continue it in
OpenClaw; the fork attaches to the current OpenClaw session and remains readable
by ID from other native Codex clients. It appears in native thread lists after
its first user turn. Archiving requires explicit
confirmation that the thread is closed elsewhere. When supervision is also
enabled, transcript fields and mutations require the matching
`supervision.allowRawTranscripts` or `supervision.allowWriteControls` opt-in.

Do not resume or write the same thread concurrently through independent managed
stdio App Servers. Codex coordinates live writers inside one App Server, not
across separate processes. Forking is the safe coexistence path for ordinary
user-home stdio sessions.

`appServer.homeScope: "user"` alone does not control the fleet catalog. Native
session discovery is enabled while the plugin is active; set
`sessionCatalog.enabled: false` to remove it from the OpenClaw sidebar without
disabling Codex. The catalog uses a separate supervision connection; without
explicit `appServer` connection settings, that connection defaults to managed
user-home stdio while the ordinary harness stays agent-scoped. Explicit
`appServer` settings are honored by both paths. Set `homeScope: "user"`
explicitly, as above, when the ordinary harness should also share native state.

<a id="use-an-existing-local-configtoml" />

## Use an existing local config.toml

Connect to the same local Codex App Server to reuse your existing
`$CODEX_HOME/config.toml` (`~/.codex/config.toml` by default), login, and native
threads. Codex owns loading that file, trusted project configuration, and its
normal configuration precedence. You do not need to copy the TOML into
OpenClaw or sign in again through OpenClaw.

On macOS or Linux, keep the existing Codex daemon running. If you use Codex's
standalone managed installation and its daemon is not running, start it with:

```bash
codex app-server daemon start
```

That command is safe to repeat and reports the control socket in its JSON response.
For other installations, use the existing local App Server's Unix socket;
do not start another App Server against a thread already owned by a different
process.

Merge these plugin settings into your OpenClaw configuration:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          appServer: {
            transport: "unix",
            homeScope: "user",
          },
          supervision: {
            enabled: true,
          },
        },
      },
    },
  },
}
```

Without `url`, OpenClaw connects to
`$CODEX_HOME/app-server-control/app-server-control.sock`. The Gateway and native
daemon must resolve the same Codex home. For a custom socket, set
`appServer.url` to `"unix:///absolute/path/to/codex.sock"`. OpenClaw connects to
the running server; it does not start or stop that daemon.

To let native Codex select the model and provider, open a stored or idle session
from the **Codex** sidebar and send a message from its session viewer. The resulting
model-locked Chat uses native configuration for its initial selection and
preserves native ownership on later turns. Check `/codex binding` in that Chat
to inspect the actual selection. Ordinary OpenClaw chats still use their
OpenClaw model route; `homeScope: "user"` by itself does not make every chat
inherit the TOML model. See [branching behavior](/plugins/codex-supervision#branch-from-a-local-session).

OpenClaw still applies its session tools, instructions, and execution policy
without rewriting your TOML. Once that policy is established, ordinary
follow-ups reuse it. Initial attachment or a changed policy can require Codex
to unload an idle thread first. If a turn reports a session policy handoff
failure, finish native work and close other views of that specific thread,
then reconnect and retry. Other threads and the daemon can stay running.

Existing supervised conversations keep their recorded native search policy
after an update. If native search was disabled when the conversation was
created, newly advertised provider support does not enable it in that thread.
Open another stored or idle native session from the **Codex** sidebar and send
a message to create a new branch with the current native search capability and
OpenClaw tool policy.

### Credentials and account ownership

Connecting to the shared daemon reuses its native login; it does not import that
login into an OpenClaw auth profile. For a ChatGPT login, both paths below use
OAuth and Codex App Server. The difference is who owns the credentials.

| Aspect                | Shared native daemon: Unix transport and user home                                                                                   | OpenClaw-managed OAuth: managed stdio and agent home                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Login source          | The native Codex account in the selected `CODEX_HOME`. No second OpenClaw sign-in is required.                                       | The selected OpenClaw OAuth profile.                                                                                                                                               |
| Handoff to Codex      | OpenClaw attaches without sending an OpenClaw profile to `account/login/start` or replacing the daemon's login.                      | OpenClaw sends an access token, ChatGPT account ID, and plan type through `account/login/start`. It does not send the refresh token.                                               |
| Credential storage    | Codex keeps its configured native credential store, such as a file or keyring.                                                       | OpenClaw keeps durable credentials in its credential store. Codex holds the handed-off tokens in memory, not in `auth.json`. The agent's Codex config and threads still persist.   |
| Token refresh         | Codex refreshes its native ChatGPT login. Attaching does not create another refresh owner in OpenClaw.                               | Codex requests fresh access tokens from OpenClaw. OpenClaw refreshes the original profile; the refresh token stays with that owner.                                                |
| Later turns           | Turns keep using native authentication. Retaining a thread subscription does not copy or pin an OpenClaw credential.                 | A reused client keeps its original profile and refresh owner. Changing the account under a profile selects a new client rather than redirecting the old client's refresh requests. |
| Gateway environment   | Attaching does not change the already-running daemon's environment. Its own launch environment and native configuration still apply. | Prepared managed launches clear `CODEX_API_KEY`, `OPENAI_API_KEY`, and `CODEX_ACCESS_TOKEN` so inherited values do not replace the selected handoff.                               |
| CLI and Desktop login | The connection uses native authentication without logging that home into an OpenClaw-selected account.                               | The default `<agentDir>/codex-home` is separate from the native home; the handoff does not overwrite the CLI or Desktop login.                                                     |

A stored OpenClaw profile can coexist with a native login, but it is not a
fallback credential for a supervised native Chat. Native authentication failures
must be resolved in the native connection; OpenClaw does not borrow its ordinary
profile or API-key fallback to change that Chat's account.

**A model-locked Chat is not an account-locked Chat.** Consumers of the same
native daemon share its authentication boundary. Changing its login can affect
other threads and native clients using that daemon; OpenClaw does not create a
separate OpenAI account for each supervised Chat. Verify the intended native
account before sending more work after an account change. Do not assume that
signing out of an OpenClaw profile signs out native Codex, or vice versa.

Use ordinary agent-scoped sessions with explicit OpenClaw account selection when
you need separate account ownership. Agent scope alone does not mean one login
per person: shared profiles remain shared, and OAuth refresh credentials are not
copied between agents by default. See [Auth credential semantics](/auth-credential-semantics#agent-copy-portability)
and [Per-person model accounts](/concepts/multi-user#per-person-model-accounts).

These rules describe the Codex connection's authentication, not credentials used
by shell subprocesses or separately configured OpenClaw tools. For those
boundaries, refresh failure handling, and explicit credential imports, see
[Codex auth and environment isolation](/plugins/codex-harness-reference/auth).

## Supervise Codex sessions

The same `codex` plugin can list non-archived Codex sessions from the Gateway
computer and opted-in paired nodes. A stored or idle Gateway-local session can
create a model-locked Chat that mirrors its bounded persisted user and assistant
history. Its private binding uses the supervision connection for the native
snapshot, primary branch, and later turns while ordinary Codex sessions remain
agent-scoped. The first primary-thread start uses exactly the model and provider that
Codex returns for the snapshot fork. Later resumes leave selection to Codex's
native configuration; the outer OpenClaw model and fallback chain never replace
it. Stored and idle local rows can be archived after explicit no-other-runner
confirmation. Active sources cannot create a branch or be archived; an existing
supervised Chat can still be opened. Paired-node sessions expose bounded,
paginated transcripts. Eligible stored or idle paired-node rows also support
continuation for `operator.admin` when the node advertises and permits the
required catalog and CLI-resume commands. That flow resumes the exact native
thread on the node rather than creating a Gateway-local branch; paired-node
archive remains unavailable.

See [Supervise Codex sessions](/plugins/codex-supervision) for setup, branching
rules, paired-node limits, metadata exposure, and troubleshooting.

## Native Codex plugins

Native Codex plugin support uses Codex app-server's own app and plugin
capabilities in the same Codex thread as the OpenClaw harness turn. OpenClaw
does not translate Codex plugins into synthetic `codex_plugin_*` OpenClaw
dynamic tools.

`codexPlugins` affects only sessions that select the native Codex harness.
It has no effect on built-in harness runs, normal OpenAI provider runs, ACP
conversation bindings, or other harnesses.

Minimal migrated config:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          codexPlugins: {
            enabled: true,
            allow_destructive_actions: true,
            plugins: {
              "google-calendar": {
                enabled: true,
                marketplaceName: "openai-curated",
                pluginName: "google-calendar",
              },
            },
          },
        },
      },
    },
  },
}
```

Thread app config is computed when OpenClaw establishes a Codex harness
session or replaces a stale Codex thread binding; it is not recomputed on
every turn. After changing `codexPlugins`, use `/new`, `/reset`, or restart
the gateway so future Codex harness sessions start with the updated app
set.

For migration eligibility, app inventory, destructive action policy,
elicitations, and native plugin diagnostics, see
[Native Codex plugins](/plugins/codex-native-plugins).

OpenAI-side app and plugin access is controlled by the signed-in Codex
account and, for Business and Enterprise/Edu workspaces, workspace app
controls. See
[Using Codex with your ChatGPT plan](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)
for OpenAI's account and workspace-control overview.

## Computer Use

Computer Use has its own setup guide:
[Codex Computer Use](/plugins/codex-computer-use).

Short version: OpenClaw does not vendor the desktop-control app or execute
desktop actions itself. It prepares Codex app-server, verifies that the
`computer-use` MCP server is available, and then lets Codex own the native
MCP tool calls during Codex-mode turns.

To turn Computer Use off for an agent or conversation, deny `computer` in the
OpenClaw tool policy (`tools.deny: ["computer"]`). From the next turn, OpenClaw
skips Computer Use setup and disables the installed Computer Use plugins for the
thread. Shell, `view_image`, and browser tools stay, and the turn is not
restricted. A legacy managed config that pins a Computer Use plugin on makes the
turn fail before inference. An MCP server you added under your own name is not
affected. See [Restricted turns](/plugins/codex-harness-reference/restricted-turns).

## Rich MCP forms

OpenClaw accepts Codex's `openaiForm` elicitation variant for the
`openai/elicitation/create` extension and retains the legacy
`openai/form` variant. Ordinary MCP form and URL requests keep their own
protocol semantics; opening a URL is not confirmation that the step is complete.

Codex applies its native approval policy before forwarding a form. For manual
Apps in OpenClaw-created threads, use a prompting permission mode such as Guarded
or Workspace when a tool requires interactive input. Full access maps to the
native `never` approval policy, which can decline these forms before OpenClaw
receives them. OpenClaw does not open a second MCP connection to bypass that policy.

The Control UI displays option descriptions and base64 image thumbnails,
including a fallback tile when only some choices have an image. HTTPS thumbnails
use an explicit external-image link, not an automatic private-network browser fetch. String suggestions
allow custom answers. String arrays accept suggested choices and one custom entry
per line, with the same string, pattern, length, uniqueness, and cardinality
constraints applied to every submitted value. Unsafe or unsupported patterns are
refused instead of evaluated without a bound.

Explicit resource selection returns the supplied URI, not its display title.
Both single-resource and multi-resource fields accept the deprecated
`type: "file"` alias. Defaults must refer to supplied resources and appear as
initial selections; clearing an optional default does not silently restore it.
Resource previews and uploads require a capability bound to the pending form and
its originating MCP runtime. With that capability, explicit selection chooses
supplied resources, implicit selection removes resources from the submitted set,
and file/directory upload controls return only host-admitted URIs. Preview actions
read the linked MCP resource or open the originating server's MCP App tool.
Web MCP App surfaces that do not support uploads must not advertise that capability.
A form requiring an unavailable operation is refused in full, with an explanation;
it is never partially displayed or replaced with an unscoped URI text box.

Rich forms are bounded to 12 fields, 64 choices per field, and 16 custom array
entries. Ordinary questions retain their four-option limit. Choices and semantic inputs are not truncated. Invalid, unsupported, or
over-limit fields refuse the entire form before any question is published.
Answers retain the originating request's turn correlation, cancellation, and
live execution authority.

## Inspect a short video with audio

On an owner session using the Codex harness with GPT-6.3 Astra, allow the
optional `codex_video_inspect` tool in the agent's tool policy. Install FFmpeg
in a trusted system directory on the Gateway host. The tool is unavailable
in sandboxed workspaces. Keep sandbox protections enabled where required.

For example, place `demo.mp4` in the workspace and ask:

> Use codex_video_inspect on demo.mp4 with start 0, duration 5 and fps 1.
> What changes on screen while the speaker is talking?

The tool accepts a relative MP4 path (up to 32 MiB), a start time and duration
in seconds, and a sampling rate of 0.1 to 4 frames per second. Request at most
10 seconds and eight frames per call. Labels indicate requested sample times.
The audio is mono. Missing audio samples do not establish that a scene was silent.

The selected frames and sound go to the active model. Only use clips you can
share with that provider. OpenClaw does not include the audio bytes in its
tool progress or transcript. Codex has its own thread and retention settings.

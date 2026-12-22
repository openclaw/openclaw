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

Options that connect an OpenClaw agent to your own Codex login, threads, and plugins. Part of the [Codex harness](/plugins/codex-harness) guide.

## Share threads with Codex Desktop and CLI

By default each agent has its own Codex home. To let an owner manage the threads you see in Codex Desktop and the Codex CLI, share your home:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: { appServer: { homeScope: "user" } },
      },
    },
  },
}
```

This uses `$CODEX_HOME`, or `~/.codex` when unset, with its login, config, plugins, and threads. It needs the stdio or Unix transport. OpenClaw doesn't pass its own auth profile to Codex. The native login must match the model route:

| Route                | Native login needed                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------------- |
| ChatGPT subscription | ChatGPT. Run `codex login` in that home.                                                                    |
| API key              | API key. Run `codex login --with-api-key` in that home, or use `homeScope: "agent"` with your OpenClaw key. |

Stored OpenAI profiles can stay. List them with `openclaw models auth list --provider openai`, and remove one with `openclaw models auth logout <profileId> --yes`.

Owners can manage native threads with [`codex_threads`](/plugins/codex-harness/auth#manage-native-threads). A fork attaches to the current session and appears in native lists after its first message. To archive, confirm that the thread is closed everywhere else.

<Warning>
Don't use the same thread at the same time from two separate Codex processes. They don't coordinate writes. Fork it instead.
</Warning>

The sidebar's session list is separate from this setting. See [Session catalog](/plugins/codex-harness/supervision).

<a id="use-an-existing-local-configtoml" />

## Use an existing local config.toml

To reuse your `config.toml`, login, and threads without copying anything, connect to the Codex daemon that already runs on the same macOS or Linux host. If you use Codex's standalone installation and the daemon isn't running, start it. The command is safe to repeat and prints the socket path:

```bash
codex app-server daemon start
```

For other installations, use the socket of the app-server you already run. Then add:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          appServer: { transport: "unix", homeScope: "user" },
          supervision: { enabled: true },
        },
      },
    },
  },
}
```

The default socket is `$CODEX_HOME/app-server-control/app-server-control.sock`, so the Gateway and the daemon must use the same Codex home. For another socket, set `appServer.url` to `"unix:///absolute/path/to/codex.sock"`. OpenClaw never starts or stops the daemon.

To use the model from your `config.toml`, open a stored or idle session from the **Codex** sidebar and send a message. The new chat keeps Codex's own model choice; check it with `/codex binding`. Ordinary OpenClaw chats still use their OpenClaw model. See [branching behavior](/plugins/codex-supervision#branch-from-a-local-session).

If a turn reports a session policy handoff failure, finish native work in that thread, close its other views, then reconnect and retry. Other threads can keep running.

An existing supervised chat keeps the web search setting it was created with. To get newer search support, create a new branch from the **Codex** sidebar.

### Credentials and account ownership

| Aspect                | Shared Codex daemon (Unix, user home)        | OpenClaw-managed login (stdio, agent home)                                                 |
| --------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Login source          | The Codex account in that `CODEX_HOME`       | The selected OpenClaw OAuth profile                                                        |
| Credential storage    | Codex's own store, such as a file or keyring | OpenClaw's store. Codex gets a short-lived access token in memory, never the refresh token |
| Token refresh         | Codex                                        | OpenClaw                                                                                   |
| Gateway environment   | Doesn't change the running daemon            | Clears `CODEX_API_KEY`, `OPENAI_API_KEY`, and `CODEX_ACCESS_TOKEN` for the Codex process   |
| CLI and Desktop login | Shared                                       | Untouched; the agent uses `<agentDir>/codex-home`                                          |

- A stored OpenClaw profile is never a fallback for a chat that uses the native login. Fix native sign-in problems in Codex.
- **A model-locked chat isn't locked to an account.** If you change the daemon's login, every chat and client on that daemon can change account. Check the account before you send more work.
- For separate accounts, use ordinary agent-scoped sessions with explicit account selection. Shared profiles are still shared. See [Auth credential semantics](/auth-credential-semantics#agent-copy-portability) and [Per-person model accounts](/concepts/multi-user#per-person-model-accounts).

This covers the Codex connection only. For commands that Codex runs, see [Auth and environment isolation](/plugins/codex-harness/auth).

## Supervise Codex sessions

The plugin can list Codex sessions from the Gateway computer and paired nodes, and continue a stored or idle one in OpenClaw. See [Supervise Codex sessions](/plugins/codex-supervision) for setup and [Codex thread bindings](/plugins/codex-harness/threads) for the rules.

## Native Codex plugins

`codexPlugins` makes Codex's own plugins and apps available in Codex harness sessions. It has no effect on other harnesses, normal OpenAI runs, or ACP conversations.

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

After you change `codexPlugins`, use `/new` or `/reset`, or restart the Gateway. Existing threads keep their apps.

OpenClaw installs a new plugin only when an owner or `operator.admin` authorizes it; the model can't. Your Codex account and, for Business and Enterprise/Edu, workspace app controls still apply. See [Using Codex with your ChatGPT plan](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan). For setup, destructive actions, and diagnostics, see [Native Codex plugins](/plugins/codex-native-plugins).

## Computer Use

Codex controls the desktop through its own `computer-use` MCP server; OpenClaw prepares it and checks that it is available. See [Codex Computer Use](/plugins/codex-computer-use).

To turn it off for an agent or conversation, set `tools.deny: ["computer"]`. It applies from the next turn, and other tools stay. See [Computer Use and restricted turns](/plugins/codex-harness/restricted-turns#deny-computer-use).

## Rich MCP forms

Codex tools can ask for input with a form. OpenClaw accepts the `openaiForm` variant for `openai/elicitation/create` and the older `openai/form` variant.

- **Permission mode:** use a mode that prompts, such as Guarded or Workspace. With Full access, Codex can decline a form before OpenClaw receives it.
- **Limits:** 12 fields, 64 choices for each field, and 16 custom array entries. A form that is over a limit, invalid, or needs an unavailable operation is refused in full, with an explanation. See [form and URL limits](/plugins/codex-harness/permissions#mcp-forms-and-urls) for ordinary MCP forms.
- **Images:** base64 thumbnails appear in the Control UI. HTTPS images appear as a link and aren't loaded automatically.
- **Suggestions:** text fields accept your own answer. Lists accept one custom entry for each line.
- **Resources:** selecting a resource returns its URI, not its title. Fields accept the deprecated `type: "file"` alias. Uploads and previews work only when the form's MCP server supports them.

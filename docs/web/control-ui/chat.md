---
doc-schema-version: 1
summary: "Composer controls, transcript rendering, side chat, and hosted embeds"
read_when:
  - Using the composer, tool cards, or session panels
  - Finding and installing capabilities from chat
  - Rendering tables, LaTeX math, Mermaid diagrams, or hosted embeds
  - Adjusting transcript layout or message width
title: "Chat"
sidebarTitle: "Chat"
---

Use Chat to talk to your agent, follow its work, and open files, terminals, and other
panels beside the conversation.

If your role or the session does not let you send messages, the composer is disabled and
shows the reason. Your draft stays in place.

<Warning>
Making a session public asks **Make this session public?** first. Check the conversation
and images for private information. Turning public access off later cannot recall copies
that people already downloaded.
</Warning>

## Goals, questions, and recovery

- **Goals:** a goal belongs to a session. Saving an edited goal does not start a reply. Replacing its objective interrupts the current reply and resumes with the new one. If an update is unconfirmed, use **Check outcome** before you change it again.
- **Questions:** number keys select an answer in an expanded question. If sending fails, your answer stays as a draft. Questions from a child session also appear above this chat's composer, marked **Asked by**.
- **Approvals:** under **Command approval needed**, review the command and **Request details**, then choose **Allow once**, **Always allow** when offered, or **Deny**. This needs approval access.
- **Model changes:** a system notice tells you when a fallback model takes over.

### Conversations stopped for review

**Session paused as a precaution** means the model provider stopped the conversation.
Select **Review findings** to see why. If you can continue, select **Acknowledge findings
and continue**, then retry each held message. See
[misalignment precautions](/concepts/model-failover#misalignment-precautions).

## Composer

<a id="desktop-message-input" />
<a id="mobile-composer" />

### Send shortcuts

Choose **Settings → Appearance → Chat → Send shortcut** to control desktop submission (Windows, macOS, Linux):

| Send shortcut      | Submit a message                                | Add a line break     |
| ------------------ | ----------------------------------------------- | -------------------- |
| **Enter**          | Enter                                           | Shift+Enter          |
| **Cmd/Ctrl+Enter** | Cmd+Enter on macOS; Ctrl+Enter on Windows/Linux | Enter or Shift+Enter |

- While the agent works, **Cmd/Ctrl+Enter** with **Enter** selected does the opposite follow-up action for that message. See [Follow-ups while the agent is working](#follow-ups-while-the-agent-is-working).
- With a Chinese, Japanese, or Korean input method, the Enter that confirms your text does not send.
- On phones and tablets, Return adds a line break. Use the **Send** button.
- With the caret at the start, ArrowUp recalls earlier prompts and ArrowDown returns to your draft.

### Slash commands

Type `/` to open the command menu. `/help` lists **Available commands**.

| Command                           | Effect                                                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/steer <message>`                | Guides the current reply. An idle session starts a normal turn. See [Steer](/tools/steer).                                                              |
| `/redirect <message>`             | Restarts the reply with a new message.                                                                                                                  |
| `/followup <message>`             | Requests a separate turn, for example when a shared chat rejects a steer.                                                                               |
| `/clear`                          | Clears the conversation.                                                                                                                                |
| `/new`                            | Creates and opens a fresh dashboard session. With `session.dmScope: "main"` and the agent's main session as parent, it resets the main session instead. |
| `/reset`                          | Resets the current session in place.                                                                                                                    |
| `/stop`                           | Stops the current run (see [Stop and abort](#stop-and-abort)).                                                                                          |
| `/btw`, `/side`                   | Opens [Side chat](#side-chat); add a question to send it there.                                                                                         |
| `/subagents list\|info\|log <id>` | Inspects child runs. See [Sub-agent slash command](/tools/subagents/slash-command).                                                                     |

### Attachments and media

Select **+** beside the composer to attach images, videos, and other files.

- **Camera** takes a photo, directly on Android or with a preview on desktop.
- A paste longer than 1,000 characters into a draft that already has text becomes a card. Its text is added to your message when you send. **Show in text field** puts it back in the draft; **X** discards it.
- Drag a session from the sidebar into the composer to reference it as a [session link](#session-links-in-messages). This does not grant access: the agent can read it only if its session tools already allow it.

#### Compress to fit

If a video is too large, choose **Compress to fit**. Your browser makes a smaller local
copy, at most 1920 pixels on the longest edge and 30 fps. Nothing uploads until you send.
If compression fails, trim the video, choose a smaller file, or use another browser.

#### Video preparation compatibility

The browser creates MP4 (H.264 video, AAC audio) when it can, otherwise WebM (VP9, Opus).
Some recordings cannot be converted even though they play, for example iPhone videos with
an extra spatial audio track. HDR and spatial audio may be lost. See
[Mediabunny's format and codec guide](https://mediabunny.dev/guide/supported-formats-and-codecs).

### Comments on selected text

Highlight text in a message to attach it to a message:

- **Add to chat** adds the passage to your draft with an optional comment.
- **Ask in side chat** opens [Side chat](#side-chat) with the passage quoted.
- **New session** starts a session with the passage quoted and linked to its source.

Click a comment's marker to edit or delete it. **Remove all comments** cannot be undone.

### Emoji shortcodes

Type a colon and an emoji name, such as `:smi`, for suggestions. Enter or Tab inserts one,
and Escape closes the list. Code and URLs are not changed.

### Composer predictions

Turn on **Settings → Labs → Composer predictions** (off by default) to see a suggested
next message in the empty composer. Press **Tab** to copy it into your draft. It is never
sent automatically.

Each prediction is an extra model request, so it adds usage and cost. The Labs model
selector chooses **Utility model** (default), **Session model**, or **Default model**.

### Composer capability menu

The **+** menu lists attachment choices first, then session capability controls:

- **Skills** enables or disables individual skills for this session.
- **Plugins** enables or disables configured MCP servers for this session. Select a server marked **Needs attention**, then **Show details**, to read the error. Expand a server to turn individual tools on or off. Tools in Codex sessions do not appear here.
- **Web search** toggles managed web search plus native OpenAI and Codex search. When `tools.web.search.enabled` is `false`, it stays off.
- **Plugins → Manage plugins** opens the Plugins page. Administrators can select **Add MCP server**: **This session** saves the definition globally but disabled, enabled only here; **Everywhere** saves it enabled globally. See [Connect MCP servers](/tools/mcp).

Changes apply to this session from the next run. Everything else follows agent or global configuration. **+ → Tools for this session** shows your choices, and **Restore tool defaults** clears them.

### Model picker

The model and thinking pickers change this session only. A change during a reply applies to the next message.

- Hover a row to star it. Drag to reorder, or use **Alt+Arrow**. **/** focuses search, and **1–9** selects an option.
- Provider headings show **API**, a plan name, or **Subscription**. Expand **Account** to choose a saved account for the provider. See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts).
- To limit the picker, set `agents.defaults.modelPolicy.allow` (entries can be `provider/*`). Without it, the picker shows your configured models and providers with working credentials. `agents.defaults.models` does not limit it.
- When a model can run in several runtimes, **Runs on** chooses one.
- If sending is blocked because credentials are missing, go to **Models → Connect provider**. If the picker shows **Models unavailable**, open it to retry.

### Context breakdown

The ring beside the model picker shows how full the context is, tokens used by the latest
run, and your plan quota or estimated cost. Select **View context** for a breakdown by
messages, workspace memory, tool schemas, skills, and system prompt. The sizes are
estimates.

**Compact** frees space by summarizing older messages. It keeps your draft. You need
permission, and no run can be active.

If the provider reports how long its prompt cache lasts, the Usage table shows **Prompt
cache**, such as `warm for 2:30` or `expired`. `/usage` reports the same.

### Send a recording

In a local workspace, choose a model marked **Audio input** and drop a WAV or MP3 file
into the main chat or New session. The badge describes the model, not the current session.
Remote workspaces, sessions that run the model on a worker, and setups that require a cloud
worker profile cannot send the recording directly to the model.

When you start a session in an existing device folder, remove all attachments first.
Once the chat is open, it accepts only images, and only if the model can read them.
For a recording, refer to the path of a file already in the device folder instead.

Where uploads are allowed, the normal attachment limits still apply. Only recordings
recognized as WAV or MP3 count toward the 16 MiB audio limit per message. Other audio
formats use [ordinary file handling](/nodes/audio). If the WAV and MP3 recordings together
exceed 16 MiB, Chat rejects the entire message when it includes a microphone clip.
Without a microphone clip, Chat uses ordinary file handling instead, as it does when the
session cannot send audio directly to the model.

To record with the microphone, turn on **Settings → Labs → Audio recordings** (off by
default):

- **Record audio** starts a clip. **Send** it while recording, stop to review it first, or press **Escape** to discard it.
- If the model does not support audio, you get **Dictation** instead, which turns speech into text you can edit.

With audio input, the model gets the sound and your typed text, not the captions. Choose who creates captions
in **Settings → Talk → Voice notes**. **Automatic** can use a local transcriber.

Providers can set lower audio limits.
Older clips may be left out of later requests. If a clip may not have been sent, it stays playable but is
not included with later messages; send it again if you need it.

### Voice dictation

With **Audio recordings** off, the microphone always dictates. Click it to start, click
again to keep the text, or press **Escape** to discard it. Choose the input under
**+ → Microphone options**. Mobile browsers may stop recording in the background.

If the connection drops while you dictate in an existing chat, reopen the chat in the same
browser and account within 30 minutes to get the text back. It does not survive a Gateway
restart.

<a id="talk-mode-browser-realtime" />

### Talk mode

In an empty composer, select the waveform to start a spoken conversation. While the agent works, use **Tap to talk** in the microphone menu. You cannot dictate at the same time. If Talk is unavailable, the microphone menu shows what is missing.

| Config key                              | Purpose                                                                                |
| --------------------------------------- | -------------------------------------------------------------------------------------- |
| `talk.realtime.provider`                | Realtime voice provider, such as `"openai"` or `"google"`.                             |
| `talk.realtime.providers.openai.apiKey` | OpenAI Platform key. Falls back to an `openai` API-key profile, then `OPENAI_API_KEY`. |
| `talk.realtime.providers.google.apiKey` | Google Live API key.                                                                   |

GPT-Live uses a ChatGPT sign-in before an OpenAI Platform API key. The browser never receives your provider key or token. Set the provider, model, and voice in **Settings → Communications → Talk** (requires `operator.admin`). See [Talk mode](/nodes/talk).

- If the selected microphone fails, **Use System default for this call** tries the system default without changing your preference.
- You can turn status chimes off under **Settings → Talk → Status chimes**.
- **Video Talk** works with OpenAI Platform Realtime WebRTC and Google Live (GPT-Live is audio-only). Camera frames go directly from the browser to the provider, never through the Gateway.

<a id="chat-behavior" />

## Transcript

### History and loading

Scroll up or select **Show earlier** to load older messages. You can type and send while
history loads. Most slash commands wait for it; `/stop` and `/approve` do not.

Very large messages may be replaced with `[chat.history omitted: message too large]`. Long
tool output shows its first 2,000 characters; choose **Show full output** for the rest.

### Tool activity

Tool calls are grouped into rows such as **Read files, ran commands**. Expand a row to see
inputs, outputs, and errors.

A tool shows **Running**, then its outcome. **Outcome unknown** means OpenClaw could not
confirm the result, so check before you repeat the action.

After a reply from an OpenAI model, the work folds into one **Worked for…** line above the
answer. Other models keep it in place.

#### Inline command trail

Choose **View → Inline command trail (this browser)** in the session menu to show compact command, read, and search rows in conversation order while work runs. Expand a row for details. If the trail does not load, turn it off and on.

### Subagents and handoffs

While sub-agents run, the working indicator shows how many, such as **3 subagents
running**. Select it to open the **Subagents** panel. Select a sub-agent's row under the
reply to open its transcript.

**Waiting for subagents**, **Waiting for a background command**, or **Waiting for a
message** means the agent paused and continues by itself when the result arrives. A
**Resumed** line marks that point.

<a id="abort-partial-retention" />

### Failures and recovery

When a reply fails, a card explains why and offers what you can do:

| Action                   | Effect                                                                    |
| ------------------------ | ------------------------------------------------------------------------- |
| **Try again**            | Continues without sending your prompt again.                              |
| **Choose another model** | Lets you pick another model.                                              |
| **Open Models**          | Opens the provider's settings. It does not sign in or change credentials. |
| **Check status**         | Looks up the current state of the reply.                                  |

- After a usage limit, keep the chat open to retry your message once at the provider's reset time. **Cancel**, **Stop**, Escape, `/stop`, or switching models cancels the retry.
- If the conversation changed before your message ran, select **Refresh**, then send again. Your draft is kept.
- Partial replies are kept and marked **Interrupted**. If you see a save warning, copy any text you want to keep.
- Unarchive a session to continue it.

### Chat transcript layout

Your messages are on the right, and assistant and tool output is on the left. In shared
sessions, other people's messages show their avatar and name. **Replying to** and **From**
rows link to the original message or session.

- The chat follows new content while you are near the end. Scroll up to stop following; select **Latest** to resume.
- On wide desktop panes, marks in the left margin jump to each message.
- **Ctrl+F** (**Cmd+F** on Mac) searches the conversation, including closed sections. Escape closes it.
- **Settings → Labs → Speech bubbles** (off by default) turns on bubble view. **View → Speech bubbles** in the session menu changes one conversation.

#### Chat message width

Set the width under **Settings → Appearance → Chat → Message width**, for example `960px`, `82%`, or a CSS expression such as `min(...)` or `clamp(...)`. It applies to this browser. **Reset** restores the default.

### Collaborator drafts

In a shared session, another person's in-progress message appears as a temporary preview, labeled **is typing…** and then **Draft**.

### Reactions

Hover a message and select **Add reaction**. Choose **…** for any emoji. Select a reaction to add or remove yours; hover it to see who reacted. You need permission to send or suggest. See [Multi-user reactions](/concepts/multi-user#reactions).

## Rendering

### Math rendering

Inline LaTeX uses `\(x^2\)`. Use `$$...$$` or `\[...\]` for display equations. In link labels, `\[text\]` shows literal brackets. Use `\(x^2\)` for math inside a link. Single-dollar text such as `$x^2$` or `$5 or $10` stays ordinary Markdown. A message renders at most 200 expressions. Copying an equation copies its LaTeX.

### JSON in chat

Valid JSON has a **Tree** view and a **Raw** view. **Copy** copies the original source in both.

### Markdown tables

**Copy table** copies tab-separated cells. **Expand table** opens a larger view.

### Mermaid diagrams

A `mermaid` fenced code block renders as a diagram:

````markdown
```mermaid
flowchart LR
  accTitle: Message delivery
  accDescr {
    The Gateway sends each accepted message to a Worker.
    The Worker saves the result in State before delivering the reply.
  }
  Gateway --> Worker
  Worker --> State
```
````

Add a short `accTitle` and a plain `accDescr`. Screen readers use them to describe the
diagram.

Click a diagram, or press **Enter** or **Space**, to open the zoomable viewer. **Diagram
options** switches to the source, and the copy button copies it. A diagram with an error
shows its source. Layout can differ from Mermaid.js. Diagrams cannot run scripts, load
external images, or add CSS.

If no diagrams render, reload the page. If you use a reverse proxy with sign-in, check the
browser's Network panel for blocked or redirected requests to `assets/pele.min-*.js` and
`assets/frame-*.js`. A custom `gateway.controlUi.root` may need cookie-free access to both.

<a id="source-previews-and-copying-code" />

### Code, links, and sources

- **Copy code** copies the exact source.
- Hover an external link for a preview. **Automatically Fetch Link Favicons** controls whether it loads; see [the privacy details](/web/control-ui/security-model#content-security-policy).
- A **Sources** strip lists the pages the agent found or read with `web_search` or `web_fetch`.

### Session links in messages

Links to sessions open in the Control UI and show the session title. A plain link means the
session is missing or you cannot access it.

File references such as `src/utils/foo.ts` open the workspace file. For a file with an
unusual extension, use `./assets/logo.ai` or a Markdown link. Percent-encoded names work
in Markdown links, such as `[Read notes](notes/caf%C3%A9%20note.md)`.

### Image viewing

Select an image to open the zoomable viewer. Use the arrow keys or swipe to move between
images, and Escape to close. Hover an image for **Copy image** and **Download image**,
which saves the original file.

### Video and audio

Select **Play** to watch a video in chat. **Open in new tab** opens the playable version. Download the original from the attachment card. In an audio player, the arrow keys move five seconds.

### Attachments and file previews

| Type                               | Preview                                                                       | Limit                       |
| ---------------------------------- | ----------------------------------------------------------------------------- | --------------------------- |
| Markdown                           | Formatted document; embedded HTML is not executed, remote images not loaded   | 256 KiB                     |
| HTML                               | Sandboxed page with a **Source** switch; cross-origin HTML is download-only   | 2 MiB UTF-8                 |
| CSV                                | Table with first row as headers (all data rows for `text/csv; header=absent`) | 10,000 cells, else raw text |
| Other text, JSON                   | Literal, preserving line breaks                                               | 256 KiB                     |
| PDF (same-origin)                  | Native reader in the side panel                                               | 16 MiB                      |
| AVIF, GIF, JPEG, PNG, WebP files   | Inline image                                                                  | 256 KiB                     |
| External PDF, Office, other binary | Download only                                                                 | —                           |

**View raw text** shows the original source.

HTML previews run isolated from your agent and the dashboard. `gateway.controlUi.embedSandbox`
controls whether scripts run (see [Hosted embeds](#hosted-embeds)). An HTML file can load
images, media, stylesheets, and scripts from its own folder: at most 64 references, 1 MiB
per file, and 4 MiB in total. Fonts, CSS `@import`, and JavaScript modules do not load.

If the file has its own Content Security Policy, the preview works only with this one
(`img-src` and `media-src` may be added as `'none'`, `'self'`, or `'self' data:`):

```text
default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'
```

For files that cannot be previewed, use **Source** and **Download**.

## ClawHub recommendation cards

Ask to find or install a plugin or skill, such as “Find the WhatsApp plugin”, and the agent can show up to three ClawHub cards in the conversation using the `message` tool. With the `coding` tool profile, include `"message"` in `tools.alsoAllow` (for example, `tools: { profile: "coding", alsoAllow: ["message"] }`). See [Tool access configuration](/gateway/config-tools).

Official plugins install in chat. Community plugins and skills install from the card's overview page. Read any [install-policy warnings](/web/control-ui/settings#manage-plugins). **Installed** does not always mean enabled or configured. A ready plugin becomes the default for the tools it serves; the agent says what it replaced and can switch back.

The agent requests cards through `message`:

```json
{
  "action": "send",
  "clawhub": { "query": "whatsapp", "kind": "plugin" }
}
```

| Field    | Description                                                                                                                                                                      |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `query`  | Required search text, unless `plugin` is set.                                                                                                                                    |
| `kind`   | `app`, `plugin`, or `skill`. Omit to check plugins, then skills. `app` matches only official plugins whose title names the app (for example **Gmail for OpenClaw**).             |
| `plugin` | Exact ClawHub package name, such as `@expediagroup/expedia-openclaw`. Cannot be combined with `query` or `kind`. Community plugins show **View details** instead of **Install**. |

Omit `channel` and `target` to reply to the current conversation.

<a id="session-rail-and-side-chat" />

## Side chat

Side chat lets you ask a question beside the current conversation without interrupting it. Open it from **Panels**, with Shift-Command-S (Apple) or Ctrl-Shift-S, or by typing `/btw` or `/side`. Add a question after either command to send it in Side chat.

Side chat starts with the conversation so far, through the last completed reply if the agent is busy. It uses that history as background and answers your question rather than continuing the original task. The original chat keeps its draft and doesn't receive your question or the reply. Select **Show context** to read the earlier messages.

Closing the pane leaves the side chat in the sidebar. Archive it when you're done.

### Session headline

While a session runs, a short status line appears as its headline and in session lists, including iOS and Android. Turn it off or choose the model that writes it in **Settings → Appearance → Sidebar**.

| Config key                          | Type             | Default   | Description                                                                                                                                |
| ----------------------------------- | ---------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `gateway.controlUi.sessionObserver` | boolean          | `true`    | Set `false` to turn session observation off gateway-wide.                                                                                  |
| `agents.defaults.utilityModel`      | string or object | automatic | Utility model or `{ primary, fallbacks }` chain; `""` disables utility tasks. Also settable per agent via `agents.entries.*.utilityModel`. |

## Sessions

### Titles

The utility model names chats from your first message. For a voice recording alone, it uses the first visible reply. Click to rename. Titles can name [worktree](/concepts/managed-worktrees) branches.

### Sidebar

The sidebar lists active sessions by agent and group. Drag a session onto **Pinned** or a custom group. Right-click it to rename, fork, group, archive, or delete it. Alt/Option-click or Shift-click selects several. Archiving stops active work first. You cannot archive an agent's main session. See [Sessions and sidebar](/web/control-ui/sessions-and-sidebar).

### Search

- **⌘K** (Mac) or **Ctrl+K** opens the command palette, which searches sessions across configured agents.
- The **Sessions** page (`/sessions`) quick filter searches titles and other details. **Search transcripts** searches message content.

### Rewind, fork, and versions

Right-click one of your messages for **Rewind to here** or **Fork from here**:

- **Rewind** (`sessions.rewind`, `operator.admin`) returns the session to just before that message and puts its text back in the composer. Only chat context rewinds: files and other side effects are not reverted.
- **Fork** (`sessions.fork`, `operator.write`) creates a new session from the history before that message and seeds its composer.
- Both need an idle agent. Neither works in sessions owned by an external agent harness.

Earlier branches are preserved. Open **Versions** from the session **⋯** menu (or **Details → Versions** on mobile) to switch back (`sessions.branches.list`, `operator.read`; `sessions.branches.switch`, `operator.admin`).

### New session

On the New session page, **Cmd/Ctrl+Shift+Enter** starts the session in the background, with a completion notice.

### Split view

Open the session **⋯** menu and select **Open split view**, or drag a session from the sidebar into the chat. **View** splits a pane right or down. **Close pane** closes only that view, not the session.

Agents with the `screen` tool can change panes and panels in the browser that requested the turn; see [Screen](/tools/screen).

## Panels and Details

**Panels** in the header opens Files, Terminal, Browser, Processes, Subagents, and Side chat beside the conversation. On desktop, **Panel position** docks the panel left, right, or below. See [Panels and docks](/web/control-ui/panels).

### Session details

**Details** shows the environment, context, people, pull requests, sub-agents, automations,
outputs, and task progress. On wide panes it opens automatically. On mobile, tap the
conversation title.

In shared sessions, hover over or select the message bubble to see how many messages each
person sent. Older sessions may have incomplete counts.

Task progress cards show the current step. To turn them off, use **Settings → Appearance →
Chat → Show task progress cards**. Hiding a card does not stop the work. See
[Task progress cards](/tools/progress-card#where-the-card-appears).

### Files

The **Files** tab (⇧⌘B) lists thread files, project files, and artifacts. Select one to open
it. Markdown, HTML, and desktop SVG files also have a **Preview**.

With `operator.admin`, **Edit file** lets you change a workspace file of up to 256 KiB;
save with Cmd/Ctrl-S. If the file changed meanwhile, choose **Reload** or **Overwrite**.
**Overwrite** replaces the other change.

### Review

**Changes** in **Details → Environment**, or **Code changes** on a pull request, shows a diff for each file. You can switch between all changes, uncommitted work, and single commits. Binary and very large files show statistics only. API clients use `sessions.diff`; pass `poll: true` and retry responses marked `computing: true`.

### Pull requests and CI monitoring

For GitHub sessions, **Details → Pull requests** lists PRs for the session's working branch, with status, **Checks** (per-job steps for GitHub Actions), and **CI monitoring**. If GitHub limits requests, the last known status stays with a warning.

**Environment** shows the branch, diff counts, and **Create PR**; its menu lists accounts under **Publish as**. Publication requires an explicit request, an idle workspace, and write access. See [Publish with your account](/concepts/user-model#publish-with-your-account).

**CI monitoring** offers **Auto-fix CI & address comments**, **Auto-merge when ready**, and **Auto-archive on merge or close**. Each creates an automation that checks the PR every five minutes and uses model tokens. Auto-merge respects required reviews and checks. You need permission to manage automations.

### Subagents and Processes

**Subagents** lists child sessions, including swarm workers. See [Sub-agents](/tools/subagents#watch-progress).

**Processes** lists the conversation's background exec commands with status, elapsed time, and exit codes. Select one to read its output tail; **Stop** ends that process.

## Hosted embeds

Assistant messages can render hosted web content inline with the `[embed ...]` shortcode. `gateway.controlUi.embedSandbox` sets the iframe sandbox policy:

<Tabs>
  <Tab title="strict">
    Disables script execution inside hosted embeds.
  </Tab>
  <Tab title="scripts (default)">
    Allows interactive embeds while keeping origin isolation; usually enough for self-contained browser games/widgets.
  </Tab>
  <Tab title="trusted">
    Adds `allow-same-origin` on top of `allow-scripts` for same-site documents that intentionally need stronger privileges.
  </Tab>
</Tabs>

```json5
{
  gateway: {
    controlUi: {
      embedSandbox: "scripts",
    },
  },
}
```

<Warning>
Use `trusted` only when the embedded document genuinely needs same-origin behavior. For most agent-generated games and interactive canvases, `scripts` is the safer choice.
</Warning>

Absolute external `http(s)` embed URLs are blocked by default, except [YouTube videos](#youtube-videos). Set `gateway.controlUi.allowExternalEmbedUrls: true` to allow other third-party pages.

Widgets from the [`show_widget`](/tools/show-widget) tool follow the same setting. In `strict` mode they stay visible, but their scripts do not run.

### YouTube videos

```text
[embed url="https://www.youtube.com/watch?v=VIDEO_ID" title="Trailer" /]
```

The Control UI shows a thumbnail and **Play** button; the player loads only after you press **Play**. **Open on YouTube** stays available. Supported links include `youtube.com/watch?v=...`, `youtu.be/...`, `shorts`, `live`, and `embed` URLs, and `youtube-nocookie.com/embed/...`.

YouTube cards work regardless of `gateway.controlUi.allowExternalEmbedUrls`. With `embedSandbox: "strict"`, the card offers only the watch link. Thumbnails load from `i.ytimg.com` and the player from `www.youtube-nocookie.com`, which receives only the Control UI origin as referrer. [Public conversation links](/web/urls#public-session-transcripts) show a plain link.

## Stop and abort

- **Stop** and `/stop` end the current turn and its sub-agents. Your draft and queued messages are kept. Plain text `stop` is a normal message.
- You can stop your own work from any browser or device. Owning or joining a conversation does not let you stop another person's work.
- After a stop, **Queue paused** offers **Resume** and **Clear paused**.
- If Stop could not end every sub-agent, check `/subagents list`. See [Sub-agent stopping](/tools/subagents#stopping).

### Follow-ups while the agent is working

- **Queue** waits until the reply ends.
- **Steer** gives the agent your message after its current step.

Choose the default in **Settings → Appearance → Chat → Follow-ups while the agent is
working**. You can steer, edit, or reorder queued messages above the composer. With a **Can
send** invitation, your messages always wait their turn.

<a id="send-and-history-semantics" />

## Delivery and Gateway API

- A dimmed message has not reached the agent yet. **Waiting for reconnect** means you’re offline. For **Not sent**, choose **Retry** or **Discard**. See [Offline and reconnect](/web/control-ui/offline-and-reconnect).
- `chat.send` is non-blocking: it returns `{ runId, status: "started" }` and streams through `chat` events. Re-sending with the same `idempotencyKey` returns the cached acknowledgment, `{ runId, status: "in_flight" }`, or `{ runId, status: "ok" }`; reusing it with different content returns `chat-request-conflict`.
- `chat.history` strips directive tags (such as `[[reply_to_*]]`), plain-text tool-call XML, model control tokens, and `NO_REPLY`-only answers. See [WebChat](/web/webchat).
- `chat.message.get` fetches a full transcript entry by `sessionKey`, `agentId`, and `messageId`.
- `chat.inject` appends an assistant note and broadcasts a `chat` event without an agent run or channel delivery.
- `chat.abort` with `{ sessionKey }` (no `runId`) aborts authorized active runs for the session, including queued runs and active channel replies, and cancels their children.
- Aborted partial assistant text is persisted with abort metadata when buffered output exists.

## Run transcripts

Select **View transcript** under **Automations → Run history** to read an exact run's recorded messages and tool calls, even after its temporary session is removed. Text blocks are cut at 8,000 characters.

## Related

- [Panels and docks](/web/control-ui/panels)
- [Sessions and sidebar](/web/control-ui/sessions-and-sidebar)
- [Slash commands](/tools/slash-commands)
- [WebChat](/web/webchat)

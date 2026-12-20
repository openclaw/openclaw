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

Session sharing distinguishes owners, members, and viewers. A read-only session does not grant permission to send messages. Public sharing asks **Make this session public?** before publishing. Review the conversation and images for private information: disabling public access cannot recall downloaded copies.

When your role or session policy blocks messages (sandbox requirements, shared-session write restrictions, or read-only operator access), the composer is disabled and shows the reason. Your draft stays in place.

## Goals, questions, and recovery

- A goal belongs to a session. Saving an edited goal does not start a reply. Replacing its objective during a reply interrupts that reply, updates the objective, and resumes the goal. Starting a new goal after the current one is complete asks you to confirm; confirming starts a fresh goal with new usage accounting. A completed goal is read-only.
- An answer that cannot be sent keeps its draft for retry. For an unconfirmed goal update, use **Check outcome** before changing it.
- In an expanded optional question, the displayed number shortcuts select an answer.
- When a direct child session (for example one started with `sessions_spawn`) asks with `ask_user`, its question also docks above this chat's composer, marked **Asked by** with a link to the child. Answering from either session resolves the same question.
- When a command needs your approval, the session shows **Command approval needed**. Review the command and **Request details**, then choose **Allow once**, **Always allow** when offered, or **Deny**. Recording a decision requires approval access.
- Chat shows a system notice when it switches to a fallback model or returns to the selected model, naming both models and the reason when recorded.

### Conversations stopped for review

**Session paused as a precaution** means the provider stopped the conversation as a misalignment precaution. Chat holds sends, queued input, and Talk. **Review findings** opens the explanation; when continuation is supported, select **Acknowledge findings and continue**. Queued messages stay held: retry each one separately. Otherwise the conversation remains stopped. See [misalignment precautions](/concepts/model-failover#misalignment-precautions).

## Composer

<a id="desktop-message-input" />
<a id="mobile-composer" />

### Send shortcuts

Choose **Settings → Appearance → Chat → Send shortcut** to control desktop submission (Windows, macOS, Linux):

| Send shortcut      | Submit a message                                | Add a line break     |
| ------------------ | ----------------------------------------------- | -------------------- |
| **Enter**          | Enter                                           | Shift+Enter          |
| **Cmd/Ctrl+Enter** | Cmd+Enter on macOS; Ctrl+Enter on Windows/Linux | Enter or Shift+Enter |

- With **Enter** selected and an active run, Cmd/Ctrl+Enter submits the opposite follow-up action for that message (see [Stop and abort](#stop-and-abort)).
- With a Chinese, Japanese, or Korean input method, Enter that confirms a composition stays with the input method. Finish composing, then send. Choose **Cmd/Ctrl+Enter** if you prefer plain Enter to add a line.
- On iPhone, iPad (including desktop mode), and Android, Return adds a line break; use the **Send**, **Start**, **Ask**, or queued-edit save button. Keyboard modifiers do not submit.
- With the caret at the start, ArrowUp recalls earlier prompts and ArrowDown returns to your draft.

On phone-sized layouts only, an empty unfocused composer collapses to one line; focusing it expands it.

### Slash commands

Type `/` to open the command menu. `/help` lists **Available commands**.

| Command                           | Effect                                                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/steer <message>`                | Guides the current reply. Shows **Steered.** when applied immediately; an idle session starts a normal turn. See [Steer](/tools/steer).                 |
| `/redirect <message>`             | Restarts the reply with a new message. Shows **Redirecting…**, then **Redirected.**                                                                     |
| `/followup <message>`             | Requests a separate turn, for example when a shared chat rejects a steer.                                                                               |
| `/clear`                          | Clears the conversation.                                                                                                                                |
| `/new`                            | Creates and opens a fresh dashboard session. With `session.dmScope: "main"` and the agent's main session as parent, it resets the main session instead. |
| `/reset`                          | Resets the current session in place.                                                                                                                    |
| `/stop`                           | Stops the current run (see [Stop and abort](#stop-and-abort)).                                                                                          |
| `/btw`, `/side`                   | Opens [Side chat](#side-chat); add a question to send it there.                                                                                         |
| `/subagents list\|info\|log <id>` | Inspects child runs. See [Sub-agent slash command](/tools/subagents/slash-command).                                                                     |

Command failures explain what failed and what to try next, for example “Couldn’t load model details. Try again.” for `/model`, followed by the diagnostic.

### Attachments and media

Select **+** beside the composer for attachments and session capabilities. Chat accepts images, videos, and other files; non-image files appear in history as attachment links. Use **Remove attachment** to drop a staged file.

- **Media** selects images and videos together where the browser supports it. iPhone and iPad Safari use one **Add attachment…** row with Safari's native source menu. Image-only composers reject video.
- **Camera** on Android Chrome, Edge, Firefox, and Samsung Internet opens the device capture input directly. Desktop browsers show a preview, capture, and retake flow.
- A paste longer than 1,000 characters into a draft that already has text becomes a pasted-text card. When you send, its exact text is appended to your message (no file upload). **Show in text field** returns it to the draft; **X** discards it.
- Drag a session from the sidebar into the composer to reference it as a [session link](#session-links-in-messages). This does not grant access: the agent can read it only if its session tools already allow it.

#### Compress to fit

When a video exceeds the attachment limit or remaining batch budget, select **Compress to fit** to prepare a smaller copy on your device. Nothing uploads until you send. The copy keeps the displayed orientation, limits the longest edge to 1920 pixels and the frame rate to 30 fps, and must fit the per-file and batch limits. The original file is never changed. On failure, the card offers **Retry compression**; removing the file cancels preparation. If it still fails, trim the video, choose a smaller file, or try another browser.

#### Video preparation compatibility

Compression is local pre-upload preparation, separate from the Gateway's [playback renditions](/nodes/media-playback#lazy-playback-renditions). A playable original does not prove that the browser can compress it.

| Output | Video | Audio, when present | MIME         | Extension |
| ------ | ----- | ------------------- | ------------ | --------- |
| MP4    | H.264 | AAC                 | `video/mp4`  | `.mp4`    |
| WebM   | VP9   | Opus                | `video/webm` | `.webm`   |

The worker prefers MP4 when the browser's H.264 (and AAC, for audio) encoders are available, otherwise WebM. It requires exactly one video track, a finite duration, and a conversion that discards no tracks, so a recording with an extra unsupported audio track (such as APAC spatial audio) can be refused even when its video and AAC tracks decode. Conversion is not lossless; HDR and spatial audio are not guaranteed to survive. See [Mediabunny's format and codec guide](https://mediabunny.dev/guide/supported-formats-and-codecs).

### Comments on selected text

Highlight text in a message to attach it to a message:

- **Add to chat** stages the passage with an optional comment in the main composer. Enter saves; Shift+Enter adds a line. Saving does not send.
- **Ask in side chat** opens [Side chat](#side-chat) with the passage quoted. With the Home agent sidebar open beside another chat, this becomes **Add to Home agent**.
- **New session** opens the launcher with the passage attached; starting the session sends it as a quote with a link back to its source.

Click a saved comment's marker to edit or delete it; the comment count offers **Remove all comments** (not undoable). Sent passages appear as quotes followed by your comment.

### Emoji shortcodes

Type a colon and an emoji name, such as `:smi`, for suggestions; Enter or Tab inserts, Escape dismisses. A complete shortcode such as `:smile:` becomes the Unicode emoji. Code, URLs, escaped shortcodes, and unknown names stay literal.

### Composer predictions

Enable **Settings → Labs → Composer predictions** (off by default) to show a suggested next message as muted text in an empty composer after a reply finishes. Press **Tab** to copy it into your draft; it is never sent automatically. **Escape** or typing dismisses it. Read-only, imported, and incognito conversations do not show predictions.

The Labs model selector offers **Utility model** (default), **Session model**, or **Default model**. Each prediction is one extra tool-free model request using up to 16 recent messages and the final reply, so it adds usage and cost. An unavailable model skips the suggestion.

### Composer capability menu

The **+** menu lists attachment choices first, then session capability controls:

- **Skills** enables or disables individual skills for this session.
- **Plugins** enables or disables configured MCP servers for this session. Select a server marked **Needs attention**, then **Show details**, to read the error. Expand a server to toggle individual tools once a run has discovered them. Sessions on the Codex harness keep MCP connections inside Codex, so their tools do not appear here.
- **Web search** toggles managed web search plus native OpenAI and Codex search. When `tools.web.search.enabled` is `false`, it stays off.
- **Plugins → Manage plugins** opens the Plugins page. Administrators can select **Add MCP server**: **This session** saves the definition globally but disabled, enabled only here; **Everywhere** saves it enabled globally. See [Connect MCP servers](/tools/mcp).

These are sparse session overrides: anything without an override inherits agent or global configuration, applied when the next run starts. **+ → Tools for this session** shows your saved choices; **Restore tool defaults** clears them. Read-only operators cannot change them.

### Model picker

The model and thinking pickers patch the active session (`sessions.patch`) as persistent overrides. Changing them during a reply does not interrupt it; queued messages that have not started use the new choice.

- Hover a row to star it as a favorite. Reorder favorites, providers, and models by dragging or with **Alt+Arrow** keys. **/** focuses search; **1–9** selects an option.
- Provider headings show **API**, a plan name, or **Subscription**. Expand **Account** to choose a saved account for the provider; in New session this applies only to that session. See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts).
- If `agents.defaults.modelPolicy.allow` is non-empty, it drives the picker (including `provider/*` entries). Otherwise the picker shows the selected primary, fallback, utility, and tool models plus providers with usable auth; `agents.defaults.models` neither restricts nor adds entries. The full catalog is available through `models.list` with `view: "all"`.
- For catalog-backed OpenAI models, the effort picker offers **Off** only when the model supports disabled reasoning.
- Mistral Vibe, GitHub Copilot CLI, OpenCode ACP, and Qwen Code share a tab with their provider, each keeping its own models and settings. For models with several runtimes, **Runs on** chooses one.
- Chat and New session block sending when the Gateway reports missing provider credentials (pointing to **Models → Connect provider**) or a confirmed authentication failure. If a New session model lookup takes over 30 seconds, controls show **Models unavailable**; open the picker to retry.

### Context breakdown

The ring beside the model picker shows context usage, latest-run tokens, and the provider's plan quota or estimated cost. Select **View context** for a breakdown of messages, workspace memory, tool schemas, skills, and system prompt. Sizes are character-based estimates from the last matching run, not the provider's tokenizer. **Tools loaded on use** lists potential schema sizes for catalog tools without adding them to usage.

The Context panel shows remaining space and reserve when a prompt budget is known (estimates, not an exact compaction point). **Compact** runs compaction when you have permission and no run is active; it keeps your draft.

When the provider reports a prompt cache lifetime, the Usage table shows **Prompt cache**: `warm for 2:30`, `warm until 2:31 PM` (over five minutes left), `expired`, or `—` during a run. `/usage` reports the same.

### Send a recording

Turn on **Settings → Labs → Audio recordings** (off by default). In Chat or New Session, click the microphone and speak. Select **Send** while recording to send the clip, or click the microphone again to stop and review it first. You can play or remove the clip before sending. **Escape** cancels recording. Recordings in one message share a 16 MiB limit. Recording stops sooner if you reach the attachment limit.

Use the Gateway’s built-in runtime with a model whose Responses endpoint accepts audio input. Remote workers, CLI backends and plugin runtimes cannot forward recordings. The model receives the WAV file and any text you type, not a transcript. Chat shows the waveform and, when available, a transcript below it. **Settings → Talk → Voice notes** selects the transcriber. **Automatic** uses a ready local Talk transcriber that can also transcribe files. If none is available, you can still send and play the clip. When OpenClaw resends conversation history, it includes the newest recordings that fit in 16 MiB, starting with the current message. It marks older clips that do not fit as omitted rather than sending their captions.

To use the microphone for editable text instead, turn **Audio recordings** off.

### Voice dictation

With **Audio recordings** off, click the microphone to dictate into the draft and again to stop and keep the text; **Escape** discards the recording. Recording continues in the background, though browsers may suspend it, especially on mobile. Choose **+ → Microphone options** or the microphone caret to select an input for dictation and Talk.

If the connection drops while dictating in an existing chat, the Gateway can finish transcribing received audio. Reopen the conversation in the same browser and account to recover the text into the composer. The Gateway holds it in memory for up to 30 minutes; it does not survive a Gateway restart. Recovery never sends a message.

<a id="talk-mode-browser-realtime" />

### Talk mode

In an idle, empty composer, the waveform replaces Send and starts Talk (realtime, or split STT/TTS). While the agent works, the microphone menu offers **Tap to talk**. Dictation and Talk are mutually exclusive. Stopping the agent stays a separate **Stop** control. If Talk is unavailable, the microphone menu shows what is missing, with **Configure** actions.

| Config key                              | Purpose                                                                                |
| --------------------------------------- | -------------------------------------------------------------------------------------- |
| `talk.realtime.provider`                | Realtime voice provider, such as `"openai"` or `"google"`.                             |
| `talk.realtime.providers.openai.apiKey` | OpenAI Platform key. Falls back to an `openai` API-key profile, then `OPENAI_API_KEY`. |
| `talk.realtime.providers.google.apiKey` | Google Live API key.                                                                   |

GPT-Live tries a ChatGPT OAuth subscription profile before Platform API-key access. The browser never receives a provider API key or OAuth token. Provider, model, voice, transport, and VAD defaults live in **Settings → Communications → Talk** (requires `operator.admin`). See [Talk mode](/nodes/talk).

- While Talk is live, the waveform shows the microphone level. Screen readers announce `Connecting voice input…`, `Listening…`, or `Asking OpenClaw…` while a realtime tool call consults the larger model.
- If the selected microphone fails, **Use System default for this call** retries once with the system default without changing your preference.
- Status chimes (**Listening**, **Call end**, **Ready for reply**) can be turned off under **Settings → Talk → Status chimes**.
- **Video Talk** works with OpenAI Platform Realtime WebRTC and Google Live (GPT-Live is audio-only). Camera frames go directly from the browser to the provider, never through the Gateway.

<a id="chat-behavior" />

## Transcript

### History and loading

Scroll up or select **Show earlier** to load older history. A short chat can load one older page automatically when the first page does not fill the pane. An existing session with no messages shows **No messages yet**; the welcome screen appears only on **New session**.

You can type and send while history loads: messages enter an outbox and deliver once the chat confirms its session. Goals and other slash commands wait for history; `/stop` and `/approve` do not. Queued messages stay tied to their original conversation.

Gateway history is size-bounded: long text may be truncated, heavy metadata omitted, and oversized messages replaced with `[chat.history omitted: message too large]`. Long tool output previews 2,000 characters; choose **Show full output** to load the rest. Truncated assistant messages are fetched in full automatically.

### Tool activity

Tool calls group into activity rows that name the action and target, such as **Read files, ran commands**. Commentary written alongside tool calls stays as its own row. Expand a group or row to inspect inputs, outputs, and outcomes; errors and diagnostic paths stay inside the expandable details. While the agent works, the latest row shows the current operation's purpose.

- A tool shows **Running** until its completion arrives, then its outcome, **Outcome unknown**, or **No result available** when no result was loaded.
- Workflow and Code Mode calls show their children nested under the operation. Native Codex Code Mode calls show **run JavaScript** without a purpose; **Tool input** shows the source and **Raw details** the original response.
- Retries stay in the working row (**Retrying…**, **Retrying in …s**, **Trying fallback model…**).

In completed dashboard turns answered by OpenAI models, commentary, reasoning, and tool activity fold into one **Worked for…** disclosure above the answer, showing time from your message to the last recorded output. Other models keep work inline. Live turns, turns without an answer, and turns that handed off with `sessions_yield` stay expanded.

#### Inline command trail

Choose **View → Inline command trail (this browser)** in the session menu to show compact command, read, and search rows in conversation order while work runs. Each row previews its latest output; expand it for details. For running Codex commands, **View captured beginning** opens output retained before the 10,000-character capture limit. The preference stays in this browser. If the trail cannot load, turn it off and on to retry.

### Run in background

To ask another question while OpenClaw works, choose **Run in background** next to the active command or reply. It appears after a short wait. You can also use the chat menu or search for **Run in background** with **Ctrl/Cmd+K**. If the palette opens in **Compose**, press **Tab** to switch to **Search**.

The whole request continues, including later steps. For example, if you asked OpenClaw to run tests and fix failures, it still works through the fixes. Your unsent draft stays with you.

- Select a task to see its progress or **Review** to open an approval. **Stop** cancels that task. If OpenClaw is waiting for a command and **Stop** is missing, choose **View progress** and open **Processes** to stop the command. Stopping cannot undo completed changes.
- For a shell command you started directly, select the running command to see its output. Open **Processes** for recent results. If the output is cut short, send `!poll` in the same chat after the command finishes to read the retained output before starting another command. A [restart](/gateway/background-process#lost-background-commands) can interrupt background commands.
- The task stays where you moved it in the conversation. Choose **View result** to read its answer or **View details** to see why it stopped. **Back to chat** returns you to your other messages.
- To return later, search **Sessions** for the chat title. Search messages for words from the original request or answer to open that exchange directly.
- If the chat only offers **Open new chat**, the task finishes in the original chat.

Moving an assistant request requires permission to fork the chat. Your conversation continues from the last completed reply. The original request and its answer stay together behind the task link. Opening it requires access to the original chat. A restart can interrupt a running task.

### Subagents and handoffs

- While subagents run, the working indicator shows their count, such as **3 subagents running**. Select it to open the **Subagents** panel. Under the reply, each unfinished subagent has a row with its current activity; select it to open the subagent.
- Launch rows read **Launched Atlas**; later rows report **Atlas finished**, **timed out**, **failed**, or **stopped**. The count is unavailable when [Swarm is turned off](/tools/swarm) with `tools.swarm: false`.
- When a turn hands off with `sessions_yield`, its acknowledgment appears as ordinary assistant text. Chat shows **Waiting for subagents**, **Waiting for a background command**, or **Waiting for a message**. When the parent resumes, a **Resumed · 9m 32s later · 3 sessions** rule marks the point; select it to see the children and their status. The resumed answer continues in the same block, and the closing **Done in…** line covers the whole request.

<a id="abort-partial-retention" />

### Failures and recovery

- When a reply fails, the transcript shows a short notice where the reply would appear; partial replies are kept. Identical consecutive failures share one notice with a count.
- A recovery card explains what stopped the reply and offers the applicable actions: **Try again** (continues without replaying the prompt), **Choose another model**, **Open Models** (opens Models settings for that provider; it does not sign in or change credentials), or **Check status**. Unrecognized failures show the provider's redacted error while live.
- When a provider reports a reset time, the card offers **Try at [time]**. Keep the chat open to retry once then; **Cancel**, **Stop**, Escape, or `/stop` cancels. Switching to an eligible model on another provider offers **Continue**.
- Error banners offer **Copy error** and, when useful, **Details**.
- While Codex waits for the previous turn to close, chat shows a busy status; if the wait times out, continue in the same chat. Use **Copy as markdown** on your message to copy the text without resending it.
- If the conversation changes before your message runs, select **Refresh** to load the new history without losing your draft, then send again.
- Retained partial replies from an aborted, timed-out, or canceled run show **Interrupted**. If a reply cannot be saved, stopping still succeeds with a save warning; copy any text you want to keep.
- Archived sessions stay readable; unarchive to continue.

### Chat transcript layout

The transcript uses a centered reading frame aligned with the composer. Your messages are right-aligned; assistant and tool output are left-aligned. In multi-user sessions, other participants' messages show their avatar, name, and a stable color. A reply may show one **Replying to** line naming the original author; select it to jump to the original. Your name is hidden under your own messages unless another person is known in the session.

- Messages forwarded by `sessions_send` render as speech bubbles with a **From** row linking the source session.
- Scrolling near the end follows new content, including turns started elsewhere. Scrolling up pauses following; scroll back, select **Latest**, or send a message to resume.
- On wide desktop panes, a position rail in the left gutter (right in right-to-left languages) marks each user message and assistant run. Hover for a preview; click or press Enter to jump. Tab enters the rail; ArrowUp/ArrowDown, Home, and End move; Escape returns to the transcript.
- Enable **Settings → Labs → Speech bubbles** (off by default) to try bubble view. The session menu's **View → Speech bubbles** changes one conversation.
- Press Ctrl+F (Cmd+F on Mac) to find text in the conversation. Find opens closed sections and scrolls tables, code, and JSON trees to show matches; Escape closes it.

#### Chat message width

Override the transcript width under **Settings → Appearance → Chat → Message width**. The value is stored in this browser. Accepted values include lengths and percentages such as `960px` or `82%`, and `min(...)`, `max(...)`, `clamp(...)`, `calc(...)`, and `fit-content(...)` expressions. Invalid input shows an error and keeps the last saved width. Select **Reset** or clear the field to restore the default.

### Collaborator drafts

In a shared session, another person's in-progress message appears as a temporary preview labeled **is typing…**, then **Draft** after 10 seconds idle, expiring after 30 seconds. Beyond two people, others appear in an overflow row.

### Reactions

Hover a saved message and select **Add reaction** for the quick palette (**👍**, **❤️**, **🎉**, **👀**, **🚀**, **😂**) or **…** for any emoji (including the system picker: **⌃⌘Space** on macOS, **Win+.** on Windows). Select a chip to toggle your reaction; hover it to see who reacted. Reacting requires permission to send or suggest. See [Multi-user reactions](/concepts/multi-user#reactions).

## Rendering

### Math rendering

Inline LaTeX uses `\(x^2\)`. Use `$$...$$` or `\[...\]` for display equations. Single-dollar text such as `$x^2$` or `$5 or $10` stays ordinary Markdown. Code, escaped delimiters, currency, and URLs stay literal. Each message renders at most 200 expressions; unmatched or overly long ones stay as source. Wide equations scroll horizontally. Copy an equation as LaTeX by selecting it and copying.

### JSON in chat

Completed JSON in assistant messages and code fences offers a **Tree** view and a **Raw** view. **Copy** copies the original source in either view. Unfinished, invalid, or oversized JSON stays as source.

### Markdown tables

Tables wrap cell text to fit; dense tables scroll horizontally with faded edges. **Copy table** copies tab-separated cells; **Expand table** opens a larger view with a sticky header.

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

Include a short `accTitle` and a plain-language `accDescr` (one-line `accDescr: ...` also works); the Control UI uses them as the image's text alternative. For diagram types without accessibility metadata, explain the diagram in the message.

Click the diagram, or press **Enter** or **Space**, to open the zoomable viewer. **Diagram options** switches to source or **Expand diagram**; the copy button copies the Mermaid source. Diagrams are rendered by Pele, so layout can differ from Mermaid.js. Rendering starts when the fence closes. Invalid or overly complex diagrams keep their source with an error. Diagram source cannot run scripts, load external images, or add CSS.

If the renderer fails to load or times out, reload the dashboard and check proxy authentication. The page fetches `assets/pele.min-*.js` and `assets/frame-*.js` with its normal cookies, including under `gateway.controlUi.basePath`; check the browser Network panel for those requests being blocked or redirected to a login page. With a custom `gateway.controlUi.root` or dev server whose `index.html` does not declare the renderer script hashes, the scripts load from an isolated frame without `SameSite=Lax` or `SameSite=Strict` cookies, so a cookie-authenticated proxy must allow those two static assets without cookies.

<a id="source-previews-and-copying-code" />

### Code, links, and sources

- **Copy code** preserves leading whitespace and the final newline. Long lines in user-message code can toggle between wrapping and horizontal scrolling.
- Hover an external link to preview its title, description, and image, subject to **Automatically Fetch Link Favicons** (see [the privacy details](/web/control-ui/security-model#content-security-policy)).
- Completed replies can show a **Sources** strip for links that match `web_search` or `web_fetch` results from the same run. Previews reuse retrieved content.
- Hover a `SKILL.md` link to preview the installed skill's source.

### Session links in messages

Session links open inside the Control UI: `agent:` keys, root-relative chat URLs, and URLs on the current or Gateway public origin. They show the session title with a hover card. Missing, inaccessible, or ambiguous references stay plain links.

File references such as `src/utils/foo.ts` open the workspace file. Unprefixed paths need a recognized extension; for others use `./assets/logo.ai` or a Markdown link. Markdown links support percent-encoded names, such as `[Read notes](notes/caf%C3%A9%20note.md)`. Local `file:` and `sandbox:/` URLs open the named file; on a line by themselves they become attachments. In a workspace Markdown **Preview**, relative links resolve from the document's folder.

### Image viewing

Select an image to open the zoomable viewer. Use **Previous image** / **Next image**, arrow keys, or swipe to move through a message's images; pinch or the zoom controls to zoom; Escape or **Close image preview** to close. Hover or focus a managed image for **Copy image** and **Download image**, which saves the original file.

Assistant-generated images resolve through authenticated `artifacts.download`.

### Video and audio

Select **Play** on a video attachment to watch it in chat. Compatible QuickTime recordings play from a streaming MP4 copy. Expand an assistant video to move through videos in the same turn with previous/next, Left/Right, or swipe. **Open in new tab** opens the playable version; download the original from the attachment card. Inline audio players seek five seconds with the arrow keys.

In automatic visible-reply mode, standalone `MEDIA:` lines in committed commentary also render as media. Tools and plugins must use structured attachment fields; see [WebChat commentary compatibility](/reference/rich-output-protocol#webchat-commentary-compatibility).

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

**View raw text** shows the original source. Uploaded attachments keep their original filenames on download.

HTML previews run on a separate-origin sandbox host with no access to agent prompts, tools, or dashboard APIs, governed by `gateway.controlUi.embedSandbox` (see [Hosted embeds](#hosted-embeds)). Session-file HTML loads relative images, media, stylesheets, and scripts from its folder: at most 64 references per request, 1 MiB per asset, 4 MiB total. Fonts and CSS `@import` are not loaded. Documents with an authored Content Security Policy are supported when they use one meta policy with these declarations (with `img-src` and `media-src` optionally `'none'`, `'self'`, or `'self' data:`):

```text
default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'
```

Other policies, modules, `crossorigin` or integrity attributes, and authored base URLs keep a preview limitation with **Source** and **Download** available. In-page links such as `href="#section"` scroll within the preview.

## ClawHub recommendation cards

Ask to find or install a plugin or skill, such as “Find the WhatsApp plugin”, and the agent can show up to three ClawHub cards in the conversation using the `message` tool. With the `coding` tool profile, include `"message"` in `tools.alsoAllow` (for example, `tools: { profile: "coding", alsoAllow: ["message"] }`). See [Tool access configuration](/gateway/config-tools).

Select a card to open its **Plugins** or **Skills** listing. Official plugins install in chat; install community plugins and skills from their overview. During plugin installation, the card shows the current step, such as **Downloading plugin…**. Acknowledge any [install-policy warnings](/web/control-ui/settings#manage-plugins). **Installed** means the package or skill is present, not necessarily enabled or configured. **Status unavailable · Retry** checks again. **Dismiss** hides the card.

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

Omit `channel` and `target` to reply to the current conversation. ClawHub supplies the official badge and the Gateway checks installation status; the agent cannot set either. No match or an unavailable catalog returns an explanation in chat.

<a id="session-rail-and-side-chat" />

## Side chat

Side chat lets you ask a question beside the current conversation without interrupting it. Open it from **Panels**, with Shift-Command-S (Apple) or Ctrl-Shift-S, or by typing `/btw` or `/side`. Add a question after either command to send it in Side chat.

Select a passage and choose **Ask in side chat**. Add a comment and press Enter or click the send arrow to send the quote and comment together. Leave the comment blank and press Enter to type below the quote in the Side chat composer. Nothing is sent until you submit that draft.

Side chat starts with the conversation so far, through the last completed reply if the agent is busy. It uses that history as background and answers your question rather than continuing the original task. The original chat keeps its draft and doesn't receive your question or the reply.

The pane header shows **Side chat** followed by the conversation title when available. Select **Show context** to read the earlier messages or **Hide context** to collapse them again. Hiding messages doesn't change what the agent can see.

Side chat has the usual permissions and model controls. Closing the pane leaves the conversation in the sidebar. Archive it when you're done. On narrow screens, only the active pane appears.

### Session headline

While a session runs, the Gateway shows the model's latest safe preamble as the session headline and sidebar subtitle, also shown in the iOS and Android session lists. A utility model can replace it with a richer status digest. Turn observation off or choose the utility model in **Settings → Appearance → Sidebar**.

| Config key                          | Type             | Default   | Description                                                                                                                                |
| ----------------------------------- | ---------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `gateway.controlUi.sessionObserver` | boolean          | `true`    | Set `false` to turn session observation off gateway-wide.                                                                                  |
| `agents.defaults.utilityModel`      | string or object | automatic | Utility model or `{ primary, fallbacks }` chain; `""` disables utility tasks. Also settable per agent via `agents.entries.*.utilityModel`. |

## Sessions

### Titles

New dashboard sessions get a title generated from the first message by the utility model. Click a title to rename it. If naming fails, the next message retries. When New session creates a worktree without an explicit name, the title also names its branch ([managed worktrees](/concepts/managed-worktrees)).

### Sidebar

The sidebar lists active sessions by agent in Pinned, channel, work, custom, and Chats groups. Drag sessions onto Pinned or a custom group; custom groups are collapsible and reorderable. Each row has pin access and a context menu for unread state, rename, fork, grouping, archive, and delete. Cmd/Ctrl-click opens a new tab; Alt/Option-click and Shift-click multi-select for batch actions. Archive is unavailable for agent main sessions (including `global`) and stops and drains any active work first.

### Search

- **⌘K** (Mac) or **Ctrl+K** opens the command palette, which searches sessions across configured agents.
- The **Sessions** page (`/sessions`) quick filter searches session metadata. **Limit** sets the page size (50 by default). **Search transcripts** searches message content across the selected scope.

### Rewind, fork, and versions

User messages offer a hover rewind button plus right-click **Rewind to here** and **Fork from here**:

- **Rewind** (`sessions.rewind`, `operator.admin`) returns the session to just before that message and puts its text back in the composer. Only chat context rewinds: files and other side effects are not reverted.
- **Fork** (`sessions.fork`, `operator.write`) creates a new session from the history before that message and seeds its composer.
- Both require a persisted user message, an idle agent, and a session not owned by an external agent harness.

Earlier branches are preserved. Open **Versions** from the session **⋯** menu (or **Details → Versions** on mobile) to switch back (`sessions.branches.list`, `operator.read`; `sessions.branches.switch`, `operator.admin`).

### New session

Submitting on the New session page opens the conversation. **Cmd/Ctrl+Shift+Enter** starts it in the background with a completion notice. The selected local, cloud-profile, or paired-device placement is kept.

### Split view

Open the session **⋯** menu and select **Open split view**, or use **View** to split a pane right or down. Each pane has its own transcript and composer. Drag a session from the sidebar into the chat to open it in a pane. The active pane drives the sidebar selection and URL. **Close pane** closes only that view. Narrow screens show only the active pane. Layouts persist in the browser.

Agents with the `screen` tool can change panes and panels in the browser that requested the turn; see [Screen](/tools/screen).

## Panels and Details

The header's **Panels** control opens session tools such as Files, Terminal, Browser, Processes, Subagents, and Side chat without clearing the conversation or draft. On desktop, the **Panel position** menu docks the side panel left, right, or below, with expand/restore. On mobile, panels open in a shared sheet you can drag between docked, expanded, and full heights.

### Session details

**Details** groups environment, context, people, pull requests, subagents, automations, outputs, and task progress. On wide panes it docks automatically as a right column; on narrow ones select **Details** for an overlay, or on mobile tap the conversation title. Closing it explicitly keeps it closed for that conversation.

Task progress cards show the current step. The options menu offers **Refresh task progress**, **Hide this card**, and **Don’t show task progress again**; toggle **Show task progress cards** in **Settings → Appearance → Chat**. Hiding a card does not stop work or delete saved progress. See [Task progress cards](/tools/progress-card#where-the-card-appears).

### Files

The **Files** tab (⇧⌘B) lists thread files, project files, and artifacts. Selecting a file, or a file reference in chat or a tool card, opens it in a tab with a source view; Markdown, HTML, and desktop SVG also offer **Preview**. Hover a file for **Download file**.

When the Gateway advertises `sessions.files.set` to an `operator.admin` connection, **Edit file** enables editing with Cmd/Ctrl-S save. Saves compare against the content hash from `sessions.files.get`: if the file changed, choose **Reload** or **Overwrite**. Edits are limited to existing files up to 256 KiB UTF-8 inside the workspace. If an update blocks reloading, use **Review file drafts** to copy or download unsaved edits.

### Review

**Changes** in **Details → Environment**, or **Code changes** on a pull request, opens a per-file diff viewer with unified or split layouts and syntax highlighting. Scope controls switch between all changes, uncommitted work, and individual commits. Diffs come from the `sessions.diff` Gateway method; the button appears only when the Gateway advertises it. Binary and oversized files show stats only. API clients can pass `poll: true` and retry responses marked `computing: true`. Inline diffs do not require the [Diffs plugin](/tools/diffs).

### Pull requests and CI monitoring

For GitHub sessions, **Details → Pull requests** lists PRs for the session's working branch, with status, **Checks** (per-job steps for GitHub Actions), and **CI monitoring**. Changes are pushed through `controlUi.sessionPullRequests.changed`. When GitHub rate-limits, rows keep the last known status with a warning.

**Environment** shows the branch, diff counts, and **Create PR**; its menu lists accounts under **Publish as**. Publication requires an explicit request, an idle workspace, and write access. See [Publish with your account](/concepts/user-model#publish-with-your-account).

**CI monitoring** offers **Auto-fix CI & address comments**, **Auto-merge when ready**, and **Auto-archive on merge or close**. Each creates a durable automation for that PR, checked every five minutes while the Gateway runs, and consumes model usage. Auto-merge respects required reviews and checks. Changing a toggle requires automation administration permission; turning one off does not undo effects already accepted by GitHub.

### Subagents and Processes

**Subagents** lists child sessions, including swarm workers. Selecting one opens its view-only transcript with **Stop**.

**Processes** lists the conversation's background exec commands with status, elapsed time, and exit codes. Select one to read its output tail; **Stop** terminates that process. **Details → Processes** previews running commands.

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

The [`show_widget`](/tools/show-widget) tool renders self-contained SVG or HTML from a tool call through the authenticated Gateway connection. In `strict` mode, widget content stays visible but scripts are disabled.

### YouTube videos

```text
[embed url="https://www.youtube.com/watch?v=VIDEO_ID" title="Trailer" /]
```

The Control UI shows a thumbnail and **Play** button; the player loads only after you press **Play**. **Open on YouTube** stays available. Supported links include `youtube.com/watch?v=...`, `youtu.be/...`, `shorts`, `live`, and `embed` URLs, and `youtube-nocookie.com/embed/...`; a `start`, `t`, or `#t` start time is kept.

YouTube cards work regardless of `gateway.controlUi.allowExternalEmbedUrls`. With `embedSandbox: "strict"`, the card offers only the watch link. Thumbnails load from `i.ytimg.com` and the player from `www.youtube-nocookie.com`, which receives only the Control UI origin as referrer. [Public conversation links](/web/urls#public-session-transcripts) show a plain link.

## Stop and abort

- **Stop** keeps your draft. Like `/stop`, it stops the turn and its sub-agents but keeps accepted follow-ups. Older Gateways may clear the queue.
- You can stop work you started from any browser or device while you can control the conversation. Owning or joining a conversation does not grant Stop over another person's work.
- Stopping pauses the composer queue: a **Queue paused** row offers **Resume** and **Clear paused**. Messages sent after stopping go out normally; when both kinds wait, each row shows **Paused** or **Queued**. **Clear paused** keeps failed messages and their **Retry** and **Discard** actions.
- If Stop reports incomplete descendant cancellation, check `/subagents list` and ask the agent to retry. See [Sub-agent stopping](/tools/subagents#stopping).
- Plain text `stop` is a normal message.

### Follow-ups while the agent is working

Ordinary sends keep their order. **Queue** waits until the reply ends. **Steer** sends your correction after the current step. If it needs a separate turn, it goes first when the reply ends.

Choose the default in **Settings → Appearance → Chat → Follow-ups while the agent is working**. With **Enter** set to send, **Cmd/Ctrl+Enter** does the opposite for one message.

With a **Can send** invitation, messages wait their turn. You can’t steer the running reply.

Above the composer, choose **Steer** on a queued message, the pencil to edit, or the handle to reorder. You can also double-click to edit or use the arrow keys to reorder.

<a id="send-and-history-semantics" />

## Delivery and Gateway API

- Messages show **Sending…** until acknowledged, **Waiting to send** while delivery starts or replays after reconnect, and **Waiting for reconnect** while offline. Rejected messages show **Not sent** with **Retry** and **Discard**. See [Offline and reconnect](/web/control-ui/offline-and-reconnect).
- `chat.send` is non-blocking: it returns `{ runId, status: "started" }` and streams through `chat` events. Re-sending with the same `idempotencyKey` returns the cached acknowledgment, `{ runId, status: "in_flight" }`, or `{ runId, status: "ok" }`; reusing it with different content returns `chat-request-conflict`.
- `chat.history` is rebuilt from the durable transcript and strips directive tags (such as `[[reply_to_*]]`), plain-text tool-call XML, model control tokens, and `NO_REPLY`-only answers. See [WebChat](/web/webchat).
- `chat.message.get` fetches a full transcript entry by `sessionKey`, `agentId`, and `messageId`.
- `chat.inject` appends an assistant note and broadcasts a `chat` event without an agent run or channel delivery.
- `chat.abort` with `{ sessionKey }` (no `runId`) aborts authorized active runs for the session, including queued runs and active channel replies, and cancels their children.
- Aborted partial assistant text is persisted with abort metadata when buffered output exists.

## Run transcripts

Select **View transcript** under **Automations → Run history** to read an exact run's recorded messages and tool calls, even after its temporary session is removed. Core session transcripts cap text blocks at 8,000 characters; loading earlier messages does not recover capped text.

## Desktop windows

In the macOS Web experience and Tauri desktop app on macOS, Linux, and Windows, the navigation and content headers share the 52px titlebar row, with back/forward before the conversation title. Drag an empty area of the row to move the window.

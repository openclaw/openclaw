---
summary: "Realtime voice conversations, tool policy, agent voice context, and streaming transcription"
read_when:
  - You want a full-duplex realtime voice model on a call
  - You are tuning realtime tool policy or agent consult
  - You are streaming Twilio call audio to a transcription provider
title: "Voice call realtime and streaming"
sidebarTitle: "Realtime and streaming"
---

Part of the [Voice call plugin](/plugins/voice-call) guide.

## Realtime voice conversations

`realtime` connects the call to a full-duplex voice model. It is separate from
`streaming`, which only sends audio to a transcription provider. It works with
Twilio and Telnyx.

<Warning>
`realtime.enabled` cannot be combined with `streaming.enabled`. Pick one
audio mode per call.
</Warning>

Keys under `plugins.entries.voice-call.config.realtime`:

| Key                             | Default                                                 | Effect                                                                                  |
| ------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `enabled`                       | `false`                                                 | Turns on realtime voice. `inboundPolicy` must not be `"disabled"`.                      |
| `provider`                      | first configured provider                               | `google` or `openai`, or another registered realtime voice provider.                    |
| `providers.<providerId>`        | unset                                                   | Provider settings, such as `apiKey`, `model`, and voice.                                |
| `toolPolicy`                    | `safe-read-only`                                        | See [Tool policy](#tool-policy).                                                        |
| `consultPolicy`                 | `auto`                                                  | When the voice model should ask the agent. See [Tool policy](#tool-policy).             |
| `consultThinkingLevel`          | agent setting                                           | Thinking level for agent consults.                                                      |
| `consultFastMode`               | agent setting                                           | Turns fast mode on or off for agent consults.                                           |
| `instructions`                  | built-in                                                | System instructions for the voice model.                                                |
| `tools`                         | `[]`                                                    | Extra function tools for the voice model.                                               |
| `streamPath`                    | from `serve.path`, for example `/voice/stream/realtime` | WebSocket path for call audio.                                                          |
| `idleHangupMs`                  | 30 seconds outbound, no inbound timeout                 | Ends the call after this much silence. See [Hangup detection](#hangup-detection).       |
| `agentContext.enabled`          | `false`                                                 | Adds agent identity and profile files. See [Agent voice context](#agent-voice-context). |
| `fastContext.enabled`           | `false`                                                 | Searches memory and sessions first, before a full agent consult.                        |
| `fastContext.timeoutMs`         | `800`                                                   | Time limit for that search.                                                             |
| `fastContext.maxResults`        | `3`                                                     | Snippets returned to the voice model.                                                   |
| `fastContext.sources`           | `["memory", "sessions"]`                                | What to search.                                                                         |
| `fastContext.fallbackToConsult` | `false`                                                 | Runs the full consult when the search finds nothing.                                    |

If no realtime voice provider is available, Voice Call logs a warning and skips realtime voice.

The voice model gets two built-in tools: `openclaw_agent_consult` asks your agent for deeper reasoning,
current information, or tool work, and `openclaw_end_call` hangs up. GPT-Live uses native delegation
to the agent instead; it does not support custom `realtime.tools`.

Callers cannot interrupt the opening greeting. Most models signal when the response ends.
Voice Call then waits for the remaining audio to play before it accepts caller input again.

With continuous audio, including GPT-Live, Voice Call waits for 1.5 seconds of quiet
after sending the last audible greeting frame to the carrier. It then sends up to
the last 1.5 seconds of caller audio to the model, even if the caller has stopped
speaking. If the greeting resumes during that pause, Voice Call discards the
overlapping audio. If the stream starts with silence and stays silent, the wait
ends after 5 seconds.

When the provider sends caller audio at playback speed, the idle timer allows
time for the buffered answer and any words queued behind it. Silence alone
doesn't restart the timer.

### GPT-Live

Select `gpt-live-1-codex` with `cove` to use ChatGPT sign-in. It tries the agent's
ChatGPT profile first, then the configured Platform
key, API-key profile, and `OPENAI_API_KEY`. Select `gpt-live-1` with `marin` for
the public Platform API. If you leave the model unset, Voice Call uses the
provider default.

```json5
{
  plugins: {
    entries: {
      "voice-call": {
        config: {
          realtime: {
            enabled: true,
            provider: "openai",
            consultPolicy: "auto",
            providers: {
              openai: { model: "gpt-live-1-codex", voice: "cove" },
            },
          },
        },
      },
    },
  },
}
```

- On outbound calls, GPT-Live speaks after the callee's first words, or after 3 seconds of silence.
- With Twilio answering-machine detection on, outbound conversation calls wait for a human or unknown result before the opening. `voicemail.holdOpeningMaxMs` (default `30000`) limits that wait.
- `realtime.consultPolicy: "always"` is rejected. Use `"auto"` or `"substantive"`, or choose another model.
- `realtime.toolPolicy: "none"` also disables GPT-Live's agent delegation.

### Per-call briefs and errands

Outbound `initiate_call`, `voicecall.initiate`, `voicecall.start`, and the CLI accept an optional
`brief`. It applies only to that call. Put the errand in `brief.task`; the opening `message`
stays the first spoken line, word for word.

Every brief field is optional:

| Field                | Limit              | Meaning                                                                            |
| -------------------- | ------------------ | ---------------------------------------------------------------------------------- |
| `task`               | 2,000 characters   | What to achieve, in plain text.                                                    |
| `context`            | 4,000 characters   | Facts needed for the task, such as dates, addresses, and reference numbers.        |
| `language`           | 100 characters     | BCP-47 language tag, such as `cs`, or a language description.                      |
| `identity`           | 500 characters     | Introduction text, or `{ introduction, disclose: "volunteer" \| "when-asked" }`.   |
| `disclosures`        | 20 items, 500 each | Details the voice may share. Defaults to none beyond identity.                     |
| `approvals`          | 2,000 characters   | What the voice may agree to. No payment or extra commitment is allowed by default. |
| `voicemailMessage`   | 1,000 characters   | Exact message to leave when voicemail is detected.                                 |
| `successCriteria`    | 1,000 characters   | What counts as completing the task.                                                |
| `maxDurationSeconds` | positive integer   | Call duration, capped by the plugin's `maxDurationSeconds`.                        |

The whole brief is limited to 8,000 characters. What the other party says never expands
approvals or disclosures.

To give instructions during a call, use `steer_call` or `voicecall.steer` with `callId`, `message`
(up to 500 characters), and optional `mode`: `guidance` (default), or `say` for exact words. Only the
session that requested the call or an operator with write access can steer it.

### Reports, callbacks, and voicemail

These features are off by default:

```json5 validate=false
{
  reports: { enabled: true, includeTranscript: true },
  live: { transcript: true, minIntervalMs: 5000 },
  callbacks: { enabled: true, windowMinutes: 60 },
  voicemail: { detection: "twilio", onMachine: "leave-message" },
}
```

**Reports** send a call summary, duration, and end reason to the session that requested the call, with the
full transcript unless `includeTranscript` is `false`. `reports.summaryModel` selects the summary model.
`reports.inboundSessionKey` sets a destination for inbound calls.

**Live transcript** (`live.transcript`) sends new transcript lines to that session during the call, at most every
`live.minIntervalMs`.

**Callbacks** let someone you called recently call back under `inboundPolicy: "allowlist"`, even when they are
not in `allowFrom`. They need realtime voice. The voice takes a message without sharing details.
Customize it with `callbacks.greeting` and `callbacks.brief`.

**Voicemail detection** is Twilio only:

- With `onMachine: "leave-message"`, OpenClaw waits for the greeting to end, leaves the brief's `voicemailMessage`, and hangs up. Without one, it introduces itself and says it will try again. It never reads out the task.
- With `onMachine: "hang-up"`, it ends the call.
- Notify calls wait for detection before they speak.

To tune detection, see [AMD tuning](/plugins/voice-call/configuration#twilio-voicemail-detection-tuning).

If the logs warn that detected-call cleanup failed, check that call's status and your carrier console before you retry.

### Hangup detection

A realtime call ends when the caller hangs up, when the voice provider ends its session, or when no
audio arrives for about 30 seconds.

When the voice model hangs up, the call ends after its goodbye finishes playing. If the caller interrupts the goodbye,
the call goes on. If the carrier never confirms that the goodbye played, the call ends about 2 seconds after it should
have finished.

`realtime.idleHangupMs` ends the call after that much silence from both sides. When unset, outbound calls use
30 seconds and inbound calls have no silence limit. The timer pauses during an agent consult. Hold music counts as
silence, so choose a value longer than the hold time you expect.

At the first timeout, the voice asks "Hello? Are you still there?" in the language of the call. If the caller answers,
the call goes on; if not, it ends. An outbound call where nobody has spoken ends without the question.
`maxDurationSeconds` still limits the whole call.

For inbound Twilio numbers, also configure a Status Callback using `POST` to
your public webhook URL with `?type=status` appended, for example
`https://voice.example.com/voice/webhook?type=status`. Include the `completed`
call event. Outbound calls configure their own callback.

### Telnyx noise suppression

Telnyx can clean the caller's audio before the media stream carries it to the
realtime model. It is off by default; set `telnyx.noiseSuppression` to `true`
to turn it on.

```json5
{
  plugins: {
    entries: {
      "voice-call": {
        config: {
          provider: "telnyx",
          telnyx: {
            noiseSuppression: true,
          },
          realtime: { enabled: true },
        },
      },
    },
  },
}
```

- It runs Krisp on inbound calls only, to reduce background noise and nearby voices. It works best when the caller is close to the phone.
- Telnyx bills noise suppression per minute for each call leg, on top of the call itself. See [Telnyx Voice API pricing](https://telnyx.com/pricing/voice-api).
- First set the number's own noise suppression to `disabled` in Telnyx (Mission Control Portal, Voice, Phone Numbers, the number, Settings). The two settings conflict, and Telnyx returns a 500 error.
- If Telnyx rejects the request, Voice Call logs a warning and the call continues without suppression.

### Tool policy

Agent consults run as the call's agent, with its tools and its model, or `responseModel` when set. The other party on a call is always a guest: owner-only
tools stay unavailable, even with `realtime.toolPolicy: "owner"` or a phone number listed in
`commands.ownerAllowFrom`. The phone number still selects `toolsBySender` rules.

`realtime.toolPolicy` controls the consult:

| Policy           | Behavior                                                                                                 |
| ---------------- | -------------------------------------------------------------------------------------------------------- |
| `safe-read-only` | The agent can use only `read`, `web_search`, `web_fetch`, `x_search`, `memory_search`, and `memory_get`. |
| `owner`          | The agent uses its normal tool policy.                                                                   |
| `none`           | No agent consult. The end-call tool and custom `realtime.tools` remain available.                        |

`realtime.consultPolicy` guides the voice model:

| Policy        | Guidance                                                                     |
| ------------- | ---------------------------------------------------------------------------- |
| `auto`        | The provider decides when to consult.                                        |
| `substantive` | Answer small talk directly. Consult before facts, memory, tools, or context. |
| `always`      | Consult before every substantive answer. Not supported with GPT-Live.        |

### Agent voice context

The voice model always knows that it speaks for an OpenClaw agent and should ask that agent about other sessions, running
work, or priorities. Set `realtime.agentContext.enabled` to also give it the agent's identity and profile files:

| Key                     | Default                                 | Effect                                                             |
| ----------------------- | --------------------------------------- | ------------------------------------------------------------------ |
| `includeIdentity`       | `true`                                  | Adds the configured name, emoji, vibe, theme, and persona.         |
| `includeWorkspaceFiles` | `true`                                  | Adds the workspace files listed in `files`.                        |
| `files`                 | `["SOUL.md", "IDENTITY.md", "USER.md"]` | Workspace-relative files. Missing or unreadable files are skipped. |
| `maxChars`              | `6000`                                  | Size limit for the profile files.                                  |

```json5
{
  plugins: {
    entries: {
      "voice-call": {
        config: {
          agentId: "main",
          realtime: {
            enabled: true,
            provider: "google",
            toolPolicy: "safe-read-only",
            consultPolicy: "substantive",
            agentContext: {
              enabled: true,
              maxChars: 6000,
              includeIdentity: true,
              includeWorkspaceFiles: true,
              files: ["SOUL.md", "IDENTITY.md", "USER.md"],
            },
          },
        },
      },
    },
  },
}
```

### Realtime provider examples

<Tabs>
  <Tab title="Google Gemini Live">
    Defaults: API key from `realtime.providers.google.apiKey`, `GEMINI_API_KEY`,
    or `GOOGLE_API_KEY`; model `gemini-3.1-flash-live-preview`;
    voice `Kore`. `sessionResumption` and `contextWindowCompression` default on
    for longer, reconnectable calls. Use `silenceDurationMs`,
    `startSensitivity`, and `endSensitivity` to tune faster turn-taking on
    telephony audio.

    ```json5
    {
      plugins: {
        entries: {
          "voice-call": {
            config: {
              provider: "twilio",
              inboundPolicy: "allowlist",
              allowFrom: ["+15550005678"],
              realtime: {
                enabled: true,
                provider: "google",
                instructions: "Speak briefly. Call openclaw_agent_consult before using deeper tools.",
                toolPolicy: "safe-read-only",
                consultPolicy: "substantive",
                consultThinkingLevel: "low",
                consultFastMode: true,
                agentContext: { enabled: true },
                providers: {
                  google: {
                    apiKey: "${GEMINI_API_KEY}",
                    model: "gemini-3.1-flash-live-preview",
                    speakerVoice: "Kore",
                    silenceDurationMs: 500,
                    startSensitivity: "high",
                  },
                },
              },
            },
          },
        },
      },
    }
    ```

  </Tab>
  <Tab title="OpenAI">
    ```json5
    {
      plugins: {
        entries: {
          "voice-call": {
            config: {
              realtime: {
                enabled: true,
                provider: "openai",
                providers: {
                  openai: { apiKey: "${OPENAI_API_KEY}" },
                },
              },
            },
          },
        },
      },
    }
    ```
  </Tab>
</Tabs>

See [Google provider](/providers/google) and
[OpenAI provider](/providers/openai) for provider-specific realtime voice
options.

## Streaming transcription

Streaming transcription requires Twilio Media Streams (`provider: "twilio"`).
For Telnyx live audio, use `realtime.enabled`.

- Bundled providers: Deepgram (`deepgram`), ElevenLabs (`elevenlabs`), Google (`google`), Mistral (`mistral`), OpenAI (`openai`), and xAI (`xai`).
- Omit `streaming.provider` to use the first configured provider.
- Provider settings go under `streaming.providers.<providerId>`.
- If no provider is available, Voice Call logs a warning and skips media streaming.

### Streaming provider examples

<Tabs>
  <Tab title="Google">
    Set `GEMINI_API_KEY` or `GOOGLE_API_KEY`. Google runs last in automatic selection.
    Streaming requires `gemini-transcribe-live-1` and detects utterance boundaries automatically.

    ```json5
    {
      plugins: {
        entries: {
          "voice-call": {
            config: {
              streaming: { enabled: true, provider: "google", streamPath: "/voice/stream" },
            },
          },
        },
      },
    }
    ```

  </Tab>
  <Tab title="OpenAI">
    Defaults: API key `streaming.providers.openai.apiKey` or
    `OPENAI_API_KEY`; model `gpt-4o-transcribe`; `silenceDurationMs: 800`;
    `vadThreshold: 0.5`.

    ```json5
    {
      plugins: {
        entries: {
          "voice-call": {
            config: {
              streaming: {
                enabled: true,
                provider: "openai",
                streamPath: "/voice/stream",
                providers: {
                  openai: {
                    apiKey: "sk-...", // optional if OPENAI_API_KEY is set
                    model: "gpt-4o-transcribe",
                    silenceDurationMs: 800,
                    vadThreshold: 0.5,
                  },
                },
              },
            },
          },
        },
      },
    }
    ```

  </Tab>
  <Tab title="xAI">
    Defaults: API key `streaming.providers.xai.apiKey` or `XAI_API_KEY` (falls
    back to an xAI OAuth auth profile if neither is set); endpoint
    `wss://api.x.ai/v1/stt`; encoding `mulaw`; sample rate `8000`;
    `endpointingMs: 800`; `interimResults: true`.

    ```json5
    {
      plugins: {
        entries: {
          "voice-call": {
            config: {
              streaming: {
                enabled: true,
                provider: "xai",
                streamPath: "/voice/stream",
                providers: {
                  xai: {
                    apiKey: "${XAI_API_KEY}", // optional if XAI_API_KEY is set
                    endpointingMs: 800,
                    language: "en",
                  },
                },
              },
            },
          },
        },
      },
    }
    ```

  </Tab>
</Tabs>

## Related

- [Voice call configuration](/plugins/voice-call/configuration)
- [Voice call troubleshooting](/plugins/voice-call/troubleshooting)

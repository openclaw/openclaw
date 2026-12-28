---
summary: "Send replies as audio, and find the right text-to-speech reference page"
title: "Text-to-speech"
sidebarTitle: "Text to speech (TTS)"
read_when:
  - Enabling text-to-speech for replies
  - Configuring a TTS provider, fallback chain, or persona
  - Using /tts commands or directives
---

OpenClaw can speak its replies. Feishu, Matrix, Telegram, and WhatsApp receive native
voice messages. Other channels receive an audio attachment. Phone calls and
[Talk](/nodes/talk) receive an audio stream.

| Page                                                         | Read it when                                                                                 |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| [Text-to-speech quickstart](/tools/tts/quickstart)           | You are turning TTS on, choosing a provider, and testing it from chat.                       |
| [Text-to-speech configuration](/tools/tts/configuration)     | You need the `tts` config block, a provider snippet, a local engine, or override precedence. |
| [Text-to-speech personas](/tools/tts/personas)               | You want one stable spoken identity, its provider bindings, and its fallback policy.         |
| [Commands and directives](/tools/tts/commands)               | You need `[[tts:...]]` directives, the `/tts` commands, or where local preferences live.     |
| [Output and Auto-TTS behavior](/tools/tts/output)            | You need the audio format per channel, transcoding rules, or when Auto-TTS summarizes.       |
| [Text-to-speech field reference](/tools/tts/field-reference) | You need the type, default, env var, or legacy alias for one TTS field.                      |
| [Agent tool and Gateway RPC](/tools/tts/api)                 | You are calling TTS from an agent tool call or a Gateway RPC method.                         |

## Section links

Links to the earlier single-page version land here.

- <a id="quick-start" />[Quick start](/tools/tts/quickstart#quick-start), <a id="supported-providers" />[Supported providers](/tools/tts/quickstart#supported-providers), <a id="pick-a-provider" />[Pick a provider](/tools/tts/quickstart#pick-a-provider), <a id="set-the-api-key" />[Set the API key](/tools/tts/quickstart#set-the-api-key), <a id="enable-in-config" />[Enable in config](/tools/tts/quickstart#enable-in-config), <a id="try-it-in-chat" />[Try it in chat](/tools/tts/quickstart#try-it-in-chat)
- <a id="configuration" />[Configuration](/tools/tts/configuration#configuration), <a id="local-speech-swift-and-speech-core" />[Local Speech Swift and speech-core](/tools/tts/configuration#local-speech-swift-and-speech-core), <a id="per-agent-voice-overrides" />[Per-agent voice overrides](/tools/tts/configuration#per-agent-voice-overrides), <a id="azure-speech" />[Azure Speech](/tools/tts/configuration#azure-speech), <a id="elevenlabs" />[ElevenLabs](/tools/tts/configuration#elevenlabs), <a id="fish-audio" />[Fish Audio](/tools/tts/configuration#fish-audio), <a id="google-gemini" />[Google Gemini](/tools/tts/configuration#google-gemini), <a id="gradium" />[Gradium](/tools/tts/configuration#gradium), <a id="inworld" />[Inworld](/tools/tts/configuration#inworld), <a id="local-cli" />[Local CLI](/tools/tts/configuration#local-cli), <a id="microsoft-no-key" />[Microsoft (no key)](/tools/tts/configuration#microsoft-no-key), <a id="minimax" />[MiniMax](/tools/tts/configuration#minimax), <a id="openai-%2B-elevenlabs" />[OpenAI + ElevenLabs](/tools/tts/configuration#openai-%2B-elevenlabs), <a id="openrouter" />[OpenRouter](/tools/tts/configuration#openrouter), <a id="volcengine" />[Volcengine](/tools/tts/configuration#volcengine), <a id="xai" />[xAI](/tools/tts/configuration#xai), <a id="xiaomi-mimo" />[Xiaomi MiMo](/tools/tts/configuration#xiaomi-mimo), <a id="macos-http" />[macOS HTTP](/tools/tts/configuration#macos-http), <a id="macos-cli" />[macOS CLI](/tools/tts/configuration#macos-cli), <a id="linux-cli" />[Linux CLI](/tools/tts/configuration#linux-cli), <a id="windows-cli" />[Windows CLI](/tools/tts/configuration#windows-cli)
- <a id="personas" />[Personas](/tools/tts/personas#personas), <a id="minimal-persona" />[Minimal persona](/tools/tts/personas#minimal-persona), <a id="full-persona-(provider-specific-shaping)" />[Full persona (provider-specific shaping)](</tools/tts/personas#full-persona-(provider-specific-shaping)>), <a id="persona-resolution" />[Persona resolution](/tools/tts/personas#persona-resolution), <a id="custom-persona-shaping" />[Custom persona shaping](/tools/tts/personas#custom-persona-shaping), <a id="fallback-policy" />[Fallback policy](/tools/tts/personas#fallback-policy), <a id="full-persona-provider-specific-shaping" />[Full persona (provider-specific shaping)](/tools/tts/personas#full-persona-provider-specific-shaping)
- <a id="model-driven-directives" />[Model-driven directives](/tools/tts/commands#model-driven-directives), <a id="slash-commands" />[Slash commands](/tools/tts/commands#slash-commands), <a id="per-user-preferences" />[Per-user preferences](/tools/tts/commands#per-user-preferences)
- <a id="output-formats" />[Output formats](/tools/tts/output#output-formats), <a id="auto-tts-behavior" />[Auto-TTS behavior](/tools/tts/output#auto-tts-behavior)
- <a id="field-reference" />[Field reference](/tools/tts/field-reference#field-reference), <a id="inworld-primary" />[Inworld primary](/tools/tts/field-reference#inworld-primary), <a id="top-level-tts" /><a id="param-auto" /><a id="param-enabled" /><a id="param-mode" /><a id="param-provider" /><a id="param-persona" /><a id="param-personas-id" /><a id="param-summary-model" /><a id="param-model-overrides" /><a id="param-providers-id" /><a id="param-max-text-length" /><a id="param-timeout-ms" />[Top-level tts.*](/tools/tts/field-reference#top-level-tts), <a id="azure-speech-1" /><a id="param-api-key" /><a id="param-region" /><a id="param-endpoint" /><a id="param-speaker-voice" /><a id="param-lang" /><a id="param-output-format" /><a id="param-voice-note-output-format" />[Azure Speech](/tools/tts/field-reference#azure-speech), <a id="elevenlabs-1" /><a id="param-api-key-1" /><a id="param-model" /><a id="param-speaker-voice-id" /><a id="param-voice-settings" /><a id="param-apply-text-normalization" /><a id="param-language-code" /><a id="param-seed" /><a id="param-base-url" />[ElevenLabs](/tools/tts/field-reference#elevenlabs), <a id="google-gemini-1" /><a id="param-api-key-2" /><a id="param-model-1" /><a id="param-speaker-voice-1" /><a id="param-audio-profile" /><a id="param-speaker-name" /><a id="param-prompt-template" /><a id="param-persona-prompt" /><a id="param-base-url-1" />[Google Gemini](/tools/tts/field-reference#google-gemini), <a id="gradium-1" /><a id="param-api-key-3" /><a id="param-base-url-2" /><a id="param-speaker-voice-id-1" />[Gradium](/tools/tts/field-reference#gradium), <a id="inworld-1" /><a id="param-api-key-4" /><a id="param-base-url-3" /><a id="param-model-id" /><a id="param-speaker-voice-id-2" /><a id="param-temperature" /><a id="param-speaking-rate" /><a id="param-delivery-mode" />[Inworld](/tools/tts/field-reference#inworld), <a id="local-cli-tts-local-cli" /><a id="param-command" /><a id="param-args" /><a id="param-output-format-1" /><a id="param-timeout-ms-1" /><a id="param-cwd" /><a id="param-env" />[Local CLI (tts-local-cli)](/tools/tts/field-reference#local-cli-tts-local-cli), <a id="microsoft-no-api-key" /><a id="param-enabled-1" /><a id="param-speaker-voice-2" /><a id="param-lang-1" /><a id="param-output-format-2" /><a id="param-rate-pitch-volume" /><a id="param-save-subtitles" /><a id="param-proxy" /><a id="param-timeout-ms-2" /><a id="param-edge" />[Microsoft (no API key)](/tools/tts/field-reference#microsoft-no-api-key), <a id="minimax-1" /><a id="param-api-key-5" /><a id="param-base-url-4" /><a id="param-model-2" /><a id="param-speaker-voice-id-3" /><a id="param-speed" /><a id="param-vol" /><a id="param-pitch" />[MiniMax](/tools/tts/field-reference#minimax), <a id="openai" /><a id="param-api-key-6" /><a id="param-model-3" /><a id="param-speaker-voice-3" /><a id="param-instructions" /><a id="param-response-format" /><a id="param-extra-body-extra-body" /><a id="param-base-url-5" />[OpenAI](/tools/tts/field-reference#openai), <a id="openrouter-1" /><a id="param-api-key-7" /><a id="param-base-url-6" /><a id="param-model-4" /><a id="param-speaker-voice-4" /><a id="param-response-format-1" /><a id="param-speed-1" />[OpenRouter](/tools/tts/field-reference#openrouter), <a id="volcengine-byteplus-seed-speech" /><a id="param-api-key-8" /><a id="param-resource-id" /><a id="param-app-key" /><a id="param-base-url-7" /><a id="param-speaker-voice-5" /><a id="param-speed-ratio" /><a id="param-emotion" /><a id="param-app-id-token-cluster" />[Volcengine (BytePlus Seed Speech)](/tools/tts/field-reference#volcengine-byteplus-seed-speech), <a id="xai-1" /><a id="param-api-key-9" /><a id="param-base-url-8" /><a id="param-speaker-voice-id-4" /><a id="param-language" /><a id="param-response-format-2" /><a id="param-speed-2" />[xAI](/tools/tts/field-reference#xai), <a id="xiaomi-mimo-1" /><a id="param-api-key-10" /><a id="param-base-url-9" /><a id="param-model-5" /><a id="param-speaker-voice-6" /><a id="param-format" /><a id="param-style" />[Xiaomi MiMo](/tools/tts/field-reference#xiaomi-mimo)
- <a id="agent-tool" />[Agent tool](/tools/tts/api#agent-tool), <a id="gateway-rpc" />[Gateway RPC](/tools/tts/api#gateway-rpc)

## Service links

- [Azure Speech provider](/providers/azure-speech)
- [Azure Speech REST text-to-speech](https://learn.microsoft.com/azure/ai-services/speech-service/rest-text-to-speech)
- [ElevenLabs provider](/providers/elevenlabs)
- [ElevenLabs Authentication](https://elevenlabs.io/docs/api-reference/authentication)
- [ElevenLabs Text to Speech](https://elevenlabs.io/docs/api-reference/text-to-speech)
- [Fish Audio provider](/providers/fish-audio)
- [Gradium](/providers/gradium)
- [Inworld provider](/providers/inworld)
- [Inworld TTS API](https://docs.inworld.ai/tts/tts)
- [Microsoft Speech output formats](https://learn.microsoft.com/azure/ai-services/speech-service/rest-text-to-speech#audio-outputs)
- [MiniMax provider](/providers/minimax)
- [MiniMax T2A v2 API](https://platform.minimaxi.com/document/T2A%20V2)
- [node-edge-tts](https://github.com/SchneeHertz/node-edge-tts)
- [OpenAI provider](/providers/openai)
- [OpenAI Audio API reference](https://platform.openai.com/docs/api-reference/audio)
- [OpenAI text-to-speech guide](https://platform.openai.com/docs/guides/text-to-speech)
- [Plivo provider](/providers/plivo)
- [Plivo Text-to-Speech API](https://plivo.com/docs/models/text-to-speech/api/stream)
- [speech-core](https://github.com/soniqo/speech-core)
- [Speech Swift](https://github.com/soniqo/speech-swift)
- [Volcengine TTS HTTP API](/providers/volcengine#text-to-speech)
- [xAI provider](/providers/xai)
- [xAI text to speech](https://docs.x.ai/developers/rest-api-reference/inference/voice#text-to-speech-rest)
- [Xiaomi MiMo speech synthesis](/providers/xiaomi#text-to-speech)

## Related

- [Media overview](/tools/media-overview)
- [Media playback](/nodes/media-playback)
- [Music generation](/tools/music-generation)
- [Video generation](/tools/video-generation)
- [Slash commands](/tools/slash-commands)
- [Voice call plugin](/plugins/voice-call)

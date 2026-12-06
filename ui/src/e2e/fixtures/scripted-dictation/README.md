# Scripted dictation fixture

`check.wav` is synthetic speech (“Speech transcription check okay.”), mono 24 kHz PCM16 with 250 ms of added silence on either side. The initial fixture was generated offline with eSpeak NG. `transcription.json` is a minimal OpenAI-format response for that phrase, not a claim that OpenAI returned those exact bytes. Replay consumes the real Gateway multipart upload before returning it.

To render a replacement with OpenAI TTS, set `OPENAI_API_KEY` in your shell and run from this directory:

```sh
node make-clip.mjs 'Speech transcription check okay.' replacement.wav
```

Listen to the replacement before committing it as `check.wav`, and run the replay test. Fixture generation is intentionally not part of CI.

From the repo root, build the Gateway and Control UI, then run:

```sh
pnpm test:ui:e2e ui/src/e2e/scripted-dictation.real-gateway.e2e.test.ts
```

Replay is the test default and needs no provider key. The draft PR describes an optional GitHub workflow; it is not installed by this change. To enable live validation upstream, maintainers must restrict the `scripted-dictation-live` deployment environment to `main`, set required maintainer reviewers, and provision its `OPENCLAW_DICTATION_OPENAI_API_KEY` environment secret. Dispatch on `main` with **live** enabled. Do not set this secret at repository or organization scope. Live mode uses the same WAV and calls OpenAI transcription; it does not regenerate the clip.

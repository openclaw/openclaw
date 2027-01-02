# Find a moment by sound, not its transcript

This runnable example for [#208544](https://github.com/openclaw/openclaw/issues/208544) asks which of two moments with the same displayed transcript (“Hear that?”) contains a repeating beep. It embeds the audio itself, then ranks the windows against a text query. A second query for a low hum must reverse the ranking; ties fail.

Run from the repository root:

```sh
# Offline; no key required.
pnpm test test/audio-recall.integration.test.ts --maxWorkers=1

# Optional live evaluation; set GEMINI_API_KEY in your environment first.
OPENCLAW_LIVE_TEST=1 pnpm test:live test/audio-recall.live.test.ts
```

The offline test uses the registered Google adapter and a loopback endpoint. That endpoint measures the waveform and recognizes two query phrases. It checks the transport, ranking, and source timestamps without an account, network service, or learned model. The optional live test sends **only generated tones and two queries** to Gemini Embedding 2; it checks whether the model itself can distinguish the sounds. A skipped live test is not evidence of model quality.

## What stays in memory

The caller supplies independently decodable, already-authorized windows from **one source** and selects an adapter that declares audio support for its model. The example sends the encoded bytes for embedding, keeps a vector and a display locator in process memory, and returns a timestamp or turn identifier, never a player. It neither writes audio files nor starts a microphone. Closing the example drops the windows; it does not demonstrate recall after a restart or control retention by an upstream provider.

## Decision for production

The proposed integration would take committed Talk turns, sent dictation, voice notes, uploads, and opted-in meeting segments from their source owners. It must not record caption-only meetings or index incognito or discarded audio. Direct WebRTC would need explicit client capture. None of these capture hooks is installed by this example.

The selected memory plugin could use an optional sound lookup: Memory Core could combine a sound match and a transcript hit at the same moment; Knowledge could cite the source alongside its existing lexical results; external plugins could adopt the lookup or stay text-only. [#206714](https://github.com/openclaw/openclaw/pull/206714) is related local embedding-provider work, not a capture hook. An adapter must actually declare audio support, regardless of the model family name.

Before shipping capture, maintainers need to decide whether source-scoped vectors survive restart and same-model rebuilds, how deletion and model changes invalidate them, and whether separately authorized playback can reuse an original attachment or retain a lossless copy. A locator is not permission to play audio. This example changes no storage schema, permissions, public plugin contract, or recording defaults.

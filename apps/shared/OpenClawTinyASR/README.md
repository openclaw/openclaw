# On-device dictation

Chat dictation can run on the phone, Mac or browser with [TinyASR](https://github.com/dkaraush/tinyasr) by Dmytro
Karaush, licensed under Apache-2.0. The engine has no other dependencies. Nothing is bundled except the engine: the
language pack is downloaded after the person accepts it.

[`dictation-packs.json`](../OpenClawKit/Sources/OpenClawKit/Resources/dictation-packs.json) is the one source for the
engine revision, the model revision, and the size and SHA-256 of every download. All four clients read it.

## Shared behavior

Every client follows the same rules:

1. **Language.** Take the client's dictation language and try `language-Script`, `language-REGION`, then `language` in
   `languages`. No match means the language is not covered, and the previous dictation engine runs.
2. **Pack.** A language needs its pack and `voiceDetector`. The web also needs `engine.wasm`. Partial downloads resume
   with a `Range` request. A file is usable only after its size and SHA-256 match. Remove deletes the pack and any
   partial file.
3. **Consent.** The first dictation in a covered language offers the download and shows its size. Until the pack is
   ready, or after **Not now**, the previous engine runs. The offer appears once per pack; settings can always start it.
   An accepted download that was interrupted continues by itself at the next dictation. Settings list the pack for the
   current language and any other downloaded pack, each with its size and **Remove**.
4. **Session.** Pass `vocabulary` as the session's context description, then feed mono 16 kHz float audio. `commit`
   appends words and `partial` replaces the open words. An empty `partial` keeps them: the final pass can return nothing
   for speech it already showed. Words are joined with a space unless `join` is true. Finishing runs the final pass,
   then removes the `...` that marks an unfinished sentence.
5. **Fallback.** If the engine cannot load or start, the previous engine starts for the same tap. Audio never leaves the
   device while this engine is in use.

## Native builds

`build.sh` fetches only the library source at the pinned commit, then compiles it with a pinned Rust toolchain. No
binary is checked in; the app's normal signing covers the result.

- **iOS** builds and links it in the app target, like the [Watch voice library](../OpenClawWatchRTC/README.md).
- **macOS** and **Android** include it when `OPENCLAW_TINYASR_NATIVE=1`. Release packaging sets it. Other builds need no
  Rust and keep the system engine.
- **Web** downloads the WebAssembly file from the same commit with the language pack. It can be reproduced from source
  with `nightly-2026-12-15` and the `+simd128` command in upstream `web/build.sh`.

## Updating

Change both revisions in `dictation-packs.json` together, copy `size` and `lfs.oid` from the Hugging Face tree API,
update the WebAssembly hash, and run the engine test on each client. Do not take model hashes from the GitHub copies;
several differ from the files served by Hugging Face.

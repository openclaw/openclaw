---
summary: "Awaited replacements for historical transcript-key lookup and TTS prompt preparation"
title: "Awaited transcript and TTS helpers"
read_when:
  - Migrating a plugin from synchronous transcript-key lookup
  - Preparing TTS prompts without main-thread database reads
---

## Historical transcript keys

Use `resolveTranscriptSessionKeyBySessionIdAsync` from
`openclaw/plugin-sdk/session-store-runtime` to find the session key that owns an
exact transcript identity:

```ts
import { resolveTranscriptSessionKeyBySessionIdAsync } from "openclaw/plugin-sdk/session-store-runtime";

const sessionKey = await resolveTranscriptSessionKeyBySessionIdAsync({
  agentId,
  sessionId,
  storePath,
});
```

| Field or behavior | Detail                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Returns           | `Promise<string \| undefined>`                                                                                                                                            |
| Parameters        | `agentId`, `env`, `sessionId`, `storePath` (same as the synchronous helper). Pass `storePath` for a configured or shared store.                                           |
| Missing data      | An absent database or unknown identity returns `undefined` without creating a database.                                                                                   |
| History           | Includes retained historical transcript windows after the session reset to a new identity. `getSessionEntryByIdAsync` reads only current entries and is not a substitute. |
| Authorization     | The helper resolves ownership only. Enforce your own authorization before you disclose transcript contents.                                                               |
| Deprecated        | Synchronous `resolveTranscriptSessionKeyBySessionId`. It warns and points to the awaited replacement.                                                                     |

## TTS prompts

For one prompt, await the public `api.runtime.tts.buildSystemPromptHintAsync`
method. Older hosts can lack it; report an upgrade requirement instead of falling
back to a synchronous database read:

```ts
const prepareHint = api.runtime.tts.buildSystemPromptHintAsync;
if (!prepareHint) {
  throw new Error("Update OpenClaw to use async TTS prompt preparation.");
}

const hint = await prepareHint(config, agentId, {
  messageToolOnly: true,
});
```

The result is `string | undefined`; disabled TTS produces no hint. Explicit
configuration and `OPENCLAW_TTS_PREFS` keep their precedence.

The `openclaw/plugin-sdk/tts-runtime` subpath is private to bundled plugins.
Bundled code that needs several TTS helpers in one turn can prepare once and
pass the result to each call. Its synchronous overloads with required
`preparedTtsPreferences` remain supported:

```ts
import {
  buildTtsSystemPromptHint,
  prepareTtsPreferences,
  resolveTtsConfig,
  resolveTtsPrefsPath,
} from "openclaw/plugin-sdk/tts-runtime";

const preparedTtsPreferences = await prepareTtsPreferences();
const prefsPath = resolveTtsPrefsPath(resolveTtsConfig(config, agentId), preparedTtsPreferences);
const hint = buildTtsSystemPromptHint(config, agentId, {
  messageToolOnly: true,
  preparedTtsPreferences,
});
```

`PreparedTtsPreferences` is a private readonly type. It is valid for one turn;
prepare a new one for the next turn. It keeps the selected machine path, and
each helper reads preference-file contents when it runs.

The unprepared synchronous overloads of `resolveTtsPrefsPath` and
`buildTtsSystemPromptHint` keep their return values and behavior but are
deprecated. Use the awaited replacements, or pass the preparation above, to avoid
synchronous state-database reads and deprecation warnings.

## Removal timing

These deprecated adapters are supported through **2026-12-31**, the final
compatibility day. Removal ships in the **first January 2027 stable release**,
without a Plugin SDK major version. The prepared SQL-free TTS overloads stay
supported. See the [complete SQLite migration guide](/plugins/sdk-migration/sqlite-async)
and [removal timeline](/plugins/sdk-migration/removal-timeline).

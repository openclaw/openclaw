import { resolveStateDir } from "../config/paths.js";
import { normalizeExportText } from "./store-artifacts.js";
import { createTranscriptsStore, type TranscriptArtifactKind } from "./store.js";

export function listLocalTranscripts() {
  return createTranscriptsStore(resolveStateDir()).listSessionEntries();
}

export async function showLocalTranscript(selector: string) {
  const store = createTranscriptsStore(resolveStateDir());
  const entry = await store.readSessionEntry(selector);
  if (!entry) {
    return undefined;
  }
  const { markdown } = await store.readSummary(entry.session);
  await store.materializeSessionArtifacts(entry.session, "summary");
  return { entry, markdown: markdown === undefined ? undefined : normalizeExportText(markdown) };
}

export async function materializeLocalTranscript(selector: string, kind: TranscriptArtifactKind) {
  const store = createTranscriptsStore(resolveStateDir());
  const entry = await store.readSessionEntry(selector);
  if (!entry) {
    return undefined;
  }
  const artifacts = await store.materializeSessionArtifacts(entry.session, kind);
  return { entry, artifacts };
}

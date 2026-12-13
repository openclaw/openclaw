import path from "node:path";
import {
  deleteSessionEntryLifecycle,
  listSessionEntriesCore,
} from "../../config/sessions/session-accessor.js";
import { disposeSessionReadContexts } from "../session-read-contexts.test-support.js";

export async function deletePersistentSessionStoreRows({
  agentId,
  storePath,
}: {
  agentId: string;
  storePath: string;
}): Promise<void> {
  for (const { sessionKey } of listSessionEntriesCore({ agentId, storePath })) {
    await deleteSessionEntryLifecycle({
      agentId,
      storePath,
      target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
      archiveTranscript: false,
      deleteTranscriptWithoutArchive: true,
      deleteDeliveryArtifacts: true,
    });
  }
}

export async function resetPersistentGatewaySessionStore(dir: string): Promise<void> {
  const { settleGatewaySessionStoreFixture } =
    await import("./server-sessions-resources.test-helpers.js");
  const { projection } = await settleGatewaySessionStoreFixture(dir);
  if (!projection) {
    throw new Error("Persistent session fixture requires its suite Gateway projection");
  }
  await disposeSessionReadContexts();
  const storePath = path.join(dir, "sessions.json");
  await deletePersistentSessionStoreRows({ agentId: "main", storePath });
  await settleGatewaySessionStoreFixture(dir);
}

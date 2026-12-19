import {
  clearStoreWriterQueuesForTest,
  type StoreWriterQueue,
} from "../../shared/store-writer-queue.js";
import { SQLITE_SESSION_WRITER_QUEUES } from "../../state/openclaw-agent-write-admission-state.js";
import { clearSessionSkillPromptRefCache } from "./skill-prompt-blobs.js";

export const WRITER_QUEUES = new Map<string, StoreWriterQueue>();

export function clearSessionStoreCacheForTest(): void {
  clearSessionSkillPromptRefCache();
  clearStoreWriterQueuesForTest(WRITER_QUEUES, "session store queue cleared for test");
  clearStoreWriterQueuesForTest(
    SQLITE_SESSION_WRITER_QUEUES,
    "SQLite session store queue cleared for test",
  );
}

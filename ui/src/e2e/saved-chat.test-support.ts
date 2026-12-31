import type { Page } from "playwright";

export function savedChatOpenedAt(page: Page, sessionKey: string): Promise<number | undefined> {
  return page.evaluate(async (key) => {
    const result = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.addEventListener("success", () => resolve(request.result));
        request.addEventListener("error", () =>
          reject(request.error ?? new Error("Saved chat read failed")),
        );
      });
    if (!(await indexedDB.databases()).some(({ name }) => name === "openclaw-chat-snapshots")) {
      return undefined;
    }
    const database = await result(indexedDB.open("openclaw-chat-snapshots"));
    try {
      const records: { sessionKey: string; savedAt: number }[] = await result(
        database.transaction("snapshotMetadata").objectStore("snapshotMetadata").getAll(),
      );
      return records.find((record) => record.sessionKey.includes(key))?.savedAt;
    } finally {
      database.close();
    }
  }, sessionKey);
}

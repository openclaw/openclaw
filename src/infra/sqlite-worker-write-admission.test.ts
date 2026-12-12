import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  readWorkerRows,
  useSqliteWorkerStoreFixture,
} from "./sqlite-worker-fixture.test-support.js";
import { runSqliteWorkerStoreWrite } from "./sqlite-worker-store.js";

const { databasePath, open } = useSqliteWorkerStoreFixture("sqlite-write-admission-");

it("keeps existing write callers compatible and consumes a separate effect only at commit", async () => {
  const file = databasePath();
  const gatePath = path.join(path.dirname(file), "prepared");
  await writeFile(gatePath, "ready");
  const store = await open(file, {
    type: "prepare",
    markerPath: path.join(path.dirname(file), "preparation"),
    gatePath,
    guarded: true,
  });
  const current = vi.fn();
  const append = (value: string, options?: { beforeCommit?: () => void }) =>
    runSqliteWorkerStoreWrite(
      store,
      (scope) => scope.execute({ type: "append", input: { value } }),
      current,
      [file],
      options,
    );
  await expect(
    runSqliteWorkerStoreWrite(
      store,
      (scope) => scope.execute({ type: "append", input: { value: "legacy" } }),
      current,
      [file],
    ),
  ).resolves.toMatchObject({ writes: 1 });
  expect(current.mock.calls.length).toBeGreaterThan(1);
  current.mockClear();
  let effectCalls = 0;
  const once = () => {
    if (++effectCalls > 1) {
      throw new Error("effect already consumed");
    }
  };
  await expect(append("one-use", { beforeCommit: once })).resolves.toMatchObject({ writes: 2 });
  expect(effectCalls).toBe(1);
  expect(current.mock.calls.length).toBeGreaterThan(1);
  const refuse = vi.fn(() => {
    throw new Error("effect refused");
  });
  await expect(append("must roll back", { beforeCommit: refuse })).rejects.toThrow(
    "effect refused",
  );
  expect(refuse).toHaveBeenCalledOnce();
  expect(await readWorkerRows(store)).toEqual(["legacy", "one-use"]);
  await store.close();
  expect(await readWorkerRows(await open(file))).toEqual(["legacy", "one-use"]);
});

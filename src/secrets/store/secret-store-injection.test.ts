import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { writeSecretStoreEntryForConfigRefInDatabase } from "./secret-store-config-ref.kernel.js";
import {
  ensureSecretStoreOnRequestState,
  readSecretStoreOnRequestState,
  refreshSecretStoreOnRequestState,
  watchSecretStoreOnRequestState,
} from "./secret-store-on-request-state.js";
import * as secretStore from "./secret-store.js";
import {
  deleteSecretStoreEntry,
  listSecretStoreEntries,
  readSecretStoreExecEnvironment,
  SECRET_STORE_DEFAULT_INJECTION,
  type SecretStoreWriteParams,
  updateSecretStoreAllowedHosts,
  updateSecretStoreInjection,
  writeSecretStoreEntry,
  writeSecretStoreEntryWithRollback,
} from "./secret-store.js";

const scope = { kind: "team" } as const;
let state: OpenClawTestState;

beforeEach(async () => {
  state = await createOpenClawTestState({ label: "secret-injection" });
});

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  await state.cleanup();
});

function write(name: string, options: Partial<SecretStoreWriteParams> = {}) {
  return writeSecretStoreEntry({
    scope,
    name,
    value: `${name.toLowerCase()}-value`,
    kind: "env",
    updatedBy: "test",
    ...options,
  });
}

async function injectionOf(name: string) {
  const entries = await listSecretStoreEntries({ scope });
  return entries.find((entry) => entry.name === name)?.injection;
}

function storedInjection(name: string) {
  return openOpenClawStateDatabase()
    .db.prepare("SELECT injection FROM secret_store_entries WHERE name = ?")
    .get(name);
}

it("creates new entries on request and keeps the setting across value updates", async () => {
  expect(SECRET_STORE_DEFAULT_INJECTION).toBe("on-request");
  await write("REGION");
  expect(await injectionOf("REGION")).toBe("on-request");
  await write("REGION", { injection: "always" });
  expect(await injectionOf("REGION")).toBe("always");
  await write("REGION", { value: "rotated" });
  expect(await injectionOf("REGION")).toBe("always");
  await updateSecretStoreInjection({
    scope,
    name: "REGION",
    injection: "on-request",
    updatedBy: "test",
  });
  expect(await injectionOf("REGION")).toBe("on-request");
});

it("treats a row without the setting as always injected, also after an update", async () => {
  await write("LEGACY");
  openOpenClawStateDatabase()
    .db.prepare("UPDATE secret_store_entries SET injection = NULL WHERE name = ?")
    .run("LEGACY");
  expect(await injectionOf("LEGACY")).toBe("always");
  await write("LEGACY", { value: "rotated" });
  expect(storedInjection("LEGACY")).toEqual({ injection: null });
});

it("applies the default again when a deleted name is created anew", async () => {
  await write("REGION", { injection: "always" });
  await deleteSecretStoreEntry({ scope, name: "REGION" });
  await write("REGION");
  expect(await injectionOf("REGION")).toBe("on-request");
});

it("restores the previous setting when a write is rolled back", async () => {
  await write("REGION", { injection: "always" });
  const pending = await writeSecretStoreEntryWithRollback({
    scope,
    name: "REGION",
    value: "next",
    kind: "env",
    injection: "on-request",
    updatedBy: "test",
  });
  expect(await injectionOf("REGION")).toBe("on-request");
  expect(await pending.rollback()).toBe(true);
  expect(await injectionOf("REGION")).toBe("always");
});

it("refuses to change the setting of a missing entry", async () => {
  await write("REGION");
  await expect(
    updateSecretStoreInjection({ scope, name: "MISSING", injection: "always", updatedBy: "test" }),
  ).rejects.toMatchObject({ code: "SECRET_STORE_INVALID_INJECTION" });
});

it("mints config reference entries on request", () => {
  const { name } = writeSecretStoreEntryForConfigRefInDatabase({
    baseName: "PROVIDER_KEY",
    value: "minted-value",
    writer: "test",
    now: Date.now(),
  });
  expect(storedInjection(name)).toEqual({ injection: "on-request" });
});

it("puts only always-injected entries in the default exec environment", async () => {
  await write("ALWAYS_REGION", { injection: "always" });
  await write("NAMED_REGION");
  await write("ALWAYS_KEY", { kind: "secret", injection: "always", allowedHosts: ["a.example"] });
  await write("NAMED_KEY", { kind: "secret", allowedHosts: ["b.example"] });
  const environment = await readSecretStoreExecEnvironment({ includeSecretSentinels: true });
  expect(Object.keys(environment.env ?? {})).toEqual(["ALWAYS_REGION"]);
  expect(Object.keys(environment.secretSentinels ?? {})).toEqual(["ALWAYS_KEY"]);
  expect(environment.secretEgressBindings?.map((binding) => binding.name)).toEqual(["ALWAYS_KEY"]);
  expect(environment.entries?.map((entry) => [entry.name, entry.injection])).toEqual([
    ["ALWAYS_KEY", "always"],
    ["ALWAYS_REGION", "always"],
    ["NAMED_KEY", "on-request"],
    ["NAMED_REGION", "on-request"],
  ]);
  expect(environment.entries?.find((entry) => entry.name === "NAMED_KEY")?.sentinel).toBeTruthy();
  expect(JSON.stringify(environment)).not.toContain("named_key-value");
});

it("reads a store that lacks the column as always injected", async () => {
  await write("REGION");
  openOpenClawStateDatabase().db.exec("ALTER TABLE secret_store_entries DROP COLUMN injection");
  const environment = await readSecretStoreExecEnvironment({
    includeSecretSentinels: false,
    current: true,
  });
  expect(environment.env).toEqual({ REGION: "region-value" });
});

describe("on-request state", () => {
  it("tracks the deliverable entries on request by name", async () => {
    await refreshSecretStoreOnRequestState();
    expect(readSecretStoreOnRequestState()).toMatchObject({ env: [], protected: [] });
    await write("REGION");
    await refreshSecretStoreOnRequestState();
    expect(readSecretStoreOnRequestState()).toMatchObject({ env: ["REGION"], protected: [] });
    await write("KEY", { kind: "secret" });
    await updateSecretStoreInjection({
      scope,
      name: "REGION",
      injection: "always",
      updatedBy: "test",
    });
    await refreshSecretStoreOnRequestState();
    expect(readSecretStoreOnRequestState()).toMatchObject({ env: [], protected: [] });
    await write("KEY", { kind: "secret", allowedHosts: ["api.example.test"] });
    await refreshSecretStoreOnRequestState();
    expect(readSecretStoreOnRequestState()).toMatchObject({ env: [], protected: ["KEY"] });
  });

  it("learns names, kinds and hosts without reading values into the run", async () => {
    await write("REGION");
    await write("KEY", { kind: "secret", allowedHosts: ["api.example.test"] });
    await write("ALWAYS_REGION", { injection: "always" });
    const entries = await secretStore.listOnRequestSecretStoreEntries();
    expect(entries).toEqual([
      { name: "KEY", kind: "secret", allowedHosts: ["api.example.test"] },
      { name: "REGION", kind: "env", allowedHosts: [] },
    ]);
  });

  it("ignores an entry that exec would drop", async () => {
    await write("REGION");
    await write("KEY", { kind: "secret", allowedHosts: ["api.example.test"] });
    openOpenClawStateDatabase()
      .db.prepare("UPDATE secret_store_entries SET value = '__OPENCLAW_REDACTED__'")
      .run();
    await refreshSecretStoreOnRequestState();
    expect(readSecretStoreOnRequestState()).toMatchObject({ env: [], protected: [] });
  });

  it("leaves hidden GitHub records out", async () => {
    await write("REGION");
    openOpenClawStateDatabase()
      .db.prepare("UPDATE secret_store_entries SET name = ?")
      .run(`github-oauth-${"a".repeat(32)}`);
    expect(await secretStore.listOnRequestSecretStoreEntries()).toEqual([]);
  });

  it("reads the store on demand only while no watcher runs", async () => {
    await write("REGION");
    const errors = vi.fn();
    const reads = vi.spyOn(secretStore, "listOnRequestSecretStoreEntries");
    await ensureSecretStoreOnRequestState(errors);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(readSecretStoreOnRequestState().env).toEqual(["REGION"]);
    const watch = watchSecretStoreOnRequestState(errors);
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    await ensureSecretStoreOnRequestState(errors);
    expect(reads).toHaveBeenCalledTimes(2);
    watch.stop();
    watch.stop();
    await ensureSecretStoreOnRequestState(errors);
    expect(reads).toHaveBeenCalledTimes(3);
    expect(errors).not.toHaveBeenCalled();
    reads.mockRestore();
  });

  it("counts a protected entry as soon as it gets its first allowed host", async () => {
    await write("KEY", { kind: "secret" });
    const errors = vi.fn();
    const watch = watchSecretStoreOnRequestState(errors);
    try {
      await ensureSecretStoreOnRequestState(errors);
      expect(readSecretStoreOnRequestState().protected).toEqual([]);
      await updateSecretStoreAllowedHosts({
        scope,
        name: "KEY",
        allowedHosts: ["api.example.test"],
        updatedBy: "test",
      });
      await ensureSecretStoreOnRequestState(errors);
      expect(readSecretStoreOnRequestState().protected).toEqual(["KEY"]);
    } finally {
      watch.stop();
    }
    expect(errors).not.toHaveBeenCalled();
  });

  it("makes a run wait for a read that starts while it is already waiting", async () => {
    type OnRequestEntries = Awaited<ReturnType<typeof secretStore.listOnRequestSecretStoreEntries>>;
    const older = createDeferred<OnRequestEntries>();
    const newer = createDeferred<OnRequestEntries>();
    const reads = vi
      .spyOn(secretStore, "listOnRequestSecretStoreEntries")
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const watch = watchSecretStoreOnRequestState(vi.fn());
    try {
      let ready = false;
      const ensured = ensureSecretStoreOnRequestState(vi.fn()).then(() => {
        ready = true;
      });
      const change = refreshSecretStoreOnRequestState();
      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
      older.resolve([]);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(ready).toBe(false);
      newer.resolve([{ name: "REGION", kind: "env", allowedHosts: [] }]);
      await Promise.all([ensured, change]);
      expect(readSecretStoreOnRequestState().env).toEqual(["REGION"]);
    } finally {
      watch.stop();
      reads.mockRestore();
    }
  });

  it("makes a run wait for a watcher read that is still running", async () => {
    await refreshSecretStoreOnRequestState();
    await write("REGION");
    const errors = vi.fn();
    const watch = watchSecretStoreOnRequestState(errors);
    try {
      await ensureSecretStoreOnRequestState(errors);
      expect(readSecretStoreOnRequestState().env).toEqual(["REGION"]);
    } finally {
      watch.stop();
    }
    expect(errors).not.toHaveBeenCalled();
  });

  it("repeats a watcher read that failed before the next run is built", async () => {
    await refreshSecretStoreOnRequestState();
    await write("REGION");
    const errors = vi.fn();
    const reads = vi.spyOn(secretStore, "listOnRequestSecretStoreEntries");
    reads.mockRejectedValueOnce(new Error("locked"));
    const watch = watchSecretStoreOnRequestState(errors);
    try {
      await ensureSecretStoreOnRequestState(errors);
      expect(readSecretStoreOnRequestState().env).toEqual(["REGION"]);
    } finally {
      watch.stop();
      reads.mockRestore();
    }
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("refreshes after a store change until stopped", async () => {
    await refreshSecretStoreOnRequestState();
    const errors = vi.fn();
    const watch = watchSecretStoreOnRequestState(errors);
    await write("REGION");
    await vi.waitFor(() => expect(readSecretStoreOnRequestState().env).toEqual(["REGION"]));
    watch.stop();
    await deleteSecretStoreEntry({ scope, name: "REGION" });
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(readSecretStoreOnRequestState().env).toEqual(["REGION"]);
    expect(errors).not.toHaveBeenCalled();
  });
});

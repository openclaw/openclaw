import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { describe, expect, it, vi } from "vitest";
import {
  buildPluginLoaderAliasMap,
  buildPluginLoaderJitiOptions,
} from "../../../../src/plugins/sdk-alias.js";
import {
  createMemorySearchDeadlineControl,
  MEMORY_SEARCH_DEADLINE_CONTROL,
} from "./search-deadline-control.js";

describe("createMemorySearchDeadlineControl", () => {
  it("shares the legacy memory channel with embedding providers through the SDK loader", async () => {
    const entry = fileURLToPath(new URL("../../../../extensions/ollama/index.ts", import.meta.url));
    const aliases = buildPluginLoaderAliasMap(entry, undefined, import.meta.url, "src");
    const load = createJiti(import.meta.url, buildPluginLoaderJitiOptions(aliases));
    const embedding = await load.import<
      typeof import("../../../../src/plugin-sdk/embedding-providers.js")
    >("openclaw/plugin-sdk/embedding-providers");
    const memory = await load.import<
      typeof import("../../../../src/plugin-sdk/memory-core-host-engine-storage.js")
    >("openclaw/plugin-sdk/memory-core-host-engine-storage");
    expect(memory.MEMORY_SEARCH_DEADLINE_CONTROL).toBe(embedding.EMBEDDING_DEADLINE_CONTROL);
    expect(MEMORY_SEARCH_DEADLINE_CONTROL).toBe(embedding.EMBEDDING_DEADLINE_CONTROL);
    const control = createMemorySearchDeadlineControl();
    const options = { [MEMORY_SEARCH_DEADLINE_CONTROL]: control };
    const listener = vi.fn();
    control.subscribe(listener);
    options[embedding.EMBEDDING_DEADLINE_CONTROL].report("pause");
    options[embedding.EMBEDDING_DEADLINE_CONTROL].report("resume");
    expect(listener.mock.calls).toEqual([["pause"], ["resume"]]);
  });

  it("balances overlapping owned phases so one resume cannot re-arm early", () => {
    const control = createMemorySearchDeadlineControl();
    const events: string[] = [];
    control.subscribe((action) => events.push(action));
    control.report("pause");
    control.report("pause");
    control.report("resume");
    expect(events).toEqual(["pause"]);
    control.report("resume");
    expect(events).toEqual(["pause", "resume"]);
  });

  it("ignores resume reports without a matching pause", () => {
    const control = createMemorySearchDeadlineControl();
    const listener = vi.fn();
    control.subscribe(listener);
    control.report("resume");
    expect(listener).not.toHaveBeenCalled();
  });

  it("replays the active pause to a subscriber that attaches mid-phase", () => {
    const control = createMemorySearchDeadlineControl();
    control.report("pause");
    const events: string[] = [];
    control.subscribe((action) => events.push(action));
    expect(events).toEqual(["pause"]);
    control.report("resume");
    expect(events).toEqual(["pause", "resume"]);
  });

  it("rolls back only new subscriptions when pause replay throws", () => {
    const control = createMemorySearchDeadlineControl();
    const error = new Error("init-failed");
    const fail = () => {
      throw error;
    };
    const [existing, failing, healthy] = [vi.fn(), vi.fn(fail), vi.fn()];
    control.subscribe(existing);
    control.report("pause");
    expect(() => control.subscribe(existing.mockImplementationOnce(fail))).toThrow(error);
    expect(() => control.subscribe(failing)).toThrow(error);
    const nested = vi.fn().mockImplementationOnce(() => {
      control.subscribe(nested);
      throw error;
    });
    expect(() => control.subscribe(nested)).toThrow(error);
    const caughtInner = vi.fn().mockImplementationOnce(() => {
      expect(() => control.subscribe(caughtInner.mockImplementationOnce(fail))).toThrow(error);
    });
    control.subscribe(caughtInner);
    control.subscribe(healthy);
    control.report("resume");
    expect(failing.mock.calls).toEqual([["pause"]]);
    expect(nested.mock.calls).toEqual([["pause"], ["pause"], ["resume"]]);
    expect(caughtInner.mock.calls).toEqual([["pause"], ["pause"], ["resume"]]);
    expect(healthy.mock.calls).toEqual([["pause"], ["resume"]]);
    expect(existing).toHaveBeenLastCalledWith("resume");
  });

  it("stops notifying after unsubscribe", () => {
    const control = createMemorySearchDeadlineControl();
    const listener = vi.fn();
    const unsubscribe = control.subscribe(listener);
    unsubscribe();
    control.report("pause");
    expect(listener).not.toHaveBeenCalled();
  });
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MemoryFlushPlanResolution } from "../../plugins/memory-state.js";

const { warnMock, resolvePlanMock, nativeMock } = vi.hoisted(() => ({
  warnMock: vi.fn(),
  resolvePlanMock: vi.fn(),
  nativeMock: vi.fn(() => false),
}));
// mock-isolation: Host-timing cases supply a memory plan directly, excluding plugin discovery.
vi.mock("../../plugins/memory-state.js", () => ({
  resolveMemoryFlushPlan: resolvePlanMock,
  isMemoryFlushPlanNativeProviderOwned: nativeMock,
}));
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: () => ({
      ...actual.createSubsystemLogger("auto-reply/memory-flush"),
      warn: warnMock,
    }),
  };
});
import {
  memoryFlushResultIsSilent,
  resolveChatMemoryFlushPlan,
  savesMemoryNotes,
} from "./memory-flush-plan.js";

const resolvePlan = (params: Partial<Parameters<typeof resolveChatMemoryFlushPlan>[0]>) =>
  resolveChatMemoryFlushPlan({ writable: true, ...params });

const filePlan = { prompt: "Save", systemPrompt: "Use the file", relativePath: "memory/today.md" };
const providerPlan = {
  prompt: "Save",
  systemPrompt: "Use persistence",
  persistenceToolNames: ["knowledge_save_page"],
};
function setPlan(plan: MemoryFlushPlanResolution["plan"]) {
  resolvePlanMock.mockReturnValue({ pluginId: "knowledge", selectedSlotOwner: true, plan });
}
function config(memoryFlush: { enabled?: boolean }) {
  return { agents: { defaults: { compaction: { memoryFlush } } } };
}
beforeEach(() => setPlan(providerPlan));
afterEach(() => {
  resolvePlanMock.mockReset();
  nativeMock.mockReset().mockReturnValue(false);
  warnMock.mockReset();
});

it.each([
  [
    {
      payloads: [{ text: "NO_REPLY" }],
      meta: { terminalReply: { disposition: "visible", text: "NO_REPLY" } },
    },
    false,
  ],
  [{ payloads: [], meta: { terminalReply: { disposition: "silent" } } }, true],
] as const)("uses the recorded outcome rather than text: %j", (result, silent) => {
  expect(memoryFlushResultIsSilent(result)).toBe(silent);
});

it("caps reserve and maintenance headroom for an 8000-token context window", () => {
  expect(resolvePlan({ contextWindowTokens: 8_000 })?.plan).toMatchObject({
    reserveTokensFloor: 2_000,
    softThresholdTokens: 3_000,
  });
});

it("returns null when memory flush is disabled", () => {
  expect(resolvePlan({ cfg: config({ enabled: false }) })).toBeNull();
  expect(resolvePlanMock).not.toHaveBeenCalled();
});

it.each([
  ["a writable chat", { writable: true }, filePlan, false, true],
  ["a read-only chat with file notes", { writable: false }, filePlan, true, false],
  ["a read-only chat with a memory provider", { writable: false }, providerPlan, true, true],
  ["an incognito chat", { writable: true, incognito: true }, filePlan, false, false],
  ["a private session", { writable: true, privateSession: true }, filePlan, false, false],
  [
    "an incognito session key",
    { writable: true, sessionKey: "agent:main:dashboard:incognito-1" },
    filePlan,
    false,
    false,
  ],
] as const)("decides whether notes are saved for %s", (_name, chat, plan, native, saved) => {
  setPlan(plan);
  nativeMock.mockReturnValue(native);
  expect(savesMemoryNotes(chat)).toBe(saved);
});

it("counts an unreadable plan as no notes", () => {
  resolvePlanMock.mockImplementation(() => {
    throw new Error("broken plugin");
  });
  expect(savesMemoryNotes({ writable: true })).toBe(false);
});

it("rejects overlapping lookup and persistence tools with plugin attribution", () => {
  setPlan({ ...providerPlan, lookupToolNames: ["knowledge_grep", "knowledge_save_page"] });
  expect(resolvePlan({})).toBeNull();
  expect(warnMock).toHaveBeenCalledOnce();
  expect(warnMock).toHaveBeenCalledWith(expect.stringContaining('plugin "knowledge"'));
});

import { vi, type MockInstance } from "vitest";
import * as configRuntime from "../../../config/config.js";
import * as sessionAccessor from "../../../config/sessions/session-accessor.js";
import * as sessionHistory from "../../../config/sessions/session-history.js";
import * as announceRuntime from "./subagent-announce.runtime.js";

type Implementation<T extends (...args: never[]) => unknown> = Parameters<
  MockInstance<T>["mockImplementation"]
>[0];
type AnnounceTestDeps = Pick<typeof announceRuntime, "getRuntimeConfig"> & {
  callGateway: Implementation<typeof announceRuntime.callSubagentLifecycleGateway>;
};

type OutputTestDeps = Pick<
  typeof announceRuntime,
  "getRuntimeConfig" | "readSessionMessagesAsync" | "resolveSessionStorePathCore"
> & {
  readSubagentSessionEntry: (
    ...args: Parameters<typeof announceRuntime.readSubagentSessionEntry>
  ) =>
    | ReturnType<typeof announceRuntime.readSubagentSessionEntry>
    | Awaited<ReturnType<typeof announceRuntime.readSubagentSessionEntry>>;
  callGateway: AnnounceTestDeps["callGateway"];
  findTranscriptEvent: typeof sessionAccessor.findTranscriptEvent;
  findSessionTranscriptArchiveEventReadOnly: typeof sessionHistory.findSessionTranscriptArchiveEventReadOnly;
};

type Overrides = Partial<AnnounceTestDeps & OutputTestDeps>;
type Scope = "announce" | "output";
const scopes = new Map<Scope, Overrides>();
const restoreOverrides: Array<() => void> = [];

type Callable = Extract<NonNullable<Parameters<typeof vi.fn>[0]>, (...args: never[]) => unknown>;
type MethodKeys<T> = keyof { [K in keyof T as T[K] extends Callable ? K : never]: T[K] };
function install<T extends object, K extends keyof T & MethodKeys<Required<T>>>(owner: T, key: K) {
  const createSpy = () => vi.spyOn(owner, key);
  return (implementation?: Parameters<ReturnType<typeof createSpy>["mockImplementation"]>[0]) => {
    const original = owner[key];
    if (!implementation || Object.is(original, implementation)) {
      return;
    }
    const alreadyMocked = vi.isMockFunction(original);
    const spy = createSpy();
    const previous = spy.getMockImplementation();
    spy.mockImplementation(implementation);
    restoreOverrides.push(() => {
      if (!alreadyMocked) {
        spy.mockRestore();
      } else if (previous) {
        spy.mockImplementation(previous);
      } else {
        spy.mockReset();
      }
    });
  };
}

function replaceOverrides(scope: Scope, overrides?: Overrides) {
  for (const restore of restoreOverrides.splice(0).toReversed()) {
    restore();
  }
  scopes.delete(scope);
  if (overrides) {
    scopes.set(scope, { ...overrides });
  }
  const current: Overrides = {};
  for (const entry of scopes.values()) {
    Object.assign(current, entry);
  }
  install(announceRuntime, "callSubagentLifecycleGateway")(current.callGateway);
  install(announceRuntime, "getRuntimeConfig")(current.getRuntimeConfig);
  install(configRuntime, "getRuntimeConfig")(current.getRuntimeConfig);
  if (current.readSubagentSessionEntry) {
    install(
      announceRuntime,
      "readSubagentSessionEntry",
    )(async (...args) => current.readSubagentSessionEntry!(...args));
  }
  install(announceRuntime, "readSessionMessagesAsync")(current.readSessionMessagesAsync);
  install(announceRuntime, "resolveSessionStorePathCore")(current.resolveSessionStorePathCore);
  install(sessionAccessor, "findTranscriptEvent")(current.findTranscriptEvent);
  install(
    sessionHistory,
    "findSessionTranscriptArchiveEventReadOnly",
  )(current.findSessionTranscriptArchiveEventReadOnly);
}

export const announceTesting = {
  setDepsForTest: (overrides?: Partial<AnnounceTestDeps>) =>
    replaceOverrides("announce", overrides),
};

export const outputTesting = {
  setDepsForTest: (overrides?: Partial<OutputTestDeps>) => replaceOverrides("output", overrides),
};

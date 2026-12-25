import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncTelegramMenuCommands } from "./bot-native-command-menu.js";
import { setTelegramRuntime } from "./runtime.js";
import { clearTelegramRuntimeForTest } from "./runtime.test-support.js";
import type { TelegramRuntime } from "./runtime.types.js";

const ledgerRows = new Map<string, unknown>();
const ledgerRegisterCalls: Array<{ key: string; value: unknown }> = [];
const ledgerDeleteCalls: string[] = [];
let nextBotId = 1_000_000;

function createLedgerStore<T>(): PluginStateKeyedStore<T> {
  return {
    register: async (key, value) => {
      ledgerRegisterCalls.push({ key, value });
      ledgerRows.set(key, value);
    },
    registerIfAbsent: async (key, value) => {
      if (ledgerRows.has(key)) {
        return false;
      }
      ledgerRows.set(key, value);
      return true;
    },
    lookup: async (key) => ledgerRows.get(key) as T | undefined,
    consume: async (key) => {
      const value = ledgerRows.get(key) as T | undefined;
      ledgerRows.delete(key);
      return value;
    },
    delete: async (key) => {
      ledgerDeleteCalls.push(key);
      return ledgerRows.delete(key);
    },
    entries: async () => [],
    clear: async () => ledgerRows.clear(),
  };
}

type MenuOptions = Parameters<typeof syncTelegramMenuCommands>[0];
type MenuCommands = MenuOptions["commandsToRegister"];
type MenuScope = { scope?: { type?: string }; language_code?: string };
function createMenu(botToken = `${nextBotId++}:test-token`) {
  const deleteMyCommands = vi.fn(async (_options?: MenuScope): Promise<void> => undefined);
  const setMyCommands = vi.fn(
    async (_commands: MenuCommands, _options?: MenuScope): Promise<void> => undefined,
  );
  const runtimeLog = vi.fn();
  const runtimeError = vi.fn();
  return {
    deleteMyCommands,
    setMyCommands,
    runtimeLog,
    runtimeError,
    sync: (commandsToRegister: MenuCommands) =>
      syncTelegramMenuCommands({
        bot: { api: { deleteMyCommands, setMyCommands } } as unknown as MenuOptions["bot"],
        runtime: { log: runtimeLog, error: runtimeError, exit: vi.fn() } as MenuOptions["runtime"],
        accountId: botToken,
        botToken,
        commandsToRegister,
      }),
  };
}

const COMMANDS = [{ command: "cmd", description: "Default" }];

type MenuMock = ReturnType<typeof createMenu>["setMyCommands"];
function setMyCommandsCall(setMyCommands: MenuMock, index: number) {
  const call = setMyCommands.mock.calls.at(index);
  if (!call) {
    throw new Error(`Expected setMyCommands call ${index}`);
  }
  return call;
}

const setMyCommandsPayload = (mock: MenuMock, index: number) => setMyCommandsCall(mock, index)[0];

beforeEach(() => {
  ledgerRows.clear();
  ledgerRegisterCalls.length = 0;
  ledgerDeleteCalls.length = 0;
  const openKeyedStore = (<T>() =>
    createLedgerStore<T>()) as TelegramRuntime["state"]["openKeyedStore"];
  setTelegramRuntime({ state: { openKeyedStore }, channel: {} } as TelegramRuntime);
});

afterEach(() => {
  clearTelegramRuntimeForTest();
});

describe("bot-native-command-menu sync lifecycle", () => {
  it("clears menus left in every scope before publishing the DM and group menus", async () => {
    const { deleteMyCommands, setMyCommands, sync } = createMenu();
    await sync(COMMANDS);
    expect(deleteMyCommands.mock.calls.map(([options]) => options)).toEqual([
      undefined,
      { scope: { type: "all_group_chats" } },
      { scope: { type: "all_private_chats" } },
    ]);
    expect(setMyCommands.mock.calls.map(([payload, options]) => [payload, options])).toEqual([
      [COMMANDS, undefined],
      [COMMANDS, { scope: { type: "all_group_chats" } }],
    ]);
  });

  it("resyncs when command order changes (#32017)", async () => {
    const { deleteMyCommands, setMyCommands, sync } = createMenu();
    const commands = [
      { command: "bravo", description: "B" },
      { command: "alpha", description: "A" },
    ];
    await sync(commands);
    expect(setMyCommands).toHaveBeenCalledTimes(2);
    await sync(commands.toReversed());
    expect(setMyCommands).toHaveBeenCalledTimes(4);

    expect(deleteMyCommands).toHaveBeenCalledTimes(6);
  });

  it("does not cache empty-menu hash when deleteMyCommands fails", async () => {
    const { deleteMyCommands, sync } = createMenu();
    deleteMyCommands
      .mockRejectedValueOnce(new Error("transient failure"))
      .mockResolvedValue(undefined);
    await sync([]);
    expect(deleteMyCommands.mock.calls.map(([options]) => options)).toEqual([
      undefined,
      { scope: { type: "all_group_chats" } },
    ]);
    await sync([]);
    expect(deleteMyCommands).toHaveBeenCalledTimes(4);
  });

  it("retries with fewer commands without reporting a recovered error", async () => {
    const { setMyCommands, runtimeError, sync } = createMenu();
    setMyCommands.mockRejectedValueOnce(new Error("400: Bad Request: BOT_COMMANDS_TOO_MUCH"));
    const commands = Array.from({ length: 100 }, (_, index) => ({
      command: `custom_${index}`,
      description: `Custom ${index}`,
    }));
    await sync(commands);
    expect(setMyCommands).toHaveBeenCalledTimes(3);
    for (const index of [1, 2]) {
      expect(setMyCommandsPayload(setMyCommands, index)).toEqual(commands.slice(0, 80));
    }
    expect(runtimeError).not.toHaveBeenCalled();
  });

  it("clears localized menus from earlier versions and retries a failed cleanup", async () => {
    const botId = "876543211";
    ledgerRows.set(botId, { version: 1, languageCodes: [" FR ", "zz", "en-GB", 42] });
    const { deleteMyCommands, setMyCommands, sync } = createMenu(`${botId}:test-token`);
    let failFrenchGroupClear = true;
    deleteMyCommands.mockImplementation(async (options?: MenuScope) => {
      if (
        failFrenchGroupClear &&
        options?.language_code === "fr" &&
        options.scope?.type === "all_group_chats"
      ) {
        failFrenchGroupClear = false;
        throw new Error("localized cleanup failed");
      }
    });
    const localizedClears = () =>
      deleteMyCommands.mock.calls.flatMap(([options]) => options?.language_code ?? []);

    await sync(COMMANDS);
    expect(setMyCommands).toHaveBeenCalledTimes(2);
    expect(localizedClears()).toEqual(["fr", "fr"]);
    expect(ledgerRows.has(botId)).toBe(true);

    await sync(COMMANDS);
    expect(setMyCommands).toHaveBeenCalledTimes(4);
    expect(localizedClears()).toHaveLength(4);
    expect(ledgerRows.has(botId)).toBe(false);

    await sync(COMMANDS);
    expect(setMyCommands).toHaveBeenCalledTimes(4);
  });

  it("preserves future locale-ledger versions and fails closed before Telegram API calls", async () => {
    const botId = "876543215";
    const futureLedger = { version: 2, languageCodes: [" FR ", "zz", 42], unexpected: true };
    const originalShape = structuredClone(futureLedger);
    ledgerRows.set(botId, futureLedger);
    const { deleteMyCommands, setMyCommands, runtimeError, sync } = createMenu(
      `${botId}:test-token`,
    );
    await sync(COMMANDS);
    expect(runtimeError).toHaveBeenCalledTimes(1);
    await sync(COMMANDS);
    expect(runtimeError).toHaveBeenCalledTimes(2);

    expect(ledgerRows.get(botId)).toBe(futureLedger);
    expect(ledgerRows.get(botId)).toEqual(originalShape);
    expect(ledgerRegisterCalls).toHaveLength(0);
    expect(ledgerDeleteCalls).toHaveLength(0);
    expect(deleteMyCommands).not.toHaveBeenCalled();
    expect(setMyCommands).not.toHaveBeenCalled();
    for (const [message] of runtimeError.mock.calls) {
      expect(message).toContain("unsupported future version 2");
      expect(message.length).toBeLessThanOrEqual(180);
    }
  });
});

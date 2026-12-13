// @vitest-environment node
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  SkillsLibraryActivateResult,
  SkillsLibraryListResult,
  SkillsLibraryReadResult,
} from "../../../../packages/gateway-protocol/src/index.ts";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayBrowserClient } from "../../api/gateway.ts";
import { SLASH_COMMANDS } from "../../lib/chat/commands.ts";
import { refreshSlashCommands } from "../../lib/chat/slash-command-catalog.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { buildSkillLibraryMock } from "../../test-helpers/skill-library-fixtures.ts";
import { ComposerLibrarySession } from "./composer-library-session.ts";

const read = buildSkillLibraryMock()[0];
const sessionKey = "agent:main:alice";
const list: SkillsLibraryListResult = {
  entries: [],
  profileId: "profile-bob",
  multipleProfiles: true,
  defaultTarget: "personal",
  canManageWorkspace: false,
  defaultSelectionLimit: 64,
  session: { sessionKey, selections: [], attachable: [] },
};
const activated: SkillsLibraryActivateResult = {
  sessionKey,
  selections: [],
  sessionActivation: "next-turn",
};

describe("composer session library ownership", () => {
  it.each([
    ["attach", "refused"],
    ["detach", "refused"],
    ["attach", "refresh failed"],
    ["detach", "refresh failed"],
  ] as const)("previews a held %s and recovers when %s", async (action, outcome) => {
    const client = new GatewayBrowserClient({ url: "ws://127.0.0.1:12345" });
    const clicked = read.entry;
    const sibling = buildSkillLibraryMock()[2].entry;
    const adding = action === "attach";
    const before = adding ? [sibling] : [sibling, clicked];
    const after = adding ? [sibling, clicked] : [sibling];
    const held = {
      ...list,
      entries: [clicked, sibling],
      session: { sessionKey, selections: before, attachable: adding ? [clicked] : [] },
    };
    const activation = createDeferred<SkillsLibraryActivateResult>();
    const request = vi
      .spyOn(client, "request")
      .mockResolvedValueOnce(held)
      .mockImplementationOnce(() => activation.promise)
      .mockRejectedValueOnce(new Error("Library could not be refreshed."))
      .mockResolvedValue({ commands: [], models: [] });
    onTestFinished(() => request.mockRestore());
    const library = new ComposerLibrarySession(vi.fn());
    library.synchronize({
      client,
      connectionEpoch: 1,
      sessionKey,
      agentId: "main",
      isCurrent: () => true,
    });
    await library.load();

    const writing = library.activate(
      action,
      clicked.skillId,
      adding ? clicked.revision : undefined,
    );
    const displayed = () => library.displayResult?.session?.selections.map((pin) => pin.skillId);
    expect(displayed()).toEqual(after.map((pin) => pin.skillId));
    expect(library.result).toBe(held);
    expect(library.busy).toBe(true);
    await library.openRead(sibling.skillId, sibling.revision);
    await library.load(true);
    expect(request).toHaveBeenCalledTimes(2);

    if (outcome === "refused") {
      activation.reject(new Error("Selection could not be saved."));
      expect(await writing).toBeNull();
      expect(displayed()).toEqual(before.map((pin) => pin.skillId));
      expect(library.error).toBe("Selection could not be saved.");
      expect(request).toHaveBeenCalledTimes(2);
    } else {
      // Another client can add a pin after this tab read its Library list.
      const remote = { ...sibling, skillId: "remote-skill", name: "remote_command" };
      const confirmed = [...after, remote];
      const selections = confirmed.map(({ skillId, name, revision, ownerProfileId }) => ({
        skillId,
        revision,
        ownerProfileId,
        name: skillId === clicked.skillId ? "gateway_command_name" : name,
      }));
      activation.resolve({ ...activated, selections });
      expect(await writing).toBeNull();
      expect(displayed()).toEqual(confirmed.map((pin) => pin.skillId));
      expect(library.result).toBeNull();
      expect(library.displayResult?.session?.selections).toMatchObject(selections);
      expect(library.displayResult?.session?.attachable).toEqual(adding ? [] : [clicked]);
      expect(library.error).toBe("Library could not be refreshed.");
      expect(library.actionsBlocked).toBe(true);
      request.mockResolvedValueOnce({
        ...held,
        session: { sessionKey, selections: confirmed, attachable: adding ? [] : [clicked] },
      });
      await library.load(true);
      expect(library.displayResult).toBe(library.result);
      expect(library.actionsBlocked).toBe(false);
      expect(library.error).toBeNull();
    }
    expect(library.busy).toBe(false);
  });

  it.each(["list", "read", "activate"] as const)(
    "discards a late %s result after the viewer connection changes",
    async (operation) => {
      const client = new GatewayBrowserClient({ url: "ws://127.0.0.1:12345" });
      const { promise: deferred, resolve } = createDeferred<
        SkillsLibraryListResult | SkillsLibraryReadResult | SkillsLibraryActivateResult
      >();
      const request = vi.spyOn(client, "request").mockImplementationOnce(async () => deferred);
      const library = new ComposerLibrarySession(vi.fn());
      let epoch = 1;
      library.synchronize({
        client,
        connectionEpoch: 1,
        sessionKey,
        agentId: "main",
        isCurrent: () => epoch === 1,
      });
      const pending =
        operation === "list"
          ? library.load()
          : operation === "read"
            ? library.openRead(read.entry.skillId, read.entry.revision)
            : library.activate("detach", read.entry.skillId);
      epoch = 2;
      library.synchronize({
        client,
        connectionEpoch: 2,
        sessionKey,
        agentId: "main",
        isCurrent: () => epoch === 2,
      });
      resolve(operation === "list" ? list : operation === "read" ? read : activated);
      const feedback = await pending;
      if (operation === "activate") {
        expect(feedback).toBeNull();
      }
      expect(library.result).toBeNull();
      expect(library.read).toBeNull();
      expect(library.busy).toBe(false);
      expect(library.loading).toBe(false);
      expect(request).toHaveBeenCalledTimes(1);
      request.mockResolvedValue(list);
      await library.load();
      expect(library.result).toEqual(list);
      expect(request).toHaveBeenLastCalledWith("skills.library.list", { sessionKey });
      request.mockRestore();
    },
  );

  it.each(["success", "write-error", "refresh-error"] as const)(
    "returns current activation feedback only after successful refresh (%s)",
    async (outcome) => {
      const client = new GatewayBrowserClient({ url: "ws://127.0.0.1:12345" });
      const request = vi.spyOn(client, "request").mockResolvedValue({ commands: [] });
      onTestFinished(() => request.mockRestore());
      if (outcome === "write-error") {
        request.mockRejectedValueOnce(new Error("Selection could not be saved."));
      } else {
        request.mockResolvedValueOnce(activated);
        if (outcome === "refresh-error") {
          request.mockRejectedValueOnce(new Error("Library could not be refreshed."));
        } else {
          request.mockResolvedValueOnce(list);
        }
      }
      const library = new ComposerLibrarySession(vi.fn());
      library.synchronize({
        client,
        connectionEpoch: 1,
        sessionKey,
        agentId: "main",
        isCurrent: () => true,
      });
      const feedback = await library.activate("refresh", read.entry.skillId);
      expect(feedback).toBe(
        outcome === "success"
          ? "Skill selections updated for the next reply. A reply in progress keeps its current revision."
          : null,
      );
      expect(library.busy).toBe(false);
      expect(library.error).toBe(
        outcome === "success"
          ? null
          : outcome === "write-error"
            ? "Selection could not be saved."
            : "Library could not be refreshed.",
      );
    },
  );

  it("retires every cached command variant of the session when metadata refresh fails", async () => {
    const client = new GatewayBrowserClient({ url: "ws://127.0.0.1:12345" });
    vi.spyOn(client, "hello", "get").mockReturnValue(gatewayHelloForMethods(["commands.list"]));
    const pin = (name: string) => ({
      commands: [
        { name, textAliases: [`/${name}`], description: name, source: "plugin", scope: "text" },
      ],
    });
    const { promise: lateBeta, resolve: settleBeta } = createDeferred<unknown>();
    const catalogs = [pin("old_alpha"), pin("old_wt"), pin("other_pin"), lateBeta];
    catalogs.push(pin("new_alpha"), pin("new_wt"), pin("new_beta"));
    const request = vi.spyOn(client, "request").mockImplementation(async (method) => {
      if (method === "commands.list") {
        return catalogs.shift();
      }
      if (method === "skills.library.activate") {
        return activated;
      }
      if (method === "skills.library.list") {
        return list;
      }
      throw new Error("Chat metadata could not be refreshed.");
    });
    onTestFinished(async () => {
      request.mockRestore();
      await refreshSlashCommands({ client: null });
    });
    const open = (sessionSkillScope: string, key = sessionKey) =>
      refreshSlashCommands({ client, agentId: "main", sessionKey: key, sessionSkillScope });
    const shown = (name: string) => SLASH_COMMANDS.some((command) => command.name === name);
    await open('[null,"/alpha"]');
    await open('["wt",null]');
    await open('[null,"/other"]', "agent:main:other");
    const stale = open('[null,"/beta"]');
    const library = new ComposerLibrarySession(vi.fn());
    library.synchronize({
      client,
      connectionEpoch: 1,
      sessionKey,
      agentId: "main",
      isCurrent: () => true,
    });
    expect(await library.activate("refresh", read.entry.skillId)).toBeNull();
    expect(library.error).toBe("Chat metadata could not be refreshed.");
    // A catalog read started before activation can neither apply nor repopulate the cache.
    settleBeta(pin("stale_beta"));
    await stale;
    expect(shown("stale_beta")).toBe(false);
    for (const [scope, name] of [
      ['[null,"/alpha"]', "new_alpha"],
      ['["wt",null]', "new_wt"],
      ['[null,"/beta"]', "new_beta"],
    ] as const) {
      await open(scope);
      expect.soft(shown(name), name).toBe(true);
    }
    // Other sessions keep their cached catalog.
    await open('[null,"/other"]', "agent:main:other");
    expect(shown("other_pin")).toBe(true);
    expect(request.mock.calls.filter(([method]) => method === "commands.list")).toHaveLength(7);
  });
});

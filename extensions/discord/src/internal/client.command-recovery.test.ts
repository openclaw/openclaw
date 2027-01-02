import { Routes } from "discord-api-types/v10";
import { expect, it, vi } from "vitest";
import { Client } from "./client.js";
import { createTestCommand } from "./test-builders.test-support.js";

const appId = "123456789012345678";
const commandPath = `/api/v10/applications/${appId}/commands`;

function fixture(
  names: string[],
  handle: (method: string, path: string, body?: string) => Response,
) {
  const commands = names.map((name) => createTestCommand(name));
  function commandAt(index: number) {
    const command = commands[index];
    if (!command) {
      throw new Error("Missing synthetic command");
    }
    return command;
  }
  const requests: string[] = [];
  const register = vi.fn(async () => {});
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const method = init?.method ?? "GET";
    const path = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    ).pathname;
    requests.push(`${method} ${path}`);
    return handle(method, path, typeof init?.body === "string" ? init.body : undefined);
  });
  const client = new Client(
    {
      clientId: appId,
      token: "synthetic",
      requestOptions: { fetch },
      commandDeployHashStore: { lookup: async () => undefined, register },
    },
    { commands },
  );
  return { client, commands, commandAt, requests, register };
}

function missingCommand() {
  return Response.json({ code: 10063, message: "Unknown Application Command" }, { status: 404 });
}

it("uses the existing bulk replacement when recreation encounters the 100-command cap", async () => {
  let remoteCount = 100;
  const names = Array.from({ length: 100 }, (_, index) => `command-${index}`);
  const { client, commands, commandAt, requests, register } = fixture(
    names,
    (method, path, body) => {
      expect(path.startsWith(commandPath)).toBe(true);
      if (method === "GET") {
        return Response.json(
          commands.map((command, index) => ({
            ...command.serialize(),
            id: String(234567890123456789n + BigInt(index)),
            ...(index === 0 ? { description: "Old description" } : {}),
          })),
        );
      }
      if (method === "PATCH") {
        remoteCount--;
        remoteCount++;
        return missingCommand();
      }
      if (method === "POST") {
        expect(remoteCount).toBe(100);
        expect(JSON.parse(body ?? "null")).toEqual(commandAt(0).serialize());
        return Response.json({ code: 30032, message: "Maximum commands reached" }, { status: 400 });
      }
      expect(method).toBe("PUT");
      const desired: unknown[] = JSON.parse(body ?? "null");
      expect(desired).toEqual(commands.map((command) => command.serialize()));
      remoteCount = desired.length;
      return Response.json(desired);
    },
  );
  await client.deployCommands();
  expect(requests.map((request) => request.split(" ")[0])).toEqual(["GET", "PATCH", "POST", "PUT"]);
  expect(remoteCount).toBe(100);
  expect(register).toHaveBeenCalledOnce();
});

it("propagates failed recreation without saving a hash or deleting obsolete commands", async () => {
  const { client, commandAt, requests, register } = fixture(["status"], (method) => {
    if (method === "GET") {
      return Response.json([
        { ...commandAt(0).serialize(), id: "234567890123456789", description: "Old description" },
        { ...commandAt(0).serialize(), id: "345678901234567890", name: "obsolete" },
      ]);
    }
    if (method === "PATCH") {
      return missingCommand();
    }
    expect(method).toBe("POST");
    return Response.json({ code: 50013, message: "Missing permissions" }, { status: 403 });
  });
  await expect(client.deployCommands()).rejects.toMatchObject({ status: 403, discordCode: 50013 });
  expect(requests.map((request) => request.split(" ")[0])).toEqual(["GET", "PATCH", "POST"]);
  expect(register).not.toHaveBeenCalled();
  await expect(client.deployCommands()).rejects.toMatchObject({ status: 403, discordCode: 50013 });
  expect(requests).toHaveLength(6);
  expect(register).not.toHaveBeenCalled();
});

it("recovers two stale commands in one pass", async () => {
  const recreated: string[] = [];
  const { client, commands, commandAt, requests, register } = fixture(
    ["status", "help"],
    (method, _path, body) => {
      if (method === "GET") {
        return Response.json(
          commands.map((command, index) =>
            Object.assign(command.serialize(), {
              id: String(234567890123456789n + BigInt(index)),
              description: "Old description",
            }),
          ),
        );
      }
      if (method === "PATCH") {
        return missingCommand();
      }
      expect(method).toBe("POST");
      const command = commandAt(recreated.length);
      expect(JSON.parse(body ?? "null")).toEqual(command.serialize());
      recreated.push(command.name);
      return Response.json({
        ...command.serialize(),
        id: String(456789012345678901n + BigInt(recreated.length)),
      });
    },
  );
  await client.deployCommands();
  expect(recreated).toEqual(["status", "help"]);
  expect(requests.map((request) => request.split(" ")[0])).toEqual([
    "GET",
    "PATCH",
    "PATCH",
    "POST",
    "POST",
  ]);
  expect(register).toHaveBeenCalledOnce();
});

it("leaves guild-scoped command deployment and errors unchanged", async () => {
  const guildPath = `/api/v10${Routes.applicationGuildCommands(appId, "567890123456789012")}`;
  const guildCommand = { ...createTestCommand("guild-only").serialize(), id: "678901234567890123" };
  const guildCommandRoute = Routes.applicationGuildCommand(
    appId,
    "567890123456789012",
    guildCommand.id,
  );
  let guildCommands = [guildCommand];
  const { client, commandAt, register } = fixture(["status"], (method, path, body) => {
    if (path === guildPath || path === `/api/v10${guildCommandRoute}`) {
      if (method === "PUT") {
        expect(JSON.parse(body ?? "null")).toEqual([guildCommand]);
        guildCommands = [guildCommand];
        return Response.json(guildCommands);
      }
      expect(method).toBe("PATCH");
      expect(path).toBe(`/api/v10${guildCommandRoute}`);
      return missingCommand();
    }
    expect(path.startsWith(commandPath)).toBe(true);
    if (method === "GET") {
      return Response.json([
        { ...commandAt(0).serialize(), id: "234567890123456789", description: "Old" },
      ]);
    }
    if (method === "PATCH") {
      return missingCommand();
    }
    expect(method).toBe("POST");
    return Response.json({ ...commandAt(0).serialize(), id: "345678901234567890" });
  });
  await client.rest.put(Routes.applicationGuildCommands(appId, "567890123456789012"), {
    body: [guildCommand],
  });
  await client.deployCommands();
  expect(guildCommands).toEqual([guildCommand]);
  await expect(client.rest.patch(guildCommandRoute, { body: guildCommand })).rejects.toMatchObject({
    status: 404,
    discordCode: 10063,
  });
  expect(register).toHaveBeenCalledOnce();
});

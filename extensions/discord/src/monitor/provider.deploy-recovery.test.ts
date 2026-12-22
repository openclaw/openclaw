import { expect, it, vi } from "vitest";
import { Client } from "../internal/client.js";
import { Command } from "../internal/commands.js";
import { runDiscordCommandDeployInBackground } from "./provider.deploy.js";

class StatusCommand extends Command {
  name = "status";
  override description = "Current status";
  run() {}
}

it.each([
  { status: 404, code: 10063, recovered: true },
  { status: 404, code: 10002, recovered: false },
  { status: 403, code: 50013, recovered: false },
])(
  "reconciles a command removed after listing only for Unknown Application Command ($code)",
  async ({ status, code, recovered }) => {
    const command = new StatusCommand();
    const remote = new Map([
      [
        "234567890123456789",
        { ...command.serialize(), id: "234567890123456789", description: "Old status" },
      ],
      [
        "345678901234567890",
        { ...command.serialize(), id: "345678901234567890", name: "obsolete" },
      ],
    ]);
    const requests: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const method = init?.method ?? "GET";
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      ).pathname;
      requests.push(method);
      if (method === "GET") {
        return Response.json([...remote.values()]);
      }
      if (method === "PATCH") {
        if (code === 10063) {
          remote.delete("234567890123456789");
        }
        return Response.json({ code, message: "Synthetic deployment failure" }, { status });
      }
      if (method === "POST") {
        if (typeof init?.body !== "string") {
          throw new Error("Expected a JSON command body");
        }
        expect(JSON.parse(init.body)).toEqual(command.serialize());
        const created = { ...command.serialize(), id: "456789012345678901" };
        remote.set(created.id, created);
        return Response.json(created);
      }
      if (method === "DELETE") {
        expect(path).toBe("/api/v10/applications/123456789012345678/commands/345678901234567890");
        remote.delete("345678901234567890");
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected command request: ${method} ${path}`);
    });
    const completion = Promise.withResolvers<void>();
    const register = vi.fn(async () => completion.resolve());
    const log = vi.fn(() => completion.resolve());
    const client = new Client(
      {
        clientId: "123456789012345678",
        token: "synthetic",
        requestOptions: { fetch },
        commandDeployHashStore: { lookup: async () => undefined, register },
      },
      { commands: [command] },
    );

    runDiscordCommandDeployInBackground({
      client,
      runtime: { log, error: vi.fn(), exit: vi.fn() },
      enabled: true,
      accountId: "default",
    });
    await completion.promise;

    if (recovered) {
      expect([...remote.values()]).toEqual([{ ...command.serialize(), id: "456789012345678901" }]);
      expect(requests).toEqual(["GET", "PATCH", "POST", "DELETE"]);
      expect(register).toHaveBeenCalledOnce();
      expect(log).not.toHaveBeenCalled();
      await client.deployCommands();
      expect(requests).toHaveLength(4);
    } else {
      expect(requests).toEqual(["GET", "PATCH"]);
      expect(register).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledOnce();
      expect(remote).toHaveLength(2);
    }
  },
);

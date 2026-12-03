import { Socket } from "node:net";
import { expect, it, vi } from "vitest";
import { prepareManagedAgyPlacement } from "./managed-placement.js";
import { openAgyService } from "./service-client.js";

vi.mock("./service-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./service-client.js")>()),
  openAgyService: vi.fn(),
}));

const account = {
  agentId: "main",
  profile: "11cc92e6-5ca8-44d5-a711-9d5bc0c1b35a",
  models: [{ id: "fixture", label: "Fixture" }],
};
const params = {
  account,
  model: "fixture",
  toolNames: ["exec"],
  bridge: { url: "http://127.0.0.1:1234/mcp", authorization: "Bearer synthetic" },
  signal: new AbortController().signal,
  assertCurrent: () => {},
};

it.each(["Read @file.txt", "x".repeat(24001)])(
  "rejects unrepresentable instructions before service contact",
  (developerInstructions) => {
    expect(() => prepareManagedAgyPlacement({ ...params, developerInstructions })).toThrow(
      /developer instructions/,
    );
    expect(openAgyService).not.toHaveBeenCalled();
  },
);

it("hands only typed turn facts to the service and keeps tool grants out of the prompt pipe", async () => {
  const writes: string[] = [];
  const socket = new Socket();
  vi.spyOn(socket, "write").mockImplementation(
    (chunk, encoding: BufferEncoding | ((error?: Error) => void) | undefined, done) => {
      writes.push(String(chunk));
      if (typeof encoding === "function") {
        encoding();
      } else {
        done?.();
      }
      return true;
    },
  );
  vi.mocked(openAgyService).mockResolvedValueOnce({
    socket,
    close: () => socket.destroy(),
    first: { ok: true },
    read: async () => ({ ok: true }),
  });
  await using placement = prepareManagedAgyPlacement({
    ...params,
    developerInstructions: "",
    conversationId: "8c3857ae-d629-42c3-896c-b1254237101e",
  });
  const transport = await placement.open(params.signal, params.assertCurrent);
  expect(openAgyService).toHaveBeenCalledWith(
    {
      op: "turn",
      agentId: "main",
      generation: account.profile,
      model: "fixture",
      developerInstructions: "",
      conversationId: "8c3857ae-d629-42c3-896c-b1254237101e",
      toolNames: ["exec"],
      bridge: params.bridge,
    },
    params.signal,
  );
  await transport.writePrompt("{}\n");
  expect(writes).toEqual(["{}\n"]);
  expect(transport.requiresServiceExit).toBe(true);
});

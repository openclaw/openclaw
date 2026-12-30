import { expect, it, vi } from "vitest";
import { coreGatewayHandlers } from "./core-handlers.js";
import { prepareGatewayRequestHandler } from "./lazy-core-handlers.js";

const recallLoaded = vi.hoisted(() => vi.fn());
vi.mock(import("./sessions-search-recall.js"), async (importOriginal) => {
  recallLoaded();
  return { ...(await importOriginal()) };
});

it("prepares session lists without loading transcript recall", async () => {
  const list = await prepareGatewayRequestHandler(coreGatewayHandlers["sessions.list"]!);
  expect(list.prepareRead).toBeTypeOf("function");
  expect(recallLoaded).not.toHaveBeenCalled();
  await prepareGatewayRequestHandler(coreGatewayHandlers["sessions.search"]!);
  expect(recallLoaded).toHaveBeenCalledOnce();
});

import { afterEach, expect, it, vi } from "vitest";
import { nextEventLoopTurn } from "../../../../test/helpers/promise.js";
import { createChildAdapter } from "./child.js";
import { createStubChild, readyChildAdapter } from "./child.test-support.js";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("../../spawn-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../spawn-utils.js")>()),
  spawnAndWait: spawnMock,
}));
const start = readyChildAdapter(createChildAdapter);
afterEach(() => vi.unstubAllEnvs());

it("reports actual root exit synchronously while output remains open", async ({
  onTestFinished,
}) => {
  vi.stubEnv("OPENCLAW_SERVICE_MARKER", "");
  const stub = createStubChild();
  spawnMock.mockResolvedValue(stub.child);
  const adapter = await start({ argv: ["synthetic-child"], stdinMode: "pipe-open" });
  onTestFinished(() => adapter.dispose());
  const onExit = vi.fn();
  adapter.onExit(onExit);
  stub.emitExit(1);
  expect(onExit).toHaveBeenCalledExactlyOnceWith(1, null);
  const late = vi.fn();
  adapter.onExit(late);
  expect(late).toHaveBeenCalledExactlyOnceWith(1, null);
  const settled = vi.fn();
  void adapter.wait().then(settled);
  await nextEventLoopTurn();
  expect(settled).not.toHaveBeenCalled();
  stub.emitClose(1);
  await adapter.wait();
});

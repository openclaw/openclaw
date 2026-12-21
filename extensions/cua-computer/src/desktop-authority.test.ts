import {
  registerComputerUseProvider,
  type ScreenSnapshotResult,
} from "openclaw/plugin-sdk/computer-use";
import type { OpenClawPluginNodeHostCommand } from "openclaw/plugin-sdk/plugin-entry";
import { describe, expect, it, onTestFinished } from "vitest";
import { createTestProvider, driver, pngImage, result } from "./commands.test-helpers.js";

async function registerDesktop() {
  const native = driver();
  native.getDesktopState.mockResolvedValue({
    ...(await native.getDesktopState()),
    images: [pngImage(100, 50)],
  });
  const commands: OpenClawPluginNodeHostCommand[] = [];
  registerComputerUseProvider(
    { registerNodeHostCommand: (command) => commands.push(command) },
    createTestProvider(native.session),
  );
  const snapshot = commands.find((entry) => entry.command === "screen.snapshot")!;
  const command = commands.find((entry) => entry.command === "computer.act")!;
  return { command, native, snapshot };
}

describe("registered desktop viewer authority", () => {
  it("never authorizes agent input from an unscoped snapshot of a shared execution", async () => {
    const { snapshot, command, native } = await registerDesktop();
    const executionId = "123e4567-e89b-42d3-a456-426614174000";
    onTestFinished(async () => {
      await command.handle(JSON.stringify({ executionId, action: "__close_execution" }));
    });
    await snapshot.handle(JSON.stringify({ executionId, format: "png", maxWidth: 50 }));
    const observation: ScreenSnapshotResult = JSON.parse(
      await snapshot.handle('{"format":"png","maxWidth":100}'),
    );
    await expect(
      command.handle(
        JSON.stringify({
          executionId,
          action: "left_click",
          x: 10,
          y: 10,
          displayFrameId: observation.displayFrameId,
          refWidth: observation.width,
        }),
      ),
    ).rejects.toThrow("COMPUTER_STALE_FRAME");
    expect(native.click).not.toHaveBeenCalled();
  });

  it("refuses viewer input when authority is revoked during geometry preparation", async () => {
    const { command, native } = await registerDesktop();
    const signal = new AbortController().signal;
    let allowed = true;
    const viewer = await command.openDesktop!({
      signal,
      assertCurrent() {
        if (!allowed) {
          throw new Error("viewer authority revoked");
        }
      },
    });
    onTestFinished(() => viewer.close("test-complete"));
    const frame = await viewer.snapshot(signal);
    const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    native.getScreenSize.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return result({ width: 100, height: 50, scale_factor: 1 });
    });
    const acting = viewer.act(
      {
        action: "left_click",
        x: 10,
        y: 10,
        displayFrameId: frame.displayFrameId,
        refWidth: frame.referenceWidth,
      },
      signal,
    );
    const rejected = expect(acting).rejects.toThrow("viewer authority revoked");
    await entered.promise;
    allowed = false;
    release.resolve();
    await rejected;
    expect(native.click).not.toHaveBeenCalled();
  });
});

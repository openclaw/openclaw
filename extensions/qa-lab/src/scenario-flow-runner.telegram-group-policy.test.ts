import { expect, it, vi } from "vitest";
import { runLoadedScenarioFlow } from "./scenario-flow-runner.test-support.js";

function runGroupPolicy(fault?: "disconnect" | "timeout" | "restart") {
  let commands = 0;
  let disconnected = false;
  let started = 1;
  const writes: string[] = [];
  const sendInbound = vi.fn(() => {
    commands += 1;
  });
  const waitForNoOutbound = vi.fn(() => {
    disconnected = fault === "disconnect" && commands === 2;
  });
  const waitForOutbound = vi.fn(() => {
    if (commands === 5 && fault === "timeout") {
      writes.push("sendMessage:502");
      throw new Error("timed out after 60000ms; filtered=4; matched=2");
    }
    writes.push("sendMessage:200");
    if (commands === 1 && fault === "restart") {
      started += 1;
    }
  });
  const account = { groups: { "-42": { allowFrom: ["123"] } } };
  const result = runLoadedScenarioFlow("telegram-group-policy-hot-reload", {
    api: {
      env: {
        cfg: { channels: { telegram: { accounts: { sut: account } } } },
        gateway: {
          call(method: string) {
            if (method === "system.info") {
              return { pid: 10 };
            }
            const row = {
              accountId: "sut",
              running: true,
              connected: !disconnected,
              lastStartAt: started,
            };
            return { channelAccounts: { telegram: [row] } };
          },
        },
      },
      patchConfig: () => {
        disconnected = false;
      },
      readTelegramMessages: () => [],
      readTelegramBotApiMessageWrites: () => [...writes],
      formatErrorMessage: (error: Error) => error.message,
      transport: {
        id: "telegram",
        accountId: "sut",
        reset: vi.fn(),
        sendInbound,
        waitForOutbound,
        waitForNoOutbound,
      },
    },
  });
  return { result, sendInbound, waitForOutbound, waitForNoOutbound };
}

it("keeps all eight group commands on the leased route with the original deadlines", async () => {
  const run = runGroupPolicy();
  await expect(run.result).resolves.toMatchObject({ status: "pass" });
  expect(run.sendInbound).toHaveBeenCalledTimes(8);
  expect(run.sendInbound).toHaveBeenCalledWith(
    expect.objectContaining({
      conversation: { id: "telegram-policy-group", kind: "group" },
      nativeCommand: { name: "whoami" },
    }),
  );
  expect(run.waitForOutbound).toHaveBeenCalledTimes(4);
  expect(run.waitForOutbound).toHaveBeenCalledWith(
    expect.objectContaining({ textIncludes: "Identity", timeoutMs: 60_000 }),
  );
  expect(run.waitForNoOutbound).toHaveBeenCalledTimes(4);
  expect(run.waitForNoOutbound).toHaveBeenCalledWith(expect.objectContaining({ quietMs: 3_000 }));
});

it("does not count a disconnected monitor as silent policy denial", async () => {
  const run = runGroupPolicy("disconnect");
  await expect(run.result).rejects.toThrow(/root denied.*not ready/);
  expect(run.sendInbound).toHaveBeenCalledTimes(2);
});

it("catches a replacement before the next mutation", async () => {
  const run = runGroupPolicy("restart");
  await expect(run.result).rejects.toThrow(/root allowed.*replaced/);
  expect(run.sendInbound).toHaveBeenCalledTimes(1);
});

it("retains observer failure, scoped write outcomes and monitor diagnostics without retry", async () => {
  const run = runGroupPolicy("timeout");
  await expect(run.result).rejects.toThrow(
    /account allowed.*retained.*writes: sendMessage:502; timed out after 60000ms; filtered=4; matched=2/,
  );
  expect(run.sendInbound).toHaveBeenCalledTimes(5);
});

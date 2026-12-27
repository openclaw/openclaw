import { AsyncLocalStorage } from "node:async_hooks";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureAgentQuestionAnswerAuthority,
  createAgentQuestionAnswerAuthority,
  withAgentQuestionAnswerAuthority,
} from "../agents/harness/host-private-capabilities.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";
import {
  getGatewayServiceInstallation,
  withGatewayServiceInstallation,
} from "../infra/gateway-service-installation-context.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { useSpawnBrokerTestFixture } from "../process/spawn-broker/host.test-support.js";
import { spawnAndWait } from "../process/spawn-utils.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { createScheduledGatewayRunner } from "./scheduled-run-gateway-context.js";

it("starts scheduled work without the calling turn's question authority", async () => {
  const runScheduled = createScheduledGatewayRunner();
  const turn = createAgentQuestionAnswerAuthority({
    sessionKey: "agent:main:main",
    fingerprint: "turn",
    project: () => "turn",
    assertActive: () => {},
  });
  await withAgentQuestionAnswerAuthority(turn, async () => {
    await runScheduled(async () => {
      await Promise.resolve();
      expect(captureAgentQuestionAnswerAuthority("agent:main:cron:monitor")).toBeUndefined();
    });
    expect(captureAgentQuestionAnswerAuthority("agent:main:main")).toBe(turn);
    expect(() => captureAgentQuestionAnswerAuthority("agent:main:cron:monitor")).toThrow(
      "question creator authority belongs to another session",
    );
  });
});

describe.skipIf(process.platform === "win32")("scheduled Gateway broker ownership", () => {
  const createBroker = useSpawnBrokerTestFixture(afterEach);
  it("retains its service installation when scheduled work detaches", async () => {
    const installation = {
      root: "/fixture/service",
      version: "1",
      cliVersion: "1",
      databasePath: "/fixture/state.sqlite",
    };
    const runScheduled = withGatewayServiceInstallation({ installation }, () =>
      createScheduledGatewayRunner(),
    );
    await runInDetachedAsyncContext(() =>
      runScheduled(async () => {
        expect(getGatewayServiceInstallation()).toEqual(installation);
      }),
    );
  });
  it("restores only its transport and never borrows another Gateway's broker", async () => {
    const firstBroker = expectDefined(await createBroker(), "first broker");
    const secondBroker = expectDefined(await createBroker(), "second broker");
    const runFirst = runWithSpawnBroker(firstBroker, () => createScheduledGatewayRunner());
    const runWithoutBroker = createScheduledGatewayRunner();
    const callbackContext = new AsyncLocalStorage<string>();
    await callbackContext.run("callback", () =>
      runWithSpawnBroker(secondBroker, () =>
        withGatewayToolCallerIdentity({ agentId: "main", sessionKey: "request" }, async () => {
          await runFirst(async () => {
            await Promise.resolve();
            expect(getSpawnBroker()).toBe(firstBroker);
            expect(getGatewayToolCallerIdentity()).toBeUndefined();
            expect(callbackContext.getStore()).toBe("callback");
          });
          expect(getSpawnBroker()).toBe(secondBroker);
          expect(getGatewayToolCallerIdentity()?.sessionKey).toBe("request");
          await runWithoutBroker(async () => {
            expect(getSpawnBroker()).toBeUndefined();
          });
        }),
      ),
    );

    await firstBroker.close();
    await expect(
      runWithSpawnBroker(secondBroker, () =>
        runFirst(() =>
          spawnAndWait({
            argv: [process.execPath, "-e", "process.exit(0)"],
            options: { stdio: "ignore" },
          }),
        ),
      ),
    ).rejects.toThrow("Spawn broker is unavailable");
  });
});

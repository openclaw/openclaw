import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { describe, expect, it } from "vitest";

const imports = `
  import {collectForRetentionCheck} from ${JSON.stringify(new URL("../test-utils/retention.js", import.meta.url).href)};
  import {readChannelContextGatewayContextResolver} from ${JSON.stringify(new URL("../channels/message-access/admission-evidence.js", import.meta.url).href)};
  import {isChannelRecordSuperseded} from ${JSON.stringify(new URL("./channel-gateway-root-slots.js", import.meta.url).href)};
  import {markPluginRegistryRetired} from ${JSON.stringify(new URL("./registry-lifecycle.js", import.meta.url).href)};
  import {contextParams, createRuntimeBuilder} from ${JSON.stringify(new URL("./registry-runtime.channel-ingress.test-support.js", import.meta.url).href)};
`;

async function runRetentionProbe(body: string) {
  const fixture = spawn(
    process.execPath,
    [
      "--expose-gc",
      ...(process.versions.bun ? [] : ["--import", import.meta.resolve("tsx")]),
      "--input-type=module",
      "-e",
      `${imports}\n${body}`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const [stdout, stderr, [code]] = await Promise.all([
    text(fixture.stdout),
    text(fixture.stderr),
    once(fixture, "close"),
  ]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  return JSON.parse(stdout) as Record<string, unknown>;
}

describe("channel Gateway slot history retention", () => {
  it("releases failed replacement generations", async () => {
    const result = await runRetentionProbe(`
      const gatewayContext = { getRuntimeConfig: () => ({}) };
      const gatewayContextResolver = () => gatewayContext;
      const first = createRuntimeBuilder({
        origin: "bundled",
        id: "retained-channel-owner",
        gatewayContextResolver,
      });
      const ingress = await first.resolveIngress("person-a", {channelId: first.record.id});
      const retained = readChannelContextGatewayContextResolver(
        first.buildContext(contextParams({ingress, channelId: first.record.id})),
      );
      const liveBeforeFailures = retained?.() === gatewayContext;

      const generations = [];
      const failOneGeneration = () => {
        const candidate = createRuntimeBuilder({
          origin: "bundled",
          id: first.record.id,
          gatewayContextResolver,
        });
        markPluginRegistryRetired(candidate.registryBuilder.registry);
        generations.push(new WeakRef(candidate.registryBuilder.registry));
      };
      for (let index = 0; index < 6; index++) failOneGeneration();

      await collectForRetentionCheck("channel-gateway-slot-failed");
      const supersededAfterFailures = isChannelRecordSuperseded(first.record);
      console.log(JSON.stringify({
        liveBeforeFailures,
        supersededAfterFailures,
        liveOwnerStillHeld: first.record.id === "retained-channel-owner",
        trackedGenerations: generations.length,
        retainedGenerations: generations.filter((reference) => reference.deref()).length,
      }));
    `);
    expect(result).toEqual({
      liveBeforeFailures: true,
      supersededAfterFailures: false,
      liveOwnerStillHeld: true,
      trackedGenerations: 6,
      retainedGenerations: 0,
    });
  }, 120_000);

  it("releases committed generations held only by a stale binding's chain", async () => {
    const result = await runRetentionProbe(`
      const gatewayContext = { getRuntimeConfig: () => ({}) };
      const gatewayContextResolver = () => gatewayContext;
      let live = createRuntimeBuilder({
        origin: "bundled",
        id: "committed-channel-owner",
        gatewayContextResolver,
      });
      const oldest = live;
      const ingress = await oldest.resolveIngress("person-a", {channelId: oldest.record.id});
      const retained = readChannelContextGatewayContextResolver(
        oldest.buildContext(contextParams({ingress, channelId: oldest.record.id})),
      );
      const liveBeforeReplacements = retained?.() === gatewayContext;

      const generations = [];
      const commitOneGeneration = (tracked) => {
        const successor = createRuntimeBuilder({
          origin: "bundled",
          id: live.record.id,
          gatewayContextResolver,
        });
        markPluginRegistryRetired(live.registryBuilder.registry);
        if (tracked) generations.push(new WeakRef(live.registryBuilder.registry));
        live = successor;
      };
      for (let index = 0; index < 7; index++) commitOneGeneration(index >= 1 && index <= 5);

      await collectForRetentionCheck("channel-gateway-slot-committed");
      const supersededLive = isChannelRecordSuperseded(live.record);
      const staleBindingRedeems = retained?.() === gatewayContext;
      const supersededOldest = isChannelRecordSuperseded(oldest.record);
      console.log(JSON.stringify({
        liveBeforeReplacements,
        staleBindingRedeems,
        supersededOldest,
        supersededLive,
        liveOwnerStillHeld: live.record.id === "committed-channel-owner",
        trackedGenerations: generations.length,
        retainedGenerations: generations.filter((reference) => reference.deref()).length,
      }));
    `);
    expect(result).toEqual({
      liveBeforeReplacements: true,
      staleBindingRedeems: false,
      supersededOldest: true,
      supersededLive: false,
      liveOwnerStillHeld: true,
      trackedGenerations: 5,
      retainedGenerations: 0,
    });
  }, 120_000);
});

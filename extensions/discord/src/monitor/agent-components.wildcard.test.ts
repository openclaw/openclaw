import assert from "node:assert/strict";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
// Discord tests cover agent components.wildcard plugin behavior.
import { describe, expect, it } from "vitest";
import { buildDiscordComponentCustomId, buildDiscordModalCustomId } from "../components.js";
import { createDiscordComponentControls, createDiscordComponentModal } from "./agent-components.js";

function createWildcardComponents() {
  const context = {
    cfg: {},
    accountId: "default",
    channelRuntime: {
      inbound: createPluginRuntimeMock({
        channel: { inbound: { buildContext: buildChannelInboundEventContext } },
      }).channel.inbound,
    },
  };
  expect(createDiscordComponentControls).toHaveLength(6);
  return [
    ...createDiscordComponentControls.map((createControl) => createControl(context)),
    createDiscordComponentModal(context),
  ];
}

describe("discord wildcard component registration ids", () => {
  it("uses distinct sentinel customIds instead of a shared literal wildcard", () => {
    const components = createWildcardComponents();
    const customIds = components.map((component) => component.customId);

    expect(customIds.some((id) => id === "*")).toBe(false);
    expect(new Set(customIds).size).toBe(customIds.length);
  });

  it("still resolves sentinel ids and runtime ids through wildcard parser key", () => {
    const components = createWildcardComponents();
    const interactionCustomId = buildDiscordComponentCustomId({ componentId: "sel_test" });
    const interactionModalId = buildDiscordModalCustomId("mdl_test");

    for (const component of components) {
      assert(component.customIdParser);
      expect(component.customIdParser(component.customId).key).toBe("*");
      if (component.customId.includes("_modal_")) {
        expect(component.customIdParser(interactionModalId).key).toBe("*");
      } else {
        expect(component.customIdParser(interactionCustomId).key).toBe("*");
      }
    }
  });
});

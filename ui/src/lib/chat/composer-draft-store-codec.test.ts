import { expect, it } from "vitest";
import { parseStoredDraft } from "./composer-draft-store-codec.ts";

it("loads a stored draft that still carries the retired remembered Daybreak color", () => {
  const draft = parseStoredDraft({
    key: "draft",
    ownerKey: "owner",
    gatewayOwner: "gateway",
    recoveryScope: "scope",
    scopeKey: "scope-key",
    updatedAt: 1,
    writeId: "write",
    text: "hello",
    revision: 1,
    attachments: [],
    modelSelection: {
      agentId: "main",
      model: "openai/gpt-6-cyber",
      thinkingLevel: "high",
      cyberAccessProgram: "daybreak_red",
      daybreakAccessProgram: "daybreak_blue",
    },
  });

  expect(draft?.text).toBe("hello");
  expect(draft?.modelSelection).toEqual({
    agentId: "main",
    model: "openai/gpt-6-cyber",
    thinkingLevel: "high",
    cyberAccessProgram: "daybreak_red",
  });
  expect(draft?.modelSelection).not.toHaveProperty("daybreakAccessProgram");
});

it.each([-1, 0.5, 1, null, {}])("rejects an invalid goal attachment reference: %j", (entry) => {
  expect(
    parseStoredDraft({
      key: "draft",
      ownerKey: "owner",
      gatewayOwner: "gateway",
      recoveryScope: "scope",
      scopeKey: "chat",
      updatedAt: 1,
      writeId: "write",
      text: "Edited objective",
      revision: 1,
      goalMode: { action: "edit", goalId: "goal", previousDraft: "Original draft" },
      attachments: [{ blob: new Blob(["original"]), mimeType: "text/plain" }],
      goalPreviousAttachments: [entry],
    }),
  ).toBeNull();
});

it("preserves an older writer's tombstone fence despite leftover rollback data", () => {
  const retired = parseStoredDraft({
    key: "draft",
    ownerKey: "owner",
    gatewayOwner: "gateway",
    recoveryScope: "scope",
    scopeKey: "chat",
    updatedAt: 1,
    writeId: "fence:42",
    revision: 42,
    text: "",
    attachments: [],
    goalPreviousAttachments: [0],
  });
  expect(retired).toMatchObject({ revision: 42, writeId: "fence:42", text: "", attachments: [] });
  expect(retired?.goalPreviousAttachments).toBeUndefined();
});

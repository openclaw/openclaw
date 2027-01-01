import { beforeEach, describe, expect, it, vi } from "vitest";
import { createToolFactoryHarness } from "./tool-factory-test-harness.js";

const client = vi.hoisted(() => ({
  docx: {
    document: { rawContent: vi.fn(), get: vi.fn() },
    documentBlock: { list: vi.fn() },
  },
}));
vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  createFeishuClient: () => client,
}));
const { registerFeishuDocTools } = await import("./docx.js");

function tool() {
  const harness = createToolFactoryHarness({
    channels: { feishu: { enabled: true, appId: "fixture-app", appSecret: "fixture-secret" } },
  });
  registerFeishuDocTools(harness.api);
  return harness.resolveTool("feishu_doc");
}

describe("Feishu document partial read disclosure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    client.docx.document.rawContent.mockResolvedValue({ code: 0, data: { content: "saved text" } });
    client.docx.document.get.mockResolvedValue({
      code: 0,
      data: { document: { title: "Fixture", revision_id: 2 } },
    });
    client.docx.documentBlock.list.mockResolvedValue({
      code: 0,
      data: { items: [{ block_type: 31 }] },
    });
  });

  it.each(["title", "structure", "both"])(
    "discloses a refused %s lookup without losing text",
    async (part) => {
      if (part !== "structure") {
        client.docx.document.get.mockResolvedValue({ code: 99991672, msg: "fixture refusal" });
      }
      if (part !== "title") {
        client.docx.documentBlock.list.mockResolvedValue({ code: 1770003, msg: "fixture refusal" });
      }
      const result = await tool().execute("fixture", { action: "read", doc_token: "fixture-doc" });
      expect(result.details).toMatchObject({ content: "saved text" });
      expect(result.details).not.toHaveProperty("error");
      if (part !== "structure") {
        expect(result.details).toHaveProperty(
          "hint",
          expect.stringContaining("title could not be read (Feishu code 99991672)"),
        );
      }
      if (part !== "title") {
        expect(result.details).toHaveProperty(
          "hint",
          expect.stringContaining("structure could not be read (Feishu code 1770003)"),
        );
        expect(result.details).not.toHaveProperty("block_count");
        expect(result.details).not.toHaveProperty("block_types");
      } else {
        expect(result.details).toHaveProperty("block_count", 1);
        expect(result.details).toHaveProperty("hint", expect.stringContaining("list_blocks"));
      }
    },
  );

  it("keeps successful text, title, counts and the existing structure hint", async () => {
    const result = await tool().execute("fixture", { action: "read", doc_token: "fixture-doc" });
    expect(result.details).toMatchObject({
      title: "Fixture",
      content: "saved text",
      revision_id: 2,
      block_count: 1,
    });
    expect(result.details).toHaveProperty("hint", expect.stringContaining("list_blocks"));
    expect(result.details).toHaveProperty("hint", expect.not.stringContaining("could not be read"));
  });

  it("still reports refusal of the text request as an error", async () => {
    client.docx.document.rawContent.mockResolvedValue({ code: 99991672, msg: "text refused" });
    const result = await tool().execute("fixture", { action: "read", doc_token: "fixture-doc" });
    expect(result.details).toHaveProperty("error", expect.stringContaining("text refused"));
  });
});

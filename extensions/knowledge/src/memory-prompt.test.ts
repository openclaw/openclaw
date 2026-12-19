import type { TObject } from "typebox";
import { expect, it } from "vitest";
import { contract } from "./contract.js";
import { buildKnowledgeMemoryPrompt } from "./memory-prompt.js";
import { RememberItem } from "./remember-contract.js";

const prompt = (tools: string[]) =>
  buildKnowledgeMemoryPrompt({ availableTools: new Set(tools) } as never).join("\n");

function shapeKeys(shape: string) {
  const keys = [...shape.replaceAll(/"[^"]*"/gu, "").matchAll(/(\w+)(\??)(?=\s*[:,}])/gu)];
  return {
    all: keys.map((match) => match[1]!),
    required: keys.filter((match) => !match[2]).map((match) => match[1]!),
  };
}

function expectShapeMatches(shape: string, schema: TObject) {
  const { all, required } = shapeKeys(shape);
  expect(all.filter((key) => !Object.hasOwn(schema.properties, key))).toStrictEqual([]);
  expect((schema.required ?? []).filter((key) => !required.includes(key))).toStrictEqual([]);
  expect(required.filter((key) => !schema.required?.includes(key))).toStrictEqual([]);
}

it("prompt call shapes match the knowledge tool schemas", () => {
  const ops = contract.operations;
  const text = prompt(["knowledge_grep", "knowledge_lookup", "knowledge_remember"]);
  const remember = text.match(/knowledge_remember\(\{.*?\}\] \}\)/u)?.[0];
  const [outer, item] = remember!.split(/\[\{|\}\]/u) as [string, string];
  expectShapeMatches(`${outer}}`, ops.remember.input as TObject);
  expectShapeMatches(`${item}}`, RememberItem);
  expect([...item.matchAll(/"([^"]+)"/gu)].map((match) => match[1])).toStrictEqual(
    RememberItem.properties.kind.anyOf.map((kind: { const: string }) => kind.const),
  );
  for (const op of [ops.lookup, ops.grep]) {
    const shapes = text.match(new RegExp(`${op.tool!.name}\\(\\{[^}]*\\}\\)`, "gu"));
    expect(shapes).toHaveLength(1);
    expectShapeMatches(shapes![0]!, op.input as TObject);
  }
});

it("prompt shows each call shape only with its tool", () => {
  expect(prompt(["knowledge_grep"])).not.toMatch(/knowledge_(lookup|remember)\(/u);
  expect(prompt(["knowledge_lookup"])).toMatch(/knowledge_lookup\(\{ query \}\)/u);
  expect(prompt(["knowledge_lookup"])).not.toMatch(/knowledge_(grep|remember)\(/u);
});

it("advertises the available hold lifecycle tools even without page editing", () => {
  const tools = ["knowledge_grep", "knowledge_record", "knowledge_remember"];
  expect(prompt(tools)).not.toContain("userExcerpt");
  expect(prompt([...tools, "knowledge_correct"])).toContain("userExcerpt");
  for (const tool of ["knowledge_correct", "knowledge_supersede"]) {
    expect(prompt([...tools, tool])).toContain(tool);
    expect(prompt(tools)).not.toContain(tool);
  }
});

it("routes repeated changes to the active claim and keeps new saves separate", () => {
  const tools = ["knowledge_grep", "knowledge_record", "knowledge_remember"];
  const available = prompt([...tools, "knowledge_correct"]);
  expect(available).toMatch(
    /user explicitly replaces.*remember.*correction.*knowledge_grep.*correctionRef.*knowledge_correct/u,
  );
  expect(prompt(["knowledge_correct"])).not.toContain("correctionRef");
  expect(available).toContain("currently active claim for that subject and task");
  expect(available).toContain("even if it replaced an earlier claim");
  expect(available).toMatch(
    /old statement → new statement.*exact line alone.*previousExcerpt,userExcerpt/,
  );
  expect(available).toContain("On cancellation or mismatch, leave memory unchanged");
  for (const text of [available, prompt(tools)]) {
    expect(text).toContain("Do not save a second claim");
    expect(text).toContain("For a genuinely new fact, use knowledge_remember");
  }
  expect(available).not.toContain("direct correction is unavailable");
  const withSupersede = prompt([...tools, "knowledge_supersede"]);
  expect(withSupersede).toContain("If the replacement is already saved, use knowledge_supersede");
  expect(withSupersede).not.toContain("knowledge_correct");
  expect(prompt(tools)).toContain("direct correction is unavailable");
});

it("guides the available claim operation in a write-only session", () => {
  for (const tool of ["knowledge_remember", "knowledge_correct", "knowledge_supersede"]) {
    const text = prompt([tool]);
    expect(text).toContain(tool);
    expect(text).not.toMatch(/knowledge_(grep|lookup|record)\b/u);
    expect(text.includes("leave the claim unchanged")).toBe(tool !== "knowledge_remember");
  }
  expect(prompt(["sessions_history"])).toBe("");
});

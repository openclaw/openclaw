import { Type } from "typebox";
import { expect, it } from "vitest";
import { typeCheckSources } from "../../test/helpers/typescript.js";
import { createCodeModeToolApiFile } from "./code-mode-tool-api.js";
import { defineToolOutputSchema } from "./schema/tool-output-schema.js";

it("shows input constraints without erasing formatted output fields", async () => {
  const file = await createCodeModeToolApiFile("findRecord", {
    source: "openclaw",
    parameters: Type.Object({ query: Type.String({ minLength: 1 }) }),
    outputSchema: Type.Object(
      { id: Type.String({ format: "uuid" }) },
      { additionalProperties: false },
    ),
  });
  expect(file.content).toContain("query: string /* minLength 1 */");
  expect(file.content).toContain("Promise<{ id: string }>");
});

it("preserves extended action results within the shared declaration allowance", async () => {
  const fields = {
    id: Type.String({ format: "uuid" }),
    ...Object.fromEntries(
      Array.from({ length: 120 }, (_, index) => [
        `field_${index}_${"x".repeat(85)}`,
        Type.String(),
      ]),
    ),
  };
  const file = await createCodeModeToolApiFile("records", {
    source: "openclaw",
    parameters: Type.Object({ action: Type.String() }),
    outputSchema: defineToolOutputSchema({
      inputProperty: "action",
      variants: {
        get: Type.Object(
          {
            ...fields,
            canAcceptTransfer: Type.Optional(Type.Boolean()),
            transferBlockedBySuspension: Type.Optional(Type.Literal(true)),
            'read"only': Type.Optional(Type.String()),
          },
          { additionalProperties: false },
        ),
        update: Type.Object(
          { ...structuredClone(fields), warning: Type.Optional(Type.String()) },
          { additionalProperties: false },
        ),
        warn: Type.Object({ ...fields, warning: Type.String() }, { additionalProperties: false }),
        numeric: Type.Object({ ...fields, id: Type.Number() }, { additionalProperties: false }),
      },
    }),
  });
  expect(
    typeCheckSources({
      "/records-consumer.ts": `${file.content}
async function consume(action: string) {
  const result = await records({ action: "get" });
  const id: string = result.id;
  const eligible: boolean | undefined = result.canAcceptTransfer;
  const blocked: true | undefined = result.transferBlockedBySuspension;
  // @ts-expect-error A read can omit transfer eligibility.
  const definite: boolean = result.canAcceptTransfer;
  // @ts-expect-error The ordinary result has no warning.
  result.warning;
  const updated = await records({ action: "update" });
  const optionalWarning: string | undefined = updated.warning;
  // @ts-expect-error Writes have no transfer eligibility.
  updated.canAcceptTransfer;
  // @ts-expect-error Writes have no suspension flag.
  updated.transferBlockedBySuspension;
  // @ts-expect-error Quoted read-only keys must also be absent.
  updated['read"only'];
  // @ts-expect-error A write may succeed without a warning.
  updated.warning.toUpperCase();
  const warned = await records({ action: "warn" });
  const warning: string = warned.warning;
  const numeric = await records({ action: "numeric" });
  const numericId: number = numeric.id;
  // @ts-expect-error The alternate result changes the inherited field type.
  const stringId: string = numeric.id;
  const dynamic = await records({ action });
  const dynamicId: string | number = dynamic.id;
  // @ts-expect-error A dynamic action might return a numeric id.
  const onlyString: string = dynamic.id;
}`,
    }),
  ).toEqual([]);
});

it("preserves requiredness and nullable roots when reusing object declarations", async () => {
  const fields = { id: Type.String(), label: Type.Optional(Type.String()) };
  const file = await createCodeModeToolApiFile("records", {
    source: "openclaw",
    parameters: Type.Object({ action: Type.String() }),
    outputSchema: structuredClone(
      defineToolOutputSchema({
        inputProperty: "action",
        variants: {
          get: Type.Object(fields, { additionalProperties: false }),
          optional: Type.Object(
            { ...fields, id: Type.Optional(fields.id), extra: Type.Boolean() },
            { additionalProperties: false },
          ),
          required: Type.Object(
            { ...fields, label: Type.String(), extra: Type.Boolean() },
            { additionalProperties: false },
          ),
          nullable: Type.Object(fields, { additionalProperties: false, nullable: true }),
        },
      }),
    ),
  });
  expect(
    typeCheckSources({
      "/records-consumer.ts": `${file.content}
async function consume() {
  const optional = await records({ action: "optional" });
  const id: string | undefined = optional.id;
  // @ts-expect-error The optional result can omit an inherited required field.
  optional.id.toUpperCase();
  const required = await records({ action: "required" });
  const label: string = required.label;
  const nullable = await records({ action: "nullable" });
  const absent: typeof nullable = null;
  // @ts-expect-error A nullable root cannot promise the inherited object.
  nullable.id;
}`,
    }),
  ).toEqual([]);
});

it("keeps unmapped output branches in the compact fallback", async () => {
  const branches = Array.from({ length: 8 }, (_, i) => Type.Literal(i));
  const file = await createCodeModeToolApiFile("handoff", {
    source: "openclaw",
    parameters: Type.Object({ action: Type.String() }),
    outputSchema: Type.Union(branches, {
      "x-openclaw-input-discriminator": {
        version: 1,
        inputProperty: "action",
        mapping: Object.fromEntries(branches.slice(0, -1).map((_, i) => [String(i), i])),
      },
    }),
  });
  expect(
    typeCheckSources({
      "/consumer.ts":
        file.content +
        `
async function check(action:string) {
  const fallback = await handoff({action});
  const unmapped: typeof fallback = 7;
  // @ts-expect-error The fallback still has only the declared branches.
  const invalid: typeof fallback = 8;
  const exact: 0 = await handoff({action:"0"});
}`,
    }),
  ).toEqual([]);
});

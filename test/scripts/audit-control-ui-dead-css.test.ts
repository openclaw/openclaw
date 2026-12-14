import { afterAll, describe, expect, it } from "vitest";
import { collectControlUiClassReferences } from "../../scripts/audit-control-ui-dead-css.mts";
import { createNativeTypeScriptParser } from "../../scripts/lib/native-typescript.mts";

const parser = createNativeTypeScriptParser();
afterAll(() => parser.close());

describe("Control UI dead-CSS dynamic stem detection", () => {
  it.each([
    [
      "status template expression",
      "const value = `status-dot--${approval.status}`;",
      ["status-dot--"],
    ],
    ["palette string concatenation", 'const value = "palette-" + palette.id;', ["palette-"]],
    [
      "ternary-headed template",
      'const value = `${channels ? "channels-wizard" : "wizard-step"}__${name}`;',
      ["channels-wizard__", "wizard-step__"],
    ],
  ] as const)("recognizes a %s stem", (_label, source, expectedStems) => {
    const { stems } = collectControlUiClassReferences(parser.parseSourceFile("fixture.ts", source));
    for (const stem of expectedStems) {
      expect(stems).toContain(stem);
    }
  });
});

describe("Control UI JSX class references", () => {
  it("collects string, nested array, object, shorthand, and conditional class names", () => {
    const source = `const View = () => <div class={[
      "base secondary", { active: state, "is-busy is-ready": busy }, [{ compact }],
      condition && { shown: true }, condition ? { yes: true } : { no: true },
      ...{ active: true, ...{ nested: true } }
    ]} />;`;
    const { literalClasses } = collectControlUiClassReferences(
      parser.parseSourceFile("fixture.tsx", source),
    );
    expect([...literalClasses]).toEqual(
      expect.arrayContaining([
        "base",
        "secondary",
        "active",
        "is-busy",
        "is-ready",
        "compact",
        "nested",
        "shown",
        "yes",
        "no",
      ]),
    );
  });


});

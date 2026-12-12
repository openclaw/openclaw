// Control UI tests cover array draft recovery and repeated-item constraints.
import { describe, expect, it, vi } from "vitest";
import { expectElement, renderArrayFixture } from "../test-helpers/config-form-fixtures.tsx";
import { flush } from "../test-helpers/solid-settle.ts";
import type { JsonSchema } from "./config-form.shared.ts";

function findAddButton(container: Element): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent?.trim() === "Add",
  );
}

describe("config form array integrity", () => {
  it("names Binding JSON rows and their actions without exposing arbitrary config fields", () => {
    const onPatch = vi.fn();
    const container = document.createElement("div");
    const rule = { type: "route", agentId: "main", comment: "private-duplicate-comment" };
    const one = { ...rule, match: { channel: "discord", accountId: "private-account-one" } };
    const two = { ...rule, match: { channel: "discord", accountId: "private-account-two" } };
    const three = { ...rule, match: { channel: "private-unknown-channel" } };
    renderArrayFixture(container, {
      schema: {
        type: "array",
        items: { anyOf: [{ type: "object" }, { type: "object" }] },
      },
      value: [one, two, three],
      path: ["bindings"],
      onPatch,
    });
    const fields = [...container.querySelectorAll("textarea")];
    expect(fields).toHaveLength(3);
    expect(new Set(fields.map((field) => field.getAttribute("aria-labelledby"))).size).toBe(3);
    expect(
      fields.map((field) => {
        const row = field.closest(".cfg-array__item");
        const label = row?.querySelector(".cfg-binding-row__identity");
        expect(label?.id).toBe(field.getAttribute("aria-labelledby"));
        expect(row?.querySelector("button")?.getAttribute("aria-label")).toBe(
          `Remove entry: ${label?.textContent}`,
        );
        return label?.textContent;
      }),
    ).toEqual([
      "Discord · Route binding (row 1)",
      "Discord · Route binding (row 2)",
      "Route binding",
    ]);
    expect(fields.map((field) => JSON.parse(field.value))).toEqual([one, two, three]);
    expect(onPatch).not.toHaveBeenCalled();
  });
  it("applies safe whole-array composition candidates atomically", () => {
    const onPatch = vi.fn();
    const container = document.createElement("div");
    renderArrayFixture(container, {
      schema: {
        type: "array",
        items: { type: "string" },
        allOf: [{ const: ["a", "b"] }],
      },
      value: undefined,
      path: ["values"],
      isRequired: true,
      onPatch,
    });
    expectElement(findAddButton(container), "whole-array composition add").click();
    expect(onPatch).toHaveBeenCalledWith(["values"], ["a", "b"]);

    onPatch.mockClear();
    renderArrayFixture(container, {
      schema: {
        type: "array",
        items: { type: "string" },
        enum: [[], ["a", "b"]],
      },
      value: [],
      path: ["values"],
      isRequired: true,
      onPatch,
    });
    expectElement(findAddButton(container), "valid constrained array extension").click();
    expect(onPatch).toHaveBeenCalledWith(["values"], ["a", "b"]);

    onPatch.mockClear();
    renderArrayFixture(container, {
      schema: {
        type: "array",
        items: { type: "string", default: "item" },
        default: ["a", "b"],
      },
      value: [],
      path: ["values"],
      isRequired: true,
      onPatch,
    });
    expectElement(findAddButton(container), "explicit empty array add").click();
    expect(onPatch).toHaveBeenCalledWith(["values"], ["item"]);

    onPatch.mockClear();
    renderArrayFixture(container, {
      schema: {
        type: "array",
        items: { type: "string" },
        const: ["a", "b"],
      },
      value: [],
      path: ["values"],
      isRequired: true,
      onPatch,
    });
    expectElement(findAddButton(container), "explicit invalid constrained array add").click();
    expect(onPatch).toHaveBeenCalledWith(["values"], ["a", "b"]);

    onPatch.mockClear();
    renderArrayFixture(container, {
      schema: {
        type: "array",
        items: { type: "string" },
        const: [],
        maxItems: 0,
      },
      value: undefined,
      path: ["values"],
      isRequired: true,
      onPatch,
    });
    const emptyConstAdd = expectElement(findAddButton(container), "empty const array add");
    expect(emptyConstAdd.disabled).toBe(false);
    emptyConstAdd.click();
    expect(onPatch).toHaveBeenCalledWith(["values"], []);

    onPatch.mockClear();
    renderArrayFixture(container, {
      schema: {
        type: "array",
        items: { type: "string" },
        maxItems: 0,
      },
      value: undefined,
      path: ["values"],
      isRequired: true,
      onPatch,
    });
    const requiredEmptyAdd = expectElement(
      findAddButton(container),
      "required empty-only array add",
    );
    expect(requiredEmptyAdd.disabled).toBe(false);
    requiredEmptyAdd.click();
    expect(onPatch).toHaveBeenCalledWith(["values"], []);
  });

  it("preserves unquoted strings and decodes quoted strings in string-number arrays", () => {
    const onPatch = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const identifier = "1048113311314608148";
    renderArrayFixture(container, {
      schema: {
        type: "array",
        items: {
          oneOf: [{ enum: [identifier] }, { type: "number" }],
        },
      },
      value: [],
      path: ["allowFrom"],
      onPatch,
    });

    const draftHost = expectElement(
      container.querySelector("openclaw-config-form-collection-draft"),
      "string-number array draft",
    );
    const addDraftValue = (value: string) => {
      expectElement(findAddButton(container), "string-number array add").click();
      flush();
      const draftValue = expectElement(
        draftHost.querySelector<HTMLInputElement | HTMLTextAreaElement>(
          "[data-collection-draft-value]",
        ),
        "string-number array draft value",
      );
      draftValue.value = value;
      draftValue.dispatchEvent(new Event("input", { bubbles: true }));
      flush();
      expectElement(findAddButton(draftHost), "string-number array draft commit").click();
      flush();
    };

    addDraftValue(identifier);
    expect(onPatch).toHaveBeenCalledWith(["allowFrom"], [identifier]);
    expect(onPatch.mock.calls[0]?.[1]?.[0]).not.toBe(Number(identifier));
    onPatch.mockClear();
    addDraftValue(JSON.stringify(identifier));
    expect(onPatch).toHaveBeenCalledWith(["allowFrom"], [identifier]);
    onPatch.mockClear();
    addDraftValue("1e5");
    expect(onPatch).toHaveBeenCalledWith(["allowFrom"], [100_000]);
    container.remove();
  });

  it("keeps large and unique array minimums incrementally editable", () => {
    const onPatch = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const renderSchema = (schema: JsonSchema) => {
      renderArrayFixture(container, {
        schema,
        value: undefined,
        path: ["codes"],
        onPatch,
      });
    };

    renderSchema({
      type: "array",
      minItems: 101,
      items: { type: "string" },
    });
    const largeMinimumAdd = expectElement(findAddButton(container), "large minimum array add");
    expect(largeMinimumAdd.disabled).toBe(false);
    largeMinimumAdd.click();
    expect(onPatch).toHaveBeenCalledWith(["codes"], [""]);

    onPatch.mockClear();
    renderSchema({
      type: "array",
      minItems: 2,
      uniqueItems: true,
      items: { type: "string" },
    });
    const draftHost = expectElement(
      container.querySelector("openclaw-config-form-collection-draft"),
      "unique array draft",
    );
    flush();
    expectElement(findAddButton(container), "unique array add").click();
    flush();
    const draftValue = expectElement(
      draftHost.querySelector<HTMLInputElement>("[data-collection-draft-value]"),
      "unique array draft value",
    );
    draftValue.value = "first";
    draftValue.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expectElement(findAddButton(draftHost), "unique array draft commit").click();
    expect(onPatch).toHaveBeenCalledWith(["codes"], ["first"]);

    // An autosave ack clones the form: identity churn with identical content
    // must not close an open draft mid-typing.
    expectElement(findAddButton(container), "reopened unique array add").click();
    flush();
    const typedDraft = expectElement(
      draftHost.querySelector<HTMLInputElement>("[data-collection-draft-value]"),
      "typed unique array draft",
    );
    typedDraft.value = "in-progress";
    typedDraft.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    renderSchema({
      type: "array",
      minItems: 2,
      uniqueItems: true,
      items: { type: "string" },
    });
    flush();
    const survivingDraft = draftHost.querySelector<HTMLInputElement>(
      "[data-collection-draft-value]",
    );
    expect(survivingDraft?.value).toBe("in-progress");

    onPatch.mockClear();
    renderArrayFixture(container, {
      schema: {
        type: "array",
        minItems: 2,
        uniqueItems: true,
        items: { type: "string" },
      },
      value: ["first"],
      path: ["codes"],
      onPatch,
    });
    const duplicateDraft = expectElement(
      container.querySelector("openclaw-config-form-collection-draft"),
      "duplicate array draft",
    );
    flush();
    expectElement(findAddButton(container), "duplicate array add").click();
    flush();
    const duplicateValue = expectElement(
      duplicateDraft.querySelector<HTMLInputElement>("[data-collection-draft-value]"),
      "duplicate array draft value",
    );
    duplicateValue.value = "first";
    duplicateValue.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expectElement(findAddButton(duplicateDraft), "duplicate array draft commit").click();
    flush();
    expect(duplicateValue.getAttribute("aria-invalid")).toBe("true");
    expect(onPatch).not.toHaveBeenCalled();

    renderArrayFixture(container, {
      schema: {
        type: "array",
        minItems: 2,
        items: { type: "string" },
        allOf: [{ items: { type: "string", pattern: "^[0-9]+$" } }],
      },
      value: undefined,
      path: ["codes"],
      onPatch,
    });
    const composedDraft = expectElement(
      container.querySelector("openclaw-config-form-collection-draft"),
      "composed item draft",
    );
    flush();
    expectElement(findAddButton(container), "composed item add").click();
    flush();
    const composedValue = expectElement(
      composedDraft.querySelector<HTMLInputElement>("[data-collection-draft-value]"),
      "composed item draft value",
    );
    composedValue.value = "abc";
    composedValue.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    const composedCommit = expectElement(
      findAddButton(composedDraft),
      "composed item draft commit",
    );
    composedCommit.click();
    flush();
    expect(composedValue.getAttribute("aria-invalid")).toBe("true");
    expect(onPatch).not.toHaveBeenCalled();

    composedValue.value = "123";
    composedValue.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    composedCommit.click();
    expect(onPatch).toHaveBeenCalledWith(["codes"], ["123"]);
    container.remove();
  });

  it("restores JSON rows when a collection constraint rejects the edit", () => {
    const onPatch = vi.fn();
    const container = document.createElement("div");
    renderArrayFixture(container, {
      schema: {
        type: "array",
        uniqueItems: true,
        items: {
          anyOf: [{ type: "object" }, { type: "array" }],
        },
      },
      value: [{ id: "first" }, { id: "second" }],
      path: ["entries"],
      onPatch,
    });

    const textareas = Array.from(container.querySelectorAll<HTMLTextAreaElement>("textarea"));
    expect(textareas).toHaveLength(2);
    const second = expectElement(textareas[1], "second JSON array item");
    second.value = '{"id":"first"}';
    second.dispatchEvent(new Event("input", { bubbles: true }));
    second.dispatchEvent(new Event("change", { bubbles: true }));

    expect(onPatch).not.toHaveBeenCalled();
    expect(second.value).toContain('"second"');
    expect(second.getAttribute("aria-invalid")).toBe("false");
  });

  it("resets scalar and JSON drafts when the first equal primitive row is removed", () => {
    const scalarContainer = document.createElement("div");
    let scalarValue: unknown[] = ["same", "same"];
    const renderScalarValue = () => {
      renderArrayFixture(scalarContainer, {
        schema: {
          type: "array",
          items: { type: "string", minLength: 2 },
        },
        value: scalarValue,
        path: ["values"],
        onPatch: (_path, nextValue) => {
          scalarValue = nextValue as unknown[];
          renderScalarValue();
        },
      });
    };
    renderScalarValue();
    const scalarInput = expectElement(
      scalarContainer.querySelector<HTMLInputElement>("input"),
      "first equal scalar row",
    );
    scalarInput.value = "x";
    scalarInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(scalarInput.getAttribute("aria-invalid")).toBe("true");
    expectElement(
      scalarContainer.querySelector<HTMLButtonElement>("button[aria-label='Remove item']"),
      "first equal scalar row remove",
    ).click();
    const remainingScalar = expectElement(
      scalarContainer.querySelector<HTMLInputElement>("input"),
      "remaining equal scalar row",
    );
    expect(remainingScalar.value).toBe("same");
    expect(remainingScalar.getAttribute("aria-invalid")).toBe("false");

    const jsonContainer = document.createElement("div");
    let jsonValue: unknown[] = [true, true];
    const renderJsonValue = () => {
      renderArrayFixture(jsonContainer, {
        schema: { type: "array", items: {} },
        value: jsonValue,
        path: ["values"],
        onPatch: (_path, nextValue) => {
          jsonValue = nextValue as unknown[];
          renderJsonValue();
        },
      });
    };
    renderJsonValue();
    const jsonDraft = expectElement(
      jsonContainer.querySelector<HTMLTextAreaElement>("textarea"),
      "first equal JSON row",
    );
    jsonDraft.value = "{";
    jsonDraft.dispatchEvent(new Event("input", { bubbles: true }));
    expect(jsonDraft.getAttribute("aria-invalid")).toBe("true");
    expectElement(
      jsonContainer.querySelector<HTMLButtonElement>("button[aria-label='Remove item']"),
      "first equal JSON row remove",
    ).click();
    const remainingJson = expectElement(
      jsonContainer.querySelector<HTMLTextAreaElement>("textarea"),
      "remaining equal JSON row",
    );
    expect(remainingJson.value).toBe("true");
    expect(remainingJson.getAttribute("aria-invalid")).toBe("false");
  });

  it("adds null through nullable scalar collection drafts", () => {
    const onPatch = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    renderArrayFixture(container, {
      schema: {
        type: "array",
        uniqueItems: true,
        items: { type: ["string", "null"] },
      },
      value: [""],
      path: ["values"],
      onPatch,
    });
    const draftHost = expectElement(
      container.querySelector("openclaw-config-form-collection-draft"),
      "nullable scalar collection draft",
    );
    expectElement(findAddButton(container), "nullable scalar array add").click();
    flush();
    const nullToggle = expectElement(
      draftHost.querySelector<HTMLInputElement>("[data-collection-draft-null]"),
      "nullable scalar null toggle",
    );
    nullToggle.checked = true;
    nullToggle.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    expect(
      draftHost.querySelector<HTMLInputElement>("[data-collection-draft-value]")?.disabled,
    ).toBe(true);
    expectElement(findAddButton(draftHost), "nullable scalar null commit").click();
    expect(onPatch).toHaveBeenCalledWith(["values"], ["", null]);
    container.remove();
  });

  it("propagates rejected edits through nested constrained arrays", () => {
    const onPatch = vi.fn();
    const container = document.createElement("div");
    renderArrayFixture(container, {
      schema: {
        type: "array",
        uniqueItems: true,
        items: {
          type: "array",
          items: { type: "string" },
        },
      },
      value: [["alpha"], ["beta"]],
      path: ["groups"],
      onPatch,
    });

    const inputs = Array.from(container.querySelectorAll<HTMLInputElement>("input"));
    expect(inputs).toHaveLength(2);
    const second = expectElement(inputs[1], "second nested array item");
    second.value = "alpha";
    second.dispatchEvent(new Event("input", { bubbles: true }));

    expect(onPatch).not.toHaveBeenCalled();
    expect(second.value).toBe("beta");
    expect(second.getAttribute("aria-invalid")).toBe("false");
  });

  it("resets a reused object row after array removal", () => {
    const container = document.createElement("div");
    const schema = {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string", minLength: 2 },
        },
      },
    };
    let currentValue: unknown[] = [{ name: "same" }, { name: "same" }];
    const renderValue = () => {
      renderArrayFixture(container, {
        schema,
        value: currentValue,
        path: ["entries"],
        onPatch: (_path, nextValue) => {
          currentValue = nextValue as unknown[];
          renderValue();
        },
      });
    };

    renderValue();
    const firstInput = expectElement(
      container.querySelector<HTMLInputElement>("input"),
      "first object row input",
    );
    firstInput.value = "x";
    firstInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(firstInput.getAttribute("aria-invalid")).toBe("true");

    const firstRemove = expectElement(
      container.querySelector<HTMLButtonElement>("button[aria-label='Remove item']"),
      "first object row remove",
    );
    firstRemove.click();

    const shiftedInput = expectElement(
      container.querySelector<HTMLInputElement>("input"),
      "shifted object row input",
    );
    expect(shiftedInput.value).toBe("same");
    expect(shiftedInput.getAttribute("aria-invalid")).toBe("false");
    expect(currentValue).toEqual([{ name: "same" }]);
  });
});

it("offers schema choices when adding a unique enum item and retains a rejected draft", () => {
  const container = document.createElement("div");
  const onPatch = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const value = ["WebSearch"];
  const render = (choices: string[]) =>
    renderArrayFixture(container, {
      schema: { type: "array", uniqueItems: true, items: { type: "string", enum: choices } },
      value,
      path: ["tools"],
      onPatch,
    });
  render(["Agent", "Workflow", "WebSearch"]);
  expectElement(findAddButton(container), "open item draft").click();
  flush();
  const draft = expectElement(
    container.querySelector("openclaw-config-form-collection-draft"),
    "draft",
  );
  const select = expectElement(draft.querySelector<HTMLSelectElement>("select"), "schema choices");
  expect([...select.options].map((option) => option.textContent)).toEqual([
    "Select…",
    "Agent",
    "Workflow",
    "WebSearch",
  ]);
  expect(select.options[3]?.disabled).toBe(true);
  expect(expectElement(findAddButton(draft), "commit").disabled).toBe(true);
  select.value = JSON.stringify("Workflow");
  select.dispatchEvent(new Event("change", { bubbles: true }));
  flush();
  render(["WebSearch", "Workflow", "Agent"]);
  flush();
  expect(select.value).toBe(JSON.stringify("Workflow"));
  expectElement(findAddButton(draft), "commit").click();
  flush();
  expect(onPatch).toHaveBeenLastCalledWith(["tools"], ["WebSearch", "Workflow"]);
  expect(select.value).toBe(JSON.stringify("Workflow"));
  expectElement(findAddButton(draft), "retry commit").click();
  flush();
  expect(draft.querySelector("select")).toBeNull();
});

it.each([1, "1", true, null])("stores enum choice %j without string coercion", (choice) => {
  const container = document.createElement("div");
  const onPatch = vi.fn();
  renderArrayFixture(container, {
    schema: { type: "array", uniqueItems: true, items: { enum: [1, "1", true, null] } },
    value: [],
    path: ["values"],
    onPatch,
  });
  expectElement(findAddButton(container), "open draft").click();
  flush();
  const draft = expectElement(
    container.querySelector("openclaw-config-form-collection-draft"),
    "draft",
  );
  const select = expectElement(draft.querySelector<HTMLSelectElement>("select"), "enum select");
  select.value = JSON.stringify(choice);
  select.dispatchEvent(new Event("change", { bubbles: true }));
  flush();
  expectElement(findAddButton(draft), "commit").click();
  flush();
  expect(onPatch).toHaveBeenCalledWith(["values"], [choice]);
});

it("explains when every finite choice is already selected", () => {
  const container = document.createElement("div");
  const onPatch = vi.fn();
  renderArrayFixture(container, {
    schema: { type: "array", uniqueItems: true, items: { type: "string", enum: ["a", "b"] } },
    value: ["a", "b"],
    path: ["values"],
    onPatch,
  });
  expectElement(findAddButton(container), "open draft").click();
  flush();
  const draft = expectElement(
    container.querySelector("openclaw-config-form-collection-draft"),
    "draft",
  );
  const select = expectElement(draft.querySelector<HTMLSelectElement>("select"), "choices");
  expect(select.options[0]?.textContent).toBe("No available choices");
  expect([...select.options].every((option) => option.disabled)).toBe(true);
  expect(expectElement(findAddButton(draft), "commit").disabled).toBe(true);
  expect(onPatch).not.toHaveBeenCalled();
});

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
    function add(
      label: string,
      constraints: JsonSchema,
      value: string[] | undefined,
      expected: string[],
    ) {
      onPatch.mockClear();
      renderArrayFixture(container, {
        schema: { type: "array", items: { type: "string" }, ...constraints },
        value,
        path: ["values"],
        isRequired: true,
        onPatch,
      });
      const button = expectElement(findAddButton(container), label);
      if (constraints.maxItems === 0) {
        expect(button.disabled).toBe(false);
      }
      button.click();
      expect(onPatch, label).toHaveBeenCalledWith(["values"], expected);
    }

    add("whole-array composition", { allOf: [{ const: ["a", "b"] }] }, undefined, ["a", "b"]);
    add("valid constrained extension", { enum: [[], ["a", "b"]] }, [], ["a", "b"]);
    add(
      "explicit empty array",
      { items: { type: "string", default: "item" }, default: ["a", "b"] },
      [],
      ["item"],
    );
    add("explicit invalid array", { const: ["a", "b"] }, [], ["a", "b"]);
    add("empty const array", { const: [], maxItems: 0 }, undefined, []);
    add("required empty-only array", { maxItems: 0 }, undefined, []);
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
    const renderSchema = (constraints: JsonSchema, value?: string[]) => {
      renderArrayFixture(container, {
        schema: { type: "array", items: { type: "string" }, ...constraints },
        value,
        path: ["codes"],
        onPatch,
      });
    };
    function enterDraft(host: Element, text: string) {
      expectElement(findAddButton(container), "open array draft").click();
      flush();
      const input = expectElement(
        host.querySelector<HTMLInputElement>("[data-collection-draft-value]"),
        "array draft value",
      );
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      flush();
      return input;
    }
    function submitDraft(text: string) {
      const host = expectElement(
        container.querySelector("openclaw-config-form-collection-draft"),
        "array draft",
      );
      flush();
      const input = enterDraft(host, text);
      const commit = expectElement(findAddButton(host), "array draft commit");
      commit.click();
      flush();
      return { host, input, commit };
    }

    renderSchema({ minItems: 101 });
    const largeMinimumAdd = expectElement(findAddButton(container), "large minimum array add");
    expect(largeMinimumAdd.disabled).toBe(false);
    largeMinimumAdd.click();
    expect(onPatch).toHaveBeenCalledWith(["codes"], [""]);

    onPatch.mockClear();
    renderSchema({ minItems: 2, uniqueItems: true });
    const { host: draftHost } = submitDraft("first");
    expect(onPatch).toHaveBeenCalledWith(["codes"], ["first"]);

    enterDraft(draftHost, "in-progress");
    renderSchema({ minItems: 2, uniqueItems: true });
    flush();
    const survivingDraft = draftHost.querySelector<HTMLInputElement>(
      "[data-collection-draft-value]",
    );
    expect(survivingDraft?.value).toBe("in-progress");

    onPatch.mockClear();
    renderSchema({ minItems: 2, uniqueItems: true }, ["first"]);
    const duplicate = submitDraft("first");
    expect(duplicate.input.getAttribute("aria-invalid")).toBe("true");
    expect(onPatch).not.toHaveBeenCalled();

    renderSchema({ minItems: 2, allOf: [{ items: { type: "string", pattern: "^[0-9]+$" } }] });
    const { input: composedValue, commit: composedCommit } = submitDraft("abc");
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
    for (const { selector, items, value, invalid, expected } of [
      {
        selector: "input",
        items: { type: "string", minLength: 2 },
        value: "same",
        invalid: "x",
        expected: "same",
      },
      { selector: "textarea", items: {}, value: true, invalid: "{", expected: "true" },
    ]) {
      const container = document.createElement("div");
      const render = (rows: unknown) => {
        renderArrayFixture(container, {
          schema: { type: "array", items },
          value: rows,
          path: ["values"],
          onPatch: (_path, next) => render(next),
        });
      };
      render([value, value]);
      const first = () =>
        expectElement(
          container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector),
          selector,
        );
      const input = first();
      input.value = invalid;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expectElement(
        container.querySelector<HTMLButtonElement>("button[aria-label='Remove item']"),
        "first equal row remove",
      ).click();
      const remaining = first();
      expect(remaining.value).toBe(expected);
      expect(remaining.getAttribute("aria-invalid")).toBe("false");
    }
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

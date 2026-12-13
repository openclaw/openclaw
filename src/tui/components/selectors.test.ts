import { describe, expect, it } from "vitest";
import { FilterableSelectList } from "./filterable-select-list.js";
import { select, theme, typeText } from "./render.test-support.js";
import { SearchableSelectList } from "./searchable-select-list.js";
import { modelSelectItems } from "./selectors.js";

describe("modelSelectItems", () => {
  it("collapses only non-recommended models of providers that recommend some", () => {
    const items = modelSelectItems(
      [
        { provider: "alpha", id: "a1", name: "a1", recommended: true },
        { provider: "alpha", id: "a2", name: "a2" },
        { provider: "alpha", id: "a3", name: "a3" },
        { provider: "beta", id: "b1", name: "b1" },
        { provider: "beta", id: "b2", name: "b2" },
      ],
      "alpha/a3",
    );

    expect(items.map((item) => [item.value, item.collapsed ?? false])).toEqual([
      ["alpha/a1", false],
      ["alpha/a3", false],
      ["beta/b1", false],
      ["beta/b2", false],
      ["all-models", false],
      ["alpha/a2", true],
    ]);
    expect(items[4]?.label).toBe("All models (1)");
  });
});

describe.each(["session", "model"] as const)("%s picker", (label) => {
  it.each(["label", "description", "searchText"] as const)(
    "matches canonical Unicode in %s without changing the value",
    (field) => {
      for (const [stored, query] of [
        ["Café".normalize("NFD"), "Café"],
        ["Café", "Café".normalize("NFD")],
      ] as const) {
        const value = "original-value";
        const items = [{ value, label, [field]: stored }];
        const list =
          label === "model"
            ? new SearchableSelectList(items, 5, theme)
            : new FilterableSelectList(5, theme);
        if (list instanceof FilterableSelectList) {
          list.setItems(items);
        }
        typeText(list, query);
        expect(select(list)?.value).toBe(value);
      }
    },
  );
});

/* @vitest-environment jsdom */
import { createEffect, createRoot, createSignal } from "solid-js";
import { expect, it, vi } from "vitest";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { createChatModelSearchView } from "./chat-model-picker-search-view.ts";
import { createChatModelSearch, type ChatModelSearchCatalog } from "./chat-model-picker-search.ts";

it("keeps canonical search ranks and highlight invalidation local", () => {
  const catalog: ChatModelSearchCatalog = {
    providers: [],
    lists: ["models"],
    rows: Array.from({ length: 1_000 }, (_, index) => {
      const accent = index % 2 === 0 ? "Mu\u0308nchen" : "M\u00fcnchen";
      return {
        key: index === 8 ? "account:personal" : `model-${index}`,
        list: "models",
        name: `model ${String(index).padStart(4, "0")}${index === 6 || index === 7 ? ` ${accent}` : ""}`,
        ...(index === 4 || index === 5 ? { keywords: accent } : {}),
        providerLabel: index === 2 || index === 3 ? accent : "example",
        reference: `example/${index < 2 ? accent : `model-${index}`}`,
        disabled: false,
        selected: false,
        hasShortcut: true,
      };
    }),
  };
  const originalRows = catalog.rows.slice(0, 8).map((row) => Object.assign({}, row));
  const ranked = [6, 7, 4, 5, 2, 3, 0, 1].map((index) => originalRows[index]);
  const keys = ["model-0", "model-1", "account:personal"];
  const highlightReads = [0, 0, 0];
  const fixture = createRoot((dispose) => {
    const [source, update] = createSignal(catalog);
    const search = createChatModelSearch();
    const view = createChatModelSearchView(search, source, () => {});
    let reads = 0;
    for (const row of catalog.rows) {
      createEffect(
        () => {
          reads += 1;
          return view.row(row.key).rank;
        },
        () => {},
      );
    }
    keys.forEach((key, index) => {
      createEffect(
        () => {
          highlightReads[index]!++;
          return search.isHighlighted(key);
        },
        () => {},
      );
    });
    return {
      dispose,
      view,
      update,
      query: search.updateQuery,
      reads: () => reads,
    };
  });
  try {
    flush();
    const initialReads = fixture.reads();
    for (const query of ["m", "mo", "mod", "mode", "model"]) {
      fixture.query(query);
      flush();
    }
    expect(fixture.view.matches()).toHaveLength(1_000);
    expect(fixture.reads() - initialReads).toBe(0);

    fixture.update({
      ...catalog,
      rows: catalog.rows.map((row) =>
        Object.assign({}, row, { selected: row.key === "model-999" }),
      ),
    });
    flush();
    expect(fixture.reads() - initialReads).toBe(0);

    fixture.query("model 0999");
    flush();
    expect(fixture.view.row("model-999")).toMatchObject({
      hidden: false,
      rank: 0,
      shortcut: 1,
      position: 1,
      size: 1,
    });
    expect(fixture.view.row("model-0").hidden).toBe(true);
    expect(fixture.reads() - initialReads).toBe(1_000);

    for (const query of ["M\u00dcNCHEN", "MU\u0308NCHEN"]) {
      fixture.query(query);
      flush();
      expect.soft(fixture.view.matches().map(({ row }) => row)).toEqual(ranked);
    }
    fixture.query("munchen");
    flush();
    expect(fixture.view.matches()).toEqual([]);

    fixture.query("");
    flush();
    fixture.view.highlight(keys[0]);
    flush();
    highlightReads.fill(0);
    fixture.view.highlight(keys[1]);
    flush();
    expect(highlightReads).toEqual([1, 1, 0]);
    expect(keys.map(fixture.view.isHighlighted)).toEqual([false, true, false]);

    fixture.view.highlight(keys[2]);
    flush();
    expect(highlightReads).toEqual([1, 2, 1]);
    expect(keys.map(fixture.view.isHighlighted)).toEqual([false, false, true]);

    fixture.view.highlight(undefined);
    flush();
    expect(highlightReads).toEqual([1, 2, 2]);
    expect(keys.map(fixture.view.isHighlighted)).toEqual([false, false, false]);
  } finally {
    fixture.dispose();
  }
});

it("matches uppercase ASCII references under Turkish locale while keeping localized label matching", () => {
  const toLocaleLowerCaseSpy = vi
    .spyOn(String.prototype, "toLocaleLowerCase")
    .mockImplementation(function (this: string) {
      return this.replaceAll("I", "ı").replaceAll("İ", "i").toLowerCase();
    });
  const catalog: ChatModelSearchCatalog = {
    providers: [],
    lists: ["models"],
    rows: [
      {
        key: "mistral/demo",
        list: "models",
        name: "demo",
        providerLabel: "mistral",
        reference: "mistral/demo",
        modelId: "demo",
        disabled: false,
        selected: false,
        hasShortcut: true,
      },
      {
        key: "mistral/demo-plus",
        list: "models",
        name: "demo plus",
        providerLabel: "mistral",
        reference: "mistral/demo-plus",
        modelId: "demo-plus",
        disabled: false,
        selected: false,
        hasShortcut: true,
      },
      {
        key: "openai/mistral-demo",
        list: "models",
        name: "mistral demo",
        providerLabel: "openai",
        reference: "openai/mistral-demo",
        modelId: "mistral-demo",
        disabled: false,
        selected: false,
        hasShortcut: true,
      },
      {
        key: "example/item-id",
        list: "models",
        name: "widget",
        providerLabel: "example",
        reference: "example/item-id",
        modelId: "item-id",
        disabled: false,
        selected: false,
        hasShortcut: true,
      },
      {
        key: "example/tr-city",
        list: "models",
        name: "İstanbul Özel".toLocaleLowerCase("tr-TR"),
        providerLabel: "example",
        reference: "example/tr-city",
        modelId: "tr-city",
        disabled: false,
        selected: false,
        hasShortcut: true,
      },
      {
        key: "example/tr-light",
        list: "models",
        name: "Işık Model".toLocaleLowerCase("tr-TR"),
        providerLabel: "example",
        reference: "example/tr-light",
        modelId: "tr-light",
        disabled: false,
        selected: false,
        hasShortcut: true,
      },
    ],
  };
  const fixture = createRoot((dispose) => {
    const search = createChatModelSearch();
    const view = createChatModelSearchView(
      search,
      () => catalog,
      () => {},
    );
    return { dispose, view, query: search.updateQuery };
  });
  try {
    flush();
    for (const query of ["MISTRAL/DEMO", "mistral/demo"]) {
      fixture.query(query);
      flush();
      expect(
        fixture.view.matches().map(({ row }) => row.key),
        query,
      ).toEqual(["mistral/demo", "mistral/demo-plus"]);
      expect(fixture.view.row("mistral/demo"), query).toMatchObject({ hidden: false, rank: 0 });
      expect(fixture.view.highlighted(), query).toBe("mistral/demo");
    }

    fixture.query("ITEM-ID");
    flush();
    expect(fixture.view.matches().map(({ row }) => row.key)).toEqual(["example/item-id"]);

    fixture.query("MISTRAL DEMO");
    flush();
    expect(fixture.view.matches().map(({ row }) => row.key)).toEqual([
      "mistral/demo",
      "mistral/demo-plus",
      "openai/mistral-demo",
    ]);

    for (const query of ["istanbul", "İSTANBUL"]) {
      fixture.query(query);
      flush();
      expect(
        fixture.view.matches().map(({ row }) => row.key),
        query,
      ).toEqual(["example/tr-city"]);
    }
    for (const query of ["ışık", "IŞIK"]) {
      fixture.query(query);
      flush();
      expect(
        fixture.view.matches().map(({ row }) => row.key),
        query,
      ).toEqual(["example/tr-light"]);
    }
    fixture.query("isik");
    flush();
    expect(fixture.view.matches()).toEqual([]);
  } finally {
    fixture.dispose();
    toLocaleLowerCaseSpy.mockRestore();
  }
});

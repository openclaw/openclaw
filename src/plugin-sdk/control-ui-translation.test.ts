import { describe, expect, it, vi } from "vitest";
import {
  createControlUiLocaleCatalog,
  createControlUiTranslator,
  translateControlUiMessage,
  type TranslationMap,
} from "./control-ui-translation.js";

const english = {
  nested: { title: "English title" },
  fallback: "English fallback",
  empty: "English empty",
  object: "English object",
  greeting: "Hello {name}, {missing} {dash-name}!",
};
const french = {
  nested: { title: "Titre" },
  empty: "",
  object: { nested: "Not a leaf" },
  greeting: "Bonjour {name}, {missing} {dash-name}!",
};
const messages = (locale: string) =>
  locale === "en" ? english : locale === "fr" ? french : undefined;

it.each([
  ["fr", "nested.title", "Titre"],
  ["fr", "fallback", "English fallback"],
  ["missing", "fallback", "English fallback"],
  ["fr", "empty", ""],
  ["fr", "object", "object"],
  ["fr", "nested", "nested"],
  ["fr", "greeting.child", "greeting.child"],
  ["fr", "missing.key", "missing.key"],
])("preserves lookup for %s/%s", (locale, key, expected) => {
  expect(translateControlUiMessage(messages, locale, key)).toBe(expected);
});

it("interpolates string params while preserving unresolved and non-word placeholders", () => {
  expect(
    translateControlUiMessage(messages, "fr", "greeting", {
      name: "Ada",
      "dash-name": "Unchanged",
    }),
  ).toBe("Bonjour Ada, {missing} {dash-name}!");
  expect(translateControlUiMessage(messages, "fr", "greeting", { name: "" })).toBe(
    "Bonjour , {missing} {dash-name}!",
  );
  expect(translateControlUiMessage(messages, "fr", "greeting")).toBe(
    "Bonjour {name}, {missing} {dash-name}!",
  );
});

it("reads current plugin-owned maps without sharing catalog state", () => {
  let first = { title: "First plugin" };
  const firstMessages = () => first;
  const secondMessages = () => ({ title: "Second plugin" });

  expect(translateControlUiMessage(firstMessages, "en", "title")).toBe("First plugin");
  expect(translateControlUiMessage(secondMessages, "en", "title")).toBe("Second plugin");
  first = { title: "Updated first plugin" };
  expect(translateControlUiMessage(firstMessages, "en", "title")).toBe("Updated first plugin");
});

describe("control-ui translation helpers", () => {
  it("loads translated catalogs into plain state and falls back to English", async () => {
    const loadTranslated = vi.fn(async () => ({
      default: {
        fr: { greeting: "Bonjour {name}" },
      } satisfies Readonly<Record<string, TranslationMap>>,
    }));
    const catalog = createControlUiLocaleCatalog({
      en: { greeting: "Hello {name}", onlyEn: "English fallback" },
      loadTranslated,
    });
    let locale = "fr";
    const t = createControlUiTranslator(catalog.messages, () => locale);

    expect(t("greeting", { name: "OpenClaw" })).toBe("Hello OpenClaw");
    expect(catalog.loadMessages("en")).toBeUndefined();
    expect(loadTranslated).not.toHaveBeenCalled();

    await catalog.loadMessages("fr");
    expect(loadTranslated).toHaveBeenCalledTimes(1);
    expect(t("greeting", { name: "OpenClaw" })).toBe("Bonjour OpenClaw");
    expect(t("onlyEn")).toBe("English fallback");

    expect(catalog.loadMessages("fr")).toBeUndefined();
    expect(loadTranslated).toHaveBeenCalledTimes(1);

    locale = "en";
    expect(t("greeting", { name: "OpenClaw" })).toBe("Hello OpenClaw");
  });

  it("supports custom reactive state adapters and keeps English on load failure", async () => {
    let state: Readonly<Record<string, TranslationMap>> = {};
    const writes: Array<Readonly<Record<string, TranslationMap>>> = [];
    const catalog = createControlUiLocaleCatalog({
      en: { title: "Title" },
      createState: (initial) => {
        state = initial;
        return [
          () => state,
          (next) => {
            state = next;
            writes.push(next);
          },
        ] as const;
      },
      loadTranslated: async () => {
        throw new Error("offline");
      },
    });
    const t = createControlUiTranslator(catalog.messages, () => "de");

    await expect(catalog.loadMessages("de")).resolves.toBeUndefined();
    expect(writes).toEqual([]);
    expect(t("title")).toBe("Title");
  });
});

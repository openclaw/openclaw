import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { SearchField } from "./search-field.tsx";

afterEach(cleanupSolid);

function mountField(initial = "") {
  const [query, setQuery] = createSignal(initial);
  const onQueryChange = vi.fn((next: string) => setQuery(next));
  const view = mountSolid(() => (
    <SearchField label="Search sessions" query={query()} onQueryChange={onQueryChange} />
  ));
  const input = view.getByRole("searchbox", { name: "Search sessions" }) as HTMLInputElement;
  return { view, input, query, onQueryChange };
}

function escape(target: HTMLElement) {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  flush();
  return event;
}

it("clears the query on the first Escape and leaves the field on the second", () => {
  const { input, query } = mountField("alpha");
  input.focus();

  const event = escape(input);
  expect(event.defaultPrevented).toBe(true);
  expect(query()).toBe("");
  expect(input.value).toBe("");
  expect(document.activeElement).toBe(input);

  escape(input);
  expect(document.activeElement).not.toBe(input);
});

it("keeps Escape with the surface when the field holds no text", () => {
  const { view, input, onQueryChange } = mountField();
  const outer = vi.fn();
  view.container.addEventListener("keydown", outer);
  input.focus();

  escape(input);

  expect(onQueryChange).not.toHaveBeenCalled();
  expect(outer).toHaveBeenCalledOnce();
  expect(document.activeElement).not.toBe(input);
});

it("leaves query and focus alone for an IME Escape", () => {
  const { input, query } = mountField("alpha");
  input.focus();

  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    keyCode: 229,
    bubbles: true,
    cancelable: true,
  });
  input.dispatchEvent(event);
  flush();

  expect(query()).toBe("alpha");
  expect(document.activeElement).toBe(input);
});

it("shows a clear button only while there is a query and refocuses the field", () => {
  const { view, input, query } = mountField();
  expect(view.queryByRole("button", { name: "Clear search" })).toBeNull();

  input.value = "beta";
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
  expect(query()).toBe("beta");

  view.getByRole("button", { name: "Clear search" }).click();
  flush();
  expect(query()).toBe("");
  expect(document.activeElement).toBe(input);
  expect(view.queryByRole("button", { name: "Clear search" })).toBeNull();
});

it("hands pasted input and Enter to the page after the query change", () => {
  const calls: string[] = [];
  const view = mountSolid(() => (
    <SearchField
      label="Search ClawHub"
      query=""
      onQueryChange={(query) => calls.push(`query:${query}`)}
      onInput={(event) => calls.push(`input:${event.inputType}`)}
      onKeyDown={(event) => calls.push(`key:${event.key}`)}
    />
  ));
  const input = view.getByRole("searchbox", { name: "Search ClawHub" }) as HTMLInputElement;
  input.focus();

  input.value = "notion";
  input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" }));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true }));
  flush();

  expect(calls).toEqual(["query:notion", "input:insertFromPaste", "key:Enter"]);
});

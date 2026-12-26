import { expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { createContext, createGateway, createSessions } from "../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { afterModalHidden } from "../test-helpers/modal-dialog.ts";
import { createControlUiComponents } from "./control-ui-components.ts";

function setup() {
  const gateway = createGateway(createTestGatewayClient(() => ({})));
  const context = createContext(gateway, createSessions("main", []));
  const lifetime = new AbortController();
  const onError = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  onTestFinished(() => {
    lifetime.abort();
    container.remove();
  });
  const components = createControlUiComponents({
    current: () => context,
    signal: lifetime.signal,
    onError,
  });
  return { components, container, onError };
}

it("browses a plugin item's files in order and returns focus to its dialog", async () => {
  const { components, container: root } = setup();
  const container = document.createElement("div");
  const draft = container.appendChild(document.createElement("input"));
  draft.autofocus = true;
  const trigger = container.appendChild(document.createElement("button"));
  const onCancel = vi.fn();
  components.mountDialog(root, { label: "Item", content: container, onCancel });
  await expect.poll(() => document.activeElement).toBe(draft);
  const canvas = document.createElement("canvas");
  const image = await fetch(canvas.toDataURL()).then((response) => response.blob());
  const notes = `# Notes\nTrail reference: ${"a".repeat(100)}`;
  const dispose = components.mountFilePreview!(container, {
    files: [
      { name: "notes.txt", contents: notes },
      { name: "lake.png", image: new Blob([image]) },
      { name: "dock.png", image },
      { name: "damaged.png", image: new Blob(["unreadable"], { type: "image/png" }) },
      { name: "trail.md", contents: "# Trail\n\n[Notes](notes.txt)" },
    ],
    index: 2,
    returnFocusTarget: trigger,
    onClose: () => dispose(),
  });
  const picture = () => container.querySelector<HTMLImageElement>("img")?.naturalWidth;
  await expect.poll(picture).toBe(canvas.width);
  const download = () => container.querySelector<HTMLButtonElement>(".download-image");
  download()!.focus();
  const status = () => container.querySelector(".preview-document [role=status]")?.textContent;
  await userEvent.keyboard("{ArrowRight}");
  await expect.poll(status).toBe("Preview unavailable");
  expect(document.activeElement?.closest("openclaw-image-lightbox")).toBeTruthy();
  await userEvent.keyboard("{ArrowRight}");
  await expect.poll(() => container.querySelector("h1")?.textContent).toBe("Trail");
  expect(container.querySelector("article p")?.textContent).toBe("Notes");
  expect(container.querySelector("article a")).toBeNull();
  const previous = container.querySelector<HTMLButtonElement>(".navigation.previous")!;
  previous.focus();
  await userEvent.keyboard("{ArrowRight}{Enter}");
  await expect.poll(status).toBe("Preview unavailable");
  expect(document.activeElement).toBe(previous);
  await userEvent.keyboard("{Enter}");
  await expect.poll(picture).toBe(canvas.width);
  await userEvent.keyboard("{ArrowLeft}");
  await expect.poll(download).toBeNull();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.poll(() => container.querySelector("pre")?.textContent).toBe(notes);
  const viewport = [innerWidth, innerHeight] as const;
  onTestFinished(() => page.viewport(...viewport));
  await page.viewport(390, 844);
  const text = container.querySelector("pre")!;
  expect(text.scrollWidth).toBe(text.clientWidth);
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.activeElement).toBe(trigger);
  expect(onCancel).not.toHaveBeenCalled();
});

it("keeps plugin dialog content and cancellation policy across handle updates", async () => {
  const { components, container, onError } = setup();
  const content = document.createElement("input");
  content.setAttribute("aria-label", "Draft");
  content.autofocus = true;
  const onCancel = vi.fn(() => true);
  const props = { label: "New card", content, onCancel };
  const handle = components.mountDialog(container, props);
  await vi.dynamicImportSettled();
  const modal = container.querySelector("openclaw-modal-dialog")!;
  await modal.updateComplete;
  const dialog = modal.querySelector("dialog")!;
  expect(dialog.matches(":modal")).toBe(true);
  expect(document.activeElement).toBe(content);
  content.value = "Unsaved notes";

  const veto = vi.fn(() => false);
  handle.update({ ...props, label: "Saving card", onCancel: veto });
  await modal.updateComplete;
  expect(modal.querySelector("dialog")).toBe(dialog);
  expect(content.isConnected).toBe(true);
  expect(content.value).toBe("Unsaved notes");
  expect(dialog.getAttribute("aria-label")).toBe("Saving card");
  await userEvent.keyboard("{Escape}");
  expect(veto).toHaveBeenCalledOnce();
  expect(onCancel).not.toHaveBeenCalled();
  expect(dialog.matches(":modal")).toBe(true);

  const replacement = document.createElement("textarea");
  replacement.value = "Replacement notes";
  handle.update({ ...props, content: replacement });
  await modal.updateComplete;
  expect(modal.querySelector("dialog")).toBe(dialog);
  expect(content.isConnected).toBe(false);
  expect(dialog.contains(replacement)).toBe(true);
  expect(replacement.value).toBe("Replacement notes");
  const hidden = afterModalHidden(modal);
  await userEvent.keyboard("{Escape}");
  await hidden;
  expect(onCancel).toHaveBeenCalledOnce();
  expect(dialog.open).toBe(false);
  handle.dispose();
  modal.dispatchEvent(new CustomEvent("modal-cancel", { cancelable: true }));
  expect(onCancel).toHaveBeenCalledOnce();
  expect(onError).not.toHaveBeenCalled();
});

/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import { mockDocumentVisibility, restoreMocksAndGlobals } from "../test-helpers/mock-cleanup.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { MarkdownBlocks } from "./markdown-blocks-owner.ts";

const load = vi.hoisted(() => ({ requests: 0, wait: undefined as Promise<void> | undefined }));
vi.mock("./markdown-code-highlight.ts", async (importOriginal) => {
  load.requests++;
  await load.wait;
  return importOriginal();
});

afterEach(restoreMocksAndGlobals);

it("loads highlighting only for deferred code and ignores retired blocks", async () => {
  const ready = Promise.withResolvers<void>();
  load.wait = ready.promise;
  mockDocumentVisibility("visible");
  const postMessage = vi.fn();
  vi.stubGlobal(
    "Worker",
    class extends EventTarget {
      postMessage = postMessage;
      terminate() {}
    },
  );
  const root = document.createElement("section");
  document.body.append(root);
  const blocks = new MarkdownBlocks(root);
  const render = (deferred: boolean, source: string) => {
    root.innerHTML =
      '<div class="code-block-wrapper"><button class="code-block-expand"></button><pre class="code-block-viewport"><code></code></pre></div>';
    const code = root.querySelector("code")!;
    code.textContent = source;
    if (deferred) {
      code.setAttribute("data-code-highlight", "ts");
    }
    return code;
  };
  try {
    render(false, "Short");
    blocks.update(true);
    await waitForSolid(() =>
      expect(root.querySelector("button")?.hasAttribute("aria-controls")).toBe(true),
    );
    expect(load.requests).toBe(0);
    const first = render(true, "Before");
    await waitForSolid(() => expect(load.requests).toBe(1));
    expect(first.textContent).toBe("Before");
    blocks.update(false);
    const current = render(true, "After");
    ready.resolve();
    await vi.dynamicImportSettled();
    expect(postMessage).not.toHaveBeenCalled();
    blocks.update(true);
    await waitForSolid(() => expect(postMessage).toHaveBeenCalledOnce());
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ source: "After" }), {
      transfer: [],
    });
    expect(root.querySelector("code")).toBe(current);
    expect(load.requests).toBe(1);
  } finally {
    ready.resolve();
    blocks.dispose();
    root.remove();
  }
});

/* @vitest-environment jsdom */
import type { FeatureClient, FeatureOutput } from "openclaw/plugin-sdk/feature-contract";
import { afterEach, expect, it, vi } from "vitest";
import type { FullOutputContract } from "./contract.js";
import { originalDownload } from "./evidence-view.js";

const source = {
  path: "artifacts/planning.txt",
  sha256: "a".repeat(64),
  filename: "planning.txt",
  verified: true,
  excerpt: "Plan",
  excerptTruncated: false,
};
function control() {
  const feature: FeatureClient<FullOutputContract> = {
    async invoke() {
      throw new Error("Unexpected feature request");
    },
    on: () => () => {},
    watch: () => () => {},
  };
  const invoke = vi.spyOn(feature, "invoke").mockResolvedValue({
    data: btoa("Plan"),
    offset: 0,
    nextOffset: null,
    size: 4,
    sha256: source.sha256,
    filename: source.filename,
    mediaType: "text/plain",
  } satisfies FeatureOutput<FullOutputContract, "attachment">);
  const view = originalDownload(feature, "project_test", source, () => true);
  document.body.append(view.download, view.status);
  return { ...view, invoke };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete window.showSaveFilePicker;
  document.body.replaceChildren();
});

it("reports only a browser handoff when no file writer can confirm saving", async () => {
  vi.useFakeTimers();
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  vi.stubGlobal("URL", {
    createObjectURL: vi.fn(() => "blob:synthetic"),
    revokeObjectURL: vi.fn(),
  });
  const { download, status, invoke } = control();
  download.click();
  expect(download.disabled).toBe(true);
  await vi.runAllTimersAsync();
  expect(invoke).toHaveBeenCalledExactlyOnceWith("attachment", {
    id: "project_test",
    path: source.path,
    sha256: source.sha256,
    offset: 0,
  });
  expect(click).toHaveBeenCalledOnce();
  expect(status.textContent).toBe("Download started. Check your browser downloads.");
  expect(download.disabled).toBe(false);
});

it.each(["saved", "failed"])("waits for the file writer before reporting %s", async (outcome) => {
  const closed = Promise.withResolvers<void>();
  const writer = {
    write: vi.fn(async () => {}),
    close: vi.fn(() => closed.promise),
    abort: vi.fn(async () => {}),
  };
  Object.defineProperty(window, "showSaveFilePicker", {
    configurable: true,
    value: vi.fn(async () => ({ createWritable: async () => writer })),
  });
  const { download, status } = control();
  download.click();
  await vi.waitFor(() => expect(writer.close).toHaveBeenCalledOnce());
  expect(status.textContent).toBe("4 / 4 bytes");
  expect(download.disabled).toBe(true);
  if (outcome === "saved") {
    closed.resolve();
  } else {
    closed.reject(new Error("Disk full"));
  }
  await vi.waitFor(() => expect(download.disabled).toBe(false));
  expect(status.textContent).toBe(
    outcome === "saved" ? "Original file saved." : "Couldn’t download the original file.",
  );
  expect(writer.abort).toHaveBeenCalledTimes(outcome === "saved" ? 0 : 1);
});

it("does not fetch or report success after the save picker is canceled", async () => {
  Object.defineProperty(window, "showSaveFilePicker", {
    configurable: true,
    value: vi.fn(async () => {
      throw new DOMException("Canceled", "AbortError");
    }),
  });
  const { download, status, invoke } = control();
  download.click();
  await vi.waitFor(() => expect(download.disabled).toBe(false));
  expect(invoke).not.toHaveBeenCalled();
  expect(status.textContent).toBe("Download canceled.");
});

it("prefetches multi-chunk downloads within concurrency cap, writes in order, and stops when stale", async () => {
  const parts = ["AAAA", "BBBB", "CCCC", "DDDD", "EEEE", "FF"];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const gates = parts.map(() => Promise.withResolvers<void>());
  const written: string[] = [];
  let inFlight = 0;
  let peakInFlight = 0;
  const writer = {
    write: vi.fn(async (chunk: Uint8Array) => {
      written.push(new TextDecoder().decode(chunk));
    }),
    close: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
  };
  Object.defineProperty(window, "showSaveFilePicker", {
    configurable: true,
    value: vi.fn(async () => ({ createWritable: async () => writer })),
  });
  const { download, status, invoke } = control();
  invoke.mockImplementation(async (_name, payload) => {
    const offset = (payload as { offset?: number }).offset ?? 0;
    const index = offset / 4;
    const text = parts[index]!;
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    await gates[index]!.promise;
    inFlight--;
    const nextOffset = offset + text.length < total ? offset + text.length : null;
    return {
      data: btoa(text),
      offset,
      nextOffset,
      size: total,
      sha256: source.sha256,
      filename: source.filename,
      mediaType: "text/plain",
    } satisfies FeatureOutput<FullOutputContract, "attachment">;
  });
  download.click();
  gates[0]!.resolve();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(5));
  expect(peakInFlight).toBe(4);
  gates[4]!.resolve();
  gates[3]!.resolve();
  gates[2]!.resolve();
  gates[1]!.resolve();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(6));
  gates[5]!.resolve();
  await vi.waitFor(() => expect(download.disabled).toBe(false));
  expect(peakInFlight).toBe(4);
  expect(written).toEqual(parts);
  expect(writer.close).toHaveBeenCalledOnce();
  expect(status.textContent).toBe("Original file saved.");

  let live = true;
  const staleWriter = {
    write: vi.fn(async () => {
      live = false;
    }),
    close: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
  };
  Object.defineProperty(window, "showSaveFilePicker", {
    configurable: true,
    value: vi.fn(async () => ({ createWritable: async () => staleWriter })),
  });
  const staleFeature: FeatureClient<FullOutputContract> = {
    async invoke() {
      throw new Error("Unexpected feature request");
    },
    on: () => () => {},
    watch: () => () => {},
  };
  const staleInvoke = vi.spyOn(staleFeature, "invoke").mockResolvedValue({
    data: btoa("AAAA"),
    offset: 0,
    nextOffset: 4,
    size: total,
    sha256: source.sha256,
    filename: source.filename,
    mediaType: "text/plain",
  } satisfies FeatureOutput<FullOutputContract, "attachment">);
  const staleView = originalDownload(staleFeature, "project_test", source, () => live);
  document.body.append(staleView.download, staleView.status);
  staleView.download.click();
  await vi.waitFor(() => expect(staleWriter.abort).toHaveBeenCalledOnce());
  expect(staleInvoke).toHaveBeenCalledOnce();
});

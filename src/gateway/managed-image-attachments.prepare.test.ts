import { beforeEach, describe, expect, it, vi } from "vitest";
import { createManagedMediaSourceLoader } from "./managed-image-attachments.prepare.js";

type SaveRemoteMediaForStore =
  typeof import("../media/store.remote.runtime.js").saveRemoteMediaForStore;

const saveRemoteMediaForStoreMock = vi.fn<SaveRemoteMediaForStore>(async () => ({
  id: "saved",
  path: "/tmp/saved.png",
  size: 1,
  contentType: "image/png",
}));

vi.mock("../media/store.remote.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media/store.remote.runtime.js")>()),
  saveRemoteMediaForStore: saveRemoteMediaForStoreMock,
}));

describe("createManagedMediaSourceLoader remote preview policy", () => {
  beforeEach(() => {
    saveRemoteMediaForStoreMock.mockClear();
  });

  it("forwards the operator hostname denylist to remote preview downloads", async () => {
    const load = createManagedMediaSourceLoader({
      mediaAccess: { blockedHostnames: ["blocked.example", "*.deny.test"] },
    });
    await load({ source: "https://allowed.example/chart.png", maxBytes: 1024 });
    expect(saveRemoteMediaForStoreMock).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "https://allowed.example/chart.png",
        ssrfPolicy: { blockedHostnames: ["blocked.example", "*.deny.test"] },
      }),
    );
  });

  it("omits ssrfPolicy when no hostname denylist is configured", async () => {
    const load = createManagedMediaSourceLoader({});
    await load({ source: "https://allowed.example/chart.png", maxBytes: 1024 });
    expect(saveRemoteMediaForStoreMock).toHaveBeenCalledTimes(1);
    expect(saveRemoteMediaForStoreMock.mock.calls[0]?.[0]).not.toHaveProperty("ssrfPolicy");
  });
});

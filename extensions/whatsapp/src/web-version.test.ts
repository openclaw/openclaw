import { beforeEach, describe, expect, it, vi } from "vitest";

const { liveMock, pinnedMock } = vi.hoisted(() => ({ liveMock: vi.fn(), pinnedMock: vi.fn() }));

vi.mock("./session.runtime.js", () => ({
  fetchLatestBaileysVersion: pinnedMock,
  fetchLatestWaWebVersion: liveMock,
}));

const STALE = [2, 3000, 1043857760];
const LIVE = [2, 3000, 1056616254];

describe("resolveWhatsAppWebVersion", () => {
  const logger = { warn: vi.fn() };
  let resolve: typeof import("./web-version.js").resolveWhatsAppWebVersion;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    liveMock.mockReset();
    pinnedMock.mockReset().mockResolvedValue({ version: STALE, isLatest: true });
    ({ resolveWhatsAppWebVersion: resolve } = await import("./web-version.js"));
  });

  it("uses WhatsApp's live version even when the Baileys pin is reachable", async () => {
    liveMock.mockResolvedValue({ version: LIVE, isLatest: true });

    await expect(resolve(logger)).resolves.toEqual(LIVE);
    expect(liveMock.mock.calls[0]?.[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(pinnedMock).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("falls back to the Baileys pin and says why", async () => {
    liveMock.mockResolvedValue({
      version: STALE,
      isLatest: false,
      error: new Error("Failed to fetch sw.js"),
    });

    await expect(resolve(logger)).resolves.toEqual(STALE);
    expect(logger.warn).toHaveBeenCalledWith(
      { reason: "Failed to fetch sw.js", version: STALE.join(".") },
      expect.stringContaining("405"),
    );
  });

  it("keeps the last live version through a later outage", async () => {
    liveMock.mockResolvedValueOnce({ version: LIVE, isLatest: true });
    liveMock.mockRejectedValueOnce(new Error("offline"));

    await resolve(logger);
    await expect(resolve(logger)).resolves.toEqual(LIVE);
  });

  it("prefers a newer Baileys pin over an older live version during an outage", async () => {
    const newer = [2, 3000, 1060000000];
    liveMock.mockResolvedValueOnce({ version: LIVE, isLatest: true });
    liveMock.mockRejectedValueOnce(new Error("offline"));
    pinnedMock.mockResolvedValue({ version: newer, isLatest: true });

    await resolve(logger);
    await expect(resolve(logger)).resolves.toEqual(newer);
  });
});

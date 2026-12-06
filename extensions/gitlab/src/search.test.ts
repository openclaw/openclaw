import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { expect, it, vi } from "vitest";
import { searchGitLabProjects } from "./search.js";

vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({ fetchWithSsrFGuard: vi.fn() }));

it("cancels an oversized chunked response before consuming the rest", async () => {
  const cancel = vi.fn();
  const release = vi.fn(async () => {});
  const encoder = new TextEncoder();
  let reads = 0;
  const response = new Response(
    new ReadableStream(
      {
        pull(controller) {
          reads++;
          if (reads === 1) {
            controller.enqueue(encoder.encode('["' + "é".repeat(256 * 1024)));
          } else {
            controller.enqueue(encoder.encode('"]'));
            controller.close();
          }
        },
        cancel,
      },
      { highWaterMark: 0 },
    ),
  );
  vi.mocked(fetchWithSsrFGuard).mockResolvedValue({
    response,
    release,
    finalUrl: "https://gitlab.com/api/v4/projects",
  });
  await expect(
    searchGitLabProjects({ origin: "https://gitlab.com", query: "demo" }),
  ).rejects.toThrow("GitLab returned an oversized search result");
  expect(reads).toBe(1);
  expect(cancel).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it.each([null, {}, "invalid"])("rejects a non-array search response: %j", async (value) => {
  const release = vi.fn(async () => {});
  vi.mocked(fetchWithSsrFGuard).mockResolvedValue({
    response: Response.json(value),
    release,
    finalUrl: "https://gitlab.com/api/v4/projects",
  });
  await expect(
    searchGitLabProjects({ origin: "https://gitlab.com", query: "demo" }),
  ).rejects.toThrow("invalid search result");
  expect(release).toHaveBeenCalledOnce();
});

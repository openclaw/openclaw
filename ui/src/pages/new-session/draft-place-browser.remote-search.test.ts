import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ProjectsSearchRemoteResult } from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { createRepositoryFixture } from "./draft-place-state.test-support.ts";
import { PICKER_INPUT_DEBOUNCE_MS } from "./place-browser-state.ts";

function remoteSearch() {
  vi.useFakeTimers();
  const fixture = createRepositoryFixture();
  const { gateway, context, browser } = fixture;
  Object.assign(gateway, {
    connected: true,
    client: context.gateway.snapshot.client,
    connectionEpoch: 1,
  });
  Object.assign(context.gateway.snapshot, {
    hello: {
      ...context.gateway.snapshot.hello,
      features: { methods: ["projects.searchRemote"] },
    },
  });
  onTestFinished(() => browser.disconnect());
  return fixture;
}

const project: ProjectsSearchRemoteResult = {
  credential: "configured",
  projects: [
    {
      name: "current",
      fullName: "example/current",
      cloneUrl: "https://github.com/example/current.git",
      webUrl: "https://github.com/example/current",
      private: false,
    },
  ],
};

afterEach(() => vi.useRealTimers());

describe("remote project search", () => {
  it("keeps absolute paths local and still searches owner/repository on GitHub", async () => {
    const { browser, request } = remoteSearch();
    request.mockResolvedValue(project);
    for (const query of ["/work/atlas", "C:\\work\\atlas", "example/current"]) {
      browser.changeProjectQuery(query);
      await vi.advanceTimersByTimeAsync(PICKER_INPUT_DEBOUNCE_MS);
    }
    expect(request).toHaveBeenCalledExactlyOnceWith("projects.searchRemote", {
      query: "example/current",
    });
  });

  it("keeps the current query's result when the replaced query fails later", async () => {
    const { browser, request } = remoteSearch();
    const previous = createDeferred<ProjectsSearchRemoteResult>();
    const current = createDeferred<ProjectsSearchRemoteResult>();
    request.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);

    browser.changeProjectQuery("previous");
    await vi.advanceTimersByTimeAsync(PICKER_INPUT_DEBOUNCE_MS);
    const previousRead = browser.projectSearchRead!;
    browser.changeProjectQuery("current");
    expect(browser.projectSearchRead).toBeNull();
    await expect(previousRead.completed).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(PICKER_INPUT_DEBOUNCE_MS);
    const currentRead = browser.projectSearchRead!;
    current.resolve(project);
    await expect(currentRead.completed).resolves.toEqual({ result: project });
    previous.reject(new Error("previous query failed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.projectSearchRead).toBe(currentRead);
    await expect(currentRead.completed).resolves.toEqual({ result: project });
  });

  it("records a current failure, recovers on another query, and retires disconnected reads", async () => {
    const { browser, request } = remoteSearch();
    const failure = new Error("remote search unavailable");
    request.mockRejectedValueOnce(failure);
    browser.changeProjectQuery("failed");
    await vi.advanceTimersByTimeAsync(PICKER_INPUT_DEBOUNCE_MS);
    await expect(browser.projectSearchRead!.completed).resolves.toEqual({ error: failure });

    request.mockResolvedValueOnce(project);
    browser.changeProjectQuery("current");
    await vi.advanceTimersByTimeAsync(PICKER_INPUT_DEBOUNCE_MS);
    await expect(browser.projectSearchRead!.completed).resolves.toEqual({ result: project });

    const disconnected = createDeferred<ProjectsSearchRemoteResult>();
    request.mockReturnValueOnce(disconnected.promise);
    browser.changeProjectQuery("disconnected");
    await vi.advanceTimersByTimeAsync(PICKER_INPUT_DEBOUNCE_MS);
    const disconnectedRead = browser.projectSearchRead!;
    browser.disconnect();
    expect(browser.projectSearchRead).toBeNull();
    await expect(disconnectedRead.completed).resolves.toBeNull();
    disconnected.resolve(project);
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.projectSearchRead).toBeNull();
  });
});

it("searches once after typing pauses and checks write access before sending", async () => {
  const { browser, request, context } = remoteSearch();
  request.mockResolvedValue(project);
  browser.changeProjectQuery("at");
  await vi.advanceTimersByTimeAsync(PICKER_INPUT_DEBOUNCE_MS - 1);
  browser.changeProjectQuery("atlas");
  await vi.advanceTimersByTimeAsync(PICKER_INPUT_DEBOUNCE_MS - 1);
  expect(request).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenCalledExactlyOnceWith("projects.searchRemote", { query: "atlas" });

  browser.changeProjectQuery("another");
  Object.assign(context.gateway.snapshot.hello!, {
    auth: { role: "operator", scopes: ["operator.read"] },
  });
  await vi.advanceTimersByTimeAsync(PICKER_INPUT_DEBOUNCE_MS);
  expect(request).toHaveBeenCalledTimes(1);
});

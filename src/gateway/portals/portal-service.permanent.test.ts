import { createServer, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestText, usePortalHarness } from "./portal.test-support.js";

const { target, makeService } = usePortalHarness();

function startPermanent(service: ReturnType<typeof makeService>["service"]) {
  const onChanged = vi.fn();
  const warn = vi.fn();
  service.startPermanent({ onChanged, warn });
  return { onChanged, warn };
}

async function closedPort() {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => {
    server.close(resolve);
  });
  return port;
}

afterEach(() => vi.useRealTimers());

describe("permanent portals", () => {
  it("opens declared apps at start with config metadata and a fresh link per lifetime", async () => {
    const permanent = {
      app: { port: target.port, title: "App", description: "Notes", path: "/x" },
    };
    const first = makeService({ permanent }).service;
    const { onChanged, warn } = startPermanent(first);
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    const [portal] = first.list();
    expect(portal).toMatchObject({
      id: `p${target.port}`,
      title: "App",
      description: "Notes",
      path: "/x",
      permanent: { name: "app" },
    });
    expect((await requestText(portal!.url!)).body).toBe("target");
    expect(warn).not.toHaveBeenCalled();
    await first.closeAll();

    // A restarted Gateway reopens the same entry with a new bearer link.
    const second = makeService({ permanent }).service;
    startPermanent(second);
    await vi.waitFor(() => expect(second.list()).toHaveLength(1));
    expect(second.list()[0]).toMatchObject({ id: portal!.id, permanent: { name: "app" } });
    expect(second.list()[0]!.tokenQuery).not.toBe(portal!.tokenQuery);
  });

  it("keeps a random ingress hostname per lifetime", async () => {
    const permanent = { app: { port: target.port } };
    const ingress = { domain: "previews.example.net", port: 0 };
    const hostnames: string[] = [];
    while (hostnames.length < 2) {
      const { service } = makeService({ permanent, ingress });
      await service.startIngress();
      startPermanent(service);
      await vi.waitFor(() => expect(service.list()).toHaveLength(1));
      hostnames.push(new URL(service.list()[0]!.publicUrl).hostname);
      await service.closeAll();
    }
    expect(hostnames[0]).toMatch(/^[0-9a-f]{32}\.previews\.example\.net$/u);
    expect(hostnames[1]).not.toBe(hostnames[0]);
  });

  it("publishes a waiting page while the app is not listening yet", async () => {
    const port = await closedPort();
    const { service } = makeService({ permanent: { app: { port } } });
    const { warn } = startPermanent(service);
    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
    const response = await requestText(service.list()[0]!.url!);
    expect(response.status).toBe(502);
    expect(warn).not.toHaveBeenCalled();
  });

  it("retries until the transport is available and warns once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const httpBindHosts: string[] = [];
    const { service } = makeService({ httpBindHosts, permanent: { app: { port: target.port } } });
    const { onChanged, warn } = startPermanent(service);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain("listener must start");
    expect(service.list()).toEqual([]);
    httpBindHosts.push("127.0.0.1");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(service.list()).toHaveLength(1);
    expect(onChanged).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("lets callers reuse it without changing config metadata", async () => {
    const { service } = makeService({ permanent: { app: { port: target.port, title: "App" } } });
    startPermanent(service);
    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
    const reused = await service.open({ targetPort: target.port, title: "Other", path: "/y" });
    expect(reused).toMatchObject({
      id: `p${target.port}`,
      title: "App",
      permanent: { name: "app" },
    });
    expect(reused.path).toBeUndefined();
    expect(service.list()).toHaveLength(1);
  });

  it("closes until restart or an explicit reopen", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const permanent = { app: { port: target.port, title: "App", description: "Notes" } };
    const httpBindHosts = ["127.0.0.1"];
    const { service } = makeService({ permanent, httpBindHosts });
    startPermanent(service);
    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
    expect(service.listClosedPermanent()).toEqual([]);
    const { url } = service.list()[0]!;
    await service.close(`p${target.port}`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(service.list()).toEqual([]);
    // The Control UI lists it as closed so a person can reopen it without a restart.
    expect(service.listClosedPermanent()).toEqual([
      { name: "app", title: "App", port: target.port, description: "Notes" },
    ]);
    // The direct listener is gone, so the copied link no longer reaches the app.
    await expect(requestText(url!)).rejects.toThrow("ECONNREFUSED");
    httpBindHosts.pop();
    await expect(service.open({ targetPort: target.port })).rejects.toThrow("listener must start");
    expect(service.listClosedPermanent().map((entry) => entry.name)).toEqual(["app"]);
    httpBindHosts.push("127.0.0.1");
    const reopened = await service.open({ targetPort: target.port });
    expect(reopened).toMatchObject({ title: "App", permanent: { name: "app" } });
    expect(service.listClosedPermanent()).toEqual([]);
  });

  it("carries the config icon on open summaries and closed entries", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const icon = "data:image/svg+xml;base64,PHN2Zy8+";
    const { service } = makeService({
      permanent: { app: { port: target.port, title: "App", icon } },
    });
    startPermanent(service);
    await vi.waitFor(() => expect(service.list()).toHaveLength(1));
    // On every summary, so portal.list and portal.changed agree.
    expect(service.list()[0]?.permanent).toEqual({ name: "app", icon });
    await service.close(`p${target.port}`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(service.listClosedPermanent()).toEqual([
      { name: "app", title: "App", port: target.port, icon },
    ]);
  });

  it("does not mark agent-opened portals on other ports", async () => {
    const other = await closedPort();
    const { service } = makeService({ permanent: { app: { port: target.port } } });
    const opened = await service.open({ targetPort: other, title: "Scratch" });
    expect(opened.permanent).toBeUndefined();
  });
});

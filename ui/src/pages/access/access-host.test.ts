import { expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../app/context.ts";
import { createAccessHost } from "./access-host.ts";

it("keeps an owner action on the connection and page it started on", async () => {
  const first = { request: vi.fn(async () => ({})) };
  const second = { request: vi.fn(async () => ({})) };
  const gateway = { snapshot: { phase: "connected", client: first } };
  const lifetime = new AbortController();
  // SAFETY: the host reads only the Gateway snapshot for requests.
  const host = createAccessHost({ gateway } as unknown as ApplicationContext, lifetime.signal);

  const request = host.bindRequest();
  await request("openclawId.people");
  gateway.snapshot.client = second;
  await expect(request("openclawId.authority", { action: "submit" })).rejects.toThrow(
    "The Gateway connection changed",
  );

  const current = host.bindRequest();
  lifetime.abort();
  await expect(current("openclawId.authority", { action: "submit" })).rejects.toThrow(
    "The Gateway connection changed",
  );
  expect(first.request).toHaveBeenCalledOnce();
  expect(second.request).not.toHaveBeenCalled();
});

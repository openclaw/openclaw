import { expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../app/context.ts";
import * as chunks from "../../app/stale-chunk-reload.ts";
import * as toast from "../../lib/toast.ts";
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

it("tells the owner when the reset window can't open", async () => {
  vi.spyOn(chunks, "retryControlUiImport").mockRejectedValueOnce(new Error("unavailable"));
  const show = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
  const gateway = { snapshot: { phase: "connected", client: {} }, connectionRevision: 1 };
  // SAFETY: resetAccess reads only the Gateway client and revision.
  const context = { gateway } as unknown as ApplicationContext;
  createAccessHost(context, new AbortController().signal).resetAccess();
  await vi.waitFor(() =>
    expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ severity: "error" })),
  );
});

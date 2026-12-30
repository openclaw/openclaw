/* @vitest-environment jsdom */
import { expectDefined } from "@openclaw/normalization-core";
import { createMemo, createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createDraftFixture } from "./draft-submission-flow.test-support.ts";
import { placementControls } from "./placement.test-support.ts";
import { draftWhereChipParams, resolveWhereChip } from "./where-chip.ts";
import { WhereChip } from "./where-chip.tsx";

const suggestion = { id: "aws", providerId: "crabbox", providerDisplayId: "aws" };
const profile = { ...suggestion, executionModes: ["worker-turn"] };
const emptyCatalog = () => ({ environments: [], profiles: [], suggestedProfiles: [suggestion] });

async function fixture(onChange?: () => void) {
  const adoption = Promise.withResolvers<unknown>();
  let saved = false;
  const result = createDraftFixture({
    onChange,
    methods: [
      "environments.list",
      "environments.adoptSuggestedProfile",
      "sessions.create",
      "sessions.dispatch",
    ],
    scopes: ["operator.admin", "operator.read", "operator.write"],
    request: async (method) => {
      if (method === "environments.list") {
        return saved ? { environments: [], profiles: [profile] } : emptyCatalog();
      }
      if (method === "environments.adoptSuggestedProfile") {
        const response = await adoption.promise;
        saved = true;
        return response;
      }
      return {};
    },
  });
  await result.gateway.refreshCloudProfiles();
  return { ...result, adoption };
}

afterEach(() => [sessionStorage, localStorage].forEach((storage) => storage.clear()));

it("keeps the adopted profile when an older catalog read finishes", async () => {
  const { place, gateway, request, adoption } = await fixture();
  const staleCatalog = Promise.withResolvers<unknown>();
  request.mockImplementationOnce((method) => {
    expect(method).toBe("environments.list");
    return staleCatalog.promise;
  });
  const refreshing = gateway.refreshCloudProfiles();
  const selecting = place.suggestedCloudProfile.adopt("aws", { os: "linux", machine: "small" });
  adoption.resolve({ profile });
  await selecting;
  staleCatalog.resolve(emptyCatalog());
  await refreshing;
  expect(place.cloudProfileId).toBe("aws");
  expect(gateway).toMatchObject({ cloudProfiles: [{ id: "aws" }], suggestedProfiles: [] });
  expect(request).toHaveBeenCalledWith("environments.adoptSuggestedProfile", {
    id: "aws",
    os: "linux",
    machine: "small",
  });
});

it("accepts a message right after adoption without rereading the catalog", async () => {
  const { place, gateway, flow, request, adoption } = await fixture();
  const catalogReads = () =>
    request.mock.calls.filter(([method]) => method === "environments.list").length;
  flow.setMessage("Prepare this repository");
  const readsBefore = catalogReads();
  const selecting = place.suggestedCloudProfile.adopt("aws", {});
  adoption.resolve({ profile });
  await selecting;
  expect(catalogReads()).toBe(readsBefore);
  expect(gateway.cloudProfilesPending).toBe(false);
  expect(place.cloudProfileId).toBe("aws");
  expect(flow.submitBlock()).toBeUndefined();
});

async function renderedFixture() {
  let publish = () => {};
  const result = await fixture(() => publish());
  result.place.browser.popoverCallbacks("where").onPopoverShow();
  const mounted = mountSolid(() => {
    const [revision, setRevision] = createSignal(0);
    publish = () => setRevision((value) => value + 1);
    const view = createMemo(() => {
      revision();
      return {
        params: {
          ...placementControls(result),
          submitting: result.flow.submitting,
          pendingPlacement: Boolean(result.flow.pendingPlacement.sessionKey),
          onChange: publish,
        },
        state: resolveWhereChip(draftWhereChipParams(result.place, result.gateway)),
        error: result.flow.error,
      };
    });
    return (
      <>
        <WhereChip params={view().params} state={view().state} />
        <div role="alert">{view().error}</div>
      </>
    );
  });
  const suggestedOption = () =>
    expectDefined(
      mounted.container.querySelector<HTMLButtonElement>('[data-value="suggested-cloud:aws"]'),
      "suggested Cloud option",
    );
  const trigger = () =>
    expectDefined(
      mounted.container.querySelector<HTMLButtonElement>("#new-session-where-trigger"),
      "Where trigger",
    );
  await waitForSolid(() => expect(suggestedOption().disabled).toBe(false));
  return { ...result, ...mounted, suggestedOption, trigger };
}

it("presents held adoption, retains its error, and selects only the accepted retry result", async () => {
  const result = await renderedFixture();
  const row = result.suggestedOption();
  row.click();
  await waitForSolid(() => expect(result.suggestedOption().disabled).toBe(true));
  expect(result.suggestedOption()).toBe(row);
  expect(result.trigger().disabled).toBe(true);
  expect(result.place.cloudProfileId).toBe("");
  expect(result.request.mock.calls.some(([method]) => method === "sessions.dispatch")).toBe(false);
  result.adoption.reject(new Error("Cloud login expired"));
  await waitForSolid(() => {
    expect(result.suggestedOption().disabled).toBe(false);
    expect(result.getByRole("alert").textContent).toBe("Cloud login expired");
  });
  expect(result.suggestedOption()).toBe(row);
  expect(result.place.cloudProfileId).toBe("");
  const retry = Promise.withResolvers<unknown>();
  result.request.mockImplementation(async (method) => {
    if (method === "environments.adoptSuggestedProfile") {
      return retry.promise;
    }
    if (method === "environments.list") {
      return { environments: [], profiles: [profile] };
    }
    return {};
  });
  result.place.browser.popoverCallbacks("where").onPopoverShow();
  await waitForSolid(() => expect(result.suggestedOption().disabled).toBe(false));
  result.suggestedOption().click();
  await waitForSolid(() => expect(result.suggestedOption().disabled).toBe(true));
  expect(result.place.cloudProfileId).toBe("");
  retry.resolve({ profile });
  await waitForSolid(() => {
    expect(result.place.cloudProfileId).toBe("aws");
    expect(result.trigger().disabled).toBe(false);
    expect(result.getByRole("alert").textContent).toBe("Cloud login expired");
    expect(result.container.querySelector('[data-value="suggested-cloud:aws"]')).toBeNull();
  });
  result.flow.clearError("Cloud login expired");
  await waitForSolid(() => expect(result.getByRole("alert").textContent).toBe(""));
  expect(result.request.mock.calls.some(([method]) => method === "sessions.dispatch")).toBe(false);
});

it.each([
  ["local reselection", true],
  ["local reselection", false],
  ["Gateway reconnection", true],
  ["Gateway reconnection", false],
] as const)(
  "releases held adoption on %s and ignores its late result (accepted=%s)",
  async (outcome, accepted) => {
    const result = await renderedFixture();
    result.flow.setMessage("Prepare this repository");
    result.suggestedOption().click();
    await waitForSolid(() => expect(result.trigger().disabled).toBe(true));
    expect(result.flow.submitBlock()?.gate).toBe("cloud");
    expect(result.request.mock.calls.some(([method]) => method === "sessions.dispatch")).toBe(
      false,
    );
    if (outcome === "local reselection") {
      result.place.selectDevice("");
    } else {
      result.context.gateway.snapshot.phase = "connecting";
      result.gateway.synchronize(result.context.gateway);
      result.place.invalidateGatewayDiscovery(true);
    }
    await waitForSolid(() => expect(result.trigger().disabled).toBe(false));
    expect(result.place.cloudProfileId).toBe("");
    if (accepted) {
      result.adoption.resolve({ profile });
    } else {
      result.adoption.reject(new Error("Retired Cloud login expired"));
    }
    await Promise.allSettled(result.request.mock.results.map(({ value }) => value));
    await waitForSolid(() => {
      expect(result.getByRole("alert").textContent).toBe("");
      expect(result.trigger().disabled).toBe(false);
      expect(result.gateway).toMatchObject({
        cloudProfiles: outcome === "local reselection" && accepted ? [profile] : [],
        suggestedProfiles: outcome === "local reselection" && !accepted ? [suggestion] : [],
      });
    });
    expect(result.place.cloudProfileId).toBe("");
    expect(result.place.suggestedCloudProfile.pending).toBe(false);
    expect(result.flow.error).toBeNull();
  },
);

it("asks for profiles that fit the selected agent runtime", async () => {
  const request = vi.fn(async (_method: string, _params?: unknown) => emptyCatalog());
  const { gateway, place } = createDraftFixture({
    methods: ["environments.list"],
    scopes: ["operator.admin", "operator.read", "operator.write"],
    request,
  });
  vi.spyOn(place, "devicePlacementRuntime").mockReturnValue({ id: "codex", source: "agent" });
  request.mockClear();
  await gateway.refreshCloudProfiles();
  expect(request).toHaveBeenCalledWith("environments.list", {
    runtimeId: "codex",
    projection: "profiles",
  });
});

it("rereads backends still being checked without holding configured profiles", async () => {
  const later = Promise.withResolvers<unknown>();
  let hold = false;
  let heldReads = 0;
  const { gateway } = createDraftFixture({
    methods: ["environments.list"],
    scopes: ["operator.admin", "operator.read", "operator.write"],
    request: async (method) => {
      if (method !== "environments.list") {
        return {};
      }
      if (!hold) {
        return {
          environments: [],
          profiles: [profile],
          suggestedProfiles: [
            {
              id: "hetzner",
              providerId: "crabbox",
              unavailableReason: "Checking backend…",
              checking: true,
            },
          ],
        };
      }
      heldReads += 1;
      return await later.promise;
    },
  });
  await gateway.refreshCloudProfiles();
  hold = true;
  expect(gateway.cloudProfilesPending).toBe(false);
  await vi.waitFor(() => expect(heldReads).toBe(1), { timeout: 5_000 });
  expect(gateway.cloudProfilesPending).toBe(false);
  later.resolve({
    environments: [],
    profiles: [profile],
    suggestedProfiles: [{ id: "hetzner", providerId: "crabbox" }],
  });
  await vi.waitFor(() =>
    expect(gateway.suggestedProfiles).toEqual([{ id: "hetzner", providerId: "crabbox" }]),
  );
});

it("rereads in the background while the Gateway is still discovering backends", async () => {
  let discovered = false;
  let reads = 0;
  const { gateway } = createDraftFixture({
    methods: ["environments.list"],
    scopes: ["operator.admin", "operator.read", "operator.write"],
    request: async (method) => {
      if (method !== "environments.list") {
        return {};
      }
      reads += 1;
      return discovered
        ? { environments: [], profiles: [profile], suggestedProfiles: [suggestion] }
        : { environments: [], profiles: [profile], suggestedProfilesChecking: true };
    },
  });
  await gateway.refreshCloudProfiles();
  expect(gateway.cloudProfilesPending).toBe(false);
  const before = reads;
  discovered = true;
  await vi.waitFor(() => expect(gateway.suggestedProfiles).toEqual([suggestion]), {
    timeout: 5_000,
  });
  expect(reads).toBeGreaterThan(before);
});

it("keeps rereading for as long as the Gateway is still checking", async () => {
  vi.useFakeTimers();
  try {
    let reads = 0;
    const { gateway } = createDraftFixture({
      methods: ["environments.list"],
      scopes: ["operator.admin", "operator.read", "operator.write"],
      request: async (method) => {
        if (method !== "environments.list") {
          return {};
        }
        reads += 1;
        return reads > 60
          ? { environments: [], profiles: [profile], suggestedProfiles: [suggestion] }
          : { environments: [], profiles: [profile], suggestedProfilesChecking: true };
      },
    });
    await gateway.refreshCloudProfiles();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(gateway.suggestedProfiles).toEqual([suggestion]);
  } finally {
    vi.useRealTimers();
  }
});

/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import { createRouteLoaderOptions } from "../../test-helpers/route-loader-options.ts";
import { createContext } from "../system-history/test-support.ts";
import { page } from "./route.tsx";
it.each(["", "?onboarding=1"])(
  "redirects the old URL without starting setup or creating an agent: %s",
  async (search) => {
    const request = vi.fn();
    const { context } = createContext(request);
    const result = await page.loader!(
      context,
      createRouteLoaderOptions({ pathname: "/custodian", search, hash: "" }, search),
    );
    expect(result).toMatchObject({
      type: "redirect",
      location: {
        pathname: expect.stringContaining("/chat"),
        search: "?__openclawComposerFocus=1",
        hash: "",
      },
    });
    expect(request).not.toHaveBeenCalled();
  },
);
it("sends an unconfigured administrator to Connect AI", async () => {
  const { context } = createContext(vi.fn(), [], {
    agentsList: {
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender",
      agents: [{ id: "main" }],
    },
  });
  const result = await page.loader!(
    context,
    createRouteLoaderOptions({ pathname: "/custodian", search: "?onboarding=1", hash: "" }, ""),
  );
  expect(JSON.stringify(result)).toContain("/settings/model-providers");
});

it("opens agent settings for an old creation link without creating anything", async () => {
  const request = vi.fn();
  const { context } = createContext(request);
  const result = await page.loader!(
    context,
    createRouteLoaderOptions({ pathname: "/custodian", search: "?intent=new-agent", hash: "" }, ""),
  );
  expect(JSON.stringify(result)).toContain("/settings/agents");
  expect(request).not.toHaveBeenCalled();
});

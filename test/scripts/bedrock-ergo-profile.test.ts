import { assert, beforeAll, expect, it } from "vitest";
import { resolveAttemptThinkLevel } from "../../src/agents/embedded-agent-runner/run/runtime-resolution.js";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import {
  prepareThinkingAttemptFixture,
  prepareThinkingProfileFixture,
} from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelection } from "../../src/agents/model-thinking-default.js";
import { resolveProviderModelProfilePolicy } from "../../src/plugins/provider-model-profiles.js";
import { registerSingleProviderPlugin } from "../../src/test-utils/plugin-registration.js";
import {
  expectedProfileThinking,
  expectedThinking,
} from "../helpers/expected-thinking-selection.js";
import { loadBundledProviderPlugin } from "../helpers/media-generation/bundled-provider-builders.js";

const provider = "amazon-bedrock";
const api = "bedrock-converse-stream";
const modelId = "global.amazon.ergo-1.0";
const params = { canonicalModelId: "amazon.ergo-1.0" };
const profileId = "openclaw/amazon-bedrock-ergo";
const identity = { provider, modelId, wireModelId: modelId };
const route = { ...identity, runtime: "openclaw" };
const medium = { requestedLevel: "medium", level: "medium", supported: true };
const high = expectedProfileThinking("high", "high", true);

async function loadBedrock() {
  const cold = prepareCandidateModelProfile({
    ...route,
    policy: resolveProviderModelProfilePolicy({ provider }),
  });
  const plugin = await registerSingleProviderPlugin(await loadBundledProviderPlugin(provider));
  const policy = resolveProviderModelProfilePolicy({
    provider,
    runtimeHandle: { provider, plugin },
  });
  assert(policy === plugin);
  const model = {
    provider,
    id: modelId,
    api,
    reasoning: true,
    params,
    thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh", max: "max" },
  } as const;
  const query = {
    provider,
    model: modelId,
    cfg: {},
    agentRuntime: route.runtime,
    catalog: [model],
    providerPolicySource: { providers: [{ provider: plugin }] },
    preparedModelProfile: prepareCandidateModelProfile({ ...route, policy, modelParams: params }),
  };
  const alternate = prepareThinkingProfileFixture({
    ...identity,
    catalogCanonicalModelId: params.canonicalModelId,
    level: "high",
  });
  return { cold, plugin, model, query, alternate };
}
let bedrock: Awaited<ReturnType<typeof loadBedrock>>;
beforeAll(async () => {
  bedrock = await loadBedrock();
});

it("attributes the same medium to cold and registered Ergo routes", () => {
  const { cold, query, alternate } = bedrock;
  for (const candidate of [cold, query.preparedModelProfile]) {
    const { resolved } = candidate.modelProfile;
    expect(resolved.profileId).toBe(profileId);
    expect(resolved.context.classes).toContain("openclaw:amazon-bedrock-ergo");
    expect(resolved.selection.source).toBe("class");
    expect(resolved.ancestry.map((entry) => entry.profileId)).toEqual(["openclaw/base", profileId]);
    expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "medium" });
    expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
      profileId,
      packIdentity: "openclaw/built-in",
      inherited: false,
    });
  }
  expect(resolveThinkingSelection({ ...query, preparedModelProfile: undefined })).toStrictEqual(
    medium,
  );
  expect(resolveThinkingSelection(query)).toStrictEqual({
    ...medium,
    requestedProfileDefault: true,
  });
  const carried = { ...query, preparedModelProfile: alternate };
  expect(resolveThinkingSelection(carried)).toStrictEqual(high);
  const cfg = { agents: { defaults: { thinkingDefault: "max" } } } as const;
  expect(resolveThinkingSelection({ ...carried, cfg })).toStrictEqual(
    expectedThinking("max", "max", true),
  );
  expect(resolveThinkingSelection({ ...carried, cfg, level: "low" })).toStrictEqual(
    expectedThinking("low", "low", true),
  );
  expect(resolveThinkingSelection({ ...carried, level: "off" })).toStrictEqual(
    expectedThinking("off", "low", false),
  );
});

it("keeps unprepared admission on constrained or stale routes", () => {
  const { query, model, alternate } = bedrock;
  for (const change of [
    { id: "other" },
    { api: "openai-completions" },
    { params: undefined },
    { params: { canonicalModelId: "other" } },
    { thinkingLevelMap: { high: null } },
  ]) {
    expect(
      resolveThinkingSelection({
        ...query,
        preparedModelProfile: alternate,
        catalogResolver: () => ({ ...model, ...change }),
      }),
    ).toStrictEqual(medium);
  }
  const catalog = [{ ...model, thinkingLevelMap: { medium: null } }];
  expect(resolveThinkingSelection({ ...query, catalog })).toStrictEqual(
    expectedThinking("low", "low", true),
  );
});

it("waits for reasoning support before promoting an opaque backing's effort at startup", () => {
  const { plugin, query, model } = bedrock;
  const id = "deployment";
  const preparedModelProfile = prepareCandidateModelProfile({
    ...route,
    modelId: id,
    wireModelId: id,
    modelParams: params,
    policy: plugin,
  });
  expect(preparedModelProfile.modelProfile.resolved.profileId).toBe(profileId);
  const alternate = prepareThinkingProfileFixture({
    provider,
    modelId: id,
    wireModelId: id,
    catalogCanonicalModelId: params.canonicalModelId,
    level: "high",
  });
  for (const reasoning of [undefined, false, true]) {
    const row = { ...model, id, reasoning };
    const input = { provider, modelId: id, agentRuntime: route.runtime, model: row };
    expect(
      resolveAttemptThinkLevel(prepareThinkingAttemptFixture({ ...input, preparedModelProfile })),
    ).toBe(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(input)));
    const selected = resolveThinkingSelection({
      ...query,
      model: id,
      catalog: [row],
      preparedModelProfile: alternate,
    });
    expect(selected).toStrictEqual(reasoning ? high : medium);
  }
  const stale = prepareCandidateModelProfile({
    ...route,
    modelId: id,
    wireModelId: id,
    policy: plugin,
    previous: preparedModelProfile,
  });
  expect(stale.modelProfile.resolved.profileId).toBe("openclaw/base");
});

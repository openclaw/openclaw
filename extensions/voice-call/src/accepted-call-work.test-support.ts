import { AsyncLocalStorage } from "node:async_hooks";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  createTestRegisteredPluginService,
  withTestRegisteredPluginServiceInvocation,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  resolvePluginServiceAcceptedCallWork,
  withVoiceCallCliStateOwner,
} from "openclaw/plugin-sdk/realtime-voice";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { onTestFinished } from "vitest";

/** The real, disabled voice service issues the capability without starting a carrier. */
function serviceConfig(config: OpenClawConfig): OpenClawConfig {
  return {
    ...config,
    plugins: {
      ...config.plugins,
      allow: ["voice-call"],
      entries: {
        ...config.plugins?.entries,
        "voice-call": { enabled: true, config: { enabled: false } },
      },
    },
  };
}

export async function createVoiceCallAcceptedWorkForTest(config: OpenClawConfig = {}) {
  const service = await createTestRegisteredPluginService({
    pluginId: "voice-call",
    serviceId: "voicecall",
    config: serviceConfig(config),
  });
  onTestFinished(service.close);
  const acceptedCalls = await resolvePluginServiceAcceptedCallWork(
    "voicecall",
    service.context.sessionWork,
  );
  return { ...service, acceptedCalls };
}

/** Keep an actual local invocation alive while an existing state fixture exercises its consumers. */
export async function createVoiceCallLocalAcceptedWorkForTest(
  config: OpenClawConfig,
  state: Pick<OpenClawTestState, "writeConfig">,
) {
  type Service = Awaited<ReturnType<typeof createVoiceCallAcceptedWorkForTest>>;
  const ready = createDeferred<Service>();
  const released = createDeferred<void>();
  const admittedConfig = serviceConfig(config);
  await state.writeConfig(admittedConfig);
  const lifetime = withTestRegisteredPluginServiceInvocation(
    { pluginId: "voice-call", serviceId: "voicecall", config: admittedConfig },
    withVoiceCallCliStateOwner,
    async (service) => {
      const inInvocation = AsyncLocalStorage.snapshot();
      ready.resolve({
        ...service,
        run: (consume) => inInvocation(consume),
        acceptedCalls: await resolvePluginServiceAcceptedCallWork(
          "voicecall",
          service.context.sessionWork,
        ),
      });
      await released.promise;
    },
  );
  void lifetime.catch(ready.reject);
  onTestFinished(async () => {
    released.resolve();
    await lifetime;
  });
  return ready.promise;
}

/** Hold the real standalone invocation through placement, model work, and settlement. */
export async function withVoiceCallLocalAcceptedWorkForTest<T>(
  run: (service: Awaited<ReturnType<typeof createVoiceCallAcceptedWorkForTest>>) => Promise<T>,
): Promise<T> {
  const config = serviceConfig({ agents: { entries: { main: {} } } });
  const state = await createOpenClawTestState({
    label: "voice-local-custody",
    layout: "state-only",
  });
  try {
    await state.writeConfig(config);
    return await withTestRegisteredPluginServiceInvocation(
      { pluginId: "voice-call", serviceId: "voicecall", config },
      withVoiceCallCliStateOwner,
      async (service) =>
        run({
          ...service,
          acceptedCalls: await resolvePluginServiceAcceptedCallWork(
            "voicecall",
            service.context.sessionWork,
          ),
        }),
    );
  } finally {
    await state.cleanup();
  }
}

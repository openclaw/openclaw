import type { OpenClawPluginApi, RepositoryIntegration } from "openclaw/plugin-sdk/plugin-entry";
import { SETUP_PROOF_GITHUB_TOKEN } from "./api.js";

export default {
  id: "setup-proof-repository",
  register(api: OpenClawPluginApi) {
    const preparedCapacity = api.pluginConfig?.preparedCapacity;
    if (preparedCapacity !== "image" && preparedCapacity !== "repository") {
      throw new Error("Setup proof requires an explicit prepared capacity kind");
    }
    const integration: RepositoryIntegration = {
      version: 1,
      preparedCapacity,
      resolveConnectionIdentity(context) {
        context.assertCurrent();
        return undefined;
      },
      async withIdentity(context, run) {
        const assertCurrent = context.assertCurrent;
        assertCurrent();
        if (context.host !== "github.com") {
          throw new Error("Unexpected setup fixture repository host");
        }
        return await run({
          env: context.env,
          assertCurrent,
          readNativeCredential: async () => SETUP_PROOF_GITHUB_TOKEN,
        });
      },
    };
    api.registerRepositoryIntegration(integration);
  },
};

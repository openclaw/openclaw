import type { RuntimeEnv } from "../runtime.js";
import { defaultRuntime } from "../runtime.js";
import { createClackPrompter } from "../wizard/clack-prompter.js";
import { runSetupWizard } from "../wizard/setup.js";
import { runInteractiveOnboarding } from "./onboard-interactive-runner.js";
import type { OnboardOptions } from "./onboard-types.js";
import { requestOnboardingWelcome } from "./onboard-welcome.js";

export async function runInteractiveSetup(
  opts: OnboardOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const prompter = createClackPrompter();
  await runInteractiveOnboarding(
    async () => await runSetupWizard(opts, runtime, prompter, requestOnboardingWelcome),
    runtime,
  );
}

export async function runConversationalOnboarding(
  opts: OnboardOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const { runAskOpenClaw } = await import("./ask-openclaw.js");
  await runAskOpenClaw({ onboarding: "after-setup" }, runtime, opts);
}

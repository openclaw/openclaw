import { createPluginRuntimeStore } from "../api.js";
import type { VisitorInviter } from "./grant-record.js";
import type { VisitorAccessService } from "./visitors.js";

export type VisitorRuntime = {
  service: VisitorAccessService;
  readInviter: () => Promise<VisitorInviter | undefined>;
  readVisitorRole: () => string;
  assertGithubSignIn: () => void;
  readSignInUrl: () => string | undefined;
  errorText: (error: unknown) => string;
};

export const visitorRuntimeStore = createPluginRuntimeStore<VisitorRuntime>({
  key: "plugin-runtime:visitor-access:active",
  errorMessage: "Start the Gateway with visitor-access enabled before managing visitors.",
});

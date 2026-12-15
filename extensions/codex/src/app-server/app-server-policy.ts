import {
  canUseCodexModelBackedApprovalsReviewerForModel,
  type CodexAppServerRuntimeOptions,
} from "./config.js";

export function resolveCodexAppServerForModelProvider(params: {
  appServer: CodexAppServerRuntimeOptions;
  provider?: string;
  model?: string;
  config?: Parameters<typeof canUseCodexModelBackedApprovalsReviewerForModel>[0]["config"];
  env?: NodeJS.ProcessEnv;
  agentDir?: string;
}): CodexAppServerRuntimeOptions {
  return params.appServer.approvalsReviewer === "user" ||
    canUseCodexModelBackedApprovalsReviewerForModel({
      modelProvider: params.provider,
      model: params.model,
      config: params.config,
      env: { ...(params.env ?? process.env), ...params.appServer.start.env },
      agentDir: params.agentDir,
      homeScope: params.appServer.start.homeScope,
      codexArgs: params.appServer.start.args,
    })
    ? params.appServer
    : { ...params.appServer, approvalsReviewer: "user" };
}

import { createPluginAsyncMethodDeprecationWarner } from "./session-transcript-preparation-deprecation.js";

export const warnModelAccountConnectDeprecation = createPluginAsyncMethodDeprecationWarner<
  "listLinks" | "link" | "unlink" | "list" | "select" | "status" | "cancel"
>({
  prefix: "modelAccountConnectService",
  family: "model-account-connect",
});

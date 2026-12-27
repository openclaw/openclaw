import { createSignal } from "solid-js";

type Accounts = typeof import("./chat-model-account-control.ts");
const [accounts, publish] = createSignal<Accounts>();
export { publish as registerChatModelAccounts };
const loadAccounts = () => import("./chat-model-account-control.ts");
export const renderChatModelAccountControl: Accounts["renderChatModelAccountControl"] = (params) =>
  accounts()?.renderChatModelAccountControl(params);
export const prefetchChatModelAccounts: Accounts["prefetchChatModelAccounts"] = (scope) =>
  void Promise.allSettled([loadAccounts().then((api) => api.prefetchChatModelAccounts(scope))]);

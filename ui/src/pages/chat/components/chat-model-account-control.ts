import type {
  ChatAccountSelection,
  UserModelAccount,
  UsersListModelAccountsResult,
} from "../../../../../packages/gateway-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type { ModelAuthStatusResult } from "../../../api/types.ts";
import type { ApplicationContext } from "../../../app/context.ts";
import { t } from "../../../i18n/index.ts";
import { registerModelAccountListEnglish } from "../../../i18n/locales/en-model-account-list.ts";
import { normalizeChatModelProviderId } from "../../../lib/chat/model-ref.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { projectChatFields } from "../chat-field-projection.ts";

registerModelAccountListEnglish();

type AccountInventoryScope = {
  owner: object;
  client: GatewayBrowserClient | null | undefined;
  ownsScope: () => boolean;
};

type AccountInventory = {
  selection?: ChatAccountSelection;
  accounts: UserModelAccount[];
  nextCursor?: string;
  loaded: boolean;
  loading: boolean;
  open: boolean;
  error: string | null;
  isCurrent: () => boolean;
};

const inventories = new WeakMap<object, AccountInventory>();

function accountInventory(scope: AccountInventoryScope, selection?: ChatAccountSelection) {
  let inventory = inventories.get(scope.owner);
  if (
    !inventory?.isCurrent() ||
    (selection && inventory.selection && inventory.selection !== selection)
  ) {
    const next: AccountInventory = projectChatFields<AccountInventory>(
      {
        accounts: [],
        nextCursor: undefined,
        loading: false,
        loaded: false,
        open: false,
        error: null,
        isCurrent: () => inventories.get(scope.owner) === next && scope.ownsScope(),
      },
      ["accounts", "nextCursor", "loaded", "loading", "open", "error"],
    );
    inventories.set(scope.owner, next);
    inventory = next;
  }
  inventory.selection ??= selection;
  return inventory;
}

async function loadAccounts(
  inventory: AccountInventory,
  client: AccountInventoryScope["client"],
  cursor?: string,
) {
  if (!client || !inventory.isCurrent() || inventory.loading) {
    return;
  }
  inventory.loading = true;
  inventory.error = null;
  try {
    const result = await client.request<UsersListModelAccountsResult>(
      "users.listModelAccounts",
      cursor ? { cursor } : {},
    );
    if (inventory.isCurrent()) {
      inventory.accounts = cursor ? [...inventory.accounts, ...result.accounts] : result.accounts;
      inventory.nextCursor = result.nextCursor;
      inventory.loaded = true;
    }
  } catch (error) {
    if (inventory.isCurrent()) {
      inventory.error = formatUiError(error, t("profilePage.modelAccounts.inventoryFailed"));
    }
  } finally {
    if (inventory.isCurrent()) {
      inventory.loading = false;
    }
  }
}

function accountPrefetch(inventory: AccountInventory, client: AccountInventoryScope["client"]) {
  const canPrefetch = () => client && !inventory.loaded && !inventory.loading && !inventory.error;
  return canPrefetch()
    ? () => {
        if (canPrefetch()) {
          void loadAccounts(inventory, client);
        }
      }
    : undefined;
}

export function prefetchChatModelAccounts(scope: AccountInventoryScope) {
  if (scope.client && scope.ownsScope()) {
    accountPrefetch(accountInventory(scope), scope.client)?.();
  }
}

export type ChatModelAccountSection = NonNullable<ReturnType<typeof renderChatModelAccountControl>>;

export function renderChatModelAccountControl(
  params: AccountInventoryScope & {
    modelAuthStatusResult?: ModelAuthStatusResult | null;
    selection: ChatAccountSelection | null | undefined;
    model: string;
    disabled: boolean;
    ownsSelection?: () => boolean;
    onSelect: (account: UserModelAccount) => Promise<boolean>;
    onAutomatic?: () => void;
    navigate?: ApplicationContext["navigate"];
  },
) {
  const { selection, client } = params;
  if (!selection) {
    return undefined;
  }
  const currentInventory = accountInventory(params, selection);
  const provider = params.model.includes("/")
    ? normalizeChatModelProviderId(params.model.slice(0, params.model.indexOf("/")))
    : "";
  const selectAccount = (value: string, event: MouseEvent) => {
    event.stopPropagation();
    if (!currentInventory.isCurrent() || params.ownsSelection?.() === false || params.disabled) {
      return;
    }
    if (value === "manage") {
      params.navigate?.("profile", { hash: "#settings-profile-model-accounts" });
    } else if (value === "automatic") {
      params.onAutomatic?.();
    } else if (value === "retry") {
      event.preventDefault();
      void loadAccounts(currentInventory, client, currentInventory.nextCursor);
    } else {
      const account = currentInventory.accounts.find(
        (candidate) =>
          `account:${candidate.authProfileId}` === value && candidate.provider === provider,
      );
      if (account) {
        void params.onSelect(account);
      }
    }
  };
  const toggleAccounts = () => {
    currentInventory.open = !currentInventory.open;
    if (currentInventory.open) {
      accountPrefetch(currentInventory, client)?.();
    }
  };
  const read = () => {
    const open = currentInventory.open;
    const error = currentInventory.error;
    const loading = currentInventory.loading
      ? currentInventory.loaded
        ? "more"
        : "initial"
      : null;
    const cursor = currentInventory.nextCursor;
    return {
      provider,
      modelAuthStatusResult: params.modelAuthStatusResult,
      accounts: currentInventory.accounts,
      allowAutomatic: Boolean(params.onAutomatic),
      allowManage: Boolean(params.navigate),
      disabled: params.disabled,
      open,
      error,
      loading,
      onToggle: toggleAccounts,
      onSelect: selectAccount,
      onNextPage:
        open && cursor && !loading && !error && !params.disabled
          ? () => {
              if (
                currentInventory.open &&
                currentInventory.nextCursor === cursor &&
                !currentInventory.error &&
                params.ownsSelection?.() !== false
              ) {
                void loadAccounts(currentInventory, client, cursor);
              }
            }
          : undefined,
    };
  };
  return {
    selection,
    prefetch: params.disabled ? undefined : accountPrefetch(currentInventory, client),
    onClose: () => {
      currentInventory.open = false;
    },
    read,
  };
}

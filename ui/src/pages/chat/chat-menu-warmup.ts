import { SidebarMenuRenderer } from "../../components/sidebar-menus.tsx";
import { menuNavigation } from "../../components/solid/menu-machine.ts";
import { ChatComposerContextPanel } from "./components/chat-composer-context.tsx";
import { ComposerPlusMenuContent } from "./components/chat-composer-plus-menu.tsx";
import { ChatEffortPickerPanel } from "./components/chat-effort-picker.tsx";
import { HeaderSessionMenuContent } from "./components/chat-header-session-menu.tsx";
import { ChatModelPickerPanel } from "./components/chat-model-picker.tsx";

export async function warmChatMenus(openClawId: boolean) {
  await Promise.allSettled([
    HeaderSessionMenuContent.preload(),
    SidebarMenuRenderer.preload().then(({ OpenClawIdIdentityMenu }) =>
      openClawId ? OpenClawIdIdentityMenu.preload() : undefined,
    ),
    ChatModelPickerPanel.preload(),
    ChatEffortPickerPanel.preload(),
    ChatComposerContextPanel.preload(),
    ComposerPlusMenuContent.preload().then(({ ChatComposerCapabilityInitializer }) =>
      ChatComposerCapabilityInitializer.preload(),
    ),
    menuNavigation.preload(),
  ]);
}

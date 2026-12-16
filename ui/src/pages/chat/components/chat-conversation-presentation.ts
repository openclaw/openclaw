import { createContext, type Accessor } from "solid-js";

export const ChatConversationMobile = createContext<Accessor<boolean>>(() => false);

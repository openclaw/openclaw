import "../../styles/chat/composer-context-strip.css";
import "../../styles/chat/composer-progress.css";
import "../../styles/chat/composer-queue.css";
import "../../styles/chat/composer-status.css";
import { sessionRenderOwnerKey } from "./route-view.tsx";

export const renderOwnerKey = sessionRenderOwnerKey;
export const retainOnNavigate = true;
export { ChatRouteView as renderSolid } from "./route-view.tsx";

import "../../styles/chat/composer-context-strip.css";
import "../../styles/chat/composer-status.css";
import { sessionRenderOwnerKey } from "./route-view.tsx";

performance.mark("chat-boot:route-eval");

// These decorate progress and queued items; they are not needed for input.
void Promise.all([
  import("../../styles/chat/composer-progress.css").then(() => {
    performance.mark("chat-boot:progress-css-ready");
  }),
  import("../../styles/chat/composer-queue.css").then(() => {
    performance.mark("chat-boot:queue-css-ready");
  }),
]).catch(() => {
  // Style delivery must not prevent the route from rendering.
});

// ChatPage's bounded inner cache owns per-session teardown. Routes share the
// outer owner while their data and URL keep changing.
export const renderOwnerKey = sessionRenderOwnerKey;
export const retainOnNavigate = true;
export { ChatRouteView as renderSolid } from "./route-view.tsx";

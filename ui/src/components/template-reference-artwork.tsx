import { createMemo, createSignal, onSettled } from "solid-js";
import { projectGateway } from "../lib/reactive/application.ts";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { defineSolidBridge } from "../lib/solid-bridge.ts";
import { TemplateArtwork } from "../pages/agents-home/template-artwork.tsx";
import { readTemplateReferenceEntry } from "../pages/agents-home/templates-catalog-client.ts";
import { observeChatAttachmentViewport } from "../pages/chat/components/chat-attachment-viewport.ts";

defineSolidBridge<{ packageName: string }>(
  "openclaw-template-artwork",
  (props, host) => {
    const app = useOptionalApplication();
    const gateway = app && projectGateway(app.gateway);
    const hello = createMemo(() => {
      const snapshot = gateway?.read().snapshot;
      return snapshot?.phase === "connected" ? snapshot.hello : null;
    });
    const [nearby, setNearby] = createSignal(false);
    onSettled(() => observeChatAttachmentViewport(host, () => setNearby(true)));
    const entry = createMemo(
      () =>
        nearby() && hello() && app
          ? readTemplateReferenceEntry(app.gateway.snapshot, props.packageName).catch(() => null)
          : null,
      { loadingValue: null },
    );
    return <TemplateArtwork src={entry()?.iconUrl} packageName={props.packageName} />;
  },
  { properties: { packageName: { default: "", attribute: "data-template-package" } } },
);

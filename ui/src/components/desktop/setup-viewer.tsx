import { createSignal, onSettled, Show } from "solid-js";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { desktopCanvas, DesktopClient, type DesktopConnectionHandle } from "./desktop-client.ts";
import { SetupViewerChannel } from "./setup-viewer-channel.ts";

export function PrivateSetupViewer(props: { sessionId: string }) {
  const app = useOptionalApplication();
  const [phase, setPhase] = createSignal<"opening" | "ready" | "closed">("opening");
  let surface!: HTMLDivElement;
  onSettled(() => {
    const client = app?.gateway.snapshot.client;
    if (!client?.connected) {
      setPhase("closed");
      return undefined;
    }
    const { sessionId } = props;
    let retired = false;
    let desktop: DesktopConnectionHandle | undefined;
    const isCurrent = () => !retired && app?.gateway.snapshot.client === client;
    void new DesktopClient()
      .connect({
        target: surface,
        createChannel: () => new SetupViewerChannel(client, sessionId),
        isCurrent,
        viewOnly: false,
        onConnect: () => {
          if (!isCurrent()) {
            return;
          }
          const canvas = desktopCanvas(surface);
          if (canvas) {
            canvas.tabIndex = 0;
            canvas.setAttribute("aria-label", t("modelSetup.wizard.privateViewer"));
          }
          setPhase("ready");
        },
        onDisconnect: () => !retired && setPhase("closed"),
      })
      .then((handle) => {
        if (isCurrent()) {
          desktop = handle;
        } else {
          handle.disconnect();
        }
      })
      .catch(() => !retired && setPhase("closed"));
    return () => {
      retired = true;
      desktop?.disconnect();
    };
  });
  return (
    <div
      class="wizard-step__private-viewer"
      style={{
        position: "relative",
        "aspect-ratio": "16 / 10",
        "max-height": "55dvh",
        overflow: "hidden",
        border: "1px solid var(--border)",
        "border-radius": "var(--radius-md)",
        background: "var(--bg)",
      }}
    >
      <div
        style={{ position: "absolute", inset: "0" }}
        ref={(element) => {
          surface = element;
        }}
      />
      <Show when={phase() !== "ready"}>
        <div
          class="muted"
          style={{
            position: "absolute",
            inset: "0",
            display: "grid",
            "place-items": "center",
            padding: "var(--space-3)",
            "text-align": "center",
          }}
          role="status"
          aria-live="polite"
        >
          {t(
            phase() === "opening"
              ? "modelSetup.wizard.privateViewerOpening"
              : "modelSetup.wizard.privateViewerClosed",
          )}
        </div>
      </Show>
    </div>
  );
}

import type { CreateGhosttyTerminalOptions } from "@openclaw/libterminal/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../i18n/index.ts";
import { registerTerminalEnglish } from "../../i18n/locales/en-terminal.ts";
import { showToast } from "../../lib/toast.ts";
import { observeTerminalFonts } from "./terminal-fonts.ts";

registerTerminalEnglish();

function isEventListener(value: unknown): value is EventListener {
  return typeof value === "function";
}

export async function createIsolatedGhosttyTerminal(
  options: CreateGhosttyTerminalOptions,
  shouldFocusOnOpen?: () => boolean,
) {
  const [{ createGhosttyTerminal, loadGhosttyRuntime }, ghosttyModule] = await Promise.all([
    import("@openclaw/libterminal/browser"),
    import("ghostty-web"),
  ]);
  const runtime = await loadGhosttyRuntime({ module: ghosttyModule });
  if (shouldFocusOnOpen) {
    let focusOnOpen: (() => boolean) | undefined = shouldFocusOnOpen;
    const Terminal = runtime.Terminal;
    runtime.Terminal = class extends Terminal {
      private opening = false;

      override open(parent: HTMLElement) {
        this.opening = true;
        try {
          super.open(parent);
        } finally {
          this.opening = false;
          focusOnOpen = undefined;
        }
      }

      override focus() {
        if (!this.opening || focusOnOpen?.() !== false) {
          super.focus();
        }
      }
    };
  }
  let disposed = false;
  const controller = await createGhosttyTerminal({
    ...options,
    runtime,
    autoFit: false,
    terminalOptions: {
      ...options.terminalOptions,
      onCopy: () => {
        if (disposed || options.signal?.aborted || !options.parent.checkVisibility()) {
          return;
        }
        showToast({
          severity: "success",
          message: t("terminal.copiedToClipboard"),
          anchor: options.parent,
          durationMs: 2_000,
        });
      },
    },
  });
  const dispose = controller.dispose.bind(controller);
  const terminal = controller.terminal;
  const measurement = new runtime.FitAddon();
  measurement.activate(terminal);
  let observer: ResizeObserver | undefined;
  terminal.attachCustomKeyEventHandler((event) => event.defaultPrevented);
  const mouseUpCandidate = asOptionalRecord(terminal)?.handleMouseUp;
  let handleMouseUp = isEventListener(mouseUpCandidate) ? mouseUpCandidate : undefined;
  let stopObservingFonts: (() => void) | undefined;
  controller.fit = () => {
    if (disposed) {
      return;
    }
    const size = measurement.proposeDimensions();
    if (size && (size.cols !== terminal.cols || size.rows !== terminal.rows)) {
      controller.resize({ columns: size.cols, rows: size.rows });
    }
  };
  controller.dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    observer?.disconnect();
    stopObservingFonts?.();
    measurement.dispose();
    if (handleMouseUp) {
      document.removeEventListener("mouseup", handleMouseUp);
      handleMouseUp = undefined;
    }
    dispose();
  };
  if (options.signal?.aborted) {
    controller.dispose();
  } else if (options.autoFit !== false) {
    observer = new ResizeObserver(() => controller.fit());
    observer.observe(options.parent);
    if (!options.size) {
      controller.fit();
    }
  }
  if (!disposed) {
    stopObservingFonts = observeTerminalFonts(
      controller,
      options.autoFit !== false && !options.size,
    );
  }
  return controller;
}

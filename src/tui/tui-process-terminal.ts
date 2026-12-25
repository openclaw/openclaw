import { AsyncLocalStorage } from "node:async_hooks";
import { ProcessTerminal } from "@earendil-works/pi-tui";

export class TuiProcessTerminal extends ProcessTerminal {
  override start(onInput: (data: string) => void, onResize: () => void): void {
    super.start(AsyncLocalStorage.bind(onInput), AsyncLocalStorage.bind(onResize));
  }
}

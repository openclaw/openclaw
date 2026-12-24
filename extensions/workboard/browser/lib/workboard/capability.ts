import { setWorkboardCards } from "./card-state.ts";
import {
  getWorkboardRuntime,
  getWorkboardState,
  notifyWorkboard,
  resetWorkboardConnectionState,
  stopWorkboardLiveRefresh,
  subscribeWorkboard,
} from "./runtime.ts";
import type { WorkboardUiState } from "./types.ts";

export type WorkboardCapability = {
  readonly state: WorkboardUiState;
  readonly boardsReady: boolean;
  notify: (deletedBoardId?: string) => void;
  setBoardsReady: (ready: boolean) => void;
  clearCatalog: () => void;
  subscribe: (listener: (deletedBoardId?: string) => void) => () => void;
  dispose: () => void;
};

export function createWorkboardCapability(): WorkboardCapability {
  let disposed = false;
  let boardsReady = false;
  const capability: WorkboardCapability = {
    get state() {
      return getWorkboardState(capability);
    },
    get boardsReady() {
      return boardsReady;
    },
    notify(deletedBoardId) {
      if (disposed) {
        return;
      }
      notifyWorkboard(capability, deletedBoardId);
    },
    setBoardsReady(ready) {
      boardsReady = ready;
    },
    clearCatalog() {
      const hadRows = capability.state.boards.length > 0 || capability.state.cards.length > 0;
      const wasReady = boardsReady;
      boardsReady = false;
      capability.state.boards = [];
      setWorkboardCards(capability.state, []);
      capability.state.loaded = false;
      capability.state.loadAttempted = false;
      if (hadRows || wasReady) {
        capability.notify();
      }
    },
    subscribe(listener) {
      return subscribeWorkboard(capability, listener);
    },
    dispose() {
      disposed = true;
      stopWorkboardLiveRefresh(capability);
      resetWorkboardConnectionState(capability);
      getWorkboardRuntime(capability).listeners?.clear();
    },
  };
  return capability;
}

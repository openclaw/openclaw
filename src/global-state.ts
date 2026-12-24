import { loggingState } from "./logging/state.js";

let globalVerbose = false;
let globalYes = false;

export function setVerbose(v: boolean) {
  globalVerbose = v;
  loggingState.cachedConsoleSettings = null;
}

export function isVerbose() {
  return globalVerbose;
}

export function setYes(v: boolean) {
  globalYes = v;
}

export function isYes() {
  return globalYes;
}

import type { SessionRunStatus } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { ThemeArtwork, ThemeCritterId } from "../../../packages/gateway-protocol/src/theme.ts";
import { fnv1aUtf16 } from "../../../src/shared/fnv1a.js";
import { isSessionRunStateActive } from "../lib/session-run-state.ts";
import type { LOBSTER_PALETTE_WEIGHTS } from "./lobster-pet-palettes.ts";

export type LobsterPetMode = "idle" | "busy" | "offline";

export type LobsterRunOutcome = "ok" | "error" | "aborted";

export type LobsterComposerElements = {
  root: HTMLElement;
  composer: HTMLElement;
  editor: HTMLTextAreaElement;
  footer: HTMLElement;
  controls: readonly HTMLElement[];
  obstacles: readonly HTMLElement[];
};

export type LobsterPetProps = {
  composerElements: (() => LobsterComposerElements | null) | undefined;
  seed: number;
  mode: LobsterPetMode;
  visitsEnabled: boolean;
  residentEnabled: boolean;
  critters: readonly string[] | undefined;
  critterArtwork: ThemeArtwork["critters"];
  floorEnabled: boolean;
  runOutcome: LobsterRunOutcome;
  soundsEnabled: boolean;
  gatewayVersion: string | null;
  onVisitsDisabled: () => void;
};

export type LobsterPetPersonalityId = "sleepy" | "zoomy" | "friendly" | "showoff";

export type LobsterPetPaletteId = (typeof LOBSTER_PALETTE_WEIGHTS)[number][0]["id"];

export type LobsterPasserKind =
  | "stranger"
  | "crab"
  | "snail"
  | "duck"
  | "jellyfish"
  | ThemeCritterId
  | (string & {});

export type LobsterPetEntrance = "walk" | "balloon" | "bubble";

export type LobsterPetPalette = {
  id: LobsterPetPaletteId;
  shell: string;
  claw: string;
};

export type LobsterPetAccessory =
  | "none"
  | "crown"
  | "sprout"
  | "patch"
  | "santa"
  | "pumpkin"
  | "party"
  | "barnacle"
  | "monocle";

export type LobsterPetAntennae = "perky" | "droopy";

export type LobsterPetClawSize = "dainty" | "regular" | "mighty";

export type LobsterPetLook = {
  palette: LobsterPetPalette;
  scale: number;
  accessory: LobsterPetAccessory;
  antennae: LobsterPetAntennae;
  spotPct: number;
  facing: 1 | -1;
  personality: LobsterPetPersonalityId;
  blinkDelayS: number;
  clawSize: LobsterPetClawSize;
  tailFan: boolean;
  shiny: boolean;
  crusherSide: "left" | "right" | null;
  freckles: boolean;
  glint: string | null;
  chimeraParts: {
    body: string;
    clawLeft: string;
    clawRight: string;
    antennae: string;
  } | null;
};

const LOAD_SALT = Math.trunc(Math.random() * 0xffffffff);

export function lobsterPetSeed(sessionKey: string): number {
  return (fnv1aUtf16(sessionKey) ^ LOAD_SALT) >>> 0;
}

export function resolveLobsterRunOutcome(
  sessions:
    | ReadonlyArray<{
        status?: SessionRunStatus;
        endedAt?: number | null;
        lastActivityAt?: number | null;
        updatedAt?: number | null;
      }>
    | null
    | undefined,
): LobsterRunOutcome {
  let latest: { at: number; outcome: LobsterRunOutcome } | null = null;
  for (const row of sessions ?? []) {
    if (!row.status || row.status === "running") {
      continue;
    }
    const at = row.endedAt ?? row.lastActivityAt ?? row.updatedAt ?? 0;
    if (!latest || at > latest.at) {
      const outcome: LobsterRunOutcome =
        row.status === "failed" || row.status === "timeout"
          ? "error"
          : row.status === "killed"
            ? "aborted"
            : "ok";
      latest = { at, outcome };
    }
  }
  return latest?.outcome ?? "ok";
}

export function resolveLobsterPetMode(
  connected: boolean,
  sessions: ReadonlyArray<{ hasActiveRun?: boolean; status?: SessionRunStatus }> | null | undefined,
): LobsterPetMode {
  if (!connected) {
    return "offline";
  }
  return sessions?.some(isSessionRunStateActive) ? "busy" : "idle";
}

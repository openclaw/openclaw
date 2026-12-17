import type { Browser, Disposable, Frame, Page } from "playwright-core";
import { pageTargetId } from "./pw-session-page-target.js";

type AudioWindow = Window & {
  __openclawTabMuted?: (muted: boolean) => void;
  __openclawTabPlaying?: (playing: boolean) => Promise<void>;
};

function installTabAudio(initiallyMuted: boolean): void {
  let muted = initiallyMuted;
  const scope: AudioWindow = window;
  if (scope["__openclawTabMuted"]) {
    scope["__openclawTabMuted"](muted);
    return;
  }
  const media = new Set<HTMLMediaElement>();
  const silenced = new WeakSet<HTMLMediaElement>();
  const prototype = HTMLMediaElement.prototype;
  const mutedProperty = Object.getOwnPropertyDescriptor(prototype, "muted")!;
  Object.defineProperty(prototype, "muted", {
    set(this: HTMLMediaElement, value: boolean) {
      silenced.delete(this);
      if (muted && !value && media.has(this)) {
        silenced.add(this);
        return;
      }
      mutedProperty.set!.call(this, value);
    },
  });
  const outputs = new Map<AudioContext, { gain: GainNode; meter: AnalyserNode }>();
  let samples: Uint8Array<ArrayBuffer> | undefined;
  let sampleTimer: number | undefined;
  let playing: boolean | undefined;
  const update = () => {
    let active = false;
    for (const element of media) {
      const stopped = element.paused || element.ended;
      if (muted && !stopped && !element.muted) {
        silenced.add(element);
        mutedProperty.set!.call(element, true);
      } else if ((!muted || stopped) && silenced.delete(element)) {
        mutedProperty.set!.call(element, false);
      }
      if (stopped) {
        media.delete(element);
      } else if (!element.muted && element.volume > 0) {
        active = true;
      }
    }
    window.clearTimeout(sampleTimer);
    sampleTimer = undefined;
    if (!muted && !active) {
      for (const [context, { meter }] of outputs) {
        if (context.state !== "running") {
          continue;
        }
        sampleTimer ??= window.setTimeout(update, 250);
        samples ??= new Uint8Array(meter.fftSize);
        meter.getByteTimeDomainData(samples);
        active = samples.some((value) => value !== 128);
        if (active) {
          break;
        }
      }
    }
    if (active !== playing) {
      playing = active;
      void scope["__openclawTabPlaying"]?.(active).catch(() => {});
    }
  };
  update();
  const observe = (element: HTMLMediaElement) => {
    media.add(element);
    element.addEventListener("volumechange", update);
    element.addEventListener("pause", update);
    element.addEventListener("ended", update);
    update();
  };
  const onPlay = (event: Event) => {
    if (event.target instanceof HTMLMediaElement) {
      observe(event.target);
    }
  };
  document.addEventListener("play", onPlay, true);
  const play: HTMLMediaElement["play"] = Reflect.get(prototype, "play");
  prototype.play = function () {
    const result = play.call(this);
    observe(this);
    return result;
  };
  const autoplayProperty = Object.getOwnPropertyDescriptor(prototype, "autoplay")!;
  Object.defineProperty(prototype, "autoplay", {
    set(this: HTMLMediaElement, value: boolean) {
      if (value) {
        this.addEventListener("play", onPlay);
      }
      autoplayProperty.set!.call(this, value);
    },
  });
  const connect: AudioNode["connect"] = Reflect.get(AudioNode.prototype, "connect");
  const disconnect: AudioNode["disconnect"] = Reflect.get(AudioNode.prototype, "disconnect");
  Object.assign(AudioNode.prototype, {
    connect(this: AudioNode, ...args: [AudioNode | AudioParam, number?, number?]) {
      const context = this.context;
      if (!(context instanceof AudioContext) || args[0] !== context.destination) {
        return Reflect.apply(connect, this, args);
      }
      let output = outputs.get(context);
      if (!output) {
        const gain = context.createGain();
        const meter = context.createAnalyser();
        meter.fftSize = 16384;
        gain.gain.value = muted ? 0 : 1;
        Reflect.apply(connect, gain, [context.destination]);
        Reflect.apply(connect, gain, [meter]);
        output = { gain, meter };
        outputs.set(context, output);
        context.addEventListener("statechange", () => {
          if (context.state === "closed") {
            outputs.delete(context);
          }
          update();
        });
        update();
      }
      Reflect.apply(connect, this, [output.gain, ...args.slice(1)]);
      return context.destination;
    },
    disconnect(this: AudioNode, ...args: [(AudioNode | AudioParam | number)?, number?, number?]) {
      const context = this.context;
      if (context instanceof AudioContext && args[0] === context.destination) {
        args[0] = outputs.get(context)?.gain ?? context.destination;
      }
      return Reflect.apply(disconnect, this, args);
    },
  });
  scope["__openclawTabMuted"] = (value) => {
    playing = undefined;
    muted = value;
    for (const { gain } of outputs.values()) {
      gain.gain.value = muted ? 0 : 1;
    }
    update();
  };
}

type Target = { cdpUrl: string; targetId: string };
type TabAudio = {
  target: Target;
  muted: boolean;
  playing: Set<Frame>;
  script?: Disposable;
};
const audioByTarget = new Map<string, TabAudio>();
const keyFor = (target: Target) => JSON.stringify([target.cdpUrl, target.targetId]);
const listeners = new Set<(target: Target) => void>();

export function watchTabAudio(listener: (target: Target) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function tabAudio(target: Target) {
  const state = audioByTarget.get(keyFor(target));
  return state ? { muted: state.muted, audible: state.playing.size > 0 } : undefined;
}

export function detachTabAudio(cdpUrl: string, reason: "reconnect" | "stop") {
  for (const [key, state] of audioByTarget) {
    if (state.target.cdpUrl !== cdpUrl) {
      continue;
    }
    if (reason === "stop") {
      audioByTarget.delete(key);
    } else {
      state.script = undefined;
      state.playing.clear();
    }
  }
}

export async function restoreTabAudio(browser: Browser, cdpUrl: string) {
  const pending = new Map<string, TabAudio>();
  for (const state of audioByTarget.values()) {
    if (!state.script && state.target.cdpUrl === cdpUrl) {
      pending.set(state.target.targetId, state);
    }
  }
  if (!pending.size) {
    return;
  }
  const pages = browser.contexts().flatMap((context) => context.pages());
  await Promise.all(
    pages.map(async (page) => {
      const id = await pageTargetId(page).catch(() => null);
      if (!id) {
        return;
      }
      const state = pending.get(id);
      if (state) {
        pending.delete(id);
        await prepareTabAudio(page, state.target, state.muted);
      }
    }),
  );
  for (const { target } of pending.values()) {
    audioByTarget.delete(keyFor(target));
  }
}

export async function prepareTabAudio(page: Page, target: Target, muted: boolean) {
  const key = keyFor(target);
  const playing = new Set<Frame>();
  const change = (frame: Frame, active: boolean) => {
    const previous = playing.size > 0;
    if (active) {
      playing.add(frame);
    } else {
      playing.delete(frame);
    }
    if (previous !== Boolean(playing.size)) {
      listeners.forEach((notify) => notify(target));
    }
  };
  await page.exposeBinding("__openclawTabPlaying", ({ frame }, active: unknown) =>
    change(frame, active === true),
  );
  const script = await page.addInitScript(installTabAudio, muted);
  await Promise.all(page.frames().map((frame) => frame.evaluate(installTabAudio, muted)));
  const state: TabAudio = { target, muted, playing, script };
  audioByTarget.set(key, state);
  page.once("close", () => {
    if (state.script && audioByTarget.get(key) === state) {
      audioByTarget.delete(key);
    }
  });
  page.on("framedetached", (frame) => change(frame, false));
}

export async function setTabMuted(page: Page, target: Target, muted: boolean) {
  const state = audioByTarget.get(keyFor(target));
  if (!state?.script) {
    return undefined;
  }
  if (state.muted === muted) {
    return tabAudio(target);
  }
  const apply = (value: boolean) =>
    Promise.allSettled(
      page.frames().map(async (frame) => {
        try {
          await frame.evaluate((next) => {
            const scope: AudioWindow = window;
            const applyMute = scope["__openclawTabMuted"];
            if (!applyMute) {
              throw new Error("Tab audio unavailable");
            }
            applyMute(next);
          }, value);
        } catch (error) {
          if (!frame.isDetached()) {
            throw error;
          }
        }
      }),
    );
  const script = await page.addInitScript(installTabAudio, muted);
  try {
    const failed = (await apply(muted)).find((result) => result.status === "rejected");
    if (failed) {
      throw failed.reason;
    }
    await state.script.dispose();
  } catch (error) {
    await script.dispose();
    await apply(state.muted);
    throw error;
  }
  state.script = script;
  state.muted = muted;
  listeners.forEach((notify) => notify(target));
  return tabAudio(target);
}

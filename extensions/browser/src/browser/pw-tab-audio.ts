import type { Disposable, Frame, Page } from "playwright-core";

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
  let playing: boolean | undefined;
  const update = () => {
    let active = false;
    for (const element of media) {
      const stopped = element.paused || element.ended;
      if (muted && !stopped && !element.muted) {
        silenced.add(element);
        element.muted = true;
      } else if ((!muted || stopped) && silenced.delete(element)) {
        element.muted = false;
      }
      if (stopped) {
        media.delete(element);
      } else if (!element.muted && element.volume > 0) {
        active = true;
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
  document.addEventListener(
    "play",
    (event) => {
      if (event.target instanceof HTMLMediaElement) {
        observe(event.target);
      }
    },
    true,
  );
  const play: HTMLMediaElement["play"] = Reflect.get(HTMLMediaElement.prototype, "play");
  HTMLMediaElement.prototype.play = function () {
    const result = play.call(this);
    observe(this);
    return result;
  };
  const outputs = new Map<AudioContext, GainNode>();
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
        output = context.createGain();
        output.gain.value = muted ? 0 : 1;
        Reflect.apply(connect, output, [context.destination]);
        outputs.set(context, output);
        context.addEventListener("statechange", () => {
          if (context.state === "closed") {
            outputs.delete(context);
          }
        });
      }
      Reflect.apply(connect, this, [output, ...args.slice(1)]);
      return context.destination;
    },
    disconnect(this: AudioNode, ...args: [(AudioNode | AudioParam | number)?, number?, number?]) {
      const context = this.context;
      if (context instanceof AudioContext && args[0] === context.destination) {
        args[0] = outputs.get(context) ?? context.destination;
      }
      return Reflect.apply(disconnect, this, args);
    },
  });
  scope["__openclawTabMuted"] = (value) => {
    muted = value;
    for (const output of outputs.values()) {
      output.gain.value = muted ? 0 : 1;
    }
    update();
  };
}

type Target = { cdpUrl: string; targetId: string };
type TabAudio = {
  muted: boolean;
  playing: Set<Frame>;
  script: Disposable;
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
  await page.evaluate(installTabAudio, muted);
  audioByTarget.set(key, { muted, playing, script });
  page.once("close", () => audioByTarget.delete(key));
  page.on("framedetached", (frame) => change(frame, false));
}

export async function setTabMuted(page: Page, target: Target, muted: boolean) {
  const state = audioByTarget.get(keyFor(target));
  if (!state || state.muted === muted) {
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

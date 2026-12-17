import type { Disposable, Frame, Page } from "playwright-core";

type AudioWindow = Window & {
  __openclawTabMuted?: (muted: boolean) => Promise<void>;
  __openclawTabPlaying?: (playing: boolean) => Promise<void>;
};

async function installTabAudio(initiallyMuted: boolean): Promise<void> {
  let muted = initiallyMuted;
  const scope: AudioWindow = window;
  if (scope["__openclawTabMuted"]) {
    await scope["__openclawTabMuted"](muted);
    return;
  }
  const media = new Set<HTMLMediaElement>();
  const silenced = new WeakSet<HTMLMediaElement>();
  const contexts = new Set<AudioContext>();
  let playing: boolean | undefined;
  const update = () => {
    let active = !muted && Array.from(contexts).some((context) => context.state === "running");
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
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const result = play.call(this);
    observe(this);
    return result;
  };
  type OutputContext = AudioContext & {
    sinkId?: string | { type: "none" };
    setSinkId?: (id: string | { type: "none" }) => Promise<void>;
  };
  const outputs = new WeakMap<AudioContext, string>();
  const route = async (context: OutputContext) => {
    if (!context.setSinkId) {
      return;
    }

    if (muted && typeof context.sinkId === "string") {
      outputs.set(context, context.sinkId);
      await context.setSinkId({ type: "none" });
    } else if (!muted && outputs.has(context)) {
      await context.setSinkId(outputs.get(context)!);
      outputs.delete(context);
    }
  };
  if (globalThis.AudioContext && "setSinkId" in AudioContext.prototype) {
    globalThis.AudioContext = new Proxy(AudioContext, {
      construct(target, args, receiver) {
        const context: AudioContext = Reflect.construct(target, args, receiver);
        contexts.add(context);
        void route(context).catch(() => {});
        context.addEventListener("statechange", () => {
          if (context.state === "closed") {
            contexts.delete(context);
          }
          update();
        });
        update();
        return context;
      },
    });
  }
  scope["__openclawTabMuted"] = async (value) => {
    muted = value;
    update();
    await Promise.all(Array.from(contexts, route));
  };
  for (const element of document.querySelectorAll("audio, video")) {
    if (element instanceof HTMLMediaElement && !element.paused) {
      observe(element);
    }
  }
}

type Target = { cdpUrl: string; targetId: string };
type TabAudio = {
  muted: boolean;
  playing: Set<Frame>;
  listeners: Set<() => void>;
  script?: Disposable;
};
const audioByTarget = new Map<string, TabAudio>();
const keyFor = (target: Target) => JSON.stringify([target.cdpUrl, target.targetId]);

export function tabAudio(target: Target) {
  const state = audioByTarget.get(keyFor(target));
  return state ? { muted: state.muted, audible: state.playing.size > 0 } : undefined;
}

export async function prepareTabAudio(page: Page, target: Target, muted?: boolean) {
  const key = keyFor(target);
  let state = audioByTarget.get(key);
  if (!state) {
    const playing = new Set<Frame>();
    const listeners = new Set<() => void>();
    const change = (frame: Frame, active: boolean) => {
      const previous = playing.size > 0;
      if (active) {
        playing.add(frame);
      } else {
        playing.delete(frame);
      }
      if (previous !== Boolean(playing.size)) {
        listeners.forEach((notify) => notify());
      }
    };
    await page.exposeBinding("__openclawTabPlaying", ({ frame }, active: unknown) =>
      change(frame, active === true),
    );
    state = { muted: false, playing, listeners };
    audioByTarget.set(key, state);
    page.once("close", () => audioByTarget.delete(key));
    page.on("framedetached", (frame) => change(frame, false));
  }
  if (!state.script || (muted !== undefined && muted !== state.muted)) {
    const next = muted ?? state.muted;
    const script = await page.addInitScript(installTabAudio, next);
    await state.script?.dispose();
    state.script = script;
    await Promise.all(
      page.frames().map(async (frame) => {
        try {
          await frame.evaluate(installTabAudio, next);
        } catch (error) {
          if (!frame.isDetached()) {
            throw error;
          }
        }
      }),
    );
    state.muted = next;
    state.listeners.forEach((notify) => notify());
  }
  return state.listeners;
}

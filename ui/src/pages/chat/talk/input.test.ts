// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { formatUiError } from "../../../lib/format-error.ts";
import {
  discoverRealtimeTalkCameras,
  discoverRealtimeTalkInputs,
  observeRealtimeTalkDevices,
  openRealtimeTalkCamera,
  RealtimeTalkInputOwner,
} from "./input.ts";

function mediaDevice(kind: MediaDeviceKind, deviceId: string, label: string): MediaDeviceInfo {
  return { kind, deviceId, label, groupId: "", toJSON: () => ({}) } as MediaDeviceInfo;
}

function legacyWebKitOverconstrainedError(): Error & { constraint: string } {
  return Object.assign(new Error("Invalid constraint"), {
    name: "OverconstrainedError",
    constraint: "",
  });
}

function stubMediaDevices(devices: Partial<MediaDevices>) {
  vi.stubGlobal("navigator", { mediaDevices: devices });
}

function pendingMedia() {
  const media = createDeferred<MediaStream>();
  const getUserMedia = vi.fn(() => media.promise);
  stubMediaDevices({ getUserMedia });
  return { ...media, getUserMedia };
}

function microphoneFixture() {
  const track = Object.assign(new EventTarget(), { stop: vi.fn() });
  const addEventListener = vi.spyOn(track, "addEventListener");
  return {
    track,
    addEventListener,
    stream: { getTracks: () => [track] } as unknown as MediaStream,
  };
}

function microphoneEndedListener(
  addEventListener: ReturnType<typeof microphoneFixture>["addEventListener"],
): EventListener {
  const listener = addEventListener.mock.calls.at(-1)?.[1];
  if (typeof listener !== "function") {
    throw new Error("expected microphone ended listener");
  }
  return listener;
}

const ownedInputs = new Set<RealtimeTalkInputOwner>();

function createMicrophoneInput(
  onEnded: (detail: string) => void = () => undefined,
  onConnecting?: (detail?: string) => void,
) {
  const input = new RealtimeTalkInputOwner(onEnded, onConnecting);
  ownedInputs.add(input);
  return input;
}

function openMicrophone(inputDeviceId: string | undefined) {
  return createMicrophoneInput().open(inputDeviceId);
}

afterEach(() => {
  ownedInputs.forEach((input) => input.stop());
  ownedInputs.clear();
  vi.unstubAllGlobals();
});

describe("realtime Talk microphone lifetime", () => {
  it.each(["requesting", "acquired"])(
    "releases ownership if the %s status callback throws",
    async (phase) => {
      const { track, stream } = microphoneFixture();
      const getUserMedia = vi.fn(async () => stream);
      vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
      const input = createMicrophoneInput(undefined, (detail) => {
        if ((phase === "requesting") === Boolean(detail)) {
          throw new Error("status consumer failed");
        }
      });
      await expect(input.open(undefined)).rejects.toThrow("status consumer failed");
      expect(input.stream).toBeNull();
      expect(getUserMedia).toHaveBeenCalledTimes(phase === "requesting" ? 0 : 1);
      expect(track.stop).toHaveBeenCalledTimes(phase === "requesting" ? 0 : 1);
    },
  );

  it("releases input before a throwing microphone-loss callback", async () => {
    const { track, addEventListener, stream } = microphoneFixture();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => stream) } });
    const onEnded = vi.fn(() => {
      expect(input.stream).toBeNull();
      expect(track.stop).toHaveBeenCalledOnce();
      throw new Error("consumer failed");
    });
    const input = createMicrophoneInput(onEnded);
    await input.open(undefined);
    const ended = microphoneEndedListener(addEventListener);

    expect(() => ended(new Event("ended"))).toThrow("consumer failed");
    expect(() => ended(new Event("ended"))).not.toThrow();
    input.stop();
    expect(onEnded).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    track.dispatchEvent(new Event("ended"));
    expect(onEnded).toHaveBeenCalledOnce();
  });

  it("keeps a replacement input alive when a retired track reports ended", async () => {
    const previous = microphoneFixture();
    const replacement = microphoneFixture();
    const otherConsumer = vi.fn();
    previous.track.addEventListener("ended", otherConsumer);
    stubMediaDevices({
      getUserMedia: vi
        .fn()
        .mockResolvedValueOnce(previous.stream)
        .mockResolvedValueOnce(replacement.stream),
    });
    const onEnded = vi.fn();
    const input = createMicrophoneInput(onEnded);
    await input.open(undefined);
    const ended = microphoneEndedListener(previous.addEventListener);
    await input.open("replacement");

    ended(new Event("ended"));
    previous.track.dispatchEvent(new Event("ended"));
    expect(otherConsumer).toHaveBeenCalledOnce();
    expect(input.stream).toBe(replacement.stream);
    expect(previous.track.stop).toHaveBeenCalledOnce();
    expect(replacement.track.stop).not.toHaveBeenCalled();
    input.stop();
    expect(replacement.track.stop).toHaveBeenCalledOnce();
    expect(onEnded).not.toHaveBeenCalled();
  });

  it("cancels permission acquisition without retaining late microphone access", async () => {
    const { track, addEventListener, stream } = microphoneFixture();
    const media = pendingMedia();
    const onEnded = vi.fn();
    const onConnecting = vi.fn();
    const input = createMicrophoneInput(onEnded, onConnecting);
    const opening = input.open(undefined);
    expect(onConnecting).toHaveBeenCalledWith(expect.stringContaining("Waiting for microphone"));
    onConnecting.mockClear();
    input.stop();
    await expect(opening).rejects.toMatchObject({ name: "AbortError" });

    media.resolve(stream);
    await vi.waitFor(() => expect(track.stop).toHaveBeenCalledOnce());
    expect(input.stream).toBeNull();
    expect(addEventListener).not.toHaveBeenCalled();
    expect(onEnded).not.toHaveBeenCalled();
    expect(onConnecting).not.toHaveBeenCalled();
  });
});

describe("realtime Talk microphone inputs", () => {
  it("lists unique audio inputs without probing during passive refresh", async () => {
    const getUserMedia = vi.fn();
    stubMediaDevices({
      enumerateDevices: vi.fn(async () => [
        mediaDevice("videoinput", "camera", "Camera"),
        mediaDevice("audioinput", "default", "Default - Built-in Microphone"),
        mediaDevice("audioinput", "built-in", "Built-in Microphone"),
        mediaDevice("audioinput", "usb", ""),
        mediaDevice("audioinput", "usb", "Duplicate"),
      ]),
      getUserMedia,
    });

    await expect(discoverRealtimeTalkInputs(() => false)).resolves.toEqual({
      devices: [
        { deviceId: "built-in", label: "Built-in Microphone" },
        { deviceId: "usb", label: "Microphone 2" },
      ],
      permissionRequired: true,
      issue: null,
    });
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("probes once for permission, stops every track, and re-enumerates hidden inputs", async () => {
    const stopFirst = vi.fn();
    const stopSecond = vi.fn();
    const enumerateDevices = vi
      .fn()
      .mockResolvedValueOnce([mediaDevice("audioinput", "", "")])
      .mockResolvedValueOnce([
        mediaDevice("audioinput", "built-in", "Built-in Microphone"),
        mediaDevice("audioinput", "loopback", "Loopback Audio"),
      ]);
    const getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: stopFirst }, { stop: stopSecond }],
    }));
    vi.stubGlobal("navigator", { mediaDevices: { enumerateDevices, getUserMedia } });

    await expect(discoverRealtimeTalkInputs(() => true)).resolves.toEqual({
      devices: [
        { deviceId: "built-in", label: "Built-in Microphone" },
        { deviceId: "loopback", label: "Loopback Audio" },
      ],
      permissionRequired: false,
      issue: null,
    });
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(stopFirst).toHaveBeenCalledOnce();
    expect(stopSecond).toHaveBeenCalledOnce();
    expect(enumerateDevices).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["NotAllowedError", "permission-blocked"],
    ["UnknownError", "failed"],
    ["constructor", "failed"],
    ["toString", "failed"],
  ])("reports microphone error %s as %s", async (errorName, expectedIssue) => {
    vi.stubGlobal("navigator", {
      mediaDevices: {
        enumerateDevices: vi.fn(async () => [mediaDevice("audioinput", "", "")]),
        getUserMedia: vi.fn(async () => {
          throw new DOMException("media request failed", errorName);
        }),
      },
    });

    const result = await discoverRealtimeTalkInputs(() => true);

    expect(result.devices).toEqual([]);
    expect(result.permissionRequired).toBe(true);
    expect(result.issue).toBe(expectedIssue);
  });

  it("separates an empty machine from a blocked browser", async () => {
    vi.stubGlobal("navigator", {
      mediaDevices: {
        enumerateDevices: vi.fn(async () => []),
        getUserMedia: vi.fn(async () => {
          throw new DOMException("none", "NotFoundError");
        }),
      },
    });

    await expect(discoverRealtimeTalkInputs(() => true)).resolves.toEqual({
      devices: [],
      permissionRequired: true,
      issue: "none-found",
    });
  });

  it("subscribes to devicechange and releases the listener on unsubscribe", () => {
    const mediaDevices = new EventTarget();
    let changes = 0;
    vi.stubGlobal("navigator", { mediaDevices });

    const unsubscribe = observeRealtimeTalkDevices(() => (changes += 1));
    mediaDevices.dispatchEvent(new Event("devicechange"));
    unsubscribe();
    mediaDevices.dispatchEvent(new Event("devicechange"));

    expect(changes).toBe(1);
  });

  it("reports an unsupported enumeration instead of a generic access failure", async () => {
    vi.stubGlobal("isSecureContext", true);
    stubMediaDevices({});

    await expect(discoverRealtimeTalkInputs(() => true)).resolves.toEqual({
      devices: [],
      permissionRequired: false,
      issue: "list-unsupported",
    });
  });

  it("names HTTPS or localhost when an insecure page hides the microphone", async () => {
    vi.stubGlobal("isSecureContext", false);
    vi.stubGlobal("navigator", {});
    const message =
      "Microphone access needs HTTPS or localhost. Open this dashboard over HTTPS, or at localhost on the computer running OpenClaw.";

    await expect(discoverRealtimeTalkInputs(() => true)).resolves.toMatchObject({
      issue: "insecure-context",
    });
    await expect(openMicrophone(undefined)).rejects.toThrow(message);
  });

  it.each([
    [
      "NotAllowedError",
      "Microphone access is blocked. If this site is blocked in your browser settings, allow microphone access and try again.",
    ],
    [
      "NotReadableError",
      "This browser can’t use the microphone right now. If another app is using it, close that app and try again.",
    ],
    ["InvalidStateError", "The browser couldn’t use the microphone from this page. Try again."],
  ])("reports microphone %s without assuming its cause", async (name, message) => {
    const cause = new DOMException("Synthetic microphone request failure", name);
    const getUserMedia = vi.fn().mockRejectedValue(cause);
    stubMediaDevices({ getUserMedia });

    const error: unknown = await openMicrophone(undefined).catch((reason: unknown) => reason);
    expect(error).toHaveProperty("cause", cause);
    expect(formatUiError(error)).toBe(message);
  });

  it("rejects a legacy WebKit overconstraint without opening a different microphone", async () => {
    const fallback = microphoneFixture();
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("Invalid constraint"), {
          name: "OverconstrainedError",
          constraint: "",
        }),
      )
      .mockResolvedValueOnce(fallback.stream);
    stubMediaDevices({ getUserMedia });
    vi.stubGlobal("location", { host: "localhost", pathname: "/", protocol: "http:" });

    await expect(openMicrophone("selected-mic")).rejects.toThrow(
      "The selected microphone is unavailable",
    );
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(getUserMedia).toHaveBeenNthCalledWith(1, {
      audio: {
        autoGainControl: true,
        echoCancellation: true,
        noiseSuppression: true,
        deviceId: { exact: "selected-mic" },
      },
    });
    expect(fallback.track.stop).not.toHaveBeenCalled();
  });

  it("does not fall back when a standard overconstraint reports a missing microphone", async () => {
    const getUserMedia = vi
      .fn()
      .mockRejectedValue(new DOMException("missing", "OverconstrainedError"));
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });

    await expect(openMicrophone("missing-mic")).rejects.toThrow(
      "The selected microphone is unavailable",
    );
    expect(getUserMedia).toHaveBeenCalledOnce();
  });

  it("enables voice processing with exact device selection", async () => {
    const stream = { getTracks: () => [] } as unknown as MediaStream;
    const getUserMedia = vi.fn(async () => stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });

    await expect(openMicrophone(" usb-mic ")).resolves.toBe(stream);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        autoGainControl: true,
        echoCancellation: true,
        noiseSuppression: true,
        deviceId: { exact: "usb-mic" },
      },
    });
  });

  it("does not request camera media after cancellation", async () => {
    const getUserMedia = vi.fn();
    stubMediaDevices({ getUserMedia });
    const controller = new AbortController();
    controller.abort();

    await expect(
      openRealtimeTalkCamera(undefined, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("releases media when cancellation follows browser permission resolution", async () => {
    const { track, stream } = microphoneFixture();
    const media = pendingMedia();
    const input = createMicrophoneInput();
    const opening = input.open(undefined);

    media.resolve(stream);
    input.stop();

    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("keeps cancellation precedence over a late media rejection", async () => {
    const media = pendingMedia();
    const controller = new AbortController();
    const reason = new DOMException("cancelled", "AbortError");
    const opening = openRealtimeTalkCamera(undefined, { signal: controller.signal });

    controller.abort(reason);
    media.reject(new DOMException("denied", "NotAllowedError"));

    await expect(opening).rejects.toBe(reason);
  });

  it("reports camera permission denial with actionable guidance", async () => {
    const cause = new DOMException("denied", "NotAllowedError");
    const getUserMedia = vi.fn().mockRejectedValue(cause);
    stubMediaDevices({ getUserMedia });

    const opening = openRealtimeTalkCamera(undefined);
    await expect(opening).rejects.toThrow("Camera access is blocked");
    const error: unknown = await opening.catch((reason: unknown) => reason);
    expect(error).toHaveProperty("cause", cause);
    expect(formatUiError(error)).toBe(
      "Camera access is blocked. Allow camera access in browser site settings.",
    );
  });

  it.each([
    [
      "NotReadableError",
      "This browser can’t use the camera right now. If another app is using it, close that app and try again.",
    ],
    ["InvalidStateError", "The browser couldn’t use the camera from this page. Try again."],
  ])("reports a camera %s without assuming its cause", async (name, message) => {
    const cause = new DOMException("Synthetic browser camera failure", name);
    const getUserMedia = vi.fn().mockRejectedValue(cause);
    stubMediaDevices({ getUserMedia });

    const error: unknown = await openRealtimeTalkCamera(undefined).catch(
      (reason: unknown) => reason,
    );
    expect(error).toHaveProperty("cause", cause);
    expect(formatUiError(error)).toBe(message);
    expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({ video: true });
  });

  it("reports a missing camera", async () => {
    const getUserMedia = vi.fn().mockRejectedValue(new DOMException("missing", "NotFoundError"));
    stubMediaDevices({ getUserMedia });

    await expect(openRealtimeTalkCamera(undefined)).rejects.toThrow("No camera was found");
  });

  it("releases camera media when acquisition is cancelled", async () => {
    const { track, stream } = microphoneFixture();
    const pending = pendingMedia();
    const controller = new AbortController();

    const opening = openRealtimeTalkCamera(undefined, { signal: controller.signal });
    await vi.waitFor(() => expect(pending.getUserMedia).toHaveBeenCalledOnce());
    controller.abort();

    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    pending.resolve(stream);
    await vi.waitFor(() => expect(track.stop).toHaveBeenCalledOnce());
  });
});

describe("realtime Talk camera inputs", () => {
  it("probes video permission and re-enumerates hidden cameras", async () => {
    const {
      track: { stop },
      stream,
    } = microphoneFixture();
    const enumerateDevices = vi
      .fn()
      .mockResolvedValueOnce([mediaDevice("videoinput", "", "")])
      .mockResolvedValueOnce([mediaDevice("videoinput", "camera", "Desk Camera")]);
    const getUserMedia = vi.fn(async () => stream);
    stubMediaDevices({ enumerateDevices, getUserMedia });

    await expect(discoverRealtimeTalkCameras(() => true)).resolves.toEqual({
      devices: [{ deviceId: "camera", label: "Desk Camera" }],
      permissionRequired: false,
      issue: null,
    });
    expect(getUserMedia).toHaveBeenCalledWith({ video: true });
    expect(stop).toHaveBeenCalledOnce();
    expect(enumerateDevices).toHaveBeenCalledTimes(2);
  });

  it("uses an exact selected-camera constraint", async () => {
    const camera = { getTracks: () => [] } as unknown as MediaStream;
    const getUserMedia = vi.fn(async () => camera);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });

    await expect(openRealtimeTalkCamera(" back-camera ")).resolves.toBe(camera);
    expect(getUserMedia).toHaveBeenCalledWith({
      video: { deviceId: { exact: "back-camera" } },
    });
  });

  it("does not silently fall back when the selected camera is unavailable", async () => {
    const getUserMedia = vi.fn(async () => {
      throw legacyWebKitOverconstrainedError();
    });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });

    await expect(openRealtimeTalkCamera("missing-camera")).rejects.toThrow(
      "The selected camera is unavailable",
    );
  });
});

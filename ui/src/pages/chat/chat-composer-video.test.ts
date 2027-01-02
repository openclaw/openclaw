/* @vitest-environment jsdom */
import { createComponent } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { Icon } from "../../components/solid/icon.tsx";
import { t } from "../../i18n/index.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import {
  findComposerButton as button,
  renderComposerFixture as renderComposer,
  resetComposerFixture,
  renderComposerInto,
} from "./chat-composer.test-support.ts";

const shapes = (root: ParentNode) =>
  Array.from(root.querySelector("svg")?.children ?? [], (shape) => shape.outerHTML);
const previewClass = "agent-chat__video-preview-mirrored";
const switchLabel = () => t("chat.composer.switchCamera");
function talk(overrides: Parameters<typeof renderComposer>[0]) {
  return renderComposer({
    onToggleRealtimeTalk: vi.fn(),
    onToggleRealtimeCamera: vi.fn(),
    realtimeTalkActive: true,
    realtimeTalkStatus: "listening",
    realtimeTalkVideoCapable: true,
    ...overrides,
  });
}
function cameraStream(facingMode: string): MediaStream {
  return {
    getVideoTracks: () => [{ getSettings: () => ({ facingMode }) } as MediaStreamTrack],
  } as unknown as MediaStream;
}
afterEach(() => resetComposerFixture());

it("enables the camera only for a healthy video-capable talk session", () => {
  const onToggleRealtimeCamera = vi.fn();
  const { container, props } = talk({ onToggleRealtimeCamera });
  button(container, t("chat.composer.turnCameraOn")).click();
  expect(onToggleRealtimeCamera).toHaveBeenCalledOnce();
  expect(container.querySelector('[aria-label="Start video talk"]')).toBeNull();
  props.realtimeTalkVideoStream = {} as MediaStream;
  renderComposerInto(container, props);
  expect(button(container, t("chat.composer.turnCameraOff")).getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(shapes(button(container, t("chat.composer.turnCameraOff")))).toEqual(
    shapes(mountSolid(() => createComponent(Icon, { name: "cameraOff" })).container),
  );
  const failed = talk({ onToggleRealtimeCamera, realtimeTalkStatus: "error" });
  expect(button(failed.container, t("chat.composer.turnCameraOn")).disabled).toBe(true);
});

it("labels the microphone button by its mute state", () => {
  const onToggleRealtimeMicrophone = vi.fn();
  const { container, props } = talk({ onToggleRealtimeMicrophone });
  const mute = button(container, t("chat.composer.muteMicrophone"));
  expect(mute.getAttribute("aria-pressed")).toBe("false");
  mute.click();
  expect(onToggleRealtimeMicrophone).toHaveBeenCalledOnce();
  props.realtimeTalkMicrophoneMuted = true;
  renderComposerInto(container, props);
  const unmute = button(container, t("chat.composer.unmuteMicrophone"));
  expect(unmute.getAttribute("aria-pressed")).toBe("true");
  const connecting = talk({ onToggleRealtimeMicrophone, realtimeTalkStatus: "connecting" });
  expect(button(connecting.container, t("chat.composer.muteMicrophone")).disabled).toBe(true);
});

it.each([
  ["listening", null],
  ["thinking", null],
  ["thinking", "Generating response"],
] as const)("announces the mute apart from the %s status with detail %s", (status, detail) => {
  const { container, props } = talk({
    onToggleRealtimeMicrophone: vi.fn(),
    realtimeTalkStatus: status,
    realtimeTalkDetail: detail,
  });
  const region = (name: string) =>
    container.querySelector(`[role="status"][aria-live="polite"].agent-chat__${name}-status`);
  const microphone = region("microphone");
  const progress =
    detail ?? t(status === "thinking" ? "chat.voice.asking" : "chat.voice.listening");
  expect(microphone?.textContent).toBe("");
  expect(region("voice")?.textContent).toBe(progress);
  props.realtimeTalkMicrophoneMuted = true;
  renderComposerInto(container, props);
  expect(region("microphone")).toBe(microphone);
  expect(microphone?.textContent).toBe(t("chat.voice.microphoneMuted"));
  expect(region("voice")?.textContent).toBe(status === "listening" ? "" : progress);
  props.realtimeTalkMicrophoneMuted = false;
  renderComposerInto(container, props);
  expect(microphone?.textContent).toBe("");
  expect(region("voice")?.textContent).toBe(progress);
});

it("switches multiple cameras and mirrors a user-facing preview", () => {
  const onSwitchRealtimeCamera = vi.fn();
  const stream = cameraStream("user");
  const front = { deviceId: "front", label: "Front Camera" };
  const { container, props } = renderComposer({
    realtimeTalkVideoStream: stream,
    onSwitchRealtimeCamera,
    realtimeTalkCameraDevices: [front, { deviceId: "back", label: "Back Camera" }],
  });
  const switchButton = button(container, switchLabel());
  switchButton.click();
  expect(onSwitchRealtimeCamera).toHaveBeenCalledOnce();
  const replacementSwitch = vi.fn();
  props.onSwitchRealtimeCamera = replacementSwitch;
  renderComposerInto(container, props);
  expect(button(container, switchLabel())).toBe(switchButton);
  switchButton.click();
  expect(replacementSwitch).toHaveBeenCalledOnce();
  expect(onSwitchRealtimeCamera).toHaveBeenCalledOnce();
  expect(container.querySelector("video")?.classList).toContain(previewClass);
  const single = renderComposer({ ...props, realtimeTalkCameraDevices: [front] });
  expect(single.container.querySelector(`button[aria-label="${switchLabel()}"]`)).toBeNull();
});

it("does not mirror an environment-facing preview", () => {
  const { container } = renderComposer({ realtimeTalkVideoStream: cameraStream("environment") });
  expect(container.querySelector("video")?.classList).not.toContain(previewClass);
});

it("reattaches only a changed camera stream, not on unrelated rerenders", () => {
  const stream = { getVideoTracks: () => [] } as unknown as MediaStream;
  const replacement = { getVideoTracks: () => [] } as unknown as MediaStream;
  const { container, props } = renderComposer({
    realtimeTalkStatus: "listening",
    realtimeTalkVideoStream: stream,
  });
  const preview = container.querySelector<HTMLVideoElement>("video")!;
  expect(preview.getAttribute("aria-label")).toBe(t("chat.composer.cameraPreview"));
  let attachedStream = preview.srcObject;
  const setSrcObject = vi.fn((next: HTMLVideoElement["srcObject"]) => {
    attachedStream = next;
  });
  Object.defineProperty(preview, "srcObject", {
    configurable: true,
    get: () => attachedStream,
    set: setSrcObject,
  });
  props.realtimeTalkStatus = "thinking";
  renderComposerInto(container, props);
  expect(container.querySelector("video")).toBe(preview);
  expect(setSrcObject).not.toHaveBeenCalled();
  props.realtimeTalkVideoStream = replacement;
  renderComposerInto(container, props);
  expect(setSrcObject).toHaveBeenCalledExactlyOnceWith(replacement);
});

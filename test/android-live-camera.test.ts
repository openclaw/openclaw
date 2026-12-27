import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "vitest";

const source = readFileSync(
  new URL("../apps/android/app/src/main/assets/live-camera/session.js", import.meta.url),
  "utf8",
);

type Track = { stopped: boolean; stop(): void };
type CameraConstraints = { facingMode: { exact?: string; ideal?: string } };
type Camera = {
  setAudio(
    muted: boolean,
    playbackEnabled: boolean,
    labels?: string[],
    iceTimeoutMs?: number,
  ): void;
  answer(sdp: string): Promise<void>;
  share(): Promise<void>;
  switchCamera(): Promise<void>;
  stopCamera(): Promise<void>;
  stop(): void;
  mediaStats(): Promise<{
    connected: boolean;
    camera: boolean;
    bytesSent: number;
    framesEncoded: number;
    framesSent: number;
    videoCodec: string;
  }>;
};
async function openMedia(
  direction = "sendonly",
  {
    rejectSwitch = false,
    initialFacing,
    pendingIce,
  }: {
    rejectSwitch?: boolean;
    initialFacing?: string;
    pendingIce?: { timeoutMs: number; setTimeout: (expire: () => void, delayMs: number) => void };
  } = {},
  initialAudio: {
    muted: boolean;
    playbackEnabled: boolean;
    labels?: string[];
    devices?: string[];
    rejectPreferred?: boolean;
  } = { muted: false, playbackEnabled: true },
) {
  const cameraConstraints: CameraConstraints[] = [];
  const messages: { type: string; camera?: boolean }[] = [];
  const tracks: Track[] = [];
  const sentTracks: (Track | null)[] = [];
  const preview = {
    style: { transform: "" },
    srcObject: null,
    hidden: true,
    playCount: 0,
    async play() {
      this.playCount += 1;
    },
  };
  const requestedInputs: (string | undefined)[] = [];
  const sentInputs: string[] = [];
  type AudioTrack = Track & { id: string; enabled: boolean; onended?: () => Promise<void> };
  const microphone: AudioTrack = {
    id: "default",
    stopped: false,
    stop() {
      this.stopped = true;
    },
    enabled: true,
  };
  const inputs: AudioTrack[] = [];
  let offered!: () => void;
  let failed!: (error: Error) => void;
  const offer = new Promise<void>((resolve, reject) => {
    offered = resolve;
    failed = reject;
  });
  const peers: Peer[] = [];
  const attachedMicrophones: boolean[] = [];
  const attachedPlayback: boolean[] = [];
  const players: Audio[] = [];
  class Audio {
    constructor() {
      players.push(this);
    }
    muted = false;
    set srcObject(stream: unknown) {
      if (stream) {
        attachedPlayback.push(!this.muted);
      }
    }
  }
  class Peer extends EventTarget {
    ontrack?: (event: { track: Track }) => void;
    iceGatheringState = pendingIce ? "gathering" : "complete";
    connectionState = "connected";
    video!: { currentDirection: string | null };
    constructor() {
      super();
      peers.push(this);
    }
    addTrack(track: typeof microphone) {
      attachedMicrophones.push(track.enabled);
      sentInputs.push(track.id);
      return {
        async replaceTrack(next: AudioTrack) {
          sentInputs.push(next.id);
          attachedMicrophones.push(next.enabled);
        },
      };
    }
    addTransceiver() {
      const video = {
        currentDirection: null,
        sender: {
          replaceTrack: async (track: Track | null) => {
            sentTracks.push(track);
          },
        },
        setCodecPreferences() {
          throw new Error("Sender-only codecs are not valid receive codec preferences");
        },
      };
      this.video = video;
      return video;
    }
    async createOffer() {
      return { type: "offer", sdp: "m=video H264" };
    }
    async setLocalDescription(value: { sdp: string }) {
      this.localDescription = value;
    }
    localDescription?: { sdp: string };
    async setRemoteDescription() {
      this.video.currentDirection = direction;
      this.ontrack?.({ track: microphone });
    }
    async getStats() {
      return new Map([
        [
          "video",
          {
            type: "outbound-rtp",
            kind: "video",
            bytesSent: 1200,
            framesEncoded: 4,
            framesSent: 4,
            codecId: "video-codec",
          },
        ],
        ["video-codec", { type: "codec", mimeType: "video/H264" }],
        ["audio", { type: "outbound-rtp", kind: "audio", bytesSent: 9999 }],
      ]);
    }
    close() {
      this.connectionState = "closed";
    }
  }
  const window: { OpenClawCamera?: Camera; addEventListener(): void } = { addEventListener() {} };
  runInNewContext(source, {
    window,
    setTimeout: pendingIce?.setTimeout,
    document: { getElementById: () => preview, addEventListener() {} },
    Audio,
    MediaStream: class {
      constructor(readonly streamTracks: Track[]) {}
    },
    RTCPeerConnection: Peer,
    RTCRtpSender: { getCapabilities: () => ({ codecs: [{ mimeType: "video/H264" }] }) },
    navigator: {
      mediaDevices: {
        async enumerateDevices() {
          return (initialAudio.devices ?? []).map((label, i) => ({
            label,
            kind: "audioinput",
            deviceId: "web-" + i,
          }));
        },
        async getUserMedia(constraints: {
          audio?: { deviceId?: { exact: string } };
          video: CameraConstraints;
        }) {
          if (constraints.audio) {
            const id = constraints.audio.deviceId?.exact;
            requestedInputs.push(id);
            if (id && initialAudio.rejectPreferred) {
              throw new Error("Route rejected");
            }
            const input = inputs.length
              ? { ...microphone, id: id ?? "default", stopped: false }
              : microphone;
            inputs.push(input);
            return { getTracks: () => [input], getAudioTracks: () => [input] };
          }
          cameraConstraints.push(constraints.video);
          if (rejectSwitch && constraints.video.facingMode.exact) {
            throw new Error("Requested camera is unavailable");
          }
          const track = {
            getSettings: () => ({
              facingMode:
                constraints.video.facingMode.exact ??
                initialFacing ??
                constraints.video.facingMode.ideal,
            }),
            stopped: false,
            stop() {
              this.stopped = true;
            },
            addEventListener() {},
          };
          tracks.push(track);
          return { getVideoTracks: () => [track], getTracks: () => [track] };
        },
      },
    },
    OpenClawLiveCamera: {
      postMessage(message: string) {
        const event = JSON.parse(message);
        messages.push(event);
        if (event.type === "offer") {
          offered();
        }
        if (event.type === "start-error") {
          failed(new Error("Native media startup failed"));
        }
      },
    },
  });
  assert.ok(window.OpenClawCamera);
  assert.equal(messages[0]?.type, "ready");
  window.OpenClawCamera.setAudio(
    initialAudio.muted,
    initialAudio.playbackEnabled,
    initialAudio.labels,
    pendingIce?.timeoutMs ?? 15_000,
  );
  await offer;
  return {
    camera: window.OpenClawCamera,
    requestedInputs,
    sentInputs,
    inputs,
    attachedMicrophones,
    attachedPlayback,
    audio: players[0]!,
    peers,
    messages,
    peer: peers[0]!,
    tracks,
    sentTracks,
    microphone,
    preview,
    cameraConstraints,
  };
}

test("unfinished ICE gathering expires at the deadline supplied by Android", async () => {
  for (const timeoutMs of [125, 45_000]) {
    const delays: number[] = [];
    await assert.rejects(
      openMedia("sendonly", {
        pendingIce: {
          timeoutMs,
          setTimeout(expire, delayMs) {
            delays.push(delayMs);
            queueMicrotask(expire);
          },
        },
      }),
      /Native media startup failed/,
    );
    assert.deepEqual(delays, [timeoutMs]);
  }
});

test("rejected video answer stops capture and reports a visible video error", async () => {
  const media = await openMedia("inactive");
  await media.camera.answer("answer-with-video-rejected");
  assert.equal(media.peer.connectionState, "closed");
  assert.equal(media.microphone.stopped, true);
  assert.equal(
    media.messages.some((message) => message.type === "video-error"),
    true,
  );
  await media.camera.share();
  assert.equal(media.tracks.length, 0);
});

test("camera starts only on request and detaches without ending voice", async () => {
  const media = await openMedia();
  assert.equal(media.tracks.length, 0);
  await media.camera.answer("accepted-answer");
  await media.camera.share();
  assert.equal(media.tracks.length, 1);
  assert.equal(media.preview.srcObject !== null, true);
  assert.equal(media.sentTracks.at(-1), media.tracks[0]);
  assert.equal(media.preview.hidden, false);
  assert.equal(media.preview.playCount, 1);
  await media.camera.switchCamera();
  assert.equal(media.tracks[0]!.stopped, true);
  assert.equal(media.sentTracks.at(-1), media.tracks[1]);
  assert.equal(media.preview.playCount, 2);
  await media.camera.stopCamera();
  assert.equal(media.tracks[1]!.stopped, true);
  assert.equal(media.preview.srcObject, null);
  assert.equal(media.preview.hidden, true);
  assert.equal(media.sentTracks.at(-1), null);
  assert.equal(media.microphone.stopped, false);
  assert.equal(media.peer.connectionState, "connected");
  assert.equal(
    media.messages.some((message) => message.type === "state" && message.camera === false),
    true,
  );
  media.camera.stop();
  assert.equal(media.microphone.stopped, true);
});

test("media diagnostics report video counters without including audio or content", async () => {
  const media = await openMedia();
  await media.camera.answer("accepted-answer");
  const stats = await media.camera.mediaStats();
  assert.equal(stats.connected, true);
  assert.equal(stats.camera, false);
  assert.equal(stats.bytesSent, 1200);
  assert.equal(stats.framesSent, 4);
  assert.equal(stats.framesEncoded, 4);
  assert.equal(stats.videoCodec, "video/H264");
  media.camera.stop();
});

test("switch requires the other camera and uses actual facing for the preview", async () => {
  const media = await openMedia("sendonly", { rejectSwitch: true, initialFacing: "user" });
  await media.camera.answer("accepted-answer");
  await media.camera.share();
  assert.equal(media.preview.style.transform, "scaleX(-1)");
  await media.camera.switchCamera();
  assert.equal(media.cameraConstraints.at(-1)!.facingMode.exact, "environment");
  assert.equal(media.tracks[0]!.stopped, true);
  assert.equal(media.preview.srcObject, null);
  assert.equal(media.preview.hidden, true);
  assert.equal(media.microphone.stopped, false);
  assert.equal(media.peer.connectionState, "connected");
  assert.equal(
    media.messages.some((message) => message.type === "camera-error"),
    true,
  );
  media.camera.stop();
});

test("retained microphone mute applies before sending, independently of playback", async () => {
  const media = await openMedia("sendonly", {}, { muted: true, playbackEnabled: true });
  await media.camera.answer("accepted-answer");
  assert.deepEqual(media.attachedMicrophones, [false]);
  assert.deepEqual(media.attachedPlayback, [true]);
  media.camera.setAudio(false, false);
  assert.equal(media.microphone.enabled, true);
  assert.equal(media.audio.muted, true);
  assert.equal(media.peers.length, 1);
  media.camera.stop();
});

test("saved speaker mute applies before incoming audio attaches", async () => {
  const media = await openMedia("sendonly", {}, { muted: false, playbackEnabled: false });
  await media.camera.answer("accepted-answer");
  assert.deepEqual(media.attachedPlayback, [false]);
  assert.deepEqual(media.attachedMicrophones, [true]);
  media.camera.setAudio(true, true);
  assert.equal(media.microphone.enabled, false);
  assert.equal(media.audio.muted, false);
  media.camera.stop();
});

test("WebRTC attaches only the selected input and retains mute when it disconnects", async () => {
  const media = await openMedia(
    "sendonly",
    {},
    {
      muted: true,
      playbackEnabled: true,
      labels: ["Desk mic", "USB audio"],
      devices: ["USB audio", "Desk mic"],
    },
  );
  assert.deepEqual(media.sentInputs, ["web-1"]);
  assert.equal(media.inputs[0]?.stopped, true);
  await media.inputs[1]?.onended?.();
  assert.deepEqual(media.sentInputs, ["web-1", "default"]);
  media.camera.setAudio(false, true);
  await media.inputs[2]?.onended?.();
  assert.deepEqual(media.sentInputs, ["web-1", "default", "default"]);
  assert.deepEqual(media.attachedMicrophones, [false, false, true]);
  media.camera.stop();
});

test("WebRTC keeps automatic input when the device is missing, ambiguous or rejected", async () => {
  for (const devices of [[], ["USB audio", "USB audio"], ["USB audio"]]) {
    const media = await openMedia(
      "sendonly",
      {},
      {
        muted: false,
        playbackEnabled: true,
        labels: ["USB audio"],
        devices,
        rejectPreferred: true,
      },
    );
    assert.deepEqual(media.sentInputs, ["default"]);
    assert.deepEqual(
      media.requestedInputs,
      devices.length === 1 ? [undefined, "web-0", undefined] : [undefined],
    );
    media.camera.stop();
  }
});

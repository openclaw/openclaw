import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../app/src/main/assets/live-camera/session.js", import.meta.url), "utf8");

async function openMedia(direction = "sendonly", { rejectSwitch = false, initialFacing } = {}) {
  const cameraConstraints = [];
  const messages = [];
  const tracks = [];
  const sentTracks = [];
  const preview = { style: {}, srcObject: null, hidden: true, playCount: 0, async play() { this.playCount += 1; } };
  const microphone = { stopped: false, stop() { this.stopped = true; }, enabled: true };
  let offered;
  let failed;
  const offer = new Promise((resolve, reject) => { offered = resolve; failed = reject; });
  let peer;
  class Peer {
    constructor() {
      peer = this;
      this.iceGatheringState = "complete";
      this.connectionState = "connected";
    }
    addTrack() {}
    addTransceiver() {
      this.video = {
        currentDirection: null,
        sender: { replaceTrack: async (track) => { sentTracks.push(track); } },
        setCodecPreferences() { throw new Error("Sender-only codecs are not valid receive codec preferences"); },
      };
      return this.video;
    }
    async createOffer() { return { type: "offer", sdp: "m=video H264" }; }
    async setLocalDescription(value) { this.localDescription = value; }
    async setRemoteDescription() { this.video.currentDirection = direction; }
    async getStats() {
      return new Map([
        ["video", { type: "outbound-rtp", kind: "video", bytesSent: 1200, framesEncoded: 4, framesSent: 4, codecId: "video-codec" }],
        ["video-codec", { type: "codec", mimeType: "video/H264" }],
        ["audio", { type: "outbound-rtp", kind: "audio", bytesSent: 9999 }],
      ]);
    }
    close() { this.connectionState = "closed"; }
  }
  const window = { addEventListener() {} };
  runInNewContext(source, {
    window,
    document: { getElementById: () => preview, addEventListener() {} },
    Audio: class {},
    MediaStream: class {},
    RTCPeerConnection: Peer,
    RTCRtpSender: { getCapabilities: () => ({ codecs: [{ mimeType: "video/H264" }] }) },
    navigator: {
      mediaDevices: {
        async getUserMedia(constraints) {
          if (constraints.audio) return { getTracks: () => [microphone], getAudioTracks: () => [microphone] };
          cameraConstraints.push(constraints.video);
          if (rejectSwitch && constraints.video.facingMode.exact) throw new Error("Requested camera is unavailable");
          const track = { getSettings: () => ({ facingMode: constraints.video.facingMode.exact ?? initialFacing ?? constraints.video.facingMode.ideal }), stopped: false, stop() { this.stopped = true; }, addEventListener() {} };
          tracks.push(track);
          return { getVideoTracks: () => [track], getTracks: () => [track] };
        },
      },
    },
    OpenClawLiveCamera: {
      postMessage(message) {
        const event = JSON.parse(message);
        messages.push(event);
        if (event.type === "offer") offered();
        if (event.type === "start-error") failed(new Error("Native media startup failed"));
      },
    },
  });
  await offer;
  return { camera: window.OpenClawCamera, messages, peer, tracks, sentTracks, microphone, preview, cameraConstraints };
}

test("rejected video answer stops capture and reports a visible video error", async () => {
  const media = await openMedia("inactive");
  await media.camera.answer("answer-with-video-rejected");
  assert.equal(media.peer.connectionState, "closed");
  assert.equal(media.microphone.stopped, true);
  assert.equal(media.messages.some((message) => message.type === "video-error"), true);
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
  assert.equal(media.tracks[0].stopped, true);
  assert.equal(media.sentTracks.at(-1), media.tracks[1]);
  assert.equal(media.preview.playCount, 2);
  await media.camera.stopCamera();
  assert.equal(media.tracks[1].stopped, true);
  assert.equal(media.preview.srcObject, null);
  assert.equal(media.preview.hidden, true);
  assert.equal(media.sentTracks.at(-1), null);
  assert.equal(media.microphone.stopped, false);
  assert.equal(media.peer.connectionState, "connected");
  assert.equal(media.messages.some((message) => message.type === "state" && message.camera === false), true);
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
  assert.equal(media.cameraConstraints.at(-1).facingMode.exact, "environment");
  assert.equal(media.tracks[0].stopped, true);
  assert.equal(media.preview.srcObject, null);
  assert.equal(media.preview.hidden, true);
  assert.equal(media.microphone.stopped, false);
  assert.equal(media.peer.connectionState, "connected");
  assert.equal(media.messages.some((message) => message.type === "camera-error"), true);
  media.camera.stop();
});

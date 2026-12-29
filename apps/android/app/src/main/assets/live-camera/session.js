(() => {
  const preview = document.getElementById("preview");
  const audio = new Audio();
  audio.muted = true;
  audio.autoplay = true;
  let microphoneMuted = true;
  let started = false;
  let peer;
  let microphone;
  let videoSender;
  let videoTransceiver;
  let camera;
  let front = false;
  let stopped = false;
  let cameraOperation = 0;

  const emit = (message) => OpenClawLiveCamera.postMessage(JSON.stringify(message));
  const state = (value) => emit({ type: "state", ...value });

  async function stopCamera() {
    cameraOperation += 1;
    camera?.stop();
    camera = undefined;
    preview.hidden = true;
    preview.srcObject = null;
    try { await videoSender?.replaceTrack(null); } catch {}
    state({ camera: false });
  }

  async function shareCamera(switchCamera = false) {
    if (stopped || !videoSender || peer?.connectionState !== "connected") return;
    const operation = ++cameraOperation;
    const facing = switchCamera ? !front : front;
    const previous = camera;
    camera = undefined;
    previous?.stop();
    preview.hidden = true;
    preview.srcObject = null;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: switchCamera ? { exact: facing ? "user" : "environment" } : { ideal: facing ? "user" : "environment" },
          width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 15, max: 24 },
        },
        audio: false,
      });
      const [track] = stream.getVideoTracks();
      if (stopped || operation !== cameraOperation) {
        stream.getTracks().forEach((item) => item.stop());
        return;
      }
      camera = track;
      await videoSender.replaceTrack(track);
      if (stopped || operation !== cameraOperation) {
        track.stop();
        return;
      }
      front = track.getSettings().facingMode === "user";
      preview.srcObject = stream;
      preview.style.transform = front ? "scaleX(-1)" : "none";
      await preview.play();
      if (stopped || operation !== cameraOperation) {
        track.stop();
        return;
      }
      preview.hidden = false;
      track.addEventListener("ended", () => { if (camera === track) void stopCamera(); });
      state({ camera: true });
    } catch {
      await stopCamera();
      emit({ type: "camera-error" });
    }
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    void stopCamera();
    microphone?.getTracks().forEach((track) => track.stop());
    peer?.close();
    audio.srcObject = null;
  }

  async function openMicrophone(deviceId) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true, noiseSuppression: true, autoGainControl: true,
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      },
      video: false,
    });
    if (stopped) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    microphone = stream;
    const [track] = stream.getAudioTracks();
    track.enabled = !microphoneMuted;
    return track;
  }

  async function selectMicrophone(labels = []) {
    // WebView exposes labels only after permission. Never attach the discovery stream to the peer.
    const initial = await openMicrophone();
    if (!initial || !labels.length) return initial;
    let devices;
    try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { return initial; }
    if (stopped) return;
    for (const label of labels) {
      const matches = devices.filter((device) =>
        device.kind === "audioinput" && device.deviceId && device.deviceId !== "default" && device.label.trim() === label,
      );
      if (matches.length !== 1) continue;
      initial.stop();
      try { return await openMicrophone(matches[0].deviceId); } catch {
        if (!stopped) return openMicrophone();
        return;
      }
    }
    return initial;
  }

  async function start(preferredLabels, iceTimeoutMs) {
    try {
      const input = await selectMicrophone(preferredLabels);
      if (!input || stopped) return;
      peer = new RTCPeerConnection();
      peer.ontrack = (event) => { audio.srcObject = new MediaStream([event.track]); };
      peer.onconnectionstatechange = () => {
        if (stopped) return;
        const connected = peer.connectionState === "connected";
        state({ connected });
        if (["disconnected", "failed", "closed"].includes(peer.connectionState)) {
          stop();
          emit({ type: "connection-error" });
        }
      };
      const sender = peer.addTrack(input, microphone);
      input.onended = async function restoreMicrophone() {
        if (stopped) return;
        try {
          const fallback = await openMicrophone();
          if (!fallback || stopped) return;
          fallback.onended = restoreMicrophone;
          await sender.replaceTrack(fallback);
        } catch {
          if (stopped) return;
          stop();
          emit({ type: "connection-error" });
        }
      };
      const video = peer.addTransceiver("video", { direction: "sendonly" });
      videoTransceiver = video;
      const codecs = RTCRtpSender.getCapabilities("video").codecs.filter((codec) => codec.mimeType.toLowerCase() === "video/h264");
      if (!codecs.length) throw new Error("h264-unavailable");
      videoSender = video.sender;
      await peer.setLocalDescription(await peer.createOffer());
      if (peer.iceGatheringState !== "complete") {
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("ice-timeout")), iceTimeoutMs);
          peer.addEventListener("icegatheringstatechange", function gathered() {
            if (peer.iceGatheringState === "complete") {
              clearTimeout(timeout);
              peer.removeEventListener("icegatheringstatechange", gathered);
              resolve();
            }
          });
        });
      }
      if (!stopped) emit({ type: "offer", sdp: peer.localDescription.sdp });
    } catch (error) {
      stop();
      emit({ type: "start-error", reason: error.message === "h264-unavailable" ? "h264" : "media" });
    }
  }

  window.OpenClawCamera = {
    async answer(sdp) {
      if (stopped) return;
      try {
        await peer.setRemoteDescription({ type: "answer", sdp });
        if (!["sendonly", "sendrecv"].includes(videoTransceiver.currentDirection)) {
          stop();
          emit({ type: "video-error" });
        }
      } catch { stop(); emit({ type: "connection-error" }); }
    },
    setAudio(muted, playbackEnabled, preferredLabels, iceTimeoutMs) {
      if (stopped) return;
      microphoneMuted = muted;
      audio.muted = !playbackEnabled;
      microphone?.getAudioTracks().forEach((track) => { track.enabled = !muted; });
      if (!started) {
        started = true;
        void start(preferredLabels, iceTimeoutMs);
      }
    },
    share: () => shareCamera(),
    switchCamera: () => shareCamera(true),
    stopCamera,
    stop,
    async mediaStats() {
      const result = {
        connected: peer?.connectionState === "connected",
        camera: camera?.readyState === "live",
        bytesSent: 0,
        framesEncoded: 0,
        framesSent: 0,
        videoCodec: null,
      };
      if (!peer || stopped) return result;
      const reports = await peer.getStats();
      for (const report of reports.values()) {
        if (report.type !== "outbound-rtp" || report.kind !== "video") continue;
        result.bytesSent += report.bytesSent ?? 0;
        result.framesEncoded += report.framesEncoded ?? 0;
        result.framesSent += report.framesSent ?? 0;
        result.videoCodec = reports.get(report.codecId)?.mimeType ?? result.videoCodec;
      }
      return result;
    },
  };
  window.addEventListener("pagehide", stop);
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); });
  emit({ type: "ready" });
})();

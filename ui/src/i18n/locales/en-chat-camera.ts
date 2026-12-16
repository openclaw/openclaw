import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enChatCamera = {
  chat: {
    camera: {
      title: "Take photo",
      previewHint: "Preview your camera before taking a photo.",
      reviewHint: "Use this photo or retake it. Your camera is off.",
      photoAlt: "Captured photo",
      requesting: "Waiting for your camera. Allow access if prompted.",
      capturing: "Preparing your photo…",
      capture: "Capture",
      retake: "Retake",
      usePhoto: "Use photo",
      upload: "Upload photo",
      retry: "Try again",
      errorTitle: "Camera unavailable",
      previewUnavailable: "Camera preview unavailable",
      useNativeCamera: "Use device camera",
      insecure:
        "Live preview requires HTTPS or localhost. Use your device camera or upload a photo. Your browser may show a camera or file picker.",
      unsupported:
        "This browser can’t show a live camera preview. Use your device camera or upload a photo. Your browser may show a camera or file picker.",
      permissionDenied:
        "Couldn’t access your camera. Check camera access in your browser and system settings, then try again.",
      notFound:
        "Couldn’t find a camera to use. Check that your camera is connected, or select Upload photo.",
      unavailable: "Couldn’t start the camera preview. Try again or select Upload photo.",
      stopped: "The camera feed isn’t available. Try again or select Upload photo.",
      captureFailed: "Couldn’t take a photo. Try again or upload a photo.",
    },
  },
} satisfies TranslationMap;

export const registerChatCameraEnglish = Object.assign(
  () => Object.assign(en.chat, enChatCamera.chat),
  { catalog: enChatCamera },
);

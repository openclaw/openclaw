import type { ApplicationContext } from "../../app/context.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  discoverRealtimeTalkInputs,
  discoverRealtimeTalkCameras,
} from "../chat/talk/device-discovery.ts";
import { observeRealtimeTalkDevices, realtimeTalkDeviceIssueMessage } from "../chat/talk/input.ts";
import { switchActiveRealtimeTalkCameras } from "../chat/talk/session.ts";
import { createMediaDeviceState } from "./view-state.ts";

export function createMediaDevicePreferences(
  applySelection: (deviceId: string | undefined) => void,
  invalidate: () => void,
) {
  const devices = { microphone: createMediaDeviceState(), camera: createMediaDeviceState() };
  const camera = devices.camera;
  let current: PromiseWithResolvers<void> | null = null;
  let presentation = Promise.withResolvers<void>();
  function retire() {
    presentation.resolve();
    presentation = Promise.withResolvers<void>();
    for (const state of Object.values(devices)) {
      state.requestsPermission = false;
    }
  }
  function refresh(kind: "microphone" | "camera", requestPermission: boolean) {
    const device = devices[kind];
    if (device.activeDiscovery) {
      device.requestsPermission ||= requestPermission;
      return device.activeDiscovery;
    }
    device.requestsPermission = requestPermission;
    device.selection = null;
    const discover =
      kind === "microphone" ? discoverRealtimeTalkInputs : discoverRealtimeTalkCameras;
    const request = discover(() => device.requestsPermission)
      .then((result) => {
        device.devices = result.devices;
        device.permissionRequired = result.permissionRequired;
        return result.issue
          ? realtimeTalkDeviceIssueMessage(
              result.issue,
              kind === "microphone" ? "audioinput" : "videoinput",
            )
          : null;
      }, formatUiError)
      .finally(() => {
        device.activeDiscovery = null;
        device.selection = null;
        device.discovery = request;
        device.requestsPermission = false;
        invalidate();
      });
    device.activeDiscovery = request;
    device.discovery = request;
    invalidate();
    return request;
  }
  const selectCamera = (deviceId: string) => {
    const retired = presentation.promise;
    current?.resolve();
    const selection = Promise.withResolvers<void>();
    current = selection;
    const videoDeviceId = deviceId.trim() || undefined;
    camera.selection = selection.promise;
    camera.discovery = null;
    void selection.promise.catch(() => {});
    invalidate();
    void switchActiveRealtimeTalkCameras(videoDeviceId)
      .then(() => {
        if (current !== selection) {
          return;
        }
        applySelection(videoDeviceId);
        selection.resolve();
      })
      .catch((error: unknown) => {
        if (current === selection) {
          camera.selection = selection.promise;
          selection.reject(error);
          invalidate();
        }
      });
    return Promise.race([selection.promise, retired]);
  };
  return {
    devices,
    selectCamera,
    retire,
    refresh,
    load() {
      for (const kind of ["microphone", "camera"] as const) {
        if (!devices[kind].loaded) {
          devices[kind].loaded = true;
          void refresh(kind, false);
        }
      }
    },
    observe(router: Pick<ApplicationContext["router"], "getState" | "subscribe">) {
      const stopNavigation = router.subscribe(() => {
        const state = router.getState();
        const target = state.pendingMatches[0] ?? state.matches[0];
        if (target?.routeId !== "appearance") {
          retire();
        }
      });
      const stopDevices = observeRealtimeTalkDevices(() => {
        void refresh("microphone", false);
        void refresh("camera", false);
      });
      return () => {
        stopNavigation();
        stopDevices();
      };
    },
  };
}

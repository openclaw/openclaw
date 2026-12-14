import { isNativeEmbedHost, isNativeWebChromeHost } from "../../../app/native-web-chrome.ts";
import { isIosBrowserPlatform } from "../../../lib/browser-platform.ts";

export function useNativeAttachmentCapture(): boolean {
  if (isNativeEmbedHost() || isNativeWebChromeHost()) {
    return false;
  }
  const ua = navigator.userAgent;
  return (
    /Android/u.test(ua) &&
    !/; wv\)/u.test(ua) &&
    (/Chrome\/[\d.]+(?: Mobile)? Safari\/[\d.]+(?: EdgA\/[\d.]+)?$/u.test(ua) ||
      /Gecko\/[\d.]+ Firefox\/[\d.]+$/u.test(ua))
  );
}

export function useNativeAttachmentSourceMenu(): boolean {
  if (!isIosBrowserPlatform() || isNativeEmbedHost() || isNativeWebChromeHost()) {
    return false;
  }
  const ua = navigator.userAgent;
  return /AppleWebKit\//u.test(ua) && /Version\/[\d.]+(?: Mobile\/\S+)? Safari\/[\d.]+$/u.test(ua);
}

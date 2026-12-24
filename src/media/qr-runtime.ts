import type QRCode from "qrcode";
import { createLazyPromise } from "../shared/lazy-promise.js";

export const loadQrCodeRuntime = createLazyPromise<typeof QRCode>(() =>
  import("qrcode").then((mod) => mod.default ?? mod),
);

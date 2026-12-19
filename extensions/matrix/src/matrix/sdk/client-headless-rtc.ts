import type { MatrixClient as MatrixJsClient } from "matrix-js-sdk/lib/matrix.js";

export function disableHeadlessMatrixRtc(client: MatrixJsClient): void {
  if (client.matrixRTC) {
    client.matrixRTC.start = () => {};
  }
}

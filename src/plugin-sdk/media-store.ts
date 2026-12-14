// Narrow media store helpers for channel runtimes that do not need the full media runtime.

export {
  readMediaBuffer,
  resolveMediaBufferPath,
  saveMediaBuffer,
  saveMediaSource,
  saveMediaStream,
} from "../media/store.js";
export type { SavedMedia } from "../media/store.js";
export { normalizeMediaReferenceForComparison } from "../media/media-reference-comparison.js";
export {
  formatChannelMediaLimitExceeded,
  resolveChannelMediaLimit,
  type ChannelMediaLimit,
} from "../media/configured-max-bytes.js";

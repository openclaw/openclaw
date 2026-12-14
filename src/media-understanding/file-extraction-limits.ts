import type { OpenClawConfig } from "../config/types.js";
import {
  type InputFileLimits,
  type InputFileLimitsConfig,
  resolveInputFileLimits,
} from "../media/input-file-limits.js";

const INBOUND_FILE_EXTRACTION_DEFAULT_MAX_MB = 20;
const INBOUND_FILE_EXTRACTION_MAX_BYTES_CAP = 25 * 1024 * 1024;
const INBOUND_FILE_EXTRACTION_DEFAULT_MAX_PAGES = 20;
const INBOUND_FILE_EXTRACTION_MAX_PAGES_CAP = 150;

export type FileExtractionLimits = InputFileLimits & {
  allowedMimesConfigured: boolean;
};

export function resolveFileExtractionLimits(cfg: OpenClawConfig): FileExtractionLimits {
  const files = cfg.gateway?.http?.endpoints?.responses?.files;
  const allowedMimesConfigured = Boolean(files?.allowedMimes?.length);
  const defaults = cfg.agents?.defaults;
  const maxMb = defaults?.mediaMaxMb ?? INBOUND_FILE_EXTRACTION_DEFAULT_MAX_MB;
  const maxPages = defaults?.pdfMaxPages ?? INBOUND_FILE_EXTRACTION_DEFAULT_MAX_PAGES;
  const inboundFiles: InputFileLimitsConfig = {
    ...files,
    maxBytes:
      files?.maxBytes ??
      Math.min(Math.floor(maxMb * 1024 * 1024), INBOUND_FILE_EXTRACTION_MAX_BYTES_CAP),
    pdf: {
      ...files?.pdf,
      maxPages: files?.pdf?.maxPages ?? Math.min(maxPages, INBOUND_FILE_EXTRACTION_MAX_PAGES_CAP),
    },
  };
  return {
    ...resolveInputFileLimits(inboundFiles),
    allowedMimesConfigured,
  };
}

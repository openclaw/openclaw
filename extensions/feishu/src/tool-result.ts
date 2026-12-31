import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { truncateSanitizedExternalContent } from "openclaw/plugin-sdk/security-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { extractFeishuApiErrorMeta } from "./comment-shared.js";

export function feishuExternalToolResult<TDetails>(details: TDetails) {
  return {
    content: [
      {
        type: "text" as const,
        text: truncateSanitizedExternalContent(JSON.stringify(details), Number.MAX_SAFE_INTEGER)
          .text,
      },
    ],
    details,
  };
}

export function unknownToolActionResult(action: unknown) {
  return jsonResult({ error: `Unknown action: ${String(action)}` });
}

export function toolExecutionErrorResult(error: unknown) {
  let message = formatErrorMessage(error);
  const response = isRecord(error) && isRecord(error.response) ? error.response : undefined;
  const data = isRecord(response?.data) ? response.data : undefined;
  if (data) {
    const meta = extractFeishuApiErrorMeta({ message, response });
    message = formatErrorMessage(
      JSON.stringify({
        message,
        http_status: meta.httpStatus,
        feishu_code: meta.feishuCode,
        feishu_msg: meta.feishuMsg,
        feishu_log_id: meta.feishuLogId || meta.nestedErrorLogId,
      }),
    );
  }
  return feishuExternalToolResult({ error: message });
}

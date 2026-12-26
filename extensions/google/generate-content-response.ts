type GoogleInlineDataPart = {
  mimeType?: string;
  mime_type?: string;
  data?: string;
};

export type GoogleGenerateContentResponse = {
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: Array<{
        text?: string;
        audioTranscription?: { text?: string };
        inlineData?: GoogleInlineDataPart;
        inline_data?: GoogleInlineDataPart;
      }>;
    };
  }>;
  promptFeedback?: {
    blockReason?: string;
  };
};

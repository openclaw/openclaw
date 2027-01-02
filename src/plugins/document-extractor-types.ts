export type DocumentExtractedImage = {
  type: "image";
  data: string;
  mimeType: string;
};

export type DocumentExtractionMetadata = {
  pages?: {
    processed: number[];
    total: number;
    selection: "automatic" | "explicit";
    truncated: boolean;
  };
  textTruncated: boolean;
  imagesTruncated: boolean;
};

export type DocumentExtractionRequest = {
  buffer: Buffer;
  mimeType: string;
  maxPages: number;
  maxPixels: number;
  minTextChars: number;
  password?: string;
  pageNumbers?: number[];
  signal?: AbortSignal;
  onImageExtractionError?: (error: unknown) => void;
};

export type DocumentExtractionResult = {
  text: string;
  images: DocumentExtractedImage[];
  metadata?: DocumentExtractionMetadata;
};

export type DocumentExtractorPlugin = {
  id: string;
  label: string;
  mimeTypes: readonly string[];
  autoDetectOrder?: number;
  extract: (request: DocumentExtractionRequest) => Promise<DocumentExtractionResult | null>;
};

export type PluginDocumentExtractorEntry = DocumentExtractorPlugin & {
  pluginId: string;
};

// test-cache: no-repo-reads
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";

import {
  apiRequest,
  apiUploadRequest,
  areLocalFileUploadsEnabled,
} from "../runtime.js";

export const IMAGE_ASSET_MAX_SIZE_BYTES = 10 * 1024 * 1024;

const IMAGE_ASSET_MAX_BASE64_LENGTH =
  Math.ceil(IMAGE_ASSET_MAX_SIZE_BYTES / 3) * 4;
export const IMAGE_ASSET_MAX_BASE64_INPUT_LENGTH =
  Math.ceil(IMAGE_ASSET_MAX_BASE64_LENGTH * 1.05) + 256;

const IMAGE_CONTENT_TYPE_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const ALLOWED_IMAGE_CONTENT_TYPES = new Set(
  Object.values(IMAGE_CONTENT_TYPE_BY_EXTENSION)
);

const EXTENSION_BY_IMAGE_CONTENT_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function hasBytesAt(
  bytes: Buffer,
  offset: number,
  expected: readonly number[]
): boolean {
  if (bytes.length < offset + expected.length) return false;
  return expected.every((byte, idx) => bytes[offset + idx] === byte);
}

function detectImageContentTypeFromBytes(bytes: Buffer): string | undefined {
  if (hasBytesAt(bytes, 0, PNG_SIGNATURE)) return "image/png";
  if (hasBytesAt(bytes, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (bytes.length >= 6) {
    const gifHeader = bytes.subarray(0, 6).toString("ascii");
    if (gifHeader === "GIF87a" || gifHeader === "GIF89a") return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}

function synthesizeImageFilename(
  contentType: string,
  altText?: string
): string {
  const extension = EXTENSION_BY_IMAGE_CONTENT_TYPE[contentType] ?? ".png";
  const slug = (altText ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${slug || "image"}${extension}`;
}

export interface UploadedImageAsset {
  id: string;
  filename: string;
  url: string;
  mimeType: string;
  size: string;
  width: string | null;
  height: string | null;
  altText: string | null;
  companyId: string;
  createdAt: string;
}

export interface UploadImageAssetInput {
  companyId?: string | undefined;
  filePath?: string | undefined;
  imageBase64?: string | undefined;
  filename?: string | undefined;
  contentType?: string | undefined;
  altText?: string | undefined;
  sourceWidth?: number | undefined;
  sourceHeight?: number | undefined;
}

interface PreparedImageUpload {
  bytes: Buffer;
  filename: string;
  contentType: string;
  altText: string;
}

function normalizeContentType(contentType?: string): string | undefined {
  const normalized = contentType?.split(";")[0]?.trim().toLowerCase();
  return normalized || undefined;
}

function contentTypeFromFilename(filename: string): string | undefined {
  return IMAGE_CONTENT_TYPE_BY_EXTENSION[extname(filename).toLowerCase()];
}

function defaultAltText(filename: string): string {
  const extension = extname(filename);
  const withoutExtension = extension
    ? filename.slice(0, -extension.length)
    : filename;
  return withoutExtension.replace(/[-_]+/g, " ").trim() || "Image";
}

function assertBase64ImageInputLength(value: string): void {
  if (value.length > IMAGE_ASSET_MAX_BASE64_INPUT_LENGTH) {
    throw new Error("Image assets must be 10MB or smaller.");
  }
}

function assertBase64ImageSize(value: string): void {
  let encodedLength = 0;
  let paddingLength = 0;
  for (let index = 0; index < value.length; index += 1) {
    const characterCode = value.charCodeAt(index);
    const isAsciiWhitespace =
      characterCode === 9 ||
      characterCode === 10 ||
      characterCode === 11 ||
      characterCode === 12 ||
      characterCode === 13 ||
      characterCode === 32;
    if (isAsciiWhitespace) continue;

    encodedLength += 1;
    paddingLength = characterCode === 61 ? paddingLength + 1 : 0;
  }

  const decodedLength =
    Math.floor((encodedLength * 3) / 4) - Math.min(paddingLength, 2);
  if (decodedLength > IMAGE_ASSET_MAX_SIZE_BYTES) {
    throw new Error("Image assets must be 10MB or smaller.");
  }
}

function decodeBase64Image(value: string): {
  bytes: Buffer;
  dataUrlContentType?: string | undefined;
} {
  assertBase64ImageInputLength(value);
  const trimmed = value.trim();
  const dataUrlMatch = /^data:([^;,]*)(?:;[^;,]+)*;base64,([\s\S]+)$/i.exec(
    trimmed
  );
  const encodedSource = dataUrlMatch?.[2] ?? trimmed;
  assertBase64ImageSize(encodedSource);
  // Normalize URL-safe base64 and missing trailing padding that remote agents
  // sometimes emit while still rejecting corrupt characters or invalid lengths.
  const compacted = encodedSource
    .replace(/\s+/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const remainder = compacted.length % 4;
  const hasPadding = compacted.includes("=");
  if (
    compacted.length === 0 ||
    remainder === 1 ||
    (hasPadding && remainder !== 0) ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(compacted)
  ) {
    throw new Error("`imageBase64` must contain valid base64 image bytes.");
  }
  const encoded =
    remainder === 0 ? compacted : compacted + "=".repeat(4 - remainder);

  return {
    bytes: Buffer.from(encoded, "base64"),
    ...(dataUrlMatch?.[1]
      ? { dataUrlContentType: normalizeContentType(dataUrlMatch[1]) }
      : {}),
  };
}

function assertUploadSize(fileSizeBytes: number): void {
  if (fileSizeBytes <= 0) {
    throw new Error("The image file is empty.");
  }
  if (fileSizeBytes > IMAGE_ASSET_MAX_SIZE_BYTES) {
    throw new Error("Image assets must be 10MB or smaller.");
  }
}

function resolveSupportedContentType(input: {
  filename?: string | undefined;
  explicitContentType?: string | undefined;
  dataUrlContentType?: string | undefined;
  bytes?: Buffer | undefined;
}): string {
  // Skip generic or unsupported declared types (e.g. a data URL tagged
  // application/octet-stream) so magic-byte detection can still identify it.
  const contentType = [
    input.filename ? contentTypeFromFilename(input.filename) : undefined,
    normalizeContentType(input.explicitContentType),
    normalizeContentType(input.dataUrlContentType),
    input.bytes ? detectImageContentTypeFromBytes(input.bytes) : undefined,
  ].find((type) => type !== undefined && ALLOWED_IMAGE_CONTENT_TYPES.has(type));

  if (!contentType) {
    throw new Error("Unsupported image type. Use PNG, JPEG, GIF, or WebP.");
  }

  return contentType;
}

function prepareImageUpload(input: UploadImageAssetInput): PreparedImageUpload {
  let bytes: Buffer;
  let filename: string | undefined;
  let dataUrlContentType: string | undefined;

  if (input.filePath !== undefined) {
    if (!areLocalFileUploadsEnabled()) {
      throw new Error(
        "`filePath` is only supported when the MCP server runs locally on your machine. For a remote MCP connection, pass `imageBase64` and `filename` instead."
      );
    }

    const fileSizeBytes = statSync(input.filePath).size;
    assertUploadSize(fileSizeBytes);
    bytes = readFileSync(input.filePath);
    filename = input.filename ?? basename(input.filePath);
  } else {
    if (!input.imageBase64) {
      throw new Error(
        "Provide either `filePath` or `imageBase64` when uploading an image asset."
      );
    }

    const decoded = decodeBase64Image(input.imageBase64);
    bytes = decoded.bytes;
    dataUrlContentType = decoded.dataUrlContentType;
    filename = input.filename;
    assertUploadSize(bytes.byteLength);
  }

  const contentType = resolveSupportedContentType({
    filename,
    explicitContentType: input.contentType,
    dataUrlContentType,
    bytes,
  });
  const resolvedFilename =
    filename ?? synthesizeImageFilename(contentType, input.altText);

  return {
    bytes,
    filename: resolvedFilename,
    contentType,
    altText: input.altText ?? defaultAltText(resolvedFilename),
  };
}

/**
 * The founder photo for `update_company`, as base64 for
 * PUT /companies/:id/founder-photo. The API crops it to a square.
 */
export function readFounderPhotoUpload(input: {
  filePath?: string | undefined;
  imageBase64?: string | undefined;
}): string {
  if (input.filePath !== undefined) {
    if (!areLocalFileUploadsEnabled()) {
      throw new Error(
        "`founderPhotoFilePath` is only supported when the MCP server runs locally on your machine. For a remote MCP connection, pass `founderPhotoBase64` instead."
      );
    }
    if (!contentTypeFromFilename(input.filePath)) {
      throw new Error("Unsupported image type. Use PNG, JPEG, GIF, or WebP.");
    }
    assertUploadSize(statSync(input.filePath).size);
    return readFileSync(input.filePath).toString("base64");
  }
  const { bytes } = decodeBase64Image(input.imageBase64 ?? "");
  assertUploadSize(bytes.byteLength);
  return bytes.toString("base64");
}

export async function uploadImageAsset(
  input: UploadImageAssetInput
): Promise<UploadedImageAsset> {
  const prepared = prepareImageUpload(input);
  const fileSizeBytes = prepared.bytes.byteLength;

  const presigned = await apiRequest<{
    uploadUrl: string;
    publicUrl: string;
    key: string;
    fileName: string;
  }>(
    "POST",
    "/api/v1/media/upload-url",
    {
      filename: prepared.filename,
      contentType: prepared.contentType,
      fileSizeBytes,
    },
    input.companyId
  );

  await apiUploadRequest(
    presigned.uploadUrl,
    prepared.bytes,
    prepared.contentType,
    input.companyId
  );

  const completed = await apiRequest<{
    asset: UploadedImageAsset;
  }>(
    "POST",
    "/api/v1/media/complete-upload",
    {
      key: presigned.key,
      filename: presigned.fileName,
      contentType: prepared.contentType,
      fileSizeBytes,
      ...(input.sourceWidth !== undefined && { width: input.sourceWidth }),
      ...(input.sourceHeight !== undefined && { height: input.sourceHeight }),
      altText: prepared.altText,
    },
    input.companyId
  );

  return completed.asset;
}

export interface ImageCropRecord {
  sourceSrc: string;
  croppedSrc: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CropImageAssetInput {
  companyId?: string | undefined;
  sourceUrl: string;
  crop?: { x: number; y: number; width: number; height: number } | undefined;
  aspectRatio?: string | undefined;
  focusX?: number | undefined;
  focusY?: number | undefined;
  altText?: string | undefined;
}

export interface CroppedImageAsset {
  asset: UploadedImageAsset;
  crop: ImageCropRecord;
  sourceWidth: number;
  sourceHeight: number;
}

export async function cropImageAsset(
  input: CropImageAssetInput
): Promise<CroppedImageAsset> {
  const result = await apiRequest<CroppedImageAsset>(
    "POST",
    "/api/v1/media/crop",
    {
      sourceUrl: input.sourceUrl,
      ...(input.crop !== undefined && { crop: input.crop }),
      ...(input.aspectRatio !== undefined && {
        aspectRatio: input.aspectRatio,
      }),
      ...(input.focusX !== undefined && { focusX: input.focusX }),
      ...(input.focusY !== undefined && { focusY: input.focusY }),
      ...(input.altText !== undefined && { altText: input.altText }),
    },
    input.companyId
  );
  return {
    asset: result.asset,
    crop: result.crop,
    sourceWidth: result.sourceWidth,
    sourceHeight: result.sourceHeight,
  };
}

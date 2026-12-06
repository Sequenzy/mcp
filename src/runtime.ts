import { AsyncLocalStorage } from "node:async_hooks";

import packageJson from "../package.json";

import { recordDefaultedCompany } from "./company-default-notice.js";
import { parseRetryAfter } from "./error-metadata.js";
import {
  formatMcpError,
  McpApiError,
  type McpApiErrorContext,
} from "./error-output.js";
import { fetchWithTransientRetry } from "./transient-retry.js";

const DEFAULT_API_URL = "https://api.sequenzy.com";
const AUTHENTICATED_IMAGE_UPLOAD_PATHS = new Set([
  "/api/v1/media/upload-bytes",
  "/v1/media/upload-bytes",
]);

const INTERNAL_MCP_DISPATCH_HEADER = "x-sequenzy-internal-mcp";

export interface McpRequestContext {
  apiKey?: string | undefined;
  apiUrl?: string | undefined;
  selectedCompanyId?: string | null | undefined;
  dispatch?: ((request: Request) => Promise<Response>) | undefined;
  forwardedHeaders?: Readonly<Record<string, string>> | undefined;
  mcpProfile?: string | undefined;
  clientFamily?: string | undefined;
}

export function getMcpRequestTelemetryContext(): {
  profile?: string;
  clientFamily?: string;
} {
  const context = requestContextStorage.getStore();
  if (!context) {
    return {};
  }
  return {
    ...(context.mcpProfile ? { profile: context.mcpProfile } : {}),
    ...(context.clientFamily ? { clientFamily: context.clientFamily } : {}),
  };
}

const requestContextStorage = new AsyncLocalStorage<McpRequestContext>();

/**
 * Whether tools may read files from the local filesystem (e.g. uploading a
 * product delivery file from a path). Only the local stdio server enables
 * this; the hosted remote MCP server must never read server-side paths.
 */
let localFileUploadsEnabled = false;

export function enableLocalFileUploads(): void {
  localFileUploadsEnabled = true;
}

export function areLocalFileUploadsEnabled(): boolean {
  return localFileUploadsEnabled;
}

let selectedCompanyId: string | null = null;

export function getSelectedCompanyId(): string | null {
  const context = requestContextStorage.getStore();
  if (context) {
    return context.selectedCompanyId ?? null;
  }

  return selectedCompanyId;
}

export function setSelectedCompanyId(companyId: string | null): void {
  const context = requestContextStorage.getStore();
  if (context) {
    context.selectedCompanyId = companyId;
    return;
  }

  selectedCompanyId = companyId;
}

export function withMcpRequestContext<T>(
  context: McpRequestContext,
  callback: () => T
): T {
  return requestContextStorage.run(context, callback);
}

function getApiUrl(): string {
  return (
    requestContextStorage.getStore()?.apiUrl ??
    process.env.SEQUENZY_API_URL ??
    DEFAULT_API_URL
  );
}

function getApiKey(): string | undefined {
  return (
    requestContextStorage.getStore()?.apiKey ?? process.env.SEQUENZY_API_KEY
  );
}

const COMPANY_KEY_PREFIX = "seq_live_";
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/**
 * Identity of the configured credentials when they are a company key, else
 * null. Company keys never change company, which is what makes per-key
 * memoization of account lookups safe.
 */
export function getCompanyKeyIdentity(): string | null {
  const apiKey = getApiKey();
  if (!apiKey?.startsWith(COMPANY_KEY_PREFIX)) {
    return null;
  }
  return `${getApiUrl()}\0${apiKey}`;
}

export function getRequestTimeoutMs(): number {
  const configured = Number(process.env.SEQUENZY_MCP_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_REQUEST_TIMEOUT_MS;
}

// Without a deadline one stalled connection holds the tool call, and on the
// hosted server the whole request, open indefinitely.
function fetchWithDefaultTimeout(
  input: string | URL,
  init: RequestInit
): Promise<Response> {
  return fetch(
    input,
    init.signal
      ? init
      : { ...init, signal: AbortSignal.timeout(getRequestTimeoutMs()) }
  );
}

function sendApiHttpRequest(
  input: string | URL,
  init: RequestInit
): Promise<Response> {
  const context = requestContextStorage.getStore();
  if (context?.dispatch) {
    const headers = new Headers(init.headers);
    if (context.forwardedHeaders) {
      for (const [key, value] of Object.entries(context.forwardedHeaders)) {
        if (!headers.has(key)) {
          headers.set(key, value);
        }
      }
    }
    headers.set(INTERNAL_MCP_DISPATCH_HEADER, "1");
    const syntheticRequest = new Request(
      typeof input === "string" ? input : input.toString(),
      {
        method: init.method,
        headers,
        body: init.body,
      }
    );
    return context.dispatch(syntheticRequest);
  }
  return fetchWithDefaultTimeout(input, init);
}

/**
 * `companyIdOverride` of `null` sends the request with no company header at
 * all, rather than falling back to the current selection. Account-level
 * lookups need this: if a selected company is deleted, sending it would make
 * `get_account` and `select_company` fail with the very error they exist to
 * resolve.
 */
function buildApiHeaders(
  contentType: string,
  companyIdOverride?: string | null,
  requestHeaders?: Readonly<Record<string, string>>
): Record<string, string> {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw createMissingApiKeyError();
  }

  const headers: Record<string, string> = {
    "Content-Type": contentType,
    Authorization: `Bearer ${apiKey}`,
    // Identifies this build to the API for response compatibility gating.
    "x-sequenzy-client": `mcp/${packageJson.version}`,
  };
  const effectiveCompanyId =
    companyIdOverride === null
      ? null
      : (companyIdOverride ?? getSelectedCompanyId());
  if (effectiveCompanyId) {
    headers["x-company-id"] = effectiveCompanyId;
  }
  const context = requestContextStorage.getStore();
  if (context?.mcpProfile) {
    headers["x-sequenzy-mcp-profile"] = context.mcpProfile;
  }
  if (context?.clientFamily) {
    headers["x-sequenzy-client-family"] = context.clientFamily;
  }
  Object.assign(headers, requestHeaders);
  return headers;
}

export function createMissingApiKeyError(): McpApiError {
  return new McpApiError(
    "SEQUENZY_API_KEY environment variable is required",
    401,
    undefined,
    "MCP_AUTH_REQUIRED"
  );
}

export function hasConfiguredApiKey(): boolean {
  return Boolean(getApiKey());
}

export function assertConfiguredApiKey(): void {
  if (hasConfiguredApiKey()) {
    return;
  }

  console.error(formatMcpError(createMissingApiKeyError()));
  process.exit(1);
}

function getStringField(
  record: Record<string, unknown>,
  key: string
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function formatStructuredDetails(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value === "string") {
    return value.trim() || undefined;
  }

  return JSON.stringify(value);
}

function parseApiErrorPayload(raw: string): {
  message: string;
  code?: string;
  details?: string;
  context?: McpApiErrorContext;
} {
  if (!raw.trim()) {
    return { message: "Request failed" };
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | string;

    if (typeof parsed === "string") {
      return { message: parsed };
    }

    const nestedError =
      typeof parsed.error === "object" && parsed.error !== null
        ? (parsed.error as Record<string, unknown>)
        : undefined;

    const code =
      getStringField(parsed, "code") ??
      (nestedError ? getStringField(nestedError, "code") : undefined);
    const message =
      (typeof parsed.error === "string" ? parsed.error : undefined) ??
      (nestedError ? getStringField(nestedError, "message") : undefined) ??
      getStringField(parsed, "message") ??
      getStringField(parsed, "error") ??
      raw;
    const howToFix =
      getStringField(parsed, "howToFix") ??
      getStringField(parsed, "resolution");
    const context: McpApiErrorContext = {
      ...(getStringField(parsed, "title")
        ? { title: getStringField(parsed, "title") }
        : {}),
      ...(getStringField(parsed, "description")
        ? { description: getStringField(parsed, "description") }
        : {}),
      ...(howToFix ? { howToFix } : {}),
      ...(getStringField(parsed, "docsUrl")
        ? { docsUrl: getStringField(parsed, "docsUrl") }
        : {}),
    };
    const details = formatStructuredDetails(parsed.details);

    if (Object.keys(context).length > 0 || details) {
      return {
        message,
        ...(code ? { code } : {}),
        ...(details ? { details } : {}),
        ...(Object.keys(context).length > 0 ? { context } : {}),
      };
    }

    if (typeof parsed.error === "string") {
      return {
        message: parsed.error,
        ...(code ? { code } : {}),
      };
    }

    if (nestedError) {
      return {
        message,
        ...(code ? { code } : {}),
      };
    }

    return {
      message,
      ...(code ? { code } : {}),
    };
  } catch {
    return { message: raw };
  }
}

export async function apiRequest<T>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  companyIdOverride?: string | null,
  requestHeaders?: Readonly<Record<string, string>>
): Promise<T> {
  const headers = buildApiHeaders(
    "application/json",
    companyIdOverride,
    requestHeaders
  );

  let response: Response;

  try {
    response = await fetchWithTransientRetry(method, () =>
      sendApiHttpRequest(`${getApiUrl()}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
      })
    );
  } catch (error) {
    throw new McpApiError(
      error instanceof Error ? error.message : "Failed to reach Sequenzy API",
      0,
      undefined,
      "NETWORK_ERROR"
    );
  }

  recordDefaultedCompany(response);

  if (!response.ok) {
    const rawError = await response.text();
    const parsedError = parseApiErrorPayload(rawError);
    throw new McpApiError(
      parsedError.message,
      response.status,
      parsedError.details ?? rawError,
      parsedError.code,
      parsedError.context,
      parseRetryAfter(response.headers.get("Retry-After"))
    );
  }

  return response.json() as Promise<T>;
}

export async function apiUploadRequest(
  uploadUrl: string,
  bytes: Uint8Array,
  contentType: string,
  companyIdOverride?: string
): Promise<void> {
  const apiOrigin = new URL(getApiUrl()).origin;
  let targetUrl = new URL(uploadUrl, `${apiOrigin}/`);
  if (targetUrl.origin !== apiOrigin) {
    if (!AUTHENTICATED_IMAGE_UPLOAD_PATHS.has(targetUrl.pathname)) {
      throw new McpApiError(
        "The image upload URL did not point to the configured Sequenzy API.",
        500,
        undefined,
        "INVALID_UPLOAD_URL"
      );
    }

    // The authenticated API response is trusted, but its absolute URL can use
    // stale deployment or proxy metadata. Keep its scoped path and query while
    // pinning credentials to the API origin configured by this MCP process.
    targetUrl = new URL(
      `${targetUrl.pathname}${targetUrl.search}`,
      `${apiOrigin}/`
    );
  }

  let response: Response;
  try {
    response = await sendApiHttpRequest(targetUrl, {
      method: "PUT",
      headers: buildApiHeaders(contentType, companyIdOverride),
      body: bytes,
    });
  } catch (error) {
    throw new McpApiError(
      error instanceof Error ? error.message : "Failed to upload image bytes",
      0,
      undefined,
      "NETWORK_ERROR"
    );
  }

  if (!response.ok) {
    const rawError = await response.text();
    const parsedError = parseApiErrorPayload(rawError);
    throw new McpApiError(
      parsedError.message,
      response.status,
      parsedError.details ?? rawError,
      parsedError.code,
      parsedError.context,
      parseRetryAfter(response.headers.get("Retry-After"))
    );
  }
}

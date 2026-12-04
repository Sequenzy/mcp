import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

import {
  apiRequest,
  apiUploadRequest,
  getCompanyKeyIdentity,
  getRequestTimeoutMs,
  withMcpRequestContext,
} from "./runtime";

const originalEnv = {
  SEQUENZY_API_KEY: process.env["SEQUENZY_API_KEY"],
  SEQUENZY_API_URL: process.env["SEQUENZY_API_URL"],
  SEQUENZY_MCP_TIMEOUT_MS: process.env["SEQUENZY_MCP_TIMEOUT_MS"],
};
const originalFetch = globalThis.fetch;

function restoreEnv() {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}

function mockFetch() {
  const fetchMock = mock(
    async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ success: true })
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe("request timeout", () => {
  beforeEach(() => {
    process.env["SEQUENZY_API_KEY"] = "seq_test_key";
    process.env["SEQUENZY_API_URL"] = "https://api.example.com";
    delete process.env["SEQUENZY_MCP_TIMEOUT_MS"];
  });

  afterEach(() => {
    restoreEnv();
    globalThis.fetch = originalFetch;
  });

  it("gives API requests a deadline signal", async () => {
    const fetchMock = mockFetch();

    await apiRequest("GET", "/api/v1/account");

    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.signal?.aborted).toBe(false);
  });

  it("gives image uploads a deadline signal", async () => {
    const fetchMock = mockFetch();

    await apiUploadRequest(
      "https://api.example.com/api/v1/media/upload-bytes?key=a.png",
      Uint8Array.from([1]),
      "image/png"
    );

    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("defaults to 60 seconds and reads SEQUENZY_MCP_TIMEOUT_MS", () => {
    expect(getRequestTimeoutMs()).toBe(60_000);

    process.env["SEQUENZY_MCP_TIMEOUT_MS"] = "2500";
    expect(getRequestTimeoutMs()).toBe(2500);
  });

  it("ignores a timeout that is not a positive number", () => {
    for (const value of ["", "abc", "0", "-5"]) {
      process.env["SEQUENZY_MCP_TIMEOUT_MS"] = value;
      expect(getRequestTimeoutMs()).toBe(60_000);
    }
  });

  it("reports a stalled request as a network error once the deadline passes", async () => {
    process.env["SEQUENZY_MCP_TIMEOUT_MS"] = "20";
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason)
        );
      })) as unknown as typeof fetch;

    const error = await apiRequest("POST", "/api/v1/campaigns", {}).catch(
      (caught: unknown) => caught
    );
    expect(error).toMatchObject({ code: "NETWORK_ERROR" });
  });
});

describe("getCompanyKeyIdentity", () => {
  afterEach(restoreEnv);

  it("identifies company keys by API URL and key", () => {
    process.env["SEQUENZY_API_KEY"] = "seq_live_abc";
    process.env["SEQUENZY_API_URL"] = "https://api.example.com";

    expect(getCompanyKeyIdentity()).toBe(
      "https://api.example.com\0seq_live_abc"
    );
  });

  it("returns null for account keys and a missing key", () => {
    process.env["SEQUENZY_API_KEY"] = "seq_user_abc";
    expect(getCompanyKeyIdentity()).toBeNull();

    delete process.env["SEQUENZY_API_KEY"];
    expect(getCompanyKeyIdentity()).toBeNull();
  });

  it("prefers the request context credentials over the environment", () => {
    process.env["SEQUENZY_API_KEY"] = "seq_user_env";

    const identity = withMcpRequestContext(
      { apiKey: "seq_live_request", apiUrl: "https://remote.example.com" },
      () => getCompanyKeyIdentity()
    );

    expect(identity).toBe("https://remote.example.com\0seq_live_request");
  });
});

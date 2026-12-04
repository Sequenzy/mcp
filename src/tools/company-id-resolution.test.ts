import { AsyncLocalStorage } from "node:async_hooks";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from "bun:test";

import type { McpRequestContext } from "../runtime.js";

const requestContextStorage = new AsyncLocalStorage<McpRequestContext>();
let selectedCompanyId: string | null = null;

function getSelectedCompanyId(): string | null {
  const context = requestContextStorage.getStore();
  if (context) {
    return context.selectedCompanyId ?? null;
  }
  return selectedCompanyId;
}

function setSelectedCompanyId(companyId: string | null): void {
  const context = requestContextStorage.getStore();
  if (context) {
    context.selectedCompanyId = companyId;
    return;
  }
  selectedCompanyId = companyId;
}

function withMcpRequestContext<T>(
  context: McpRequestContext,
  callback: () => T
): T {
  return requestContextStorage.run(context, callback);
}

function getApiUrl(): string {
  return (
    requestContextStorage.getStore()?.apiUrl ??
    process.env["SEQUENZY_API_URL"] ??
    "https://api.sequenzy.com"
  );
}

function getApiKey(): string | undefined {
  return (
    requestContextStorage.getStore()?.apiKey ?? process.env["SEQUENZY_API_KEY"]
  );
}

function getCompanyKeyIdentity(): string | null {
  const apiKey = getApiKey();
  if (!apiKey?.startsWith("seq_live_")) {
    return null;
  }
  return `${getApiUrl()}\0${apiKey}`;
}

async function apiRequest<T>(method: string, path: string): Promise<T> {
  const response = await fetch(`${getApiUrl()}${path}`, { method });
  return (await response.json()) as T;
}

// The standalone MCP suite runs every file in one process, and other test
// files replace ../runtime.js with stubbed company/request hooks without
// restoring it. Own the hooks here and restore the prior module in afterAll so
// these tests pass regardless of file order.
const previousRuntime = { ...(await import("../runtime.js")) };
afterAll(async () => {
  await mock.module("../runtime.js", () => previousRuntime);
});

await mock.module("../runtime.js", () => ({
  ...previousRuntime,
  apiRequest,
  getCompanyKeyIdentity,
  getSelectedCompanyId,
  setSelectedCompanyId,
  withMcpRequestContext,
}));

const { handleResourceRead } = await import("../resources/index.js");
const {
  addAppUrlsToToolResult,
  clearResolvedCompanyIdMemo,
  resolveCompanyIdForAppUrls,
} = await import("./delivery-and-urls.js");

const originalEnv = {
  SEQUENZY_API_KEY: process.env["SEQUENZY_API_KEY"],
  SEQUENZY_API_URL: process.env["SEQUENZY_API_URL"],
};
const originalFetch = globalThis.fetch;

let accountCompanyId: string | null = "company_from_account";
const fetchMock = mock(
  async (input: string | URL | Request, _init?: RequestInit) => {
    const url = input.toString();
    if (url.endsWith("/api/v1/account")) {
      return Response.json({ currentCompanyId: accountCompanyId });
    }
    return Response.json({ id: url.split("/").pop(), name: "Acme" });
  }
);

function accountCalls(): number {
  return fetchMock.mock.calls.filter(([input]) =>
    input.toString().endsWith("/api/v1/account")
  ).length;
}

describe("company resolution for app URLs", () => {
  beforeEach(() => {
    process.env["SEQUENZY_API_URL"] = "https://api.example.com";
    process.env["SEQUENZY_API_KEY"] = "seq_user_account_key";
    accountCompanyId = "company_from_account";
    fetchMock.mockClear();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    setSelectedCompanyId(null);
    clearResolvedCompanyIdMemo();
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    globalThis.fetch = originalFetch;
    setSelectedCompanyId(null);
    clearResolvedCompanyIdMemo();
  });

  it("uses the company the API defaulted to instead of looking up the account", async () => {
    const companyId = await resolveCompanyIdForAppUrls({}, "company_defaulted");

    expect(companyId).toBe("company_defaulted");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prefers an explicit or selected company over the defaulted one", async () => {
    expect(
      await resolveCompanyIdForAppUrls(
        { companyId: "company_explicit" },
        "company_defaulted"
      )
    ).toBe("company_explicit");

    setSelectedCompanyId("company_selected");
    expect(await resolveCompanyIdForAppUrls({}, "company_defaulted")).toBe(
      "company_selected"
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("builds app URLs for a defaulted company without an account request", async () => {
    const result = (await addAppUrlsToToolResult(
      "list_campaigns",
      {},
      { campaigns: [] },
      "company_defaulted"
    )) as { appUrls: { dashboard: string } };

    expect(result.appUrls.dashboard).toContain("company_defaulted");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still looks the account up for an account key with nothing selected or defaulted", async () => {
    expect(await resolveCompanyIdForAppUrls({})).toBe("company_from_account");
    expect(await resolveCompanyIdForAppUrls({})).toBe("company_from_account");
    expect(accountCalls()).toBe(2);
  });

  it("looks the account up once per company key", async () => {
    process.env["SEQUENZY_API_KEY"] = "seq_live_company_key";

    expect(await resolveCompanyIdForAppUrls({})).toBe("company_from_account");
    expect(await resolveCompanyIdForAppUrls({})).toBe("company_from_account");
    expect(await resolveCompanyIdForAppUrls({})).toBe("company_from_account");
    expect(accountCalls()).toBe(1);
  });

  it("keeps each company key and API URL separate", async () => {
    process.env["SEQUENZY_API_KEY"] = "seq_live_first";
    await resolveCompanyIdForAppUrls({});
    process.env["SEQUENZY_API_KEY"] = "seq_live_second";
    accountCompanyId = "company_second";
    expect(await resolveCompanyIdForAppUrls({})).toBe("company_second");
    expect(
      await withMcpRequestContext(
        { apiKey: "seq_live_second", apiUrl: "https://other.example.com" },
        () => resolveCompanyIdForAppUrls({})
      )
    ).toBe("company_second");
    expect(accountCalls()).toBe(3);

    await resolveCompanyIdForAppUrls({});
    expect(accountCalls()).toBe(3);
  });

  it("does not memoize a failed or empty account lookup", async () => {
    process.env["SEQUENZY_API_KEY"] = "seq_live_company_key";
    accountCompanyId = null;

    expect(await resolveCompanyIdForAppUrls({})).toBeUndefined();
    accountCompanyId = "company_later";
    expect(await resolveCompanyIdForAppUrls({})).toBe("company_later");
    expect(accountCalls()).toBe(2);
  });

  it("evicts the oldest company key beyond 1,000 memoized keys", async () => {
    for (let index = 0; index < 1001; index += 1) {
      process.env["SEQUENZY_API_KEY"] = `seq_live_key_${index}`;
      await resolveCompanyIdForAppUrls({});
    }
    expect(accountCalls()).toBe(1001);

    process.env["SEQUENZY_API_KEY"] = "seq_live_key_1000";
    await resolveCompanyIdForAppUrls({});
    expect(accountCalls()).toBe(1001);

    process.env["SEQUENZY_API_KEY"] = "seq_live_key_0";
    await resolveCompanyIdForAppUrls({});
    expect(accountCalls()).toBe(1002);
  });

  it("clears the memo on request", async () => {
    process.env["SEQUENZY_API_KEY"] = "seq_live_company_key";
    await resolveCompanyIdForAppUrls({});
    clearResolvedCompanyIdMemo();
    await resolveCompanyIdForAppUrls({});

    expect(accountCalls()).toBe(2);
  });
});

describe("sequenzy://company resource", () => {
  beforeEach(() => {
    process.env["SEQUENZY_API_URL"] = "https://api.example.com";
    process.env["SEQUENZY_API_KEY"] = "seq_user_account_key";
    accountCompanyId = "company_from_account";
    fetchMock.mockClear();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    setSelectedCompanyId(null);
    clearResolvedCompanyIdMemo();
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    globalThis.fetch = originalFetch;
    setSelectedCompanyId(null);
    clearResolvedCompanyIdMemo();
  });

  it("reads the selected company without an account request", async () => {
    setSelectedCompanyId("company_selected");

    const result = await handleResourceRead("sequenzy://company");

    expect(accountCalls()).toBe(0);
    expect(fetchMock.mock.calls[0]?.[0].toString()).toBe(
      "https://api.example.com/api/v1/companies/company_selected"
    );
    expect(result.contents[0]?.text).toBe(
      JSON.stringify({ id: "company_selected", name: "Acme" })
    );
  });

  it("falls back to the account's current company", async () => {
    await handleResourceRead("sequenzy://company");

    expect(accountCalls()).toBe(1);
    expect(fetchMock.mock.calls[1]?.[0].toString()).toBe(
      "https://api.example.com/api/v1/companies/company_from_account"
    );
  });

  it("reuses the company key memo", async () => {
    process.env["SEQUENZY_API_KEY"] = "seq_live_company_key";

    await handleResourceRead("sequenzy://company");
    await handleResourceRead("sequenzy://company");

    expect(accountCalls()).toBe(1);
  });

  it("returns compact JSON", async () => {
    setSelectedCompanyId("company_selected");

    const result = await handleResourceRead("sequenzy://company");

    expect(result.contents[0]?.text).not.toContain("\n");
  });
});

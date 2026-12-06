import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";

const mockApiRequest = mock(
  async (
    method: string,
    path: string,
    _body?: unknown,
    _companyId?: string
  ): Promise<unknown> => {
    if (method === "GET" && path === "/api/v1/account") {
      return { company: { id: "co_1", name: "Acme" } };
    }
    return {
      success: true,
      message: "Campaign queued to send now.",
      scheduledAt: "2026-12-05T01:30:00.000Z",
      jobId: "job_1",
      campaign: {
        id: "cmp_1",
        name: "Launch",
        status: "scheduled",
      },
    };
  }
);

// Own the `../runtime.js` binding so earlier test files mocking it in the same
// `bun test` process cannot bypass this test's assertions, then restore it.
const actualRuntime = { ...(await import("../runtime.js")) };
afterAll(async () => {
  await mock.module("../runtime.js", () => actualRuntime);
});

await mock.module("../runtime.js", () => ({
  ...actualRuntime,
  areLocalFileUploadsEnabled: () => false,
  apiRequest: mockApiRequest,
  apiUploadRequest: mock(async () => undefined),
  getSelectedCompanyId: () => null,
  getCompanyKeyIdentity: () => null,
  setSelectedCompanyId: () => undefined,
}));

const { handleToolCall, tools } = await import("./index.js");
const { getToolsForProfile } = await import("./profiles.js");

describe("MCP send_campaign", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("is exposed on standard with destructive and openWorld hints, and excluded from directory profiles", () => {
    const std = getToolsForProfile(tools, "standard").find(
      (tool) => tool.name === "send_campaign"
    );
    expect(std).toBeDefined();
    expect(std?.annotations?.destructiveHint).toBe(true);
    expect(std?.annotations?.openWorldHint).toBe(true);
    expect(std?.annotations?.readOnlyHint).toBe(false);

    for (const profile of ["openai", "claude", "muse"] as const) {
      const found = getToolsForProfile(tools, profile).find(
        (tool) => tool.name === "send_campaign"
      );
      expect(found).toBeUndefined();
    }
  });

  it("posts to /api/v1/campaigns/:id/send and validates mutually exclusive audience fields", async () => {
    const ok = await handleToolCall("send_campaign", {
      campaignId: "cmp_1",
      listIds: ["list_1"],
      spreadOverHours: 4,
    });
    expect(ok.isError).toBeUndefined();
    const sendCalls = mockApiRequest.mock.calls.filter(
      ([method, path]) => !(method === "GET" && path === "/api/v1/account")
    );
    expect(sendCalls).toEqual([
      [
        "POST",
        "/api/v1/campaigns/cmp_1/send",
        {
          listIds: ["list_1"],
          spreadOverHours: 4,
        },
        undefined,
      ],
    ]);

    const invalid = await handleToolCall("send_campaign", {
      campaignId: "cmp_1",
      listIds: ["list_1"],
      targetLists: { type: "all" },
    });
    expect(invalid.isError).toBe(true);
    const sendCallsAfterInvalid = mockApiRequest.mock.calls.filter(
      ([method, path]) => !(method === "GET" && path === "/api/v1/account")
    );
    expect(sendCallsAfterInvalid).toHaveLength(1);
  });
});

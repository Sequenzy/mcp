import { beforeEach, describe, expect, it, mock } from "bun:test";

type ApiRequestMock = (
  method: string,
  path: string,
  body?: unknown,
  companyIdOverride?: string
) => Promise<unknown>;

const mockApiRequest = mock<ApiRequestMock>(async () => ({ success: true }));

await mock.module("../runtime.js", () => ({
  areLocalFileUploadsEnabled: () => false,
  apiRequest: mockApiRequest,
  apiUploadRequest: mock(async () => {}),
  getSelectedCompanyId: () => null,
  getCompanyKeyIdentity: () => null,
  setSelectedCompanyId: () => {},
}));

const { handleToolCall, tools } = await import("./index.js");
const { OPENAI_EXCLUDED_TOOL_NAMES } = await import("./openai-profile.js");
const { inboundWebhookToolDefinitions } =
  await import("./definitions/inbound-webhooks.js");

const INBOUND_WEBHOOK_TOOLS = [
  "list_inbound_webhooks",
  "create_inbound_webhook",
  "get_inbound_webhook",
  "update_inbound_webhook",
  "rotate_inbound_webhook_secret",
  "detach_inbound_webhook",
  "list_inbound_webhook_deliveries",
  "delete_inbound_webhook",
];

describe("inbound webhook MCP tools", () => {
  beforeEach(() => {
    mockApiRequest.mockReset();
    mockApiRequest.mockResolvedValue({ success: true });
  });

  it("registers every inbound webhook tool with a plain object schema", () => {
    const names = tools.map((tool) => tool.name);
    for (const name of INBOUND_WEBHOOK_TOOLS) expect(names).toContain(name);
    for (const tool of inboundWebhookToolDefinitions) {
      expect(tool.inputSchema.type).toBe("object");
    }
  });

  it("excludes secret-creating/rotating tools from the OpenAI connector profile", () => {
    expect(OPENAI_EXCLUDED_TOOL_NAMES.has("create_inbound_webhook")).toBe(true);
    expect(
      OPENAI_EXCLUDED_TOOL_NAMES.has("rotate_inbound_webhook_secret")
    ).toBe(true);
    expect(
      OPENAI_EXCLUDED_TOOL_NAMES.has("list_inbound_webhook_deliveries")
    ).toBe(true);
  });

  it.each([
    [
      "list_inbound_webhooks",
      { companyId: "comp_1" },
      "GET",
      "/api/v1/inbound-webhooks",
      undefined,
    ],
    [
      "create_inbound_webhook",
      {
        companyId: "comp_1",
        name: "MemberPress",
        integrationSlug: "memberpress",
        integrationEventKey: "all_events",
      },
      "POST",
      "/api/v1/inbound-webhooks",
      {
        name: "MemberPress",
        integrationSlug: "memberpress",
        integrationEventKey: "all_events",
      },
    ],
    [
      "get_inbound_webhook",
      { companyId: "comp_1", webhookId: "iwh_1" },
      "GET",
      "/api/v1/inbound-webhooks/iwh_1",
      undefined,
    ],
    [
      "update_inbound_webhook",
      { companyId: "comp_1", webhookId: "iwh_1", isEnabled: false },
      "PATCH",
      "/api/v1/inbound-webhooks/iwh_1",
      { isEnabled: false },
    ],
    [
      "rotate_inbound_webhook_secret",
      { companyId: "comp_1", webhookId: "iwh_1" },
      "POST",
      "/api/v1/inbound-webhooks/iwh_1/rotate-secret",
      undefined,
    ],
    [
      "detach_inbound_webhook",
      { companyId: "comp_1", webhookId: "iwh_1" },
      "POST",
      "/api/v1/inbound-webhooks/iwh_1/detach",
      undefined,
    ],
    [
      "list_inbound_webhook_deliveries",
      { companyId: "comp_1", webhookId: "iwh_1", limit: 10, status: "failed" },
      "GET",
      "/api/v1/inbound-webhooks/iwh_1/deliveries?limit=10&status=failed",
      undefined,
    ],
    [
      "delete_inbound_webhook",
      { companyId: "comp_1", webhookId: "iwh_1" },
      "DELETE",
      "/api/v1/inbound-webhooks/iwh_1",
      undefined,
    ],
  ])("routes %s to %s %s", async (toolName, args, method, path, body) => {
    await handleToolCall(toolName, args);
    expect(mockApiRequest).toHaveBeenCalledWith(method, path, body, "comp_1");
  });

  it("rejects empty or conflicting update_inbound_webhook calls", async () => {
    const emptyRes = (await handleToolCall("update_inbound_webhook", {
      webhookId: "iwh_1",
    })) as { isError?: boolean };
    expect(emptyRes.isError).toBe(true);

    const conflictRes = (await handleToolCall("update_inbound_webhook", {
      webhookId: "iwh_1",
      fieldMapping: { email: "email" },
      clearFieldMapping: true,
    })) as { isError?: boolean };
    expect(conflictRes.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards optInMode on create_inbound_webhook and update_inbound_webhook and rejects invalid values", async () => {
    await handleToolCall("create_inbound_webhook", {
      companyId: "comp_1",
      name: "MemberPress",
      eventName: "memberpress",
      optInMode: "confirmed",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/inbound-webhooks",
      {
        name: "MemberPress",
        eventName: "memberpress",
        optInMode: "confirmed",
      },
      "comp_1"
    );

    mockApiRequest.mockClear();
    await handleToolCall("update_inbound_webhook", {
      companyId: "comp_1",
      webhookId: "iwh_1",
      optInMode: "default",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/inbound-webhooks/iwh_1",
      { optInMode: "default" },
      "comp_1"
    );

    mockApiRequest.mockClear();
    await handleToolCall("update_inbound_webhook", {
      companyId: "comp_1",
      webhookId: "iwh_1",
      optInMode: "not_subscribed",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/inbound-webhooks/iwh_1",
      { optInMode: "not_subscribed" },
      "comp_1"
    );

    mockApiRequest.mockClear();
    const bad = (await handleToolCall("update_inbound_webhook", {
      webhookId: "iwh_1",
      optInMode: "double_opt_in",
    })) as { isError?: boolean };
    expect(bad.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

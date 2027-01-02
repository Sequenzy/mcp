import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";

import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";

import { McpApiError } from "../error-output.js";

type ApiRequestMock = (
  method: string,
  path: string,
  body?: unknown,
  companyIdOverride?: string,
  requestHeaders?: Readonly<Record<string, string>>
) => Promise<unknown>;

const mockApiRequest = mock<ApiRequestMock>(async () => {
  throw new Error("apiRequest should not be called");
});
const mockApiUploadRequest = mock(
  async (
    _uploadUrl: string,
    _bytes: Uint8Array,
    _contentType: string,
    _companyIdOverride?: string
  ) => undefined
);

// Bun keeps module mocks for the rest of a single-process run, so the mock
// spreads the real runtime and is replaced by it again after this file.
const actualRuntime = { ...(await import("../runtime.js")) };
afterAll(async () => {
  await mock.module("../runtime.js", () => actualRuntime);
});

await mock.module("../runtime.js", () => ({
  ...actualRuntime,
  areLocalFileUploadsEnabled: () => false,
  apiRequest: mockApiRequest,
  apiUploadRequest: mockApiUploadRequest,
  getSelectedCompanyId: () => null,
  getCompanyKeyIdentity: () => null,
  setSelectedCompanyId: () => undefined,
}));

const { handleToolCall, tools } = await import("./index.js");
const { OPENAI_EXCLUDED_TOOL_NAMES, OPENAI_SPLIT_TOOLS, OPENAI_TOOL_RENAMES } =
  await import("./openai-profile.js");
const { getToolsForProfile } = await import("./profiles.js");
const { sequenceDelaySchema, sequenceWaitUntilSchema } =
  await import("./descriptions.js");

describe("Muse activation guidance", () => {
  const blocked = () =>
    new McpApiError(
      "Verify your email before retrying.",
      403,
      undefined,
      "EMAIL_VERIFICATION_REQUIRED"
    );
  const sendEmail = (profile: "muse" | "claude") =>
    handleToolCall(
      "send_email",
      { to: "customer@example.com", subject: "Hi", html: "<p>Hi</p>" },
      { profile }
    );
  const linkCalls = () =>
    mockApiRequest.mock.calls.filter(
      ([, path]) => path === "/api/v1/account/send-verification-email"
    );

  beforeEach(() => {
    mockApiRequest.mockReset();
  });

  it("emails the verification link when a Muse call is blocked", async () => {
    mockApiRequest.mockImplementation(async (_method, path) => {
      if (path === "/api/v1/account/send-verification-email") {
        return { success: true, alreadyVerified: false, email: "me@acme.io" };
      }
      throw blocked();
    });
    const result = await sendEmail("muse");
    expect(result.isError).toBe(true);
    expect(linkCalls()).toHaveLength(1);
    expect(result.content[0]?.text).toContain("just emailed");
    expect(result.content[0]?.text).toContain("me@acme.io");
    expect(JSON.stringify(result.structuredContent)).toContain(
      "EMAIL_VERIFICATION_REQUIRED"
    );
  });

  it("says a link is already waiting when rate-limited, and keeps the original guidance if sending fails", async () => {
    const original = "Call `send_verification_email` if available";
    for (const [status, code, expected] of [
      [429, "RATE_LIMITED", "already emailed"],
      [429, "RATE_LIMIT_EXCEEDED", original],
      [503, undefined, original],
    ] as const) {
      mockApiRequest.mockImplementation(async (_method, path) => {
        if (path === "/api/v1/account/send-verification-email") {
          throw new McpApiError("unavailable", status, undefined, code);
        }
        throw blocked();
      });
      const result = await sendEmail("muse");
      expect(result.content[0]?.text).toContain(expected);
      expect(result.content[0]?.text).not.toContain("just emailed");
    }
  });

  it("does not email a link for other errors or other profiles", async () => {
    mockApiRequest.mockImplementation(async () => {
      throw new McpApiError("Nope", 400, undefined, "VALIDATION_ERROR");
    });
    await sendEmail("muse");
    mockApiRequest.mockImplementation(async () => {
      throw blocked();
    });
    await sendEmail("claude");
    expect(linkCalls()).toHaveLength(0);
  });

  it("only suggests render_email after a draft where the profile has it", async () => {
    mockApiRequest.mockImplementation(async () => ({
      success: true,
      campaign: { id: "camp-1", status: "draft" },
    }));
    const note = async (profile: "muse" | "claude") =>
      JSON.stringify(
        (
          await handleToolCall(
            "create_campaign",
            {
              name: "Welcome",
              subject: "Hi",
              blocks: [{ type: "text", content: "Hello" }],
            },
            { profile }
          )
        ).content
      );
    const muse = await note("muse");
    expect(muse).toContain("send_test_email");
    expect(muse).not.toContain("render_email");
    expect(await note("claude")).toContain("render_email");
  });
});

describe("web tracking MCP tools", () => {
  beforeEach(() => {
    mockApiRequest.mockReset();
  });

  it("rejects a key update without an editable field", async () => {
    const result = await handleToolCall("update_web_tracking_key", {
      id: "tracking-key-1",
      companyId: "company-1",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at least one of `name`, `allowedOrigins`, `allowedAppIds`, or `isActive`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards app IDs and accepts a single string as a one-entry list", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true });
    await handleToolCall("create_web_tracking_key", {
      name: "App",
      allowedAppIds: "com.example.app",
      companyId: "company-1",
    });
    expect(mockApiRequest.mock.calls[0]?.slice(0, 3)).toEqual([
      "POST",
      "/api/v1/web-tracking-keys",
      { name: "App", allowedAppIds: ["com.example.app"] },
    ]);
  });

  it("keeps filtering allowedOrigins the way shipped clients relied on", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true });
    await handleToolCall("create_web_tracking_key", {
      name: "Site",
      allowedOrigins: ["https://a.example.com", 5],
      companyId: "company-1",
    });
    expect(mockApiRequest.mock.calls[0]?.[2]).toEqual({
      name: "Site",
      allowedOrigins: ["https://a.example.com"],
    });
  });

  it("refuses malformed allowlists instead of creating an unrestricted key", async () => {
    for (const allowedAppIds of [{ ios: "com.example.app" }, ["ok.app", 42]]) {
      const result = await handleToolCall("create_web_tracking_key", {
        name: "App",
        allowedAppIds,
        companyId: "company-1",
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(
        "`allowedAppIds` must be an array of strings"
      );
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("campaign creation from an audience", () => {
  beforeEach(() => mockApiRequest.mockReset());
  it("forwards the full activity cohort and returns selection counts", async () => {
    const selection = {
      source: "email_activity",
      activity: {
        campaignId: "campaign",
        eventType: "open",
        period: "1h",
        includeMachineEngagement: true,
        mailboxProvider: "google",
      },
    };
    mockApiRequest.mockResolvedValue({
      campaign: {
        id: "draft",
        companyId: "company",
        targetLists: {
          type: "rules",
          include: [],
          includedSubscriberIds: ["contact"],
        },
      },
      audience: {
        selectedCount: 1,
        eligibleCount: 1,
        source: "email_activity",
        selectedAt: "2026-09-07T00:00:00Z",
      },
    });
    const result = await handleToolCall("create_campaign_for_audience", {
      companyId: "company",
      selection,
      name: "Follow up",
    });
    expect(result.isError).not.toBe(true);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/from-audience",
      { selection, name: "Follow up" },
      "company"
    );
    expect(result.structuredContent).toMatchObject({
      audience: { selectedCount: 1, eligibleCount: 1 },
    });
  });
  it("rejects missing selections without a request", async () => {
    const result = await handleToolCall("create_campaign_for_audience", {});
    expect(result.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("campaign audience status", () => {
  beforeEach(() => mockApiRequest.mockReset());
  afterEach(() => mockApiRequest.mockReset());
  it("preserves campaign hasAudience in structured output", async () => {
    mockApiRequest.mockResolvedValue({
      campaigns: [
        { id: "draft", status: "draft", hasAudience: true },
        { id: "empty", status: "draft", hasAudience: false },
      ],
    });
    const result = await handleToolCall("list_campaigns", {
      companyId: "company",
    });
    expect(result.structuredContent).toMatchObject({
      campaigns: [
        { id: "draft", hasAudience: true },
        { id: "empty", hasAudience: false },
      ],
    });
  });
});

describe("MCP tool profiles", () => {
  it("keeps the standard profile as the full MCP surface", () => {
    const standardTools = getToolsForProfile(tools, "standard");
    const standardToolNames = new Set(standardTools.map((tool) => tool.name));

    expect(standardTools).toHaveLength(tools.length);
    expect(standardToolNames).toContain("list_api_keys");
    expect(standardToolNames).toContain("connect_integration");
    expect(standardToolNames).toContain("submit_feedback");
  });

  it("removes only the narrow denylist from the OpenAI profile", () => {
    const openAiTools = getToolsForProfile(tools, "openai");
    const openAiToolNames = new Set(openAiTools.map((tool) => tool.name));

    const splitAdded = Object.values(OPENAI_SPLIT_TOOLS).reduce(
      (total, splits) => total + splits.length - 1,
      0
    );
    expect(openAiTools).toHaveLength(
      tools.length - OPENAI_EXCLUDED_TOOL_NAMES.size + splitAdded
    );
    for (const excludedToolName of OPENAI_EXCLUDED_TOOL_NAMES) {
      expect(openAiToolNames).not.toContain(excludedToolName);
    }
    expect(openAiToolNames).toContain("get_account");
    expect(openAiToolNames).toContain("list_campaigns");
    expect(openAiToolNames).not.toContain("list_api_keys");
    expect(openAiToolNames).toContain("list_integrations");
    expect(openAiToolNames).not.toContain("request_api_key_handoff");
    expect(openAiToolNames).not.toContain("submit_feedback");
    expect(openAiToolNames).not.toContain("add_website");
  });

  it("collapses only repeated nested schemas on the standard profile", () => {
    const standard = getToolsForProfile(tools, "standard");
    for (const [index, tool] of standard.entries()) {
      // Top-level fields and requirements are part of the call contract.
      expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(
        Object.keys(tools[index]?.inputSchema.properties ?? {})
      );
      expect(tool.inputSchema.required).toEqual(
        tools[index]?.inputSchema.required
      );
      expect(Object.keys(tool.outputSchema?.properties ?? {})).toEqual(
        Object.keys(tools[index]?.outputSchema?.properties ?? {})
      );
      expect(tool.outputSchema?.required).toEqual(
        tools[index]?.outputSchema?.required
      );
    }
    const insertStep = standard.find(
      (tool) => tool.name === "insert_sequence_step"
    );
    const elseSteps = insertStep?.inputSchema.properties?.["elseSteps"] as
      { type?: string; description?: string; items?: unknown } | undefined;
    expect(elseSteps?.type).toBe("array");
    expect(elseSteps?.items).toBeUndefined();
    expect(elseSteps?.description).toContain("Same schema as `");
    // Guards the collapse above: un-collapsing the repeated step schemas
    // adds about 100 KB. New tools grow the list, so this is not a hard cap
    // (includes the ten campaign variation tools, about 40 KB, the four
    // sequence email variation tools, about 10 KB, the two sending domain
    // DNS upgrade tools, about 4 KB, the in-app eyebrow, image placement,
    // template and AI copy additions, about 5 KB, the four Live Activity
    // tools, about 13 KB, two-way Attio sync fields, about 4 KB, the two
    // per-subscriber sequence pause tools, about 7 KB, the
    // activeSubscribersOnly, complained-status, review-hold and A/B
    // goal/event winner fields, about 8 KB, the stats breakdown and
    // integration suggestion tools, about 7 KB, campaign attachments,
    // about 4 KB, the two company-wide translation coverage and
    // translate-missing tools, about 4 KB, custom HTML in-app messages: the
    // html step fields, formats/buttonId and validate_in_app_html, about
    // 5 KB, the two recurring sequence schedule tools, about 7 KB, the
    // two sequence template tools with the company websiteType field and
    // has_push_device condition, about 6 KB, the six geofence tools plus
    // the geofence segment field, about 14 KB, the two sequence
    // definition tools, about 8 KB, the Mixpanel/Amplitude connect fields
    // and update_amplitude_settings tool, about 3 KB, the push primer
    // button action and notification permission fields, about 2 KB, and the
    // theme footer typography fields in every emailTheme schema plus
    // update_company footerTheme, about 3 KB, and the seven push import
    // tools, about 14 KB, and the block conditionsMatch field plus sequence
    // test customAttributes, about 3 KB, push campaign local-time and
    // send-time optimization fields, about 3 KB, list_campaign_replies,
    // about 3 KB, and the six in-app placement tools plus the placement,
    // priority and layout in-app step fields, about 16 KB, and the ten
    // in-app campaign tools, about 18 KB, and push language versions on
    // push campaigns and steps plus the two push translation tools, about
    // 13 KB, and the Android Live Update platform filter and descriptions
    // plus Live Activity audience starts and broadcasts, about 5 KB, and the
    // sequence trigger report on five subscriber write tools, about 3 KB,
    // and the phone segment filters plus the import list check in the
    // segment and subscriber import descriptions, about 1 KB, and the
    // open_sequenzy workspace entry point, about 3 KB, and the nested list
    // item indent field, about 1 KB, and crop_image_asset, about 4 KB, and
    // fuller input and result descriptions on the Muse tools, about 10 KB, and
    // the brand-default and templateId guidance on the create tools plus the
    // no-HTML-lists rule in every blocks field, about 2 KB, and merge_tags
    // plus the tag rename on update_tag, about 4 KB, and the cart item
    // itemLinks setting, double opt-in redirect merge tags and the email
    // sendFormat field in the shared schemas, under 1 KB, and the repeat
    // productSource rule in every blocks field, about 5 KB, and the
    // get_sequence_path_stats + list_sequence_path_subscribers tools plus
    // branches on get_sequence_stats, about 4 KB, and the
    // get_conditional_block_stats + list_conditional_block_subscribers tools,
    // about 5 KB, emailTheme.backgroundImage on the shared theme patch schema,
    // about 1 KB, and sequence-membership conditions on sequence editing tools,
    // about 2 KB, and field_changed trigger fields on create_sequence and
    // update_sequence, about 3 KB, submitTokenMode on the form and popup write
    // tools, about 2 KB, and save_campaign_audience_as_segment, about 2 KB,
    // and the four public newsletter archive tools plus the archive fields
    // on campaign results, about 11 KB).
    expect(JSON.stringify({ tools: standard }).length).toBeLessThan(1_821_000);
  });

  it("renames only on the OpenAI profile and keeps standard names", () => {
    const standardToolNames = new Set(
      getToolsForProfile(tools, "standard").map((tool) => tool.name)
    );
    const openAiTools = getToolsForProfile(tools, "openai");
    const openAiToolNames = new Set(openAiTools.map((tool) => tool.name));

    for (const [original, renamed] of Object.entries(OPENAI_TOOL_RENAMES)) {
      expect(standardToolNames).toContain(original);
      expect(standardToolNames).not.toContain(renamed);
      expect(openAiToolNames).toContain(renamed);
      expect(openAiToolNames).not.toContain(original);
    }
    for (const name of ["add_website", "submit_feedback"]) {
      expect(standardToolNames).toContain(name);
    }
    expect(
      openAiTools.find((tool) => tool.name === "get_sending_domain")
        ?.annotations?.title
    ).toBe("Get Sending Domain");
    for (const tool of openAiTools) {
      expect(JSON.stringify(tool)).not.toMatch(
        /\b(list_websites|check_website|resend_campaign_to_non_openers|update_sms_number_label)\b/
      );
    }
  });

  it("routes renamed OpenAI tools to the original handler", async () => {
    mockApiRequest.mockClear();
    mockApiRequest.mockResolvedValueOnce({ success: true, campaign: {} });
    const result = await handleToolCall(
      "create_non_opener_resend_draft",
      { campaignId: "campaign_123", companyId: "company_123" },
      { profile: "openai" }
    );

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledTimes(1);

    const legacy = await handleToolCall(
      "resend_campaign_to_non_openers",
      { campaignId: "campaign_123", companyId: "company_123" },
      { profile: "openai" }
    );
    expect(legacy.isError).toBe(true);
    expect(legacy.content[0]?.text).toContain(
      "Tool is not available on this MCP surface"
    );

    // Handler and policy errors name the tool the caller used.
    const missing = await handleToolCall(
      "create_non_opener_resend_draft",
      { companyId: "company_123" },
      { profile: "openai" }
    );
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toContain(
      "`create_non_opener_resend_draft`"
    );
    const blocked = await handleToolCall(
      "get_sending_domain",
      { companyId: "company_123", domain: "{{subscriber.ssn}}" },
      { profile: "openai" }
    );
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]?.text).toContain("get_sending_domain.domain");
    for (const result of [missing, blocked]) {
      expect(JSON.stringify(result)).not.toMatch(
        /resend_campaign_to_non_openers|check_website/
      );
    }
    expect(mockApiRequest).toHaveBeenCalledTimes(1);
    mockApiRequest.mockClear();
  });

  it("rejects guessed tool calls outside the selected profile", async () => {
    const result = await handleToolCall(
      "connect_integration",
      { provider: "paddle", companyId: "company_123" },
      { profile: "openai" }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Tool is not available on this MCP surface"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects stored-subscriber rendering on the OpenAI profile", async () => {
    const result = await handleToolCall(
      "render_email",
      { campaignId: "campaign_123", subscriberId: "subscriber_123" },
      { profile: "openai" }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Unsupported field");
    expect(result.content[0]?.text).toContain("subscriberId");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

function collectSchemaKeywordPaths(
  value: unknown,
  keyword: string,
  path: string
): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) =>
      collectSchemaKeywordPaths(item, keyword, `${path}[${index}]`)
    );
  }

  if (typeof value !== "object" || value === null) {
    return [];
  }

  const record = value as Record<string, unknown>;
  const paths = Object.prototype.hasOwnProperty.call(record, keyword)
    ? [path]
    : [];

  for (const [key, child] of Object.entries(record)) {
    paths.push(...collectSchemaKeywordPaths(child, keyword, `${path}.${key}`));
  }

  return paths;
}

function collectArraySchemasWithoutItems(
  value: unknown,
  path: string
): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) =>
      collectArraySchemasWithoutItems(item, `${path}[${index}]`)
    );
  }

  if (typeof value !== "object" || value === null) {
    return [];
  }

  const record = value as Record<string, unknown>;
  const paths =
    record.type === "array" &&
    !Object.prototype.hasOwnProperty.call(record, "items")
      ? [path]
      : [];

  for (const [key, child] of Object.entries(record)) {
    paths.push(...collectArraySchemasWithoutItems(child, `${path}.${key}`));
  }

  return paths;
}

function getPublishedToolSchemas(tool: (typeof tools)[number]) {
  return [
    { name: `${tool.name}.inputSchema`, schema: tool.inputSchema },
    ...(tool.outputSchema
      ? [{ name: `${tool.name}.outputSchema`, schema: tool.outputSchema }]
      : []),
  ];
}

describe("feedback tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes and forwards structured bug reproduction details", async () => {
    const tool = tools.find(
      (candidate) => candidate.name === "submit_feedback"
    );
    const properties = tool?.inputSchema.properties;
    const toolCalls = [
      {
        tool: "update_campaign",
        args: "campaignId=cmp_123",
        error: "schedule was removed",
      },
    ];

    expect(properties).toHaveProperty("userIntent");
    expect(properties).toHaveProperty("toolCalls");
    expect(properties).toHaveProperty("expected");
    expect(properties).toHaveProperty("actual");
    expect(properties).toHaveProperty("resourceIds");

    mockApiRequest.mockResolvedValueOnce({ success: true });
    await handleToolCall("submit_feedback", {
      companyId: "company_123",
      message: "Campaign update dropped its schedule",
      category: "bug",
      userIntent: "Reschedule the campaign",
      toolCalls,
      expected: "Campaign remains scheduled",
      actual: "Campaign reverted to draft",
      resourceIds: ["cmp_123"],
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/feedback",
      {
        message: "Campaign update dropped its schedule",
        source: "mcp",
        category: "bug",
        userIntent: "Reschedule the campaign",
        toolCalls,
        expected: "Campaign remains scheduled",
        actual: "Campaign reverted to draft",
        resourceIds: ["cmp_123"],
      },
      "company_123"
    );
  });

  it("is unavailable on the OpenAI profile", async () => {
    const result = await handleToolCall(
      "submit_feedback",
      { message: "Campaign update dropped its schedule" },
      { profile: "openai" }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Tool is not available on this MCP surface"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("account tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes and returns the current API key permission summary", async () => {
    const getAccountTool = tools.find((tool) => tool.name === "get_account");
    const outputProperties = getAccountTool?.outputSchema?.properties;
    const apiKeyPermissions = {
      preset: "custom",
      fullAccess: false,
      scopes: ["account:read", "subscribers:read"],
      canDiscoverMarketingWork: false,
      missingMarketingReadScopes: [
        "campaigns:read",
        "sequences:read",
        "landing_pages:read",
      ],
      canSendLive: false,
      missingLiveDeliveryScopes: ["transactional:send"],
      liveDeliveryBlockedByRole: false,
      manageUrl:
        "https://sequenzy.com/dashboard/company/company_123/settings?tab=api-keys",
    };

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      companies: [{ id: "company_123", name: "Lyvia" }],
      currentCompanyId: "company_123",
      apiKeyPermissions,
    });

    const result = await handleToolCall("get_account", {});

    expect(outputProperties).toHaveProperty("apiKeyPermissions");
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["apiKeyPermissions"]).toEqual(
      apiKeyPermissions
    );
    expect(result.structuredContent?.["companies"]).toEqual([
      {
        id: "company_123",
        name: "Lyvia",
        url: "https://sequenzy.com/dashboard/company/company_123",
        settingsUrl:
          "https://sequenzy.com/dashboard/company/company_123/settings",
        subscriptionUrl:
          "https://sequenzy.com/dashboard/company/company_123/account?tab=subscription",
      },
    ]);
  });

  it("projects unnecessary account identifiers on the OpenAI profile only", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      user: { id: "user_private", email: "owner@example.com" },
      companies: [
        {
          id: "company_123",
          name: "Lyvia",
          role: "owner",
          ownerEmail: "owner@example.com",
        },
      ],
      currentCompanyId: "company_123",
      apiKeyPermissions: {
        scopes: ["account:read"],
        activeKey: { id: "key_private", prefix: "seq_private" },
        manageUrl:
          "https://sequenzy.com/dashboard/company/company_123/settings?tab=api-keys",
      },
      requestId: "request_private",
    });

    const result = await handleToolCall(
      "get_account",
      {},
      { profile: "openai" }
    );
    const account = result.structuredContent as Record<string, unknown>;
    const companies = account["companies"] as Array<Record<string, unknown>>;
    const permissions = account["apiKeyPermissions"] as Record<string, unknown>;

    expect(result.isError).toBeUndefined();
    expect(account).not.toHaveProperty("user");
    expect(account).not.toHaveProperty("requestId");
    expect(companies[0]).toEqual(
      expect.objectContaining({ id: "company_123", name: "Lyvia" })
    );
    expect(companies[0]).not.toHaveProperty("ownerEmail");
    expect(permissions).not.toHaveProperty("activeKey");
    expect(permissions["scopes"]).toEqual(["account:read"]);
  });

  it("publishes bounded Shopify automation timing fields", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "update_shopify_automation_settings"
    );
    const properties = tool?.inputSchema.properties;

    expect(properties?.["cartAbandonment"]).toMatchObject({
      properties: {
        delayHours: { type: "number", exclusiveMinimum: 0, maximum: 168 },
        cooldownHours: { type: "number", exclusiveMinimum: 0, maximum: 720 },
      },
    });
    expect(properties?.["priceDrop"]).toMatchObject({
      properties: {
        defaultEmailEnabled: { type: "boolean" },
        minPercent: { type: "number", exclusiveMinimum: 0, maximum: 95 },
      },
    });
  });

  it("reads per-user notification preferences for the selected company", async () => {
    const response = {
      success: true,
      notificationPreferences: [
        { event: "new_subscriber", mode: "daily" },
        { event: "campaign_completed", mode: "instant" },
      ],
      supportedModes: {
        new_subscriber: ["off", "instant", "daily"],
        campaign_completed: ["off", "instant"],
      },
      defaults: {
        new_subscriber: "instant",
        campaign_completed: "instant",
      },
    };
    mockApiRequest.mockResolvedValueOnce(response);

    const result = await handleToolCall("get_notification_preferences", {
      companyId: "company_123",
    });
    const tool = tools.find(
      (candidate) => candidate.name === "get_notification_preferences"
    );

    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/notification-preferences",
      undefined,
      "company_123"
    );
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["notificationPreferences"]).toEqual(
      response.notificationPreferences
    );
    expect(tool?.annotations?.readOnlyHint).toBe(true);
  });

  it("updates notification preferences with a mutation-safe schema", async () => {
    const notificationPreferences = [{ event: "new_subscriber", mode: "off" }];
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      notificationPreferences,
      supportedModes: {
        new_subscriber: ["off", "instant", "daily"],
        campaign_completed: ["off", "instant"],
      },
      defaults: {
        new_subscriber: "instant",
        campaign_completed: "instant",
      },
    });

    const result = await handleToolCall("update_notification_preferences", {
      companyId: "company_123",
      notificationPreferences,
    });
    const tool = tools.find(
      (candidate) => candidate.name === "update_notification_preferences"
    );
    const preferencesSchema = tool?.inputSchema.properties?.[
      "notificationPreferences"
    ] as
      | {
          items?: {
            properties?: Record<string, { enum?: string[] }>;
            required?: string[];
          };
        }
      | undefined;

    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/notification-preferences",
      { notificationPreferences },
      "company_123"
    );
    expect(result.isError).toBeUndefined();
    expect(tool?.inputSchema.required).toContain("notificationPreferences");
    expect(preferencesSchema?.items?.required).toEqual(["event", "mode"]);
    expect(preferencesSchema?.items?.properties?.["event"]?.enum).toEqual([
      "new_subscriber",
      "form_submitted",
      "campaign_completed",
      "weekly_report",
      "account_health",
    ]);
    expect(preferencesSchema?.items?.properties?.["mode"]?.enum).toEqual([
      "off",
      "instant",
      "daily",
      "weekly",
    ]);
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    // Replaces the stored preferences for each listed event.
    expect(tool?.annotations?.destructiveHint).toBe(true);
  });

  it("rejects notification modes that the selected event does not support", async () => {
    for (const notificationPreferences of [
      [{ event: "new_subscriber", mode: "weekly" }],
      [{ event: "weekly_report", mode: "instant" }],
    ]) {
      const result = await handleToolCall("update_notification_preferences", {
        companyId: "company_123",
        notificationPreferences,
      });

      expect(result.isError).toBe(true);
    }

    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("API key permission errors", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("makes a create_template scope failure recoverable", async () => {
    mockApiRequest.mockRejectedValueOnce(
      new Error("API key is missing required scope: templates:write")
    );

    const result = await handleToolCall("create_template", {
      companyId: "company_123",
      name: "Credits purchased",
      subject: "Your credits are ready",
      html: "<p>Your credits are ready.</p>",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("API key permission required");
    expect(result.content[0]?.text).toContain("`templates:write`");
    expect(result.content[0]?.text).toContain("`apiKeyPermissions.manageUrl`");
    expect(result.content[0]?.text).toContain(
      "Personal keys cannot be changed through `update_api_key`"
    );
    expect(result.content[0]?.text).toContain("https://sequenzy.com/dashboard");
    expect(result.content[0]?.text).toContain("retry the same tool call");
  });
});

describe("AI generation tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes branding controls for generate_email", () => {
    const generateEmailTool = tools.find(
      (tool) => tool.name === "generate_email"
    );
    const properties = generateEmailTool?.inputSchema.properties as
      Record<string, Record<string, unknown>> | undefined;

    expect(properties?.["applyBranding"]?.["type"]).toBe("boolean");
    expect(properties?.["emailType"]?.["enum"]).toEqual([
      "marketing",
      "transactional",
    ]);
  });

  it("forwards branding controls through generate_email", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      subject: "Password reset",
      previewText: "Reset your password securely",
      blocks: [],
    });

    await handleToolCall("generate_email", {
      companyId: "company_123",
      prompt: "Create a password reset email",
      applyBranding: false,
      emailType: "transactional",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/generate/email",
      {
        companyId: "company_123",
        prompt: "Create a password reset email",
        applyBranding: false,
        emailType: "transactional",
      },
      "company_123"
    );
  });

  it("labels generate_sequence as a mutating compatibility alias", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "generate_sequence"
    );
    const inputProperties = tool?.inputSchema.properties;
    const outputProperties = tool?.outputSchema?.properties;

    expect(tool?.description).toContain("Create and persist");
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    expect(inputProperties).toHaveProperty("name");
    expect(inputProperties).toHaveProperty("listId");
    expect(outputProperties).toHaveProperty("sequence");
    expect(JSON.stringify(tool).length).toBeLessThan(5_000);
  });
});

describe("tool schema compatibility", () => {
  it("publishes a human-readable title for every tool", () => {
    const violations = tools
      .filter(
        (tool) =>
          typeof tool.annotations?.title !== "string" ||
          tool.annotations.title.trim().length === 0
      )
      .map((tool) => tool.name);

    expect(violations).toEqual([]);
    expect(
      tools.find((tool) => tool.name === "get_app_urls")?.annotations?.title
    ).toBe("Get App URLs");
    expect(
      tools.find((tool) => tool.name === "create_api_key")?.annotations?.title
    ).toBe("Create API Key");
  });

  it("publishes required boolean tool annotations", () => {
    const requiredHints = [
      "readOnlyHint",
      "destructiveHint",
      "openWorldHint",
    ] as const;
    const violations: string[] = [];

    for (const tool of tools) {
      const annotations = tool.annotations as
        Record<(typeof requiredHints)[number], unknown> | undefined;

      for (const hint of requiredHints) {
        if (typeof annotations?.[hint] !== "boolean") {
          violations.push(`${tool.name}.annotations.${hint}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("publishes an output schema for every tool", () => {
    const violations = tools
      .filter((tool) => tool.outputSchema === undefined)
      .map((tool) => tool.name);

    expect(violations).toEqual([]);
  });

  it("publishes plain object roots for input and output schemas", () => {
    const violations: string[] = [];

    for (const tool of tools) {
      for (const { name, schema } of getPublishedToolSchemas(tool)) {
        const schemaRecord = schema as Record<string, unknown>;
        if (schemaRecord.type !== "object") {
          violations.push(name);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("does not publish unsupported root-level composition keywords", () => {
    const unsupportedRootKeywords = ["anyOf", "oneOf", "allOf", "enum", "not"];
    const violations: string[] = [];

    for (const tool of tools) {
      for (const { name, schema } of getPublishedToolSchemas(tool)) {
        const schemaRecord = schema as Record<string, unknown>;

        for (const keyword of unsupportedRootKeywords) {
          if (Object.prototype.hasOwnProperty.call(schemaRecord, keyword)) {
            violations.push(`${name}.${keyword}`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("does not publish anyOf anywhere in tool schemas", () => {
    const violations = tools.flatMap((tool) =>
      getPublishedToolSchemas(tool).flatMap(({ name, schema }) =>
        collectSchemaKeywordPaths(schema, "anyOf", name)
      )
    );

    expect(violations).toEqual([]);
  });

  it("publishes items for every array schema", () => {
    const violations = tools.flatMap((tool) =>
      getPublishedToolSchemas(tool).flatMap(({ name, schema }) =>
        collectArraySchemasWithoutItems(schema, name)
      )
    );

    expect(violations).toEqual([]);
  });

  it("publishes inverse tag branch conditions for update_sequence", () => {
    const updateSequenceTool = tools.find(
      (tool) => tool.name === "update_sequence"
    );
    const inputSchema = updateSequenceTool?.inputSchema as
      Record<string, unknown> | undefined;
    const properties = inputSchema?.properties as
      Record<string, unknown> | undefined;
    const branch = properties?.branch as Record<string, unknown> | undefined;
    const branchProperties = branch?.properties as
      Record<string, unknown> | undefined;
    const branches = branchProperties?.branches as
      Record<string, unknown> | undefined;
    const branchItem = branches?.items as Record<string, unknown> | undefined;
    const branchItemProperties = branchItem?.properties as
      Record<string, unknown> | undefined;
    const conditionType = branchItemProperties?.conditionType as
      Record<string, unknown> | undefined;

    expect(conditionType?.enum).toContain("does_not_have_tag");
  });

  it("publishes webhook fields and bounded AI output lengths on insertSteps", () => {
    const updateSequenceTool = tools.find(
      (tool) => tool.name === "update_sequence"
    );
    const inputSchema = updateSequenceTool?.inputSchema as
      Record<string, unknown> | undefined;
    const properties = inputSchema?.properties as
      Record<string, unknown> | undefined;
    const insertSteps = properties?.insertSteps as
      Record<string, unknown> | undefined;
    const insertStepsProperties = insertSteps?.properties as
      Record<string, unknown> | undefined;
    const steps = insertStepsProperties?.steps as
      Record<string, unknown> | undefined;
    const stepItem = steps?.items as Record<string, unknown> | undefined;
    const stepProperties = stepItem?.properties as
      Record<string, unknown> | undefined;
    const config = stepProperties?.config as
      Record<string, unknown> | undefined;
    const configProperties = config?.properties as
      Record<string, Record<string, unknown>> | undefined;

    // A stale enum here makes agents reject methods the API accepts, and
    // missing fields hide body/resultKey/onError from the insertSteps path.
    expect(configProperties?.["method"]?.["enum"]).toEqual([
      "POST",
      "GET",
      "PUT",
      "PATCH",
      "DELETE",
    ]);
    expect(configProperties?.["body"]?.["type"]).toBe("string");
    expect(configProperties?.["resultKey"]?.["type"]).toBe("string");
    expect(configProperties?.["onError"]?.["enum"]).toEqual([
      "continue",
      "exit",
      "fail",
    ]);
    const outputFields = configProperties?.["outputFields"];
    const outputFieldItems = outputFields?.["items"] as
      Record<string, unknown> | undefined;
    const outputFieldProperties = outputFieldItems?.["properties"] as
      Record<string, Record<string, unknown>> | undefined;
    expect(outputFieldProperties?.["maxLength"]).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 4000,
    });
  });
});

describe("create_api_key tool schema", () => {
  it("exposes permission preset and scopes inputs", () => {
    const tool = tools.find((candidate) => candidate.name === "create_api_key");
    expect(tool).toBeDefined();

    const properties = tool?.inputSchema.properties;

    expect(properties?.["preset"]).toMatchObject({ type: "string" });
    expect(properties?.["scopes"]).toMatchObject({
      type: "array",
      items: { type: "string" },
    });
    expect(tool?.inputSchema.required).toEqual(["companyId"]);
  });

  it("documents the narrow tag scope on both bulk tag tools", () => {
    for (const toolName of [
      "bulk_add_subscriber_tags",
      "bulk_remove_subscriber_tags",
    ]) {
      const tool = tools.find((candidate) => candidate.name === toolName);
      expect(tool?.description).toContain("subscribers:tag");
    }
  });
});

describe("API key lifecycle tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes metadata-only list and destructive revoke aliases", () => {
    const listTool = tools.find(
      (candidate) => candidate.name === "list_api_keys"
    );
    const revokeTool = tools.find(
      (candidate) => candidate.name === "revoke_api_key"
    );
    const deleteTool = tools.find(
      (candidate) => candidate.name === "delete_api_key"
    );

    expect(listTool?.inputSchema.required).toEqual(["companyId"]);
    expect(listTool?.description).toContain("never returns a plain key");
    expect(listTool?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    for (const tool of [revokeTool, deleteTool]) {
      expect(tool?.inputSchema.required).toEqual(["companyId", "apiKeyId"]);
      expect(tool?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
      });
    }
  });

  it("lists API key metadata for the selected company", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      apiKeys: [
        {
          id: "key_unused",
          name: "Failed SST handoff",
          prefix: "seq_live_X",
          scopes: ["account:read"],
          isCurrent: false,
        },
      ],
    });

    const result = await handleToolCall("list_api_keys", {
      companyId: "company_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/api-keys",
      undefined,
      "company_123"
    );
    expect(result.structuredContent?.["apiKeys"]).toEqual([
      expect.objectContaining({
        id: "key_unused",
        prefix: "seq_live_X",
        isCurrent: false,
      }),
    ]);
  });

  it("updates an API key in place", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      apiKey: {
        id: "key_agent",
        name: "Agent key",
        prefix: "seq_live_A",
        scopes: ["account:read", "subscribers:tag"],
      },
      message: "API key permissions updated.",
    });

    const result = await handleToolCall("update_api_key", {
      companyId: "company_123",
      apiKeyId: "key_agent",
      scopes: ["account:read", "subscribers:tag"],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/api-keys/key_agent",
      { scopes: ["account:read", "subscribers:tag"] },
      "company_123"
    );
  });

  it("rejects API key updates without an update field", async () => {
    const result = await handleToolCall("update_api_key", {
      companyId: "company_123",
      apiKeyId: "key_agent",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at least one of `name`, `preset`, or `scopes`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it.each(["revoke_api_key", "delete_api_key"])(
    "routes %s through the same revoke endpoint",
    async (toolName) => {
      mockApiRequest.mockResolvedValueOnce({
        success: true,
        apiKey: {
          id: "key_unused",
          name: "Failed SST handoff",
          prefix: "seq_live_X",
          isCurrent: false,
        },
        message: "API key revoked successfully.",
      });

      const result = await handleToolCall(toolName, {
        companyId: "company_123",
        apiKeyId: "key_unused",
      });

      expect(result.isError).toBeUndefined();
      expect(mockApiRequest).toHaveBeenCalledWith(
        "DELETE",
        "/api/v1/api-keys/key_unused",
        undefined,
        "company_123"
      );
    }
  );
});

describe("read-only audit tools", () => {
  beforeEach(() => {
    mockApiRequest.mockReset();
  });

  it("lists active integrations without leaking credentials", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      integrations: [
        {
          id: "int_1",
          provider: "shopify",
          providerAccountId: "acme.myshopify.com",
          isActive: true,
          syncStatus: "idle",
          details: { shopName: "Acme" },
        },
      ],
    });

    const result = await handleToolCall("list_integrations", {
      companyId: "company_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/integrations",
      undefined,
      "company_123"
    );
    expect(result.structuredContent?.["integrations"]).toEqual([
      expect.objectContaining({ provider: "shopify" }),
    ]);
  });

  it("passes includeInactive through as a query parameter", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, integrations: [] });

    await handleToolCall("list_integrations", {
      companyId: "company_123",
      includeInactive: true,
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/integrations?includeInactive=true",
      undefined,
      "company_123"
    );
  });

  it("lists sender and reply profiles", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      senderProfiles: [{ id: "sp_1", email: "hi@acme.com", canSend: true }],
      replyProfiles: [],
      defaultSenderProfileId: "sp_1",
      defaultReplyProfileId: null,
    });

    const result = await handleToolCall("list_sender_profiles", {
      companyId: "company_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/sender-profiles",
      undefined,
      "company_123"
    );
    expect(result.structuredContent?.["defaultSenderProfileId"]).toBe("sp_1");
  });

  it("renames a sender profile", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      senderProfile: {
        id: "sp_1",
        name: "SnapCount",
        email: "hi@snapcount.app",
        isDefault: true,
      },
      renamed: true,
    });

    const result = await handleToolCall("update_sender_profile", {
      profileId: "sp_1",
      name: "SnapCount",
      companyId: "company_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/sender-profiles/sp_1",
      { name: "SnapCount" },
      "company_123"
    );
    expect(result.structuredContent?.["renamed"]).toBe(true);
  });

  // Profile IDs are opaque cuids with no type prefix, so the caller says which
  // list the ID came from rather than the handler guessing.
  it("routes update_sender_profile to the reply route when type is reply", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      replyProfile: {
        id: "rp_1",
        name: "SnapCount",
        email: "support@snapcount.app",
        isDefault: false,
      },
      renamed: true,
    });

    const result = await handleToolCall("update_sender_profile", {
      profileId: "rp_1",
      name: "SnapCount",
      type: "reply",
      companyId: "company_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/reply-profiles/rp_1",
      { name: "SnapCount" },
      "company_123"
    );
  });

  it("deletes a sender profile", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      deletedSenderProfileId: "sp_1",
      fallbackSenderProfileId: "sp_2",
      message: "Sender profile deleted.",
    });

    const result = await handleToolCall("delete_sender_profile", {
      profileId: "sp_1",
      companyId: "company_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/sender-profiles/sp_1",
      undefined,
      "company_123"
    );
    expect(result.structuredContent?.["fallbackSenderProfileId"]).toBe("sp_2");
  });

  it("escapes sender profile IDs before deletion", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      deletedSenderProfileId: "weird id/../x",
      fallbackSenderProfileId: null,
      message: "Sender profile deleted.",
    });

    await handleToolCall("delete_sender_profile", {
      profileId: "weird id/../x",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/sender-profiles/weird%20id%2F..%2Fx",
      undefined,
      undefined
    );
  });

  it("gets company sending status with the selected company override", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      status: "paused",
      pauseReason: "Permanent-bounce rate exceeded the threshold",
      pauseReasonKind: "high_hard_bounce_rate",
      selfResume: { canSelfResume: true },
      senderHealth: {
        scopedSent: 1,
        bounceScopedSent: 1,
        complaintScopedSent: 2,
      },
      metricsWindow: { kind: "all_time_since_reset", expiresAt: null },
      remediation: { steps: ["Clean the list."] },
    });

    const result = await handleToolCall("get_sending_status", {
      companyId: "company_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/sending-status",
      undefined,
      "company_123"
    );
    expect(
      (result.structuredContent?.["senderHealth"] as Record<string, unknown>)[
        "complaintScopedSent"
      ]
    ).toBe(2);
  });

  it("forwards the explicit list-cleanup confirmation when resuming sending", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      resumed: true,
      message: "Sending resumed.",
      status: "active",
      selfResume: { canSelfResume: false },
      metricsWindow: { kind: "all_time_since_reset", expiresAt: null },
      remediation: { steps: ["Keep suppressions in place."] },
    });

    const result = await handleToolCall("resume_sending", {
      companyId: "company_123",
      listSanitizationConfirmed: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sending-status/resume",
      { listSanitizationConfirmed: true },
      "company_123"
    );
  });

  it("gets, sets and clears the frequency cap", async () => {
    mockApiRequest
      .mockResolvedValueOnce({ success: true, frequencyCap: null })
      .mockResolvedValueOnce({
        success: true,
        frequencyCap: { maxEmails: 2, windowHours: 24 },
      })
      .mockResolvedValueOnce({ success: true, frequencyCap: null });

    const read = await handleToolCall("get_frequency_cap", {
      companyId: "company_123",
    });
    const set = await handleToolCall("set_frequency_cap", {
      companyId: "company_123",
      maxEmails: 2,
      windowHours: 24,
    });
    const cleared = await handleToolCall("clear_frequency_cap", {
      companyId: "company_123",
    });

    expect(read.isError).toBeUndefined();
    expect(read.structuredContent?.["frequencyCap"]).toBeNull();
    expect(set.isError).toBeUndefined();
    expect(set.structuredContent?.["frequencyCap"]).toEqual({
      maxEmails: 2,
      windowHours: 24,
    });
    expect(cleared.isError).toBeUndefined();
    expect(mockApiRequest.mock.calls.slice(-3)).toEqual([
      ["GET", "/api/v1/frequency-cap", undefined, "company_123"],
      [
        "PUT",
        "/api/v1/frequency-cap",
        { maxEmails: 2, windowHours: 24 },
        "company_123",
      ],
      ["DELETE", "/api/v1/frequency-cap", undefined, "company_123"],
    ]);
  });

  it("gets and updates the public archive", async () => {
    mockApiRequest
      .mockResolvedValueOnce({
        success: true,
        publicArchive: {
          enabled: false,
          url: "https://sequenzy.com/lp/archive/company_123",
          rssUrl: "https://sequenzy.com/lp/archive/company_123/rss.xml",
        },
      })
      .mockResolvedValueOnce({
        success: true,
        publicArchive: {
          enabled: true,
          url: "https://sequenzy.com/lp/archive/company_123",
          rssUrl: "https://sequenzy.com/lp/archive/company_123/rss.xml",
        },
      });

    const read = await handleToolCall("get_public_archive", {
      companyId: "company_123",
    });
    const updated = await handleToolCall("update_public_archive", {
      companyId: "company_123",
      enabled: true,
    });

    expect(read.isError).toBeUndefined();
    expect(read.structuredContent?.["publicArchive"]).toEqual({
      enabled: false,
      url: "https://sequenzy.com/lp/archive/company_123",
      rssUrl: "https://sequenzy.com/lp/archive/company_123/rss.xml",
    });
    expect(updated.isError).toBeUndefined();
    expect(updated.structuredContent?.["publicArchive"]).toEqual({
      enabled: true,
      url: "https://sequenzy.com/lp/archive/company_123",
      rssUrl: "https://sequenzy.com/lp/archive/company_123/rss.xml",
    });
    expect(mockApiRequest.mock.calls.slice(-2)).toEqual([
      ["GET", "/api/v1/public-archive", undefined, "company_123"],
      ["PATCH", "/api/v1/public-archive", { enabled: true }, "company_123"],
    ]);
  });

  it("disables the public archive", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      publicArchive: {
        enabled: false,
        url: "https://sequenzy.com/lp/archive/company_123",
        rssUrl: "https://sequenzy.com/lp/archive/company_123/rss.xml",
      },
    });

    const result = await handleToolCall("update_public_archive", {
      enabled: false,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/public-archive",
      { enabled: false },
      undefined
    );
  });

  it("rejects a public archive update without boolean enabled", async () => {
    const result = await handleToolCall("update_public_archive", {
      companyId: "company_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`enabled` must be true or false when calling `update_public_archive`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("gets tracking settings", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      tracking: { openTrackingEnabled: true, clickTrackingEnabled: false },
      autoUtm: { enabled: false, settings: {} },
      trackingDomain: null,
      replyTracking: { inboundEmailEnabled: false },
    });

    const result = await handleToolCall("get_tracking_settings", {
      companyId: "company_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/tracking-settings",
      undefined,
      "company_123"
    );
    expect(result.structuredContent?.["trackingDomain"]).toBeNull();
  });

  it("updates tracking settings", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      message: "Updated tracking settings: openTrackingEnabled.",
      tracking: { openTrackingEnabled: false, clickTrackingEnabled: false },
      autoUtm: { enabled: false, settings: {} },
      trackingDomain: null,
      replyTracking: { inboundEmailEnabled: false },
    });

    const result = await handleToolCall("update_tracking_settings", {
      companyId: "company_123",
      openTrackingEnabled: false,
      clickTrackingEnabled: false,
      unsubscribeTrackingEnabled: false,
      emailContentStorageEnabled: false,
      transactionalOpenTrackingEnabled: false,
      transactionalClickTrackingEnabled: false,
      transactionalReplyTrackingEnabled: false,
      autoUtmSettings: { source: "newsletter", term: null },
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/tracking-settings",
      {
        openTrackingEnabled: false,
        clickTrackingEnabled: false,
        unsubscribeTrackingEnabled: false,
        emailContentStorageEnabled: false,
        transactionalOpenTrackingEnabled: false,
        transactionalClickTrackingEnabled: false,
        transactionalReplyTrackingEnabled: false,
        autoUtmSettings: { source: "newsletter", term: null },
      },
      "company_123"
    );
    expect(result.structuredContent?.["message"]).toBe(
      "Updated tracking settings: openTrackingEnabled."
    );
  });

  it("publishes Transactional API defaults on update_tracking_settings", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "update_tracking_settings"
    );
    const inputSchema = tool?.inputSchema as
      { properties?: Record<string, unknown> } | undefined;

    expect(inputSchema?.properties).toHaveProperty(
      "transactionalOpenTrackingEnabled"
    );
    expect(inputSchema?.properties).toHaveProperty(
      "transactionalClickTrackingEnabled"
    );
    expect(inputSchema?.properties).toHaveProperty(
      "transactionalReplyTrackingEnabled"
    );
  });

  it("exposes and forwards signup blocklists, including an explicit clear", async () => {
    const tool = tools.find(
      (candidate) => candidate.name === "update_tracking_settings"
    );
    expect(tool?.inputSchema.properties).toMatchObject({
      blockedSignupCountries: { type: "array" },
      blockedSignupDomains: { type: "array" },
    });
    const consent = {
      blockedSignupDomains: ["rival.com"],
      blockedSignupCountries: [],
    };
    mockApiRequest.mockResolvedValueOnce({ success: true, consent });
    const result = await handleToolCall("update_tracking_settings", {
      companyId: "company_123",
      ...consent,
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/tracking-settings",
      consent,
      "company_123"
    );
    expect(result.structuredContent?.["consent"]).toEqual(consent);
    expect(
      (
        await handleToolCall("update_tracking_settings", {
          companyId: "company_123",
          blockedSignupCountries: "US",
        })
      ).isError
    ).toBe(true);
  });

  it("accepts only booleans for one-click confirmation and forwards false", async () => {
    expect(
      tools.find((tool) => tool.name === "update_tracking_settings")
        ?.inputSchema.properties
    ).toMatchObject({ doubleOptInOneClick: { type: "boolean" } });
    const args = { companyId: "company_123", doubleOptInOneClick: false };
    const invalid = await handleToolCall("update_tracking_settings", {
      ...args,
      doubleOptInOneClick: "false",
    });
    expect(invalid.isError).toBe(true);
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      consent: { doubleOptInOneClick: false },
    });
    await handleToolCall("update_tracking_settings", args);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/tracking-settings",
      { doubleOptInOneClick: false },
      "company_123"
    );
  });

  it("forwards doubleOptInEnabled and surfaces the consent block", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      message: "Updated tracking settings: doubleOptInEnabled.",
      tracking: { openTrackingEnabled: true, clickTrackingEnabled: true },
      consent: { doubleOptInEnabled: true, doubleOptInEmailId: "email_1" },
      autoUtm: { enabled: false, settings: {} },
      trackingDomain: null,
      replyTracking: { inboundEmailEnabled: false },
    });

    const result = await handleToolCall("update_tracking_settings", {
      companyId: "company_123",
      doubleOptInEnabled: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/tracking-settings",
      { doubleOptInEnabled: true },
      "company_123"
    );
    expect(result.structuredContent?.["consent"]).toEqual({
      doubleOptInEnabled: true,
      doubleOptInEmailId: "email_1",
    });
  });

  it("rejects a non-boolean doubleOptInEnabled", async () => {
    const result = await handleToolCall("update_tracking_settings", {
      companyId: "company_123",
      doubleOptInEnabled: "on",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("`doubleOptInEnabled`");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects tracking settings updates with no editable field", async () => {
    const result = await handleToolCall("update_tracking_settings", {
      companyId: "company_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Provide at least one of");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects reply-tracking fields on update_tracking_settings", async () => {
    // Reply tracking is owned by update_company; silently dropping it here
    // would read as a successful opt-out.
    const result = await handleToolCall("update_tracking_settings", {
      companyId: "company_123",
      replyTrackingEnabled: false,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("`replyTrackingEnabled`");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects an out-of-range attribution window", async () => {
    const result = await handleToolCall("update_tracking_settings", {
      companyId: "company_123",
      defaultAttributionWindowHours: 5000,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("defaultAttributionWindowHours");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("resolves a campaign audience with a recipient count", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaignId: "camp_1",
      campaignName: "Launch",
      status: "scheduled",
      audience: {
        type: "lists",
        summary: "Subscribers on lists Newsletter. 42 recipient(s) match.",
        isUnset: false,
        lists: [{ id: "list_1", name: "Newsletter", missing: false }],
      },
      recipientCount: 42,
    });

    const result = await handleToolCall("get_campaign_audience", {
      companyId: "company_123",
      campaignId: "camp_1",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/campaigns/camp_1/audience",
      undefined,
      "company_123"
    );
    expect(result.structuredContent?.["recipientCount"]).toBe(42);
  });
});

describe("nullable structured output", () => {
  // MCP clients reject a tool call whose structuredContent fails its
  // outputSchema. The TypeScript SDK compiles the schema with ajv, so validate
  // through the SDK's own validator rather than re-deriving the rules here.
  const validator = new AjvJsonSchemaValidator();

  function validateStructuredContent(
    toolName: string,
    structuredContent: Record<string, unknown>
  ) {
    const tool = tools.find((candidate) => candidate.name === toolName);
    if (!tool?.outputSchema) {
      throw new Error(`Tool ${toolName} has no output schema`);
    }
    return validator.getValidator(tool.outputSchema as never)(
      structuredContent
    );
  }

  it("accepts a company with no dedicated tracking domain", () => {
    // The common case: most companies use the shared Sequenzy tracking domain.
    const result = validateStructuredContent("get_tracking_settings", {
      success: true,
      tracking: { openTrackingEnabled: true, clickTrackingEnabled: true },
      autoUtm: { enabled: false, settings: {} },
      trackingDomain: null,
      replyTracking: { inboundEmailEnabled: false },
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  it("accepts an account with no default sender or reply profile", () => {
    const result = validateStructuredContent("list_sender_profiles", {
      success: true,
      senderProfiles: [],
      replyProfiles: [],
      defaultSenderProfileId: null,
      defaultReplyProfileId: null,
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  it("accepts an email client breakdown for a campaign", () => {
    const result = validateStructuredContent("get_email_client_stats", {
      success: true,
      campaignId: "camp_1",
      totalOpens: 4,
      privacyProxyOpens: 3,
      clients: [{ key: "gmail", label: "Gmail", opens: 4, share: 100 }],
      devices: [{ key: "unknown", label: "Unknown", opens: 4, share: 100 }],
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  it("accepts a company-wide link click breakdown", () => {
    const result = validateStructuredContent("get_link_click_stats", {
      success: true,
      period: "30d",
      totalClicks: 4,
      totalLinks: 1,
      links: [
        {
          url: "https://example.com/pricing",
          clicks: 4,
          uniqueClicks: 3,
          share: 100,
        },
      ],
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  it("accepts A/B stats whose significance is not yet measurable", () => {
    const result = validateStructuredContent("get_ab_test_stats", {
      success: true,
      abTestId: "ab_1",
      stats: { sent: 20 },
      variants: [{ id: "var_a", label: "A", stats: { sent: 20 } }],
      significance: {
        metric: "open_rate",
        status: "insufficient_data",
        confidenceLevel: 0.95,
        leaderVariantId: null,
        leaderVariantLabel: null,
        confidence: null,
        pValue: null,
        relativeLift: null,
      },
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  it("accepts a campaign whose targeting has never been set", () => {
    const result = validateStructuredContent("get_campaign_audience", {
      success: true,
      campaignId: "camp_1",
      campaignName: "Launch",
      status: "draft",
      audience: { type: "unset", isUnset: true },
      recipientCount: 1284,
      targetLists: null,
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  // The default listing (active and waiting) sends `failedReason: null` on every
  // row, and a contact with no stored name sends null for the name fields too.
  // Declaring any of them as a plain string makes ajv reject the whole tool call,
  // so the diagnostic field would break the listing it was added to.
  it("accepts a waiting enrollment with no failure reason and no name", () => {
    const result = validateStructuredContent("list_sequence_enrollments", {
      success: true,
      sequenceId: "seq_abc123",
      sequenceName: "Onboarding",
      statuses: ["active", "waiting"],
      stopCondition: {
        type: "event_received",
        value: "onboarding.completed",
        matchConfig: {
          mode: "event_property_filter",
          propertyFilters: [{ path: "plan", operator: "equals", value: "pro" }],
        },
      },
      stopConditionMatchEvaluatedCount: 1,
      enrollments: [
        {
          enrollmentId: "tok_abc123",
          sequenceId: "seq_abc123",
          subscriberId: "sub_abc123",
          email: null,
          firstName: null,
          lastName: null,
          subscriberStatus: null,
          status: "waiting",
          currentNodeId: "node_wave_1",
          currentNodeMissing: false,
          enrollmentKey: "__default__",
          enrollmentStartedAt: "2026-01-01T00:00:00.000Z",
          waitUntil: null,
          lastUpdatedAt: "2026-01-01T00:00:00.000Z",
          failedReason: null,
          stopConditionMatches: true,
          stopConditionMatchReason: "Subscriber received a matching stop event",
        },
      ],
      pagination: {
        limit: 50,
        offset: 0,
        count: 1,
        total: 1,
        hasMore: false,
      },
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  it("accepts a sequence enrollment history payload", () => {
    const result = validateStructuredContent("get_sequence_enrollment", {
      success: true,
      sequenceId: "seq_abc123",
      sequenceName: "Activation",
      stopCondition: { type: "none", value: null, matchConfig: null },
      historySource: "node_events",
      enrollment: {
        enrollmentId: "tok_abc123",
        sequenceId: "seq_abc123",
        subscriberId: "sub_abc123",
        status: "completed",
        currentNodeId: "node_complete",
        currentNodeMissing: false,
        enrollmentStartedAt: "2026-01-01T00:00:00.000Z",
        enteredVia: {
          kind: "event",
          value: "producer.activation.needed",
          name: null,
          description: 'Event "producer.activation.needed"',
        },
        entryContext: {
          triggerType: "event_received",
          eventId: "evt_1",
          eventName: "producer.activation.needed",
          hasEventProperties: true,
          eventPropertyKeys: ["catalogueStage"],
          hasFieldSnapshots: false,
          fieldSnapshotKeys: [],
        },
        branchDecisions: [],
        branchDecisionCount: 0,
        branchDecisionsTruncated: false,
      },
      nodeHistory: [
        {
          nodeId: "node_branch",
          eventType: "completed",
          eventTime: "2026-08-22T00:00:01.234Z",
          branchDecision: { selectedPath: "else" },
        },
      ],
      nodeHistoryTruncated: false,
      nodeHistoryLimit: 200,
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  it("accepts realignment output with no sequence-level sending window", () => {
    const result = validateStructuredContent("realign_sequence_enrollments", {
      success: true,
      sequenceId: "seq_abc123",
      dryRun: true,
      sendingWindow: null,
      scannedCount: 1,
      realignedCount: 1,
      unchangedCount: 0,
      unchangedReasons: {},
      requeueFailedCount: 0,
      changes: [],
      hasMore: false,
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  it("accepts a queued applied realignment output", () => {
    const result = validateStructuredContent("realign_sequence_enrollments", {
      success: true,
      sequenceId: "seq_abc123",
      dryRun: false,
      status: "queued",
      jobId: "job_abc123",
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  it("accepts a failed enrollment carrying its reason", () => {
    const result = validateStructuredContent("list_sequence_enrollments", {
      success: true,
      sequenceId: "seq_abc123",
      sequenceName: "Onboarding",
      statuses: ["failed"],
      enrollments: [
        {
          enrollmentId: "tok_failed",
          sequenceId: "seq_abc123",
          subscriberId: "sub_abc123",
          email: "customer@example.com",
          firstName: "Wanda",
          lastName: "Waiter",
          subscriberStatus: "active",
          status: "failed",
          currentNodeId: "node_welcome",
          currentNodeMissing: false,
          enrollmentKey: "__default__",
          enrollmentStartedAt: "2026-01-01T00:00:00.000Z",
          waitUntil: null,
          lastUpdatedAt: "2026-01-01T00:00:00.000Z",
          failedReason:
            "undefined is not an object (evaluating 'block.text.replace')",
        },
      ],
      pagination: {
        limit: 50,
        offset: 0,
        count: 1,
        total: 1,
        hasMore: false,
      },
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.valid).toBe(true);
  });

  it("still rejects a wrongly typed value in a nullable field", () => {
    const result = validateStructuredContent("get_tracking_settings", {
      success: true,
      trackingDomain: "links.acme.com",
    });

    expect(result.valid).toBe(false);
  });

  // This package ships independently of the API, so between publishing it and
  // deploying the API the listing still answers without `failedReason`. A schema
  // that required the key would reject the whole tool call for that window.
  it("accepts an enrollment from an API that does not send failedReason yet", () => {
    const result = validateStructuredContent("list_sequence_enrollments", {
      success: true,
      sequenceId: "seq_abc123",
      sequenceName: "Onboarding",
      statuses: ["active", "waiting"],
      enrollments: [
        {
          enrollmentId: "tok_abc123",
          sequenceId: "seq_abc123",
          subscriberId: "sub_abc123",
          email: "customer@example.com",
          status: "waiting",
          currentNodeId: "node_wave_1",
          currentNodeMissing: false,
          enrollmentKey: "__default__",
          enrollmentStartedAt: "2026-01-01T00:00:00.000Z",
          waitUntil: null,
          lastUpdatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      pagination: {
        limit: 50,
        offset: 0,
        count: 1,
        total: 1,
        hasMore: false,
      },
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.valid).toBe(true);
  });
});

describe("template master flags", () => {
  beforeEach(() => {
    mockApiRequest.mockReset();
    mockApiRequest.mockResolvedValue({ success: true });
  });

  it.each([true, false])(
    "forwards the isTemplate=%s list filter",
    async (isTemplate) => {
      const result = await handleToolCall("list_templates", { isTemplate });

      expect(result.isError).toBeUndefined();
      expect(mockApiRequest).toHaveBeenCalledWith(
        "GET",
        `/api/v1/templates?isTemplate=${isTemplate}`,
        undefined,
        undefined
      );
    }
  );

  it.each([true, false])(
    "allows isTemplate=%s as the only template update",
    async (isTemplate) => {
      const result = await handleToolCall("update_template", {
        templateId: "tmpl_123",
        isTemplate,
      });

      expect(result.isError).toBeUndefined();
      expect(mockApiRequest).toHaveBeenCalledWith(
        "PUT",
        "/api/v1/templates/tmpl_123",
        { templateId: "tmpl_123", isTemplate },
        undefined
      );
    }
  );

  it("forwards the master flag when creating a template", async () => {
    const result = await handleToolCall("create_template", {
      name: "Master design",
      subject: "Welcome",
      blocks: [],
      isTemplate: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/templates",
      {
        name: "Master design",
        subject: "Welcome",
        blocks: [],
        isTemplate: true,
      },
      undefined
    );
  });
});

describe("update_template tool validation", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("requires at least one supported update field in the published schema", () => {
    const updateTemplateTool = tools.find(
      (tool) => tool.name === "update_template"
    );
    const inputSchema = updateTemplateTool?.inputSchema as
      | {
          required?: string[];
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["templateId"]);
    expect(inputSchema?.additionalProperties).toBe(false);
    expect(inputSchema?.properties).toBeDefined();
    expect(inputSchema?.properties).toHaveProperty("name");
    expect(inputSchema?.properties).toHaveProperty("subject");
    expect(inputSchema?.properties).toHaveProperty("previewText");
    expect(inputSchema?.properties).toHaveProperty("html");
    expect(inputSchema?.properties).toHaveProperty("blocks");
    expect(inputSchema?.properties).toHaveProperty("labels");
    expect(inputSchema?.properties).toHaveProperty("isTemplate");
  });

  it("rejects update_template calls that omit all supported update fields", async () => {
    const result = await handleToolCall("update_template", {
      templateId: "tmpl_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain(
      "Provide at least one of `name`, `subject`, `previewText`, `html`, `blocks`, `labels`, or `isTemplate` when calling `update_template`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects unsupported update_template fields before hitting the API", async () => {
    const result = await handleToolCall("update_template", {
      templateId: "tmpl_123",
      subject: "Updated subject",
      unknown: [],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain("Unsupported field: `unknown`.");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("allows previewText as the only update_template field", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      template: {
        id: "tmpl_123",
        name: "Welcome",
        subject: "Hello",
        previewText: "A warmer inbox preview",
        labels: [],
      },
    });

    const result = await handleToolCall("update_template", {
      templateId: "tmpl_123",
      previewText: "A warmer inbox preview",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/templates/tmpl_123",
      {
        templateId: "tmpl_123",
        previewText: "A warmer inbox preview",
      },
      undefined
    );
  });

  it("rejects mixed html and blocks content in update_template", async () => {
    const result = await handleToolCall("update_template", {
      templateId: "tmpl_123",
      html: "<p>Hello</p>",
      blocks: [],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `html` or `blocks` when calling `update_template`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("allows labels as the only update_template field", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      template: {
        id: "tmpl_123",
        name: "Welcome",
        subject: "Hello",
        labels: ["edm"],
      },
    });

    const result = await handleToolCall("update_template", {
      templateId: "tmpl_123",
      labels: ["edm"],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/templates/tmpl_123",
      {
        templateId: "tmpl_123",
        labels: ["edm"],
      },
      undefined
    );
  });
});

describe("template localization tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes conservative schemas for setting and syncing localizations", () => {
    const setTool = tools.find(
      (tool) => tool.name === "set_template_localization"
    );
    const syncTool = tools.find(
      (tool) => tool.name === "sync_template_localizations"
    );

    expect(setTool?.inputSchema.required).toEqual([
      "templateId",
      "locale",
      "subject",
    ]);
    expect(setTool?.inputSchema.additionalProperties).toBe(false);
    expect(setTool?.inputSchema.properties).toHaveProperty("html");
    expect(setTool?.inputSchema.properties).toHaveProperty("blocks");
    expect(syncTool?.inputSchema.required).toEqual(["templateId"]);
    expect(syncTool?.inputSchema.additionalProperties).toBe(false);
    expect(syncTool?.inputSchema.properties).toHaveProperty("locales");
    expect(syncTool?.inputSchema.properties).toHaveProperty("skipEdited");
    expect(setTool?.inputSchema.properties).toHaveProperty("keepEdits");
  });

  it("sets a caller-supplied template localization", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      templateId: "tmpl_123",
      localization: {
        locale: "es",
        status: "synced",
        subject: "Hola",
        previewText: "Bienvenido",
        blocks: [],
      },
    });

    const result = await handleToolCall("set_template_localization", {
      companyId: "comp_123",
      templateId: "tmpl_123",
      locale: "es",
      subject: "Hola",
      previewText: "Bienvenido",
      html: "<p>Hola</p>",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/templates/tmpl_123/localizations/es",
      {
        subject: "Hola",
        previewText: "Bienvenido",
        html: "<p>Hola</p>",
      },
      "comp_123"
    );
    expect(result.structuredContent?.["appUrls"]).toMatchObject({
      email: "https://sequenzy.com/dashboard/company/comp_123/emails/tmpl_123",
    });
  });

  it("rejects missing or mixed localization content before hitting the API", async () => {
    const missingResult = await handleToolCall("set_template_localization", {
      templateId: "tmpl_123",
      locale: "es",
      subject: "Hola",
    });
    const mixedResult = await handleToolCall("set_template_localization", {
      templateId: "tmpl_123",
      locale: "es",
      subject: "Hola",
      html: "<p>Hola</p>",
      blocks: [],
    });

    expect(missingResult.isError).toBe(true);
    expect(missingResult.content[0]?.text).toContain(
      "Provide either `html` or `blocks` when calling `set_template_localization`."
    );
    expect(mixedResult.isError).toBe(true);
    expect(mixedResult.content[0]?.text).toContain(
      "Provide either `html` or `blocks` when calling `set_template_localization`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("syncs selected template locales", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      templateId: "tmpl_123",
      queuedLocales: ["es", "fr"],
      queuedVariantCount: 2,
    });

    const result = await handleToolCall("sync_template_localizations", {
      companyId: "comp_123",
      templateId: "tmpl_123",
      locales: ["es", "fr"],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/templates/tmpl_123/localizations/sync",
      { locales: ["es", "fr"] },
      "comp_123"
    );
  });

  it("omits locales to sync every enabled non-primary locale", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      templateId: "tmpl_123",
      queuedLocales: ["es"],
      queuedVariantCount: 1,
    });

    const result = await handleToolCall("sync_template_localizations", {
      templateId: "tmpl_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/templates/tmpl_123/localizations/sync",
      {},
      undefined
    );
  });

  it("rejects invalid locale arrays before syncing", async () => {
    const result = await handleToolCall("sync_template_localizations", {
      templateId: "tmpl_123",
      locales: ["es", ""],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`locales` must contain at least one non-empty locale string when calling `sync_template_localizations`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards keepEdits only when protecting a translation", async () => {
    mockApiRequest.mockResolvedValue({ success: true, templateId: "tmpl_123" });

    await handleToolCall("set_template_localization", {
      templateId: "tmpl_123",
      locale: "es",
      subject: "Hola",
      html: "<p>Hola</p>",
      keepEdits: true,
    });
    await handleToolCall("set_template_localization", {
      templateId: "tmpl_123",
      locale: "es",
      subject: "Hola",
      html: "<p>Hola</p>",
      keepEdits: false,
    });

    const putBodies = mockApiRequest.mock.calls
      .filter((call) => call[0] === "PUT")
      .map((call) => call[2]);

    expect(putBodies[0]).toEqual({
      subject: "Hola",
      html: "<p>Hola</p>",
      keepEdits: true,
    });
    // The request shape from before the option existed.
    expect(putBodies[1]).toEqual({
      subject: "Hola",
      html: "<p>Hola</p>",
    });
  });

  it("rejects a non-boolean keepEdits", async () => {
    const result = await handleToolCall("set_template_localization", {
      templateId: "tmpl_123",
      locale: "es",
      subject: "Hola",
      html: "<p>Hola</p>",
      keepEdits: "yes",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`keepEdits` must be a boolean when calling `set_template_localization`."
    );
  });

  it("forwards skipEdited so edited translations are kept", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      templateId: "tmpl_123",
      queuedLocales: ["es"],
      queuedVariantCount: 1,
      skippedLocales: ["fr"],
    });

    const result = await handleToolCall("sync_template_localizations", {
      templateId: "tmpl_123",
      skipEdited: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/templates/tmpl_123/localizations/sync",
      { skipEdited: true },
      undefined
    );
  });

  it("rejects a non-boolean skipEdited before syncing", async () => {
    const result = await handleToolCall("sync_template_localizations", {
      templateId: "tmpl_123",
      skipEdited: "yes",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`skipEdited` must be a boolean when calling `sync_template_localizations`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("company-wide template translation tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes plain object schemas for both tools", () => {
    for (const name of [
      "get_template_localization_coverage",
      "translate_missing_template_localizations",
    ]) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool?.inputSchema.type).toBe("object");
      expect(tool?.inputSchema.required).toBeUndefined();
      expect(Object.keys(tool?.inputSchema.properties ?? {})).toContain(
        "companyId"
      );
    }
  });

  it("reads translation coverage for the company", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      primaryLocale: "en",
      totalEmails: 3,
      sequenceEmails: 2,
      transactionalEmails: 1,
      locales: [],
    });

    const result = await handleToolCall("get_template_localization_coverage", {
      companyId: "comp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/templates/localizations/coverage",
      undefined,
      "comp_123"
    );
  });

  it("translates missing emails into selected locales", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      locales: ["fr"],
      queuedEmails: 2,
      queuedTranslations: 2,
    });

    const result = await handleToolCall(
      "translate_missing_template_localizations",
      { companyId: "comp_123", locales: [" fr "] }
    );

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/templates/localizations/translate-missing",
      { locales: ["fr"] },
      "comp_123"
    );
  });

  it("omits locales to translate into every language", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      locales: ["de", "fr"],
      queuedEmails: 0,
      queuedTranslations: 0,
    });

    await handleToolCall("translate_missing_template_localizations", {});

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/templates/localizations/translate-missing",
      {},
      undefined
    );
  });

  it("rejects empty locale lists and unknown fields before calling the API", async () => {
    const emptyLocales = await handleToolCall(
      "translate_missing_template_localizations",
      { locales: [] }
    );
    expect(emptyLocales.isError).toBe(true);
    expect(emptyLocales.content[0]?.text).toContain(
      "`locales` must contain at least one non-empty locale string when calling `translate_missing_template_localizations`."
    );

    const unknownField = await handleToolCall(
      "translate_missing_template_localizations",
      { templateId: "tmpl_123" }
    );
    expect(unknownField.isError).toBe(true);
    expect(unknownField.content[0]?.text).toContain(
      "Unsupported field: `templateId`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("update_company tool validation", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes an update_company tool with editable product info fields", () => {
    const updateCompanyTool = tools.find(
      (tool) => tool.name === "update_company"
    );
    const inputSchema = updateCompanyTool?.inputSchema as
      | {
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(updateCompanyTool).toBeDefined();
    expect(inputSchema?.additionalProperties).toBeUndefined();
    expect(inputSchema?.properties).toHaveProperty("primaryColor");
    expect(inputSchema?.properties).toHaveProperty("emailTheme");
    expect(JSON.stringify(inputSchema?.properties?.["emailTheme"])).toContain(
      '"buttonRadius"'
    );
    expect(inputSchema?.properties).toHaveProperty("companyContext");
    expect(inputSchema?.properties).toHaveProperty("toneVoice");
    expect(inputSchema?.properties).toHaveProperty("valueProps");
    expect(inputSchema?.properties).toHaveProperty("fromEmail");
    expect(inputSchema?.properties).toHaveProperty("replyTo");
    expect(inputSchema?.properties).toHaveProperty("replyTrackingEnabled");
    expect(inputSchema?.properties).toHaveProperty("replyTrackingDomainMode");
    expect(inputSchema?.properties).toHaveProperty("forwardReplies");
    expect(inputSchema?.properties).toHaveProperty("defaultSubscriberListIds");
    expect(updateCompanyTool?.description).toContain("write path");
    expect(updateCompanyTool?.description).toContain("not 'no lists'");
    expect(updateCompanyTool?.description).toContain(
      "PostHog history imports always create contacts without list memberships"
    );
  });

  it("tells agents that a JSON null is every list and that update_company writes it", () => {
    const getCompanyTool = tools.find((tool) => tool.name === "get_company");
    const setTargetingTool = tools.find(
      (tool) => tool.name === "set_integration_list_targeting"
    );

    expect(getCompanyTool?.description).toContain("not an empty selection");
    expect(getCompanyTool?.description).toContain("update_company");
    expect(getCompanyTool?.description).toContain("emailBranding");
    expect(getCompanyTool?.description).toContain("existing live sequences");
    expect(getCompanyTool?.description).toContain(
      "PostHog history imports are different"
    );
    expect(getCompanyTool?.description).toContain(
      "Send Time Optimization is not a company or sequence setting"
    );
    expect(setTargetingTool?.description).toContain("Dodo Payments");
    expect(setTargetingTool?.description).toContain("PostHog");
    expect(setTargetingTool?.description).toContain("defaultSubscriberListIds");
    expect(setTargetingTool?.description).toContain(
      "PostHog history imports are an exception"
    );
  });

  it("returns effective email branding status and the subscription handoff", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      company: {
        id: "company_123",
        name: "RS Works",
        emailBranding: {
          visible: true,
          removalEntitled: false,
          reason: "free_plan",
          managedBy: "owner_subscription",
          removalAction: "upgrade",
          subscriptionTier: null,
          subscriptionStatus: null,
          subscriptionUrl:
            "https://sequenzy.com/dashboard/company/company_123/account?tab=subscription",
        },
      },
    });

    const result = await handleToolCall("get_company", {
      companyId: "company_123",
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["company"]).toMatchObject({
      emailBranding: {
        visible: true,
        reason: "free_plan",
        removalAction: "upgrade",
      },
      subscriptionUrl:
        "https://sequenzy.com/dashboard/company/company_123/account?tab=subscription",
    });
    expect(result.structuredContent?.["appUrls"]).toMatchObject({
      subscription:
        "https://sequenzy.com/dashboard/company/company_123/account?tab=subscription",
    });
  });

  // The workspace default lists were previously unreachable from MCP, so an
  // agent could see that an integration's contacts "follow the workspace
  // default lists" and still have no way to read or change them.
  it("passes defaultSubscriberListIds through to the company PATCH API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      company: { id: "company_123", defaultSubscriberListIds: ["list_abc"] },
    });

    const result = await handleToolCall("update_company", {
      companyId: "company_123",
      defaultSubscriberListIds: ["list_abc"],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      { defaultSubscriberListIds: ["list_abc"] }
    );
  });

  it("keeps null and [] distinct for defaultSubscriberListIds", async () => {
    // null = every current and future list. It must survive as an explicit
    // null rather than being dropped as "no value supplied".
    mockApiRequest.mockResolvedValueOnce({ success: true, company: {} });
    await handleToolCall("update_company", {
      companyId: "company_123",
      defaultSubscriberListIds: null,
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      { defaultSubscriberListIds: null }
    );

    // [] = no list at all, which is the opposite of null.
    mockApiRequest.mockResolvedValueOnce({ success: true, company: {} });
    await handleToolCall("update_company", {
      companyId: "company_123",
      defaultSubscriberListIds: [],
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      { defaultSubscriberListIds: [] }
    );
  });

  it("rejects malformed defaultSubscriberListIds values", async () => {
    const notAnArray = await handleToolCall("update_company", {
      companyId: "company_123",
      defaultSubscriberListIds: "list_abc",
    });
    expect(notAnArray.isError).toBe(true);
    expect(notAnArray.content[0]?.text).toContain(
      "must be an array of list IDs"
    );

    const blankEntry = await handleToolCall("update_company", {
      companyId: "company_123",
      defaultSubscriberListIds: ["list_abc", "  "],
    });
    expect(blankEntry.isError).toBe(true);
    expect(blankEntry.content[0]?.text).toContain("non-empty list IDs");

    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("calls the company PATCH API with editable fields", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      company: {
        id: "company_123",
        primaryColor: "#0ea5e9",
      },
    });

    const result = await handleToolCall("update_company", {
      companyId: "company_123",
      primaryColor: "#0EA5E9",
      companyContext: "Lifecycle emails for SaaS teams.",
      toneVoice: "clear, direct, warm",
      replyTrackingEnabled: true,
      replyTrackingDomainMode: "sequenzy",
      forwardReplies: false,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      {
        primaryColor: "#0EA5E9",
        toneVoice: "clear, direct, warm",
        companyContext: "Lifecycle emails for SaaS teams.",
        replyTrackingEnabled: true,
        replyTrackingDomainMode: "sequenzy",
        forwardReplies: false,
      }
    );
  });

  it("rejects update_company calls without update fields", async () => {
    const result = await handleToolCall("update_company", {
      companyId: "company_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at least one of `name`, `description`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards a standalone fromName or replyToName rename", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, company: {} });
    const senderResult = await handleToolCall("update_company", {
      companyId: "company_123",
      fromName: "Optiflow",
    });

    expect(senderResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      { fromName: "Optiflow" }
    );

    mockApiRequest.mockResolvedValueOnce({ success: true, company: {} });
    const replyResult = await handleToolCall("update_company", {
      companyId: "company_123",
      replyToName: "Optiflow Support",
    });

    expect(replyResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      { replyToName: "Optiflow Support" }
    );
  });

  it("forwards explicit sender and reply profile selectors", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, company: {} });
    const result = await handleToolCall("update_company", {
      companyId: "company_123",
      senderProfileId: "sender_abc123",
      fromName: "Optiflow News",
      replyProfileId: "reply_abc123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      {
        senderProfileId: "sender_abc123",
        fromName: "Optiflow News",
        replyProfileId: "reply_abc123",
      }
    );
  });

  it("forwards partial and null emailTheme updates", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, company: {} });
    const partialResult = await handleToolCall("update_company", {
      companyId: "company_123",
      emailTheme: {
        presetId: "editorial",
        colors: { mutedText: "#374151" },
      },
    });

    expect(partialResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      {
        emailTheme: {
          presetId: "editorial",
          colors: { mutedText: "#374151" },
        },
      }
    );

    mockApiRequest.mockResolvedValueOnce({ success: true, company: {} });
    const resetResult = await handleToolCall("update_company", {
      companyId: "company_123",
      emailTheme: null,
    });

    expect(resetResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      { emailTheme: null }
    );
  });

  it("passes the footer style for new emails through", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, company: {} });
    await handleToolCall("update_company", {
      companyId: "company_123",
      footerStyle: "band",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      { footerStyle: "band" }
    );
  });

  it("passes footer theme patches and resets through, and rejects non-objects", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, company: {} });
    await handleToolCall("update_company", {
      companyId: "company_123",
      footerTheme: { linkColor: "#0ea5e9", reasonText: null },
      emailTheme: {
        typography: { footerFontSize: 13, footerFontFamily: null },
      },
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      {
        footerTheme: { linkColor: "#0ea5e9", reasonText: null },
        emailTheme: {
          typography: { footerFontSize: 13, footerFontFamily: null },
        },
      }
    );

    mockApiRequest.mockResolvedValueOnce({ success: true, company: {} });
    await handleToolCall("update_company", {
      companyId: "company_123",
      footerTheme: null,
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      { footerTheme: null }
    );

    mockApiRequest.mockClear();
    const rejected = await handleToolCall("update_company", {
      companyId: "company_123",
      footerTheme: "band",
    });
    expect(rejected.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("passes the AI email style and header and footer preset through", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, company: {} });
    await handleToolCall("update_company", {
      companyId: "company_123",
      emailStylePreference: "plain",
      emailPreset: "minimal",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      { emailStylePreference: "plain", emailPreset: "minimal" }
    );

    // null clears the choice and must reach the API as an explicit null.
    mockApiRequest.mockResolvedValueOnce({ success: true, company: {} });
    await handleToolCall("update_company", {
      companyId: "company_123",
      emailStylePreference: null,
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      { emailStylePreference: null }
    );

    const inputSchema = tools.find((tool) => tool.name === "update_company")
      ?.inputSchema as { properties?: Record<string, { enum?: unknown[] }> };
    expect(inputSchema.properties?.["emailStylePreference"]?.enum).toEqual([
      "visual",
      "plain",
      null,
    ]);
    expect(inputSchema.properties?.["emailPreset"]?.enum).toEqual([
      "branded",
      "minimal",
    ]);
  });

  it("rejects non-string update_company email style values", async () => {
    const result = await handleToolCall("update_company", {
      companyId: "company_123",
      emailStylePreference: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`emailStylePreference` must be visual, plain, or null"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects non-object update_company emailTheme values", async () => {
    const result = await handleToolCall("update_company", {
      companyId: "company_123",
      emailTheme: "editorial",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`emailTheme` must be an object or null"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects invalid update_company primary colors", async () => {
    const result = await handleToolCall("update_company", {
      companyId: "company_123",
      primaryColor: "blue",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`primaryColor` must be a 6-digit hex color"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects invalid update_company reply-tracking settings", async () => {
    const invalidBoolean = await handleToolCall("update_company", {
      companyId: "company_123",
      replyTrackingEnabled: "yes",
    });
    const invalidMode = await handleToolCall("update_company", {
      companyId: "company_123",
      replyTrackingDomainMode: "managed",
    });

    expect(invalidBoolean.isError).toBe(true);
    expect(invalidBoolean.content[0]?.text).toContain(
      "`replyTrackingEnabled` must be a boolean"
    );
    expect(invalidMode.isError).toBe(true);
    expect(invalidMode.content[0]?.text).toContain(
      "`replyTrackingDomainMode` must be `sequenzy` or `custom`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards account-wide From and Reply-To defaults", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, company: {} });

    const result = await handleToolCall("update_company", {
      companyId: "company_123",
      fromEmail: "hello@example.com",
      fromName: "Acme",
      replyTo: "support@example.com",
      replyToName: "Acme Support",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/companies/company_123",
      {
        fromEmail: "hello@example.com",
        fromName: "Acme",
        replyTo: "support@example.com",
        replyToName: "Acme Support",
      }
    );
  });
});

describe("sending domain tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it.each([
    ["check_website", "get_sending_domain"],
    ["verify_sending_domain", "verify_sending_domain"],
  ])(
    "preserves public reply DNS recovery on both MCP profiles: %s",
    async (standardName, openAiName) => {
      const website = {
        domain: "emails.example.com",
        readyToSend: true,
        dnsRecords: {
          inboundVerificationRecord: {
            name: "_amazonses.inbound.example.com",
            value: "public-token=",
          },
          inboundVerificationStatus: "pending",
          inboundRoutingStatus: "failed",
          inboundRoutingError: "Publish TXT, then retry.",
        },
      };
      for (const profile of [undefined, "openai"] as const) {
        mockApiRequest.mockResolvedValueOnce({ success: true, website });
        const result = await handleToolCall(
          profile ? openAiName : standardName,
          { companyId: "company_123", domain: "emails.example.com" },
          profile ? { profile } : undefined
        );
        expect(result.isError).toBeUndefined();
        expect(result.structuredContent?.["website"]).toEqual(website);
      }
    }
  );

  it("publishes and routes canonical sending-domain creation with DNS records", async () => {
    const tool = tools.find(
      (candidate) => candidate.name === "add_sending_domain"
    );
    expect(tool?.inputSchema.required).toEqual(["domain"]);
    expect(tool?.description).toContain(
      "publish every entry of website.dnsRecords.records"
    );
    expect(tool?.description).toContain("never add a second v=DMARC1 record");
    const websiteOutput = tool?.outputSchema?.properties?.["website"] as
      { description?: string } | undefined;
    expect(websiteOutput?.description).toContain(
      "Publish every entry of dnsRecords.records"
    );
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });

    const website = {
      domain: "mail.example.com",
      status: "not_started",
      dnsRecords: {
        byodkimRecord: {
          name: "sequenzy._domainkey.mail.example.com",
          value: "p=public-key",
        },
        spfRecord: {
          name: "send.mail.example.com",
          value: "v=spf1 include:amazonses.com ~all",
        },
        mxRecord: {
          name: "send.mail.example.com",
          value: "feedback-smtp.us-east-1.amazonses.com",
          priority: 10,
        },
      },
    };
    mockApiRequest.mockResolvedValueOnce({ success: true, website });

    const result = await handleToolCall("add_sending_domain", {
      companyId: "company_123",
      domain: "mail.example.com",
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["website"]).toEqual(website);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/websites",
      { domain: "mail.example.com" },
      "company_123"
    );
  });

  it("keeps add_website as a compatibility alias", async () => {
    const tool = tools.find((candidate) => candidate.name === "add_website");
    const canonicalTool = tools.find(
      (candidate) => candidate.name === "add_sending_domain"
    );
    expect(tool?.description).toContain("Compatibility alias");
    expect(tool?.inputSchema.required).toEqual(
      canonicalTool?.inputSchema.required
    );
    const website = {
      domain: "mail.example.com",
      dnsRecords: {
        spfRecord: {
          name: "send.mail.example.com",
          value: "v=spf1 include:amazonses.com ~all",
        },
      },
    };
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      website,
    });

    const result = await handleToolCall("add_website", {
      companyId: "company_123",
      domain: "mail.example.com",
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["website"]).toEqual(website);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/websites",
      { domain: "mail.example.com" },
      "company_123"
    );
  });

  it.each(["add_sending_domain", "add_website"])(
    "%s forwards optional creation subdomains only when given",
    async (name) => {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(
        expect.arrayContaining(["mailFromPrefix", "trackingPrefix"])
      );
      expect(tool?.inputSchema.required).toEqual(["domain"]);
      mockApiRequest.mockResolvedValueOnce({ success: true, website: {} });
      await handleToolCall(name, {
        domain: "mail.example.com",
        mailFromPrefix: "bounce",
        trackingPrefix: "click",
      });
      expect(mockApiRequest).toHaveBeenLastCalledWith(
        "POST",
        "/api/v1/websites",
        {
          domain: "mail.example.com",
          mailFromPrefix: "bounce",
          trackingPrefix: "click",
        },
        undefined
      );
    }
  );

  it.each(["add_sending_domain", "add_website"])(
    "%s forwards the sender name and mailbox only when given",
    async (name) => {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(
        expect.arrayContaining(["fromName", "fromLocalPart"])
      );
      mockApiRequest.mockResolvedValueOnce({ success: true, website: {} });
      await handleToolCall(name, {
        domain: "mail.example.com",
        fromName: "Nic from Acme",
        fromLocalPart: "nic",
      });
      expect(mockApiRequest).toHaveBeenLastCalledWith(
        "POST",
        "/api/v1/websites",
        {
          domain: "mail.example.com",
          fromName: "Nic from Acme",
          fromLocalPart: "nic",
        },
        undefined
      );
    }
  );

  it("routes configure_sending_domain to the website PATCH endpoint", async () => {
    const tool = tools.find(
      (candidate) => candidate.name === "configure_sending_domain"
    );
    expect(tool?.inputSchema.type).toBe("object");
    expect(tool?.inputSchema.required).toEqual(["domain"]);
    // Replaces the domain's current reply address.
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    const website = {
      domain: "mail.example.com",
      tracking: {
        policy: "legacy",
        required: false,
        hostname: "links.mail.example.com",
        status: "pending",
        ready: false,
        error: null,
        cnameRecord: {
          type: "CNAME",
          name: "links.mail.example.com",
          value: "links1.sequenzydns.com",
        },
      },
    };
    mockApiRequest.mockResolvedValueOnce({ success: true, website });
    const result = await handleToolCall("configure_sending_domain", {
      companyId: "company_123",
      domain: "mail.example.com",
      trackingPrefix: "links",
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["website"]).toEqual(website);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/websites/mail.example.com",
      { trackingPrefix: "links" },
      "company_123"
    );

    for (const body of [
      { replyTo: "support@example.com", replyToName: "Acme" },
      { replyTo: null },
    ]) {
      mockApiRequest.mockResolvedValueOnce({ success: true, website });
      await handleToolCall("configure_sending_domain", {
        domain: "mail.example.com",
        ...body,
      });
      expect(mockApiRequest).toHaveBeenLastCalledWith(
        "PATCH",
        "/api/v1/websites/mail.example.com",
        body,
        undefined
      );
    }
  });

  it("routes the company tracking domain tools", async () => {
    const setTool = tools.find((tool) => tool.name === "set_tracking_domain");
    expect(setTool?.inputSchema.type).toBe("object");
    expect(setTool?.inputSchema.properties).toHaveProperty("domain");
    expect(setTool?.inputSchema.properties).toHaveProperty("sendingDomain");
    expect(setTool?.inputSchema.properties).toHaveProperty("useShared");
    // Replaces the company's current tracking domain.
    expect(setTool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(
      tools.find((tool) => tool.name === "remove_tracking_domain")?.annotations
    ).toMatchObject({ readOnlyHint: false, destructiveHint: true });

    const trackingDomain = {
      domain: "links.example.com",
      status: "pending",
      active: false,
      everVerified: false,
      sslStatus: null,
      verifiedAt: null,
      lastCheckedAt: null,
      error: null,
      cnameRecord: {
        type: "CNAME",
        name: "links.example.com",
        value: "links1.sequenzydns.com",
      },
    };
    expect(
      tools.find((tool) => tool.name === "get_tracking_domain")?.annotations
    ).toMatchObject({ readOnlyHint: true });
    mockApiRequest.mockResolvedValueOnce({ success: true, trackingDomain });
    const getResult = await handleToolCall("get_tracking_domain", {
      companyId: "company_123",
    });
    expect(getResult.structuredContent?.["trackingDomain"]).toEqual(
      trackingDomain
    );
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "GET",
      "/api/v1/tracking-domain",
      undefined,
      "company_123"
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      trackingDomain,
      message: "Add a CNAME record.",
    });
    const setResult = await handleToolCall("set_tracking_domain", {
      companyId: "company_123",
      domain: "links.example.com",
    });
    expect(setResult.isError).toBeUndefined();
    expect(setResult.structuredContent?.["trackingDomain"]).toEqual(
      trackingDomain
    );
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PUT",
      "/api/v1/tracking-domain",
      { domain: "links.example.com" },
      "company_123"
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      verified: false,
      message: "Add a CNAME record.",
      trackingDomain,
    });
    await handleToolCall("verify_tracking_domain", {});
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/tracking-domain/verify",
      undefined,
      undefined
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      removed: true,
      trackingDomain: null,
    });
    await handleToolCall("remove_tracking_domain", {});
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "DELETE",
      "/api/v1/tracking-domain",
      undefined,
      undefined
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sendingDomain: "nzopera.com",
      trackingDomain: { ...trackingDomain, domain: "links.nzopera.com" },
    });
    await handleToolCall("get_tracking_domain", {
      companyId: "company_123",
      sendingDomain: "nzopera.com",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "GET",
      "/api/v1/tracking-domain?sendingDomain=nzopera.com",
      undefined,
      "company_123"
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sendingDomain: "nzopera.com",
      trackingDomain: null,
    });
    await handleToolCall("set_tracking_domain", {
      companyId: "company_123",
      sendingDomain: "nzopera.com",
      useShared: true,
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PUT",
      "/api/v1/tracking-domain",
      { sendingDomain: "nzopera.com", useShared: true },
      "company_123"
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      verified: true,
      trackingDomain: { ...trackingDomain, domain: "links.nzopera.com" },
    });
    await handleToolCall("verify_tracking_domain", {
      companyId: "company_123",
      sendingDomain: "nzopera.com",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/tracking-domain/verify",
      { sendingDomain: "nzopera.com" },
      "company_123"
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      removed: true,
      sendingDomain: "nzopera.com",
      trackingDomain: null,
    });
    await handleToolCall("remove_tracking_domain", {
      companyId: "company_123",
      sendingDomain: "nzopera.com",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "DELETE",
      "/api/v1/tracking-domain?sendingDomain=nzopera.com",
      undefined,
      "company_123"
    );
  });

  it("publishes and routes fresh sending-domain verification", async () => {
    const tool = tools.find(
      (candidate) => candidate.name === "verify_sending_domain"
    );
    expect(tool?.inputSchema.required).toEqual(["domain"]);
    expect(tool?.description).toContain("DNS verification separately");
    expect(tool?.outputSchema?.properties).toHaveProperty("readyToSend");
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      verified: true,
      readyToSend: false,
      website: {
        domain: "mail.example.com",
        status: "verified",
        dnsVerified: true,
        readyToSend: false,
      },
    });

    const result = await handleToolCall("verify_sending_domain", {
      companyId: "company_123",
      domain: "mail.example.com",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/websites/mail.example.com/verify",
      undefined,
      "company_123"
    );
  });

  it("publishes the DNS upgrade tool as a plain, destructive write", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "upgrade_sending_domain_dns"
    );
    expect(tool?.inputSchema.type).toBe("object");
    expect(tool?.inputSchema.required).toEqual(["domain"]);
    expect(JSON.stringify(tool?.inputSchema)).not.toContain("anyOf");
    expect(tool?.outputSchema?.properties).toHaveProperty("website");
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
    // An upgrade runs to the switch once started: there is no cancel tool.
    expect(
      tools.some((candidate) =>
        candidate.name.includes("cancel_sending_domain")
      )
    ).toBe(false);
    expect(
      Object.keys(
        tools.find((tool) => tool.name === "upgrade_sending_domain_dns")
          ?.inputSchema.properties ?? {}
      )
    ).toEqual(["companyId", "domain", "mailFromPrefix"]);
    // Publishes the new records in Sequenzy's DNS zone.
    expect(
      tools.find((tool) => tool.name === "upgrade_sending_domain_dns")
        ?.annotations?.openWorldHint
    ).toBe(true);
    expect(
      tools.find((tool) => tool.name === "check_website")?.description
    ).toContain("upgrade_sending_domain_dns");
  });

  it("routes upgrade_sending_domain_dns with and without a label", async () => {
    const website = {
      domain: "mail.example.com",
      dnsUpgrade: {
        status: "in_progress",
        startedAt: "2026-10-16T10:00:00.000Z",
        records: [
          {
            purpose: "dkim",
            type: "CNAME",
            name: "sq1._domainkey.mail.example.com",
            value: "sq1.k7f3q2ab.d.sequenzydns.com",
            required: true,
            status: "pending",
          },
        ],
        completedAt: null,
        oldRecords: null,
        deleteOldRecordsAfter: null,
      },
    };
    mockApiRequest.mockResolvedValueOnce({ success: true, website });
    const result = await handleToolCall("upgrade_sending_domain_dns", {
      companyId: "company_123",
      domain: "mail.example.com",
      mailFromPrefix: "bounce",
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["website"]).toEqual(website);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/websites/mail.example.com/dns-upgrade",
      { mailFromPrefix: "bounce" },
      "company_123"
    );

    mockApiRequest.mockResolvedValueOnce({ success: true, website });
    await handleToolCall("upgrade_sending_domain_dns", {
      domain: "mail.example.com",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/websites/mail.example.com/dns-upgrade",
      undefined,
      undefined
    );
  });
});

describe("A/B test tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes A/B test tools with plain object schemas", () => {
    const toolNames = tools.map((tool) => tool.name);
    const updateVariantTool = tools.find(
      (tool) => tool.name === "update_ab_test_variant"
    );
    const updateSettingsTool = tools.find(
      (tool) => tool.name === "update_ab_test"
    );
    const inputSchema = updateVariantTool?.inputSchema as
      | {
          required?: string[];
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(toolNames).toContain("list_ab_tests");
    expect(toolNames).toContain("get_ab_test");
    expect(toolNames).toContain("get_ab_test_stats");
    expect(toolNames).toContain("restart_ab_test");
    expect(toolNames).toContain("select_ab_test_winner");
    expect(toolNames).toContain("resume_ab_test");
    expect(toolNames).toContain("update_ab_test");
    expect(toolNames).toContain("update_ab_test_variant");
    expect(
      tools.find((tool) => tool.name === "get_ab_test")?.description
    ).toContain("get_sequence.sequence.emails[].abTest.variants");
    expect(updateVariantTool?.description).toContain(
      "enable it on the Sequenzy connector"
    );
    expect(updateVariantTool?.description).toContain(
      "get_sequence.sequence.emails[].abTest.variants"
    );
    expect(inputSchema?.required).toEqual(["abTestId", "variantId"]);
    expect(inputSchema?.additionalProperties).toBe(false);
    expect(inputSchema?.properties).toHaveProperty("subject");
    expect(inputSchema?.properties).toHaveProperty("previewText");
    expect(inputSchema?.properties).toHaveProperty("html");
    expect(inputSchema?.properties).toHaveProperty("blocks");
    expect(inputSchema?.properties).toHaveProperty("confirmLiveChange");
    expect(updateSettingsTool?.inputSchema).toMatchObject({
      type: "object",
      required: ["abTestId"],
      additionalProperties: false,
    });
  });

  it("passes sequence filters through to the A/B test list API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      abTests: [],
    });

    await handleToolCall("list_ab_tests", {
      companyId: "company_123",
      sequenceId: "seq_123",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/ab-tests?sequenceId=seq_123",
      undefined,
      "company_123"
    );
  });

  it("routes email client stats to the campaign or company breakdown", async () => {
    mockApiRequest.mockResolvedValue({ success: true, totalOpens: 0 });

    await handleToolCall("get_email_client_stats", {
      companyId: "company_123",
      campaignId: "camp 1",
      period: "7d",
      emailType: "campaign",
      mailboxProvider: "gmail",
      includeMachineEngagement: true,
    });
    await handleToolCall("get_email_client_stats", {
      companyId: "company_123",
      start: "2026-07-01T00:00:00Z",
      end: "2026-07-08T00:00:00Z",
      emailType: "sequence",
    });
    await handleToolCall("get_email_client_stats", {});

    expect(mockApiRequest.mock.calls.slice(-3)).toEqual([
      [
        "GET",
        "/api/v1/metrics/campaigns/camp%201/clients?mailboxProvider=gmail&includeMachineEngagement=true",
        undefined,
        "company_123",
      ],
      [
        "GET",
        "/api/v1/metrics/clients?start=2026-07-01T00%3A00%3A00Z&end=2026-07-08T00%3A00%3A00Z&emailType=sequence",
        undefined,
        "company_123",
      ],
      ["GET", "/api/v1/metrics/clients", undefined, undefined],
    ]);
  });

  it("routes link click stats to the company breakdown with its filters", async () => {
    mockApiRequest.mockResolvedValue({ success: true, totalClicks: 0 });

    await handleToolCall("get_link_click_stats", {
      companyId: "company_123",
      period: "7d",
      emailType: "campaign",
      mailboxProvider: "gmail",
      limit: 25,
      includeMachineEngagement: true,
    });
    await handleToolCall("get_link_click_stats", {
      start: "2026-07-01T00:00:00Z",
      end: "2026-07-08T00:00:00Z",
    });
    await handleToolCall("get_link_click_stats", {});

    expect(mockApiRequest.mock.calls.slice(-3)).toEqual([
      [
        "GET",
        "/api/v1/metrics/links?period=7d&emailType=campaign&mailboxProvider=gmail&limit=25&includeMachineEngagement=true",
        undefined,
        "company_123",
      ],
      [
        "GET",
        "/api/v1/metrics/links?start=2026-07-01T00%3A00%3A00Z&end=2026-07-08T00%3A00%3A00Z",
        undefined,
        undefined,
      ],
      ["GET", "/api/v1/metrics/links", undefined, undefined],
    ]);
  });

  it("passes drill-down filters to get_stats and get_stats_breakdown", async () => {
    mockApiRequest.mockResolvedValue({ success: true, rows: [] });

    await handleToolCall("get_stats", {
      start: "2026-10-01T00:00:00Z",
      end: "2026-10-08T00:00:00Z",
      mailboxProvider: "microsoft",
      recipientDomain: "outlook.com",
      source: "sequence:seq_123",
      outcome: "complaint",
    });
    await handleToolCall("get_stats_breakdown", {
      companyId: "company_123",
      by: "sequence",
      period: "7d",
      emailType: "sequence",
      source: "sequence_step:node_1",
      limit: 10,
      includeMachineEngagement: true,
    });
    await handleToolCall("get_stats_breakdown", {});

    expect(mockApiRequest.mock.calls.slice(-3)).toEqual([
      [
        "GET",
        "/api/v1/metrics?period=7d&start=2026-10-01T00%3A00%3A00Z&end=2026-10-08T00%3A00%3A00Z&mailboxProvider=microsoft&recipientDomain=outlook.com&source=sequence%3Aseq_123&outcome=complaint",
        undefined,
        undefined,
      ],
      [
        "GET",
        "/api/v1/metrics/breakdown?by=sequence&period=7d&emailType=sequence&source=sequence_step%3Anode_1&limit=10&includeMachineEngagement=true",
        undefined,
        "company_123",
      ],
      ["GET", "/api/v1/metrics/breakdown", undefined, undefined],
    ]);
  });

  it("calls the A/B stats API with period filters", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      stats: { sent: 1 },
      variants: [],
    });

    await handleToolCall("get_ab_test_stats", {
      companyId: "company_123",
      abTestId: "ab_123",
      period: "30d",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/ab-tests/ab_123/stats?period=30d",
      undefined,
      "company_123"
    );
  });

  it("publishes and returns campaign poll and NPS summaries", async () => {
    const pollSummary = {
      blockId: "poll-nps-1",
      variant: "nps",
      question: "How likely are you to recommend us?",
      totalResponses: 3,
      answers: [
        { answer: "0", responses: 1, percentage: 33.3 },
        { answer: "9", responses: 2, percentage: 66.7 },
      ],
      nps: {
        score: 33,
        average: 6,
        promoters: 2,
        passives: 0,
        detractors: 1,
      },
    };
    const tool = tools.find(
      (candidate) => candidate.name === "get_campaign_stats"
    );
    const outputProperties = tool?.outputSchema?.properties;
    const pollsOutput = outputProperties?.["polls"] as
      { description?: string } | undefined;
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      stats: { sent: 3 },
      polls: [pollSummary],
    });

    const result = await handleToolCall("get_campaign_stats", {
      companyId: "company_123",
      campaignId: "camp_123",
    });

    expect(outputProperties).toHaveProperty("polls");
    expect(pollsOutput?.description).toContain("exact historical respondents");
    expect(pollsOutput?.description).toContain("list_poll_responses");
    expect(pollsOutput?.description).toContain("pollResponse");
    expect(pollsOutput?.description).toContain("may be overwritten");
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["polls"]).toEqual([pollSummary]);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/metrics/campaigns/camp_123",
      undefined,
      "company_123"
    );
  });

  it("lists individual poll respondents with their answers and times", async () => {
    const tool = tools.find(
      (candidate) => candidate.name === "list_poll_responses"
    );
    const responses = [
      {
        subscriberId: "sub_1",
        email: "respondent@example.com",
        blockId: "poll-1",
        variant: "options",
        question: "Did you get your sample?",
        attributeKey: "prem_rouge_sample_received",
        allowMultiple: false,
        answers: ["Yes"],
        values: ["yes"],
        respondedAt: "2026-08-08T11:00:00.000Z",
      },
    ];
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaignId: "camp_123",
      blockId: "poll-1",
      responses,
      pagination: { page: 1, limit: 100, total: 1, totalPages: 1 },
    });

    const result = await handleToolCall("list_poll_responses", {
      companyId: "company_123",
      campaignId: "camp_123",
      blockId: "poll-1",
      limit: 100,
    });

    // Agents used to page the whole audience reading the poll attribute off
    // every contact, which loses the response time entirely.
    expect(tool?.description).toContain("who answered what and when");
    expect(tool?.description).toContain("Do not reconstruct respondents");
    const paginationOutput = tool?.outputSchema?.properties?.["pagination"] as
      { description?: string } | undefined;
    expect(paginationOutput?.description).toContain(
      "one row per subscriber per poll block"
    );
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["responses"]).toEqual(responses);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/metrics/campaigns/camp_123/poll-responses?blockId=poll-1&limit=100",
      undefined,
      "company_123"
    );
  });

  it("requires a campaignId for list_poll_responses", async () => {
    const result = await handleToolCall("list_poll_responses", {
      blockId: "poll-1",
    });

    expect(result.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("lists who replied to a campaign, pointing at the conversation to read", async () => {
    const tool = tools.find(
      (candidate) => candidate.name === "list_campaign_replies"
    );
    const statsTool = tools.find(
      (candidate) => candidate.name === "get_campaign_stats"
    );
    const replies = [
      {
        replyId: "reply_1",
        subscriberId: "sub_1",
        email: "rae@example.com",
        externalId: null,
        firstName: "Rae",
        lastName: null,
        emailSendId: "send_1",
        conversationId: "conv_1",
        hasAttachments: false,
        attachmentCount: 0,
        receivedAt: "2026-11-08T10:00:00.000Z",
      },
    ];
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaignId: "camp_123",
      replies,
      pagination: { page: 2, limit: 50, total: 51, totalPages: 2 },
    });

    const result = await handleToolCall("list_campaign_replies", {
      companyId: "company_123",
      campaignId: "camp_123",
      page: 2,
      limit: 50,
    });

    expect(statsTool?.description).toContain("list_campaign_replies");
    expect(tool?.description).toContain("get_conversation");
    expect(tool?.description).toContain("Reply text is not returned");
    const paginationOutput = tool?.outputSchema?.properties?.["pagination"] as
      { description?: string } | undefined;
    expect(paginationOutput?.description).toContain(
      "matching the replies count from get_campaign_stats"
    );
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["replies"]).toEqual(replies);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/metrics/campaigns/camp_123/replies?page=2&limit=50",
      undefined,
      "company_123"
    );
  });

  it("requires a campaignId for list_campaign_replies", async () => {
    const result = await handleToolCall("list_campaign_replies", {});

    expect(result.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("documents and returns overview analytics including commerce forecasts", async () => {
    const overviewTool = tools.find(
      (candidate) => candidate.name === "get_stats"
    );
    const campaignTool = tools.find(
      (candidate) => candidate.name === "get_campaign_stats"
    );
    const sequenceTool = tools.find(
      (candidate) => candidate.name === "get_sequence_stats"
    );
    const emailTypeInput = overviewTool?.inputSchema.properties?.[
      "emailType"
    ] as { type?: string } | undefined;
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      stats: { replies: 4, replyRate: 12.5 },
      subscriberCount: 12,
      activeSubscriberCount: 9,
      commerceForecast: {
        status: "insufficient_data",
        eligibility: { reasons: [{ code: "needs_orders" }] },
      },
    });

    const result = await handleToolCall("get_stats", {
      companyId: "company_123",
      period: "7d",
    });

    expect(overviewTool?.description).toContain("reply count");
    expect(overviewTool?.description).toContain("Send API");
    expect(overviewTool?.inputSchema.properties).toHaveProperty("emailType");
    expect(emailTypeInput?.type).toBe("string");
    expect(overviewTool?.description).toContain("commerceForecast");
    expect(overviewTool?.description).toContain("subscriberCount");
    expect(overviewTool?.description).toContain("activeSubscriberCount");
    expect(overviewTool?.outputSchema?.properties).toHaveProperty(
      "commerceForecast"
    );
    expect(overviewTool?.outputSchema?.properties).toHaveProperty(
      "subscriberCount"
    );
    expect(overviewTool?.outputSchema?.properties).toHaveProperty(
      "activeSubscriberCount"
    );
    expect(campaignTool?.description).toContain("replies and reply rate");
    // The steps array has to name the counts it carries, sends included:
    // agents that cannot see per-step sends in the description fall back to
    // reconstructing them from the raw event stream.
    expect(sequenceTool?.description).toContain("steps array");
    expect(sequenceTool?.description).toMatch(
      /sent, delivered, bounced, opened, clicked, replies/
    );
    expect(result.structuredContent?.["stats"]).toEqual({
      replies: 4,
      replyRate: 12.5,
    });
    expect(result.structuredContent?.["subscriberCount"]).toBe(12);
    expect(result.structuredContent?.["activeSubscriberCount"]).toBe(9);
    expect(result.structuredContent?.["commerceForecast"]).toEqual({
      status: "insufficient_data",
      eligibility: { reasons: [{ code: "needs_orders" }] },
    });
  });

  it("documents and returns per-list subscriber counts", async () => {
    const listsTool = tools.find(
      (candidate) => candidate.name === "list_lists"
    );
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      lists: [
        {
          id: "list_1",
          name: "Newsletter",
          subscriberCount: 3,
          activeSubscriberCount: 1,
        },
      ],
    });

    const result = await handleToolCall("list_lists", {
      companyId: "company_123",
    });

    expect(listsTool?.description).toContain("subscriberCount");
    expect(listsTool?.description).toContain("activeSubscriberCount");
    expect(listsTool?.description).toContain("countUnavailable");
    expect(
      (
        listsTool?.outputSchema?.properties?.["lists"] as {
          description?: string;
        }
      )?.description
    ).toContain("subscriberCount");
    expect(result.structuredContent?.["lists"]).toEqual([
      {
        id: "list_1",
        name: "Newsletter",
        subscriberCount: 3,
        activeSubscriberCount: 1,
      },
    ]);
  });

  it("does not fabricate a commerce forecast when the snapshot is absent", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      stats: { replies: 4, replyRate: 12.5 },
    });

    const result = await handleToolCall("get_stats", {
      companyId: "company_123",
      period: "7d",
    });

    expect(result.structuredContent).not.toHaveProperty("commerceForecast");
  });

  it("documents and returns skipped enrollment metrics for sequences", async () => {
    const sequenceTool = tools.find(
      (candidate) => candidate.name === "get_sequence_stats"
    );
    const enrollmentSkippedSchema = sequenceTool?.outputSchema?.properties?.[
      "enrollmentSkipped"
    ] as
      | {
          properties?: Record<string, unknown>;
          required?: string[];
        }
      | undefined;
    const enrollmentSkipped = {
      count: 3,
      byReason: { unsubscribed: 2, bounced: 1 },
    };
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      stats: { sent: 0 },
      enrollmentSkipped,
    });

    const result = await handleToolCall("get_sequence_stats", {
      companyId: "company_123",
      sequenceId: "seq_123",
    });

    expect(enrollmentSkippedSchema?.properties).toHaveProperty("count");
    expect(enrollmentSkippedSchema?.properties).toHaveProperty("byReason");
    expect(enrollmentSkippedSchema?.required).toEqual(["count", "byReason"]);
    expect(result.structuredContent?.["enrollmentSkipped"]).toEqual(
      enrollmentSkipped
    );
  });

  it("documents and returns live sequence enrollment counts by current node", async () => {
    const sequenceTool = tools.find(
      (candidate) => candidate.name === "get_sequence_stats"
    );
    const enrollmentCountsSchema = sequenceTool?.outputSchema?.properties?.[
      "enrollmentCounts"
    ] as
      | {
          description?: string;
          properties?: Record<string, unknown>;
          required?: string[];
        }
      | undefined;
    const enrollmentCounts = {
      active: 1,
      waiting: 2,
      total: 3,
      byCurrentNode: [
        {
          currentNodeId: "delay-1",
          currentNodeType: "logic_delay",
          currentNodeLabel: "Wait three days",
          currentNodeMissing: false,
          active: 0,
          waiting: 2,
          total: 2,
        },
      ],
    };
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      stats: { sent: 0 },
      enrollmentCounts,
    });

    const result = await handleToolCall("get_sequence_stats", {
      companyId: "company_123",
      sequenceId: "seq_123",
    });

    expect(sequenceTool?.description).toContain(
      "live snapshot of active and waiting enrollments grouped by current node"
    );
    expect(sequenceTool?.description).toContain(
      "not limited by period or start/end"
    );
    expect(enrollmentCountsSchema?.description).toContain(
      "independent of historical period/start/end filters"
    );
    expect(enrollmentCountsSchema?.properties).toHaveProperty("active");
    expect(enrollmentCountsSchema?.properties).toHaveProperty("waiting");
    expect(enrollmentCountsSchema?.properties).toHaveProperty("total");
    expect(enrollmentCountsSchema?.properties).toHaveProperty("byCurrentNode");
    expect(enrollmentCountsSchema?.required).toEqual([
      "active",
      "waiting",
      "total",
      "byCurrentNode",
    ]);
    expect(result.structuredContent?.["enrollmentCounts"]).toEqual(
      enrollmentCounts
    );
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/metrics/sequences/seq_123",
      undefined,
      "company_123"
    );
  });

  it("documents and returns sequence recommendation metrics", async () => {
    const sequenceTool = tools.find(
      (candidate) => candidate.name === "get_sequence_stats"
    );
    const outputProperties = sequenceTool?.outputSchema?.properties;
    const recommendations = {
      impressions: 8,
      recipients: 2,
      clicks: 1,
      clickers: 1,
      orders: 1,
      revenueCents: 4500,
      revenueByCurrency: [{ currency: "USD", revenueCents: 4500 }],
      topProducts: [],
    };
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      stats: { sent: 2 },
      recommendations,
    });

    const result = await handleToolCall("get_sequence_stats", {
      companyId: "company_123",
      sequenceId: "seq_123",
    });

    expect(sequenceTool?.description).toContain(
      "product recommendation funnel"
    );
    expect(outputProperties).toHaveProperty("recommendations");
    expect(result.structuredContent?.["recommendations"]).toEqual(
      recommendations
    );
  });

  it("documents campaign recommendations and forwards scoped date filters", async () => {
    const campaignTool = tools.find(
      (candidate) => candidate.name === "get_campaign_stats"
    );
    const sequenceTool = tools.find(
      (candidate) => candidate.name === "get_sequence_stats"
    );
    const campaignInputProperties = campaignTool?.inputSchema.properties;
    const sequenceInputProperties = sequenceTool?.inputSchema.properties;
    const campaignPeriod = campaignInputProperties?.["period"] as
      { description?: string } | undefined;
    const sequencePeriod = sequenceInputProperties?.["period"] as
      { description?: string } | undefined;
    mockApiRequest.mockResolvedValue({ success: true, stats: { sent: 1 } });

    await handleToolCall("get_campaign_stats", {
      companyId: "company_123",
      campaignId: "camp_123",
      period: "30d",
    });
    await handleToolCall("get_sequence_stats", {
      companyId: "company_123",
      sequenceId: "seq_123",
      start: "2026-07-01T00:00:00Z",
      end: "2026-07-08T00:00:00Z",
    });

    expect(campaignTool?.description).toContain(
      "product recommendation funnel"
    );
    expect(campaignInputProperties).toHaveProperty("period");
    expect(campaignPeriod?.description).toContain("1h, 24h, 7d, 30d, or 90d");
    expect(sequencePeriod?.description).toContain("1h, 24h, 7d, 30d, or 90d");
    expect(sequenceInputProperties).toHaveProperty("start");
    expect(sequenceInputProperties).toHaveProperty("end");
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "GET",
      "/api/v1/metrics/campaigns/camp_123?period=30d",
      undefined,
      "company_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "GET",
      "/api/v1/metrics/sequences/seq_123?start=2026-07-01T00%3A00%3A00Z&end=2026-07-08T00%3A00%3A00Z",
      undefined,
      "company_123"
    );
  });

  it("passes machine engagement flags through analytics tools", async () => {
    mockApiRequest.mockResolvedValue({
      success: true,
      stats: { sent: 1 },
    });

    await handleToolCall("get_stats", {
      companyId: "company_123",
      period: "7d",
      emailType: "transactional",
      includeMachineEngagement: true,
    });
    await handleToolCall("get_campaign_stats", {
      companyId: "company_123",
      campaignId: "camp_123",
      includeMachineEngagement: true,
    });
    await handleToolCall("get_sequence_stats", {
      companyId: "company_123",
      sequenceId: "seq_123",
      period: "30d",
      includeMachineEngagement: true,
    });
    await handleToolCall("get_ab_test_stats", {
      companyId: "company_123",
      abTestId: "ab_123",
      includeMachineEngagement: true,
    });

    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "GET",
      "/api/v1/metrics?period=7d&emailType=transactional&includeMachineEngagement=true",
      undefined,
      "company_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "GET",
      "/api/v1/metrics/campaigns/camp_123?includeMachineEngagement=true",
      undefined,
      "company_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      3,
      "GET",
      "/api/v1/metrics/sequences/seq_123?period=30d&includeMachineEngagement=true",
      undefined,
      "company_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      4,
      "GET",
      "/api/v1/ab-tests/ab_123/stats?includeMachineEngagement=true",
      undefined,
      "company_123"
    );
  });

  it("gets time-scoped stats for one saved transactional email", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      transactional: { id: "transactional_123", slug: "password-reset" },
      stats: { sent: 10, opened: 5, clicked: 2 },
    });

    const result = await handleToolCall("get_transactional_stats", {
      companyId: "company_123",
      idOrSlug: "password reset",
      period: "30d",
      includeMachineEngagement: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/metrics/transactional/password%20reset?period=30d&includeMachineEngagement=true",
      undefined,
      "company_123"
    );
    const tool = tools.find(
      (candidate) => candidate.name === "get_transactional_stats"
    );
    expect(tool?.inputSchema.required).toEqual(["idOrSlug"]);
    expect(tool?.outputSchema?.properties).toHaveProperty("stats");
    expect(tool?.outputSchema?.properties).toHaveProperty("clickedLinks");
    expect(tool?.outputSchema?.properties).toHaveProperty("bounceBreakdown");
    expect(tool?.outputSchema?.properties).toHaveProperty(
      "engagementBreakdown"
    );
  });

  it("filters and sorts transactional templates with dashboard metrics", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      transactional: [
        {
          id: "transactional_123",
          slug: "password-reset",
          subject: "Reset your password",
          stats: { sends: 10, openRate: 60 },
        },
      ],
    });

    const result = await handleToolCall("list_transactional_emails", {
      companyId: "company_123",
      search: "reset",
      status: "active",
      sort: "open-rate",
      order: "desc",
      includeMachineEngagement: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/transactional?search=reset&status=active&sort=open-rate&order=desc&includeMachineEngagement=true",
      undefined,
      "company_123"
    );
    const payload = JSON.parse(result.content[0]?.text ?? "{}") as {
      transactional: Array<{ url: string }>;
    };
    expect(payload.transactional[0]?.url).toBe(
      "https://sequenzy.com/dashboard/company/company_123/transactional/transactional_123"
    );
  });

  it("rejects unsupported overview email type filters", async () => {
    const result = await handleToolCall("get_stats", {
      companyId: "company_123",
      emailType: "bulk",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining(
        "`emailType` must be `campaign`, `transactional`, or `sequence`"
      ),
    });
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("calls campaign and sequence event APIs with pagination filters", async () => {
    mockApiRequest.mockResolvedValue({
      success: true,
      events: [],
      pagination: { page: 1, limit: 100, total: 0, totalPages: 0 },
    });

    await handleToolCall("list_campaign_events", {
      companyId: "company_123",
      campaignId: "camp_123",
      eventTypes: ["delivery", "click"],
      page: 2,
      limit: 50,
      includeMachineEngagement: true,
    });
    await handleToolCall("list_sequence_events", {
      companyId: "company_123",
      sequenceId: "seq_123",
      eventType: "delivery",
      period: "30d",
    });

    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "GET",
      "/api/v1/metrics/campaigns/camp_123/events?eventTypes=delivery%2Cclick&page=2&limit=50&includeMachineEngagement=true",
      undefined,
      "company_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "GET",
      "/api/v1/metrics/sequences/seq_123/events?eventTypes=delivery&period=30d",
      undefined,
      "company_123"
    );
  });

  it("scopes a sequence event stream to one email step", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      events: [],
      pagination: { page: 1, limit: 100, total: 0, totalPages: 0 },
    });

    await handleToolCall("list_sequence_events", {
      companyId: "company_123",
      sequenceId: "seq_123",
      automationNodeId: "node_email_4",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/metrics/sequences/seq_123/events?automationNodeId=node_email_4",
      undefined,
      "company_123"
    );
  });

  it("documents per-step sends on get_sequence_stats steps[]", () => {
    // The gap this closes: steps[] was already returned but undeclared, so
    // agents read the schema, concluded per-step sends did not exist, and
    // rebuilt them from raw events.
    const sequenceTool = tools.find(
      (candidate) => candidate.name === "get_sequence_stats"
    );
    const stepsSchema = sequenceTool?.outputSchema?.properties?.["steps"] as
      | {
          type?: string;
          description?: string;
          items?: { properties?: Record<string, unknown> };
        }
      | undefined;

    expect(stepsSchema?.type).toBe("array");
    expect(stepsSchema?.description).toContain("sent/delivered/opened/clicked");
    expect(stepsSchema?.items?.properties).toHaveProperty("step");
    expect(stepsSchema?.items?.properties).toHaveProperty("nodeId");
    expect(stepsSchema?.items?.properties).toHaveProperty("stats");
  });

  it("lists per-email metrics across sequences for one step", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emails: [],
      totals: { emails: 0, sent: 0 },
      pagination: { page: 1, limit: 50, total: 0, totalPages: 0 },
    });

    await handleToolCall("list_email_metrics", {
      companyId: "company_123",
      sequenceId: ["seq_1", "seq_2"],
      step: 4,
      sort: "sent",
      order: "desc",
      limit: 100,
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/metrics/emails?sequenceId=seq_1%2Cseq_2&step=4&sort=sent&order=desc&limit=100",
      undefined,
      "company_123"
    );
  });

  it("accepts a bare string for the sequenceId list", async () => {
    // Models routinely pass a single ID for an array parameter; dropping it
    // would silently widen the breakdown to every sequence in the account.
    mockApiRequest.mockResolvedValueOnce({ success: true, emails: [] });

    await handleToolCall("list_email_metrics", {
      sequenceId: "seq_1",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/metrics/emails?sequenceId=seq_1",
      undefined,
      undefined
    );
  });

  it("rejects an unsupported list_email_metrics sort before calling the API", async () => {
    const result = await handleToolCall("list_email_metrics", {
      sort: "bounces",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("`sort` must be one of");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects conflicting list_email_metrics scopes before calling the API", async () => {
    const result = await handleToolCall("list_email_metrics", {
      sequenceId: ["seq_1"],
      campaignId: ["camp_1"],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`campaignId` cannot be combined with `sequenceId` or `step`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects email types that conflict with list_email_metrics scopes", async () => {
    const cases = [
      {
        args: { emailType: "campaign", sequenceId: ["seq_1"] },
        message: "`emailType` campaign cannot be combined",
      },
      {
        args: { emailType: "campaign", step: 2 },
        message: "`emailType` campaign cannot be combined",
      },
      {
        args: { emailType: "sequence", campaignId: ["camp_1"] },
        message: "`emailType` sequence cannot be combined",
      },
    ];

    for (const testCase of cases) {
      const result = await handleToolCall("list_email_metrics", testCase.args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(testCase.message);
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects invalid event types before calling the event APIs", async () => {
    const result = await handleToolCall("list_campaign_events", {
      campaignId: "camp_123",
      eventTypes: ["delivery", "purchase"],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`eventTypes` item 2 must be one of send, delivery, bounce, complaint, open, click, unsubscribe, delivery_delay, transport_failure"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("accepts transport_failure event types (API/MCP parity)", async () => {
    // Regression: the REST API accepted transport_failure while this mirrored
    // validator rejected it, so MCP calls failed before reaching the API.
    mockApiRequest.mockResolvedValueOnce({ success: true, events: [] });

    const result = await handleToolCall("list_campaign_events", {
      campaignId: "camp_123",
      eventTypes: ["transport_failure"],
    });

    expect(result.isError).not.toBe(true);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/metrics/campaigns/camp_123/events?eventTypes=transport_failure",
      undefined,
      undefined
    );
  });

  it("calls the A/B restart API with control and generation options", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      abTest: { id: "ab_new" },
    });

    await handleToolCall("restart_ab_test", {
      companyId: "company_123",
      abTestId: "ab_123",
      sourceVariantId: "var_b",
      testType: "content",
      winnerThreshold: 120,
      variantCount: 3,
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/ab-tests/ab_123/restart",
      {
        sourceVariantId: "var_b",
        testType: "content",
        winnerThreshold: 120,
        variantCount: 3,
      },
      "company_123"
    );
  });

  it("selects a campaign A/B winner through the public API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      abTest: { id: "ab_123", winningVariantId: "var_b" },
    });

    await handleToolCall("select_ab_test_winner", {
      companyId: "company_123",
      abTestId: "ab_123",
      variantId: "var_b",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/ab-tests/ab_123/select-winner",
      { variantId: "var_b" },
      "company_123"
    );
  });

  it("resumes a sequence A/B test through the public API", async () => {
    const resumed = {
      success: true,
      abTest: { id: "ab_123", winningVariantId: null, autoSelectWinner: false },
    };
    mockApiRequest.mockResolvedValueOnce(resumed);
    mockApiRequest.mockResolvedValueOnce(resumed);

    await handleToolCall("resume_ab_test", {
      companyId: "company_123",
      abTestId: "ab_123",
    });
    await handleToolCall("resume_ab_test", {
      companyId: "company_123",
      abTestId: "ab_123",
      confirmLiveChange: true,
    });

    expect(mockApiRequest.mock.calls).toEqual([
      ["POST", "/api/v1/ab-tests/ab_123/resume", {}, "company_123"],
      [
        "POST",
        "/api/v1/ab-tests/ab_123/resume",
        { confirmLiveChange: true },
        "company_123",
      ],
    ]);

    const invalid = await handleToolCall("resume_ab_test", {
      companyId: "company_123",
      abTestId: "ab_123",
      confirmLiveChange: "yes",
    });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0]?.text).toContain(
      "`confirmLiveChange` must be a boolean when calling `resume_ab_test`."
    );
    expect(mockApiRequest).toHaveBeenCalledTimes(2);
  });

  it("passes confirmLiveChange when changing a live sequence winner", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      abTest: { id: "ab_123", winningVariantId: "var_c" },
    });

    await handleToolCall("select_ab_test_winner", {
      companyId: "company_123",
      abTestId: "ab_123",
      variantId: "var_c",
      confirmLiveChange: true,
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/ab-tests/ab_123/select-winner",
      { variantId: "var_c", confirmLiveChange: true },
      "company_123"
    );

    const invalid = await handleToolCall("select_ab_test_winner", {
      companyId: "company_123",
      abTestId: "ab_123",
      variantId: "var_c",
      confirmLiveChange: "yes",
    });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0]?.text).toContain(
      "`confirmLiveChange` must be a boolean when calling `select_ab_test_winner`."
    );
    expect(mockApiRequest).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid A/B restart options before calling the API", async () => {
    const result = await handleToolCall("restart_ab_test", {
      abTestId: "ab_123",
      testType: "body",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`restart_ab_test` testType must be `subject` or `content`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects update_ab_test_variant calls that omit all update fields", async () => {
    const result = await handleToolCall("update_ab_test_variant", {
      abTestId: "ab_123",
      variantId: "var_b",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at least one of `subject`, `previewText`, `html`, or `blocks` when calling `update_ab_test_variant`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects mixed html and blocks content in update_ab_test_variant", async () => {
    const result = await handleToolCall("update_ab_test_variant", {
      abTestId: "ab_123",
      variantId: "var_b",
      html: "<p>Hello</p>",
      blocks: [],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `html` or `blocks` when calling `update_ab_test_variant`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("calls the A/B variant update API with supported fields", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      variant: { id: "var_b", subject: "New subject" },
    });

    await handleToolCall("update_ab_test_variant", {
      companyId: "company_123",
      abTestId: "ab_123",
      variantId: "var_b",
      subject: "New subject",
      confirmLiveChange: true,
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/ab-tests/ab_123/variants/var_b",
      {
        companyId: "company_123",
        abTestId: "ab_123",
        variantId: "var_b",
        subject: "New subject",
        confirmLiveChange: true,
      },
      "company_123"
    );
  });
});

describe("subscriber analytics tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("passes machine engagement flags through subscriber detail tools", async () => {
    mockApiRequest.mockResolvedValue({
      success: true,
      subscriber: {
        email: "user@example.com",
        emailStats: null,
        activity: [],
        sequenceEnrollments: [],
      },
    });

    await handleToolCall("get_subscriber", {
      companyId: "company_123",
      email: "user@example.com",
      includeMachineEngagement: true,
    });
    await handleToolCall("get_subscriber_activity", {
      companyId: "company_123",
      externalId: "user_123",
      includeMachineEngagement: true,
    });

    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "GET",
      "/api/v1/subscribers/user%40example.com?includeMachineEngagement=true",
      undefined,
      "company_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "GET",
      "/api/v1/subscribers/external?includeMachineEngagement=true&externalId=user_123",
      undefined,
      "company_123"
    );
  });
});

describe("transactional email tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes transactional read, create, update, and send tools", () => {
    const toolNames = tools.map((tool) => tool.name);

    expect(toolNames).toContain("list_transactional_emails");
    expect(toolNames).toContain("get_transactional_email");
    expect(toolNames).toContain("create_transactional_email");
    expect(toolNames).toContain("update_transactional_email");
    expect(toolNames).toContain("send_email");
  });

  it("publishes the supported send_email arguments", () => {
    const sendEmailTool = tools.find((tool) => tool.name === "send_email");
    const inputSchema = sendEmailTool?.inputSchema as
      | {
          required?: string[];
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        }
      | undefined;
    const properties = inputSchema?.properties as
      Record<string, { description?: string }> | undefined;

    expect(inputSchema?.required).toEqual(["to"]);
    expect(inputSchema?.additionalProperties).toBe(false);
    expect(inputSchema?.properties).toHaveProperty("subject");
    expect(inputSchema?.properties).toHaveProperty("html");
    expect(inputSchema?.properties).toHaveProperty("templateId");
    expect(inputSchema?.properties).toHaveProperty("emailType");
    expect(inputSchema?.properties).toHaveProperty("replyTo");
    expect(inputSchema?.properties).toHaveProperty("senderProfileId");
    expect(inputSchema?.properties).toHaveProperty("fromEmail");
    expect(inputSchema?.properties).toHaveProperty("fromName");
    expect(inputSchema?.properties).toHaveProperty("replyProfileId");
    expect(inputSchema?.properties).toHaveProperty("replyToName");
    expect(inputSchema?.properties).toHaveProperty("idempotencyKey");
    expect(inputSchema?.properties).toHaveProperty("attachments");
    expect(inputSchema?.properties).toHaveProperty("trackingSettings");
    expect(properties?.["headers"]).toMatchObject({
      type: "object",
      additionalProperties: { type: "string" },
      description: expect.stringContaining("List-Unsubscribe"),
    });
    expect(sendEmailTool?.outputSchema?.properties).toHaveProperty(
      "ignoredHeaders"
    );
    expect(properties?.["trackAs"]).toMatchObject({
      type: "string",
      maxLength: 255,
      description: expect.stringContaining("code-managed transactional email"),
    });
    expect(properties?.["trackingSettings"]).toMatchObject({
      description: expect.stringContaining(
        "cannot enable tracking the account has disabled"
      ),
      properties: {
        clickTracking: {
          description: expect.stringContaining(
            "skip click-link rewriting for this send only"
          ),
        },
        openTracking: {
          description: expect.stringContaining(
            "skip the open-tracking pixel for this send only"
          ),
        },
      },
    });
    expect(sendEmailTool?.outputSchema?.properties).toHaveProperty("emailType");
    expect(sendEmailTool?.description).toContain(
      "saved first and last names fill omitted name variables"
    );
    expect(sendEmailTool?.description).toContain("{{viewInBrowserUrl}}");
    expect(properties?.["variables"]?.description).toContain(
      "explicit values, including blanks, take precedence"
    );
    expect(properties?.["subscriberExternalId"]?.description).toContain(
      "saved-name personalization"
    );
  });

  it("maps send_email subject and html arguments to the transactional API body", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_123",
    });

    await handleToolCall("send_email", {
      companyId: "company_123",
      to: "user@example.com",
      subject: "Connection test",
      html: "<p>Connected.</p>",
      variables: { firstName: "Paul" },
      subscriberExternalId: "subscriber_123",
      replyTo: "Support <support@example.com>",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: "user@example.com",
        subject: "Connection test",
        body: "<p>Connected.</p>",
        variables: { firstName: "Paul" },
        subscriberExternalId: "subscriber_123",
        replyTo: "Support <support@example.com>",
      },
      "company_123"
    );
  });

  it("forwards send_email senderProfileId and replyProfileId to the transactional API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_brand_123",
    });

    await handleToolCall("send_email", {
      to: "user@example.com",
      subject: "StudyBoost test",
      html: "<p>From StudyBoost.</p>",
      senderProfileId: "sender_studyboost",
      replyProfileId: "reply_studyboost",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: "user@example.com",
        subject: "StudyBoost test",
        body: "<p>From StudyBoost.</p>",
        senderProfileId: "sender_studyboost",
        replyProfileId: "reply_studyboost",
      },
      undefined
    );
  });

  it("forwards send_email fromEmail and fromName to the transactional API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_from_email_123",
    });

    await handleToolCall("send_email", {
      to: "user@example.com",
      templateId: "receipt",
      fromEmail: "hello@studyboost.com",
      fromName: "StudyBoost",
      replyTo: "support@studyboost.com",
      replyToName: "StudyBoost Support",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: "user@example.com",
        slug: "receipt",
        fromEmail: "hello@studyboost.com",
        fromName: "StudyBoost",
        replyTo: "support@studyboost.com",
        replyToName: "StudyBoost Support",
      },
      undefined
    );
  });

  it("rejects send_email calls that provide both senderProfileId and fromEmail", async () => {
    const result = await handleToolCall("send_email", {
      to: "user@example.com",
      subject: "Test",
      html: "<p>Hi</p>",
      senderProfileId: "sender_123",
      fromEmail: "hello@studyboost.com",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `fromEmail` or `senderProfileId` when calling `send_email`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects send_email calls that provide fromName without fromEmail", async () => {
    const result = await handleToolCall("send_email", {
      to: "user@example.com",
      subject: "Test",
      html: "<p>Hi</p>",
      fromName: "StudyBoost",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`fromName` requires `fromEmail`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects send_email calls that provide both replyTo and replyProfileId", async () => {
    const result = await handleToolCall("send_email", {
      to: "user@example.com",
      templateId: "welcome-email",
      replyTo: "support@example.com",
      replyProfileId: "reply_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `replyTo` or `replyProfileId` when calling `send_email`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards multi-address Reply-To strings and arrays in send_email", async () => {
    const prodReplyTo =
      '"Seyyah Mobile" <support@seyyahmobile.com>, partners@roamlinx.com';
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_multi_str",
    });
    const strResult = await handleToolCall("send_email", {
      to: "user@example.com",
      subject: "Hello",
      html: "<p>Hi</p>",
      replyTo: prodReplyTo,
    });
    expect(strResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      expect.objectContaining({ replyTo: prodReplyTo }),
      undefined
    );

    const arrayReplyTo = [
      '"Acme, Inc." <support@acme.com>',
      "partners@roamlinx.com",
    ];
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_multi_arr",
    });
    const arrResult = await handleToolCall("send_email", {
      to: "user@example.com",
      subject: "Hello",
      html: "<p>Hi</p>",
      replyTo: arrayReplyTo,
    });
    expect(arrResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      expect.objectContaining({ replyTo: arrayReplyTo }),
      undefined
    );
  });

  it("rejects malformed, injected, or oversized replyTo in send_email and campaign tools before hitting the API", async () => {
    for (const badReplyTo of [
      "   ",
      "not an email",
      "support @example.com",
      "support@example.com\r\nBcc: evil@attacker.com",
      [],
      ["support@example.com", "garbage"],
      Array.from({ length: 6 }, (_, index) => `user${index + 1}@example.com`),
      Array.from(
        { length: 5 },
        (_, index) =>
          `"Very Long Customer Support Department ${index + 1}" <support-team-${index + 1}@example.com>`
      ),
    ]) {
      const result = await handleToolCall("send_email", {
        to: "user@example.com",
        subject: "Hello",
        html: "<p>Hi</p>",
        replyTo: badReplyTo,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(
        "Reply-To must be an email address or a comma-separated list of addresses"
      );
    }

    const campaignResult = await handleToolCall("create_campaign", {
      name: "Campaign",
      subject: "Hello",
      html: "<p>Hi</p>",
      replyTo: "support@example.com\r\nBcc: evil@attacker.com",
    });
    expect(campaignResult.isError).toBe(true);
    expect(campaignResult.content[0]?.text).toContain(
      "`replyTo` must be a valid email address"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("maps send_email templateId to the transactional API slug", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_123",
    });

    await handleToolCall("send_email", {
      to: "user@example.com",
      templateId: "welcome-email",
      variables: { firstName: "Paul" },
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: "user@example.com",
        slug: "welcome-email",
        variables: { firstName: "Paul" },
      },
      undefined
    );
  });

  it("forwards send_email trackAs with direct content", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_123",
      transactional: {
        id: "tx_1",
        slug: "weekly-report",
        name: "Weekly report",
      },
    });

    await handleToolCall("send_email", {
      to: "user@example.com",
      subject: "Your week",
      html: "<p>Stats</p>",
      trackAs: "weekly-report",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: "user@example.com",
        subject: "Your week",
        body: "<p>Stats</p>",
        trackAs: "weekly-report",
      },
      undefined
    );
  });

  it("rejects send_email trackAs combined with templateId", async () => {
    const result = await handleToolCall("send_email", {
      to: "user@example.com",
      templateId: "welcome-email",
      trackAs: "welcome",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`trackAs` only applies to direct `subject` and `html` sends"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards send_email idempotencyKey as the retry header", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_retry_safe_123",
    });

    await handleToolCall("send_email", {
      companyId: "company_123",
      to: "user@example.com",
      templateId: "receipt",
      idempotencyKey: "order-123-receipt",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: "user@example.com",
        slug: "receipt",
      },
      "company_123",
      { "Idempotency-Key": "order-123-receipt" }
    );
  });

  it("forwards send_email inline attachments", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_attachment_123",
    });

    await handleToolCall("send_email", {
      to: "user@example.com",
      subject: "Ticket",
      html: '<img src="cid:ticket-qr">',
      attachments: [
        {
          filename: "ticket.png",
          path: "https://example.com/ticket.png",
          contentId: "ticket-qr",
          contentType: "image/png",
        },
      ],
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      expect.objectContaining({
        attachments: [
          {
            filename: "ticket.png",
            path: "https://example.com/ticket.png",
            contentId: "ticket-qr",
            contentType: "image/png",
          },
        ],
      }),
      undefined
    );
  });

  it("maps marketing emailType to the transactional send API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_marketing_123",
    });

    await handleToolCall("send_email", {
      to: "user@example.com",
      templateId: "trial-reminder",
      emailType: "marketing",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: "user@example.com",
        slug: "trial-reminder",
        emailType: "marketing",
      },
      undefined
    );
  });

  it("forwards send_email trackingSettings opt-outs to the API body", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_track_123",
    });

    await handleToolCall("send_email", {
      to: "user@example.com",
      templateId: "order-confirmation",
      trackingSettings: {
        clickTracking: false,
        openTracking: false,
        replyTracking: false,
      },
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: "user@example.com",
        slug: "order-confirmation",
        trackingSettings: {
          clickTracking: false,
          openTracking: false,
          replyTracking: false,
        },
      },
      undefined
    );
  });

  it("forwards send_email headers to the API body", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_123",
      ignoredHeaders: [{ name: "From", reason: "reserved" }],
    });
    const headers = {
      "List-Unsubscribe": "<https://example.com/unsubscribe/abc>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    };

    await handleToolCall("send_email", {
      to: "user@example.com",
      templateId: "weekly-digest",
      headers,
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      expect.objectContaining({ slug: "weekly-digest", headers }),
      undefined
    );
  });

  it("rejects send_email headers that are not an object of strings", async () => {
    for (const [headers, message] of [
      [["X-A: 1"], "`headers` must be an object"],
      [null, "`headers` must be an object"],
      [{ "X-Priority": 1 }, "`headers.X-Priority` must be a string"],
    ] as const) {
      const result = await handleToolCall("send_email", {
        to: "user@example.com",
        templateId: "weekly-digest",
        headers,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(message);
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects non-boolean send_email trackingSettings fields", async () => {
    const result = await handleToolCall("send_email", {
      to: "user@example.com",
      templateId: "order-confirmation",
      trackingSettings: { clickTracking: "no" },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`trackingSettings.clickTracking` must be a boolean"
    );

    const replyResult = await handleToolCall("send_email", {
      to: "user@example.com",
      templateId: "order-confirmation",
      trackingSettings: { replyTracking: "no" },
    });

    expect(replyResult.isError).toBe(true);
    expect(replyResult.content[0]?.text).toContain(
      "`trackingSettings.replyTracking` must be a boolean"
    );
  });

  it("omits send_email tracking flags when not provided", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_no_track_123",
    });

    await handleToolCall("send_email", {
      to: "user@example.com",
      templateId: "order-confirmation",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: "user@example.com",
        slug: "order-confirmation",
      },
      undefined
    );
  });

  it("rejects unsupported send_email emailType values", async () => {
    const result = await handleToolCall("send_email", {
      to: "user@example.com",
      templateId: "welcome-email",
      emailType: "bulk",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`emailType` must be `marketing` or `transactional` when calling `send_email`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects mixed send_email template and direct-content modes", async () => {
    const result = await handleToolCall("send_email", {
      to: "user@example.com",
      templateId: "welcome-email",
      subject: "Connection test",
      html: "<p>Connected.</p>",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`templateId` cannot be combined with `subject` or `html` when calling `send_email`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects incomplete send_email direct content", async () => {
    const subjectOnlyResult = await handleToolCall("send_email", {
      to: "user@example.com",
      subject: "Connection test",
    });
    const htmlOnlyResult = await handleToolCall("send_email", {
      to: "user@example.com",
      html: "<p>Connected.</p>",
    });

    expect(subjectOnlyResult.isError).toBe(true);
    expect(subjectOnlyResult.content[0]?.text).toContain(
      "Provide either `templateId` or both `subject` and `html` when calling `send_email`."
    );
    expect(htmlOnlyResult.isError).toBe(true);
    expect(htmlOnlyResult.content[0]?.text).toContain(
      "Provide either `templateId` or both `subject` and `html` when calling `send_email`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("publishes multi-recipient send_email fields in the schema", () => {
    const sendEmailTool = tools.find((tool) => tool.name === "send_email");
    const inputSchema = sendEmailTool?.inputSchema as
      { properties?: Record<string, unknown> } | undefined;
    const properties = inputSchema?.properties as
      | Record<
          string,
          { type?: string | string[]; maxItems?: number; description?: string }
        >
      | undefined;

    expect(properties?.["to"]?.type).toEqual(["string", "array"]);
    expect(properties?.["to"]?.maxItems).toBe(50);
    expect(properties?.["cc"]?.type).toEqual(["string", "array"]);
    expect(properties?.["cc"]?.maxItems).toBe(50);
    expect(properties?.["bcc"]?.type).toEqual(["string", "array"]);
    expect(properties?.["bcc"]?.maxItems).toBe(50);
    expect(properties?.["cc"]?.description).toContain("visible to every");
    expect(properties?.["bcc"]?.description).toContain(
      "hidden from the other recipients"
    );
    expect(sendEmailTool?.outputSchema?.properties).toHaveProperty("cc");
    expect(sendEmailTool?.outputSchema?.properties).toHaveProperty("bcc");
  });

  it("forwards send_email to arrays with cc and bcc recipients", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_shared_123",
    });

    await handleToolCall("send_email", {
      companyId: "company_123",
      to: ["buyer@example.com", "ops@example.com"],
      cc: ["billing@example.com"],
      bcc: "archive@example.com",
      templateId: "order-confirmation",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: ["buyer@example.com", "ops@example.com"],
        cc: ["billing@example.com"],
        bcc: "archive@example.com",
        slug: "order-confirmation",
      },
      "company_123"
    );
  });

  it("drops repeated addresses inside a send_email recipient list", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_dedupe_123",
    });

    await handleToolCall("send_email", {
      to: ["buyer@example.com", " BUYER@example.com "],
      templateId: "order-confirmation",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: ["buyer@example.com"],
        slug: "order-confirmation",
      },
      undefined
    );
  });

  it("drops repeated addresses from lower-priority send_email fields", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_cross_dedupe_123",
    });

    await handleToolCall("send_email", {
      to: "buyer@example.com",
      cc: ["BUYER@example.com", "billing@example.com"],
      bcc: ["billing@example.com", "archive@example.com"],
      templateId: "order-confirmation",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: "buyer@example.com",
        cc: ["billing@example.com"],
        bcc: ["archive@example.com"],
        slug: "order-confirmation",
      },
      undefined
    );
  });

  it("applies send_email recipient policy after cross-field deduplication", async () => {
    mockApiRequest.mockResolvedValue({
      success: true,
      emailSendId: "send_single_123",
    });

    await handleToolCall("send_email", {
      to: "user@example.com",
      cc: "USER@example.com",
      templateId: "trial-reminder",
      emailType: "marketing",
    });
    await handleToolCall("send_email", {
      to: "user@example.com",
      bcc: ["USER@example.com"],
      subscriberExternalId: "subscriber_123",
      templateId: "trial-reminder",
    });

    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/transactional/send",
      {
        to: "user@example.com",
        slug: "trial-reminder",
        emailType: "marketing",
      },
      undefined
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "POST",
      "/api/v1/transactional/send",
      {
        to: "user@example.com",
        slug: "trial-reminder",
        subscriberExternalId: "subscriber_123",
      },
      undefined
    );
  });

  it("omits send_email cc and bcc when they resolve to nothing", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_no_cc_123",
    });

    await handleToolCall("send_email", {
      to: "user@example.com",
      cc: [],
      bcc: null,
      templateId: "welcome-email",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: "user@example.com",
        slug: "welcome-email",
      },
      undefined
    );
  });

  it("rejects more than 50 send_email recipients in one field", async () => {
    const many = Array.from(
      { length: 51 },
      (_, index) => `user-${index}@example.com`
    );

    const toResult = await handleToolCall("send_email", {
      to: many,
      templateId: "welcome-email",
    });
    const ccResult = await handleToolCall("send_email", {
      to: "user@example.com",
      cc: many,
      templateId: "welcome-email",
    });

    expect(toResult.isError).toBe(true);
    expect(toResult.content[0]?.text).toContain(
      "`to` accepts at most 50 email addresses when calling `send_email`."
    );
    expect(ccResult.isError).toBe(true);
    expect(ccResult.content[0]?.text).toContain(
      "`cc` accepts at most 50 email addresses when calling `send_email`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("applies the send_email recipient cap before deduplication", async () => {
    const result = await handleToolCall("send_email", {
      to: Array.from({ length: 51 }, () => "same@example.com"),
      templateId: "welcome-email",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`to` accepts at most 50 email addresses when calling `send_email`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects non-string send_email recipient entries", async () => {
    const result = await handleToolCall("send_email", {
      to: ["user@example.com", 42],
      templateId: "welcome-email",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`to` item 2 must be an email address when calling `send_email`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects a send_email call whose recipient list is empty", async () => {
    const result = await handleToolCall("send_email", {
      to: [],
      templateId: "welcome-email",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`to` is required when calling `send_email`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects marketing send_email calls that use a shared recipient list", async () => {
    const ccResult = await handleToolCall("send_email", {
      to: "user@example.com",
      cc: ["billing@example.com"],
      templateId: "trial-reminder",
      emailType: "marketing",
    });
    const multiToResult = await handleToolCall("send_email", {
      to: ["a@example.com", "b@example.com"],
      templateId: "trial-reminder",
      emailType: "marketing",
    });

    expect(ccResult.isError).toBe(true);
    expect(ccResult.content[0]?.text).toContain(
      "Marketing sends accept exactly one `to` address and do not support `cc` or `bcc` when calling `send_email`."
    );
    expect(multiToResult.isError).toBe(true);
    expect(multiToResult.content[0]?.text).toContain(
      "Marketing sends accept exactly one `to` address and do not support `cc` or `bcc` when calling `send_email`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects send_email subscriberExternalId on a shared recipient list", async () => {
    const result = await handleToolCall("send_email", {
      to: ["buyer@example.com", "ops@example.com"],
      subscriberExternalId: "subscriber_123",
      templateId: "order-confirmation",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`subscriberExternalId` is only supported for single-recipient sends when calling `send_email`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("treats a whitespace subscriberExternalId as absent for recipient policy", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      emailSendId: "send_shared_123",
    });

    await handleToolCall("send_email", {
      to: ["buyer@example.com", "ops@example.com"],
      subscriberExternalId: "   ",
      templateId: "order-confirmation",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional/send",
      {
        to: ["buyer@example.com", "ops@example.com"],
        slug: "order-confirmation",
      },
      undefined
    );
  });

  it("publishes create_transactional_email content fields in the schema", () => {
    const createTransactionalTool = tools.find(
      (tool) => tool.name === "create_transactional_email"
    );
    const inputSchema = createTransactionalTool?.inputSchema as
      | {
          required?: string[];
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["name"]);
    expect(inputSchema?.additionalProperties).toBe(false);
    expect(inputSchema?.properties).toHaveProperty("slug");
    expect(inputSchema?.properties).toHaveProperty("previewText");
    expect(inputSchema?.properties).toHaveProperty("html");
    expect(inputSchema?.properties).toHaveProperty("blocks");
    expect(inputSchema?.properties).toHaveProperty("prompt");
    expect(inputSchema?.properties).toHaveProperty("style");
    expect(inputSchema?.properties).toHaveProperty("tone");
    expect(inputSchema?.properties).toHaveProperty("enabled");
  });

  it("calls the transactional detail API by ID or slug", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      transactional: { id: "txn_123", slug: "welcome-email" },
    });

    await handleToolCall("get_transactional_email", {
      idOrSlug: "welcome-email",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/transactional/welcome-email",
      undefined,
      undefined
    );
  });

  it("rejects update_transactional_email calls that omit all update fields", async () => {
    const result = await handleToolCall("update_transactional_email", {
      idOrSlug: "welcome-email",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at least one of `name`, `enabled`, `subject`, `previewText`, `html`, `blocks`, or `labels` when calling `update_transactional_email`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects create_transactional_email calls that omit body content", async () => {
    const result = await handleToolCall("create_transactional_email", {
      name: "Password Reset",
      subject: "Reset your password",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `prompt`, `html`, or `blocks` when calling `create_transactional_email`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("requires a subject for non-prompt create_transactional_email calls", async () => {
    const result = await handleToolCall("create_transactional_email", {
      name: "Password Reset",
      html: "<p>Reset link: {{RESET_URL}}</p>",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`subject` is required unless `prompt` is provided when calling `create_transactional_email`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects mixed html and blocks content in create_transactional_email", async () => {
    const result = await handleToolCall("create_transactional_email", {
      name: "Password Reset",
      subject: "Reset your password",
      html: "<p>Hello</p>",
      blocks: [],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `html` or `blocks` when calling `create_transactional_email`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects mixing prompt and html content in create_transactional_email", async () => {
    const result = await handleToolCall("create_transactional_email", {
      name: "Password Reset",
      prompt: "Create a password reset email",
      html: "<p>Hello</p>",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `prompt`, `html`, or `blocks` when calling `create_transactional_email`, not multiple content sources."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects style without prompt in create_transactional_email", async () => {
    const result = await handleToolCall("create_transactional_email", {
      name: "Password Reset",
      subject: "Reset your password",
      html: "<p>Hello</p>",
      style: "minimal",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`style` and `tone` can only be used with `prompt` when calling `create_transactional_email`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("calls the transactional create API with supported fields", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      transactional: { id: "txn_123", slug: "password-reset" },
    });

    await handleToolCall("create_transactional_email", {
      companyId: "company_123",
      name: "Password Reset",
      slug: "password-reset",
      subject: "Reset your password",
      previewText: "Use this link to reset your password.",
      html: "<p>Reset link: {{RESET_URL}}</p>",
      enabled: false,
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional",
      {
        name: "Password Reset",
        slug: "password-reset",
        subject: "Reset your password",
        previewText: "Use this link to reset your password.",
        html: "<p>Reset link: {{RESET_URL}}</p>",
        enabled: false,
      },
      "company_123"
    );
  });

  it("forwards prompt creation directly to the transactional API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      transactional: {
        id: "txn_123",
        name: "Password Reset",
        slug: "password-reset",
      },
    });

    const result = await handleToolCall("create_transactional_email", {
      companyId: "company_123",
      name: "Password Reset",
      slug: "password-reset",
      prompt: "Create a concise password reset email with RESET_URL.",
      style: "minimal",
      tone: "professional",
      enabled: false,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledTimes(1);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional",
      {
        name: "Password Reset",
        slug: "password-reset",
        prompt: "Create a concise password reset email with RESET_URL.",
        style: "minimal",
        tone: "professional",
        enabled: false,
      },
      "company_123"
    );
  });

  it("rejects mixed html and blocks content in update_transactional_email", async () => {
    const result = await handleToolCall("update_transactional_email", {
      idOrSlug: "welcome-email",
      html: "<p>Hello</p>",
      blocks: [],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `html` or `blocks` when calling `update_transactional_email`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("calls the transactional update API with supported fields", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      transactional: { id: "txn_123", slug: "welcome-email" },
    });

    await handleToolCall("update_transactional_email", {
      idOrSlug: "welcome-email",
      subject: "Updated subject",
      html: "<p>Updated body</p>",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/transactional/welcome-email",
      {
        subject: "Updated subject",
        html: "<p>Updated body</p>",
      },
      undefined
    );
  });
});

describe("update_campaign tool validation", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("fetches an email send by ID", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      source: "database",
      emailSend: {
        id: "send_123",
        companyId: "comp_123",
        subject: "Welcome",
        emailBody: "<p>Hello</p>",
      },
      events: [],
    });

    const result = await handleToolCall("get_email_send", {
      companyId: "comp_123",
      emailSendId: "send_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest.mock.calls[0]).toEqual([
      "GET",
      "/api/v1/email-sends/send_123",
      undefined,
      "comp_123",
    ]);

    const payload = JSON.parse(result.content[0]?.text ?? "{}") as {
      emailSend: { url: string };
      appUrls: { emailSend: string };
    };
    expect(payload.emailSend.url).toBe(
      "https://sequenzy.com/dashboard/company/comp_123/sent-emails/send_123"
    );
    expect(payload.appUrls.emailSend).toBe(payload.emailSend.url);

    const getEmailSendTool = tools.find(
      (tool) => tool.name === "get_email_send"
    );
    expect(getEmailSendTool?.description).toContain(
      "copied-recipient identity"
    );
  });

  it("lists sent emails with dashboard-style filters", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      retentionDays: 14,
      emailSends: [{ id: "send_123", status: "opened" }],
      pagination: { page: 2, limit: 50, total: 1, totalPages: 1 },
    });

    const result = await handleToolCall("list_email_sends", {
      companyId: "comp_123",
      search: "Welcome",
      subject: "onboarding",
      recipient: "example.com",
      status: "opened",
      emailType: "transactional",
      transactionalEmailId: "transactional_123",
      days: 7,
      page: 2,
      limit: 50,
      sortField: "eventAt",
      sortOrder: "asc",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/email-sends?search=Welcome&subject=onboarding&recipient=example.com&transactionalEmailId=transactional_123&status=opened&emailType=transactional&sortField=eventAt&sortOrder=asc&days=7&page=2&limit=50",
      undefined,
      "comp_123"
    );
    const tool = tools.find(
      (candidate) => candidate.name === "list_email_sends"
    );
    expect(tool?.description).toContain("14 days");
    expect(tool?.description).toContain("inbound reply capture is enabled");
    expect(tool?.inputSchema.properties).toHaveProperty("subject");
    expect(tool?.outputSchema?.properties).toHaveProperty("retentionDays");
    const payload = JSON.parse(result.content[0]?.text ?? "{}") as {
      emailSends: Array<{ url: string }>;
    };
    expect(payload.emailSends[0]?.url).toBe(
      "https://sequenzy.com/dashboard/company/comp_123/sent-emails/send_123"
    );
  });

  it("filters sent emails by the analytics mailbox provider and a list", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      retentionDays: 14,
      emailSends: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
    });

    const result = await handleToolCall("list_email_sends", {
      mailboxProvider: "orange",
      listId: "list_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/email-sends?mailboxProvider=orange&listId=list_123",
      undefined,
      undefined
    );
    const tool = tools.find(
      (candidate) => candidate.name === "list_email_sends"
    );
    expect(tool?.inputSchema.properties).toHaveProperty("mailboxProvider");
    expect(tool?.inputSchema.properties).toHaveProperty("listId");
  });

  it("filters sent emails to blocked or soft bounces", async () => {
    for (const bounceType of ["Blocked", "Soft"]) {
      mockApiRequest.mockResolvedValueOnce({
        success: true,
        retentionDays: 14,
        emailSends: [],
        pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
      });

      const result = await handleToolCall("list_email_sends", {
        companyId: "comp_123",
        status: "bounced",
        bounceType,
      });

      expect(result.isError).toBeUndefined();
      expect(mockApiRequest).toHaveBeenCalledWith(
        "GET",
        `/api/v1/email-sends?status=bounced&bounceType=${bounceType}`,
        undefined,
        "comp_123"
      );
    }
  });

  it("filters sent emails by one sequence step", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      retentionDays: 14,
      emailSends: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
    });

    await handleToolCall("list_email_sends", {
      automationId: "seq_123",
      automationNodeId: "node_email_4",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/email-sends?automationId=seq_123&automationNodeId=node_email_4",
      undefined,
      undefined
    );
  });

  it("rejects unsupported sent-email filters before the API request", async () => {
    const result = await handleToolCall("list_email_sends", {
      status: "unknown",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`status` must be one of pending, sent, delivered"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("publishes sending identity update fields in the schema", () => {
    const updateCampaignTool = tools.find(
      (tool) => tool.name === "update_campaign"
    );
    const inputSchema = updateCampaignTool?.inputSchema as
      | {
          required?: string[];
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["campaignId"]);
    expect(inputSchema?.additionalProperties).toBe(false);
    expect(inputSchema?.properties).toHaveProperty("blocks");
    expect(inputSchema?.properties).toHaveProperty("replyTo");
    expect(inputSchema?.properties).toHaveProperty("replyProfileId");
    expect(inputSchema?.properties).toHaveProperty("fromEmail");
    expect(inputSchema?.properties).toHaveProperty("senderProfileId");
    expect(inputSchema?.properties).toHaveProperty("ccEmails");
    expect(inputSchema?.properties).toHaveProperty("bccEmails");
    expect(inputSchema?.properties).toHaveProperty("campaignData");
    expect(inputSchema?.properties).toHaveProperty("computedLists");
    expect(inputSchema?.properties).toHaveProperty("targetLists");
    expect(inputSchema?.properties).toHaveProperty("segmentId");
    expect(inputSchema?.properties).toHaveProperty("labels");
    expect(inputSchema?.properties).toHaveProperty("emailPreset");
    expect(inputSchema?.properties).toHaveProperty("sendTimeOptimization");
    expect(inputSchema?.properties).toHaveProperty("sendTimeWindowHours");
    expect(updateCampaignTool?.description).toContain("campaign-only");
  });

  it("forwards a content-only update_campaign, the shape a paused campaign accepts", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: { id: "camp_123", status: "paused" },
    });

    const result = await handleToolCall("update_campaign", {
      companyId: "comp_123",
      campaignId: "camp_123",
      subject: "Fixed link",
      previewText: "The right link this time",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/campaigns/camp_123",
      {
        companyId: "comp_123",
        campaignId: "camp_123",
        subject: "Fixed link",
        previewText: "The right link this time",
      },
      "comp_123"
    );
  });

  it("forwards an update_campaign audience change to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        targetLists: { type: "lists", listIds: ["list_123"] },
      },
    });

    const result = await handleToolCall("update_campaign", {
      companyId: "comp_123",
      campaignId: "camp_123",
      targetLists: { type: "lists", listIds: ["list_123"] },
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/campaigns/camp_123",
      expect.objectContaining({
        targetLists: { type: "lists", listIds: ["list_123"] },
      }),
      "comp_123"
    );
  });

  it("forwards a custom video thumbnail in campaign blocks", async () => {
    const blocks = [
      {
        type: "video",
        videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        thumbnailUrl: "https://cdn.example.com/product-tour.jpg",
      },
    ];

    const result = await handleToolCall("update_campaign", {
      companyId: "comp_123",
      campaignId: "camp_123",
      blocks,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/campaigns/camp_123",
      expect.objectContaining({ blocks }),
      "comp_123"
    );
  });

  it("rejects update_campaign calls that combine segmentId and targetLists", async () => {
    const result = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
      segmentId: "seg_123",
      targetLists: { type: "all" },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at most one of `segmentId`, `listIds`, or `targetLists` when calling `update_campaign`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("passes the listIds shorthand through schedule_campaign", async () => {
    mockApiRequest.mockResolvedValue({ success: true });

    await handleToolCall("schedule_campaign", {
      campaignId: "camp_123",
      scheduledAt: "2026-06-01T14:00:00Z",
      listIds: ["list_123"],
      companyId: "comp_123",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/schedule",
      {
        scheduledAt: "2026-06-01T14:00:00Z",
        listIds: ["list_123"],
      },
      "comp_123"
    );
  });

  it("rejects schedule_campaign calls that combine listIds and targetLists", async () => {
    const result = await handleToolCall("schedule_campaign", {
      campaignId: "camp_123",
      scheduledAt: "2026-06-01T14:00:00Z",
      listIds: ["list_123"],
      targetLists: { type: "all" },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `listIds` or `targetLists` when calling `schedule_campaign`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("publishes schedule_campaign with a plain object schema", () => {
    const scheduleCampaignTool = tools.find(
      (tool) => tool.name === "schedule_campaign"
    );
    const inputSchema = scheduleCampaignTool?.inputSchema as
      | {
          required?: string[];
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(scheduleCampaignTool?.description).toContain("non-empty subject");
    expect(scheduleCampaignTool?.description).toContain(
      "at least one audience include rule"
    );
    expect(scheduleCampaignTool?.description).toContain(
      "Send Time Optimization"
    );
    expect(scheduleCampaignTool?.description).toContain("campaign-only");
    expect(inputSchema?.required).toEqual(["campaignId", "scheduledAt"]);
    expect(inputSchema?.additionalProperties).toBe(false);
    expect(inputSchema?.properties).toHaveProperty("targetLists");
    expect(
      (
        inputSchema?.properties?.["targetLists"] as
          { description?: string } | undefined
      )?.description
    ).toContain("{type:'rules'");
    // The audience union is discoverable from the schema itself, not only the
    // description: agents that read schemas must see the type discriminator.
    const targetListsSchema = inputSchema?.properties?.["targetLists"] as
      { properties?: Record<string, unknown>; required?: string[] } | undefined;
    expect(
      (targetListsSchema?.properties?.["type"] as { enum?: string[] })?.enum
    ).toEqual(["all", "lists", "segment", "filtered", "rules"]);
    expect(targetListsSchema?.required).toEqual(["type"]);
    expect(targetListsSchema?.properties).toHaveProperty("listIds");
    expect(inputSchema?.properties).toHaveProperty("listIds");
    expect(inputSchema?.properties).toHaveProperty("sendTimeOptimization");
    expect(inputSchema?.properties).toHaveProperty("sendTimeWindowHours");
    expect(inputSchema?.properties).toHaveProperty("spreadOverHours");
    expect(inputSchema?.properties).toHaveProperty("maxRecipients");
    expect(
      (
        inputSchema?.properties?.["sendTimeOptimization"] as
          { description?: string } | undefined
      )?.description
    ).toContain("Campaign-only");
    expect(
      (
        inputSchema?.properties?.["sendTimeWindowHours"] as
          { description?: string } | undefined
      )?.description
    ).toContain("1-24");
  });

  it("rejects update_campaign calls that omit all supported update fields", async () => {
    const result = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at least one campaign content, sending identity, campaign data, computed list, audience, label, delivery pacing, recipient limit, or attachment field"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects update_campaign calls that provide both replyTo and replyProfileId", async () => {
    const result = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
      replyTo: "support@example.com",
      replyProfileId: "reply_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `replyTo` or `replyProfileId` when calling `update_campaign`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("states the whole profile rule when a display name is sent with a profile id", async () => {
    // Adding fromEmail was the only remedy the old message suggested, and it
    // just produced the opposite complaint, so callers got stuck in a loop.
    const senderResult = await handleToolCall("create_campaign", {
      name: "Blocked draft",
      subject: "Hello",
      senderProfileId: "sender_123",
      fromName: "Outlex",
    });

    expect(senderResult.isError).toBe(true);
    expect(senderResult.content[0]?.text).not.toContain(
      "`fromName` requires `fromEmail`"
    );
    expect(senderResult.content[0]?.text).toContain(
      "`fromName` cannot be combined with `senderProfileId` when calling `create_campaign`."
    );
    expect(senderResult.content[0]?.text).toContain(
      "send it without `fromEmail` and `fromName`"
    );

    const replyResult = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
      replyProfileId: "reply_123",
      replyToName: "Outlex Support",
    });

    expect(replyResult.isError).toBe(true);
    expect(replyResult.content[0]?.text).not.toContain(
      "`replyToName` requires `replyTo`"
    );
    expect(replyResult.content[0]?.text).toContain(
      "`replyToName` cannot be combined with `replyProfileId` when calling `update_campaign`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("keeps pointing a bare display name at its address field", async () => {
    const result = await handleToolCall("create_campaign", {
      name: "Blocked draft",
      subject: "Hello",
      fromName: "Outlex",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`fromName` requires `fromEmail` when calling `create_campaign`."
    );
    expect(result.content[0]?.text).toContain(
      "send `senderProfileId` on its own"
    );
    // A campaign has no email steps, so it must not be sent to a step override
    // that does not exist there.
    expect(result.content[0]?.text).not.toContain("on the email steps");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  // Reported from production: an agent drafting a trial-onboarding sequence
  // paired senderProfileId with fromName. The rule was stated, but the only
  // remedy offered was dropping the profile - so point at the per-step
  // override, which keeps the verified sender and still renames it.
  it("offers the per-step display-name override when a sequence rejects fromName", async () => {
    const result = await handleToolCall("create_sequence", {
      name: "Trial onboarding",
      trigger: "event_received",
      eventName: "trial.started",
      senderProfileId: "sender_123",
      fromName: "Brennon at TradeTally",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`fromName` cannot be combined with `senderProfileId` when calling `create_sequence`."
    );
    expect(result.content[0]?.text).toContain(
      "set `fromName` on each email step"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("names both the address and the display-name fix in one sequence rejection", async () => {
    // senderProfileId + fromEmail + fromName used to report only the address
    // conflict, so the retry that dropped fromEmail hit the name conflict next.
    const result = await handleToolCall("update_sequence", {
      sequenceId: "seq_123",
      senderProfileId: "sender_123",
      fromEmail: "hello@example.com",
      fromName: "Brennon at TradeTally",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `fromEmail` or `senderProfileId` when calling `update_sequence`, not both."
    );
    expect(result.content[0]?.text).toContain(
      "set `fromName` on the email steps instead"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("keeps replyToName out of the per-step remedy", async () => {
    // An address carries one Reply-To name company-wide, so there is no
    // per-step override to point at.
    const result = await handleToolCall("create_sequence", {
      name: "Trial onboarding",
      trigger: "contact_added",
      replyProfileId: "reply_123",
      replyToName: "Outlex Support",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`replyToName` cannot be combined with `replyProfileId` when calling `create_sequence`."
    );
    expect(result.content[0]?.text).not.toContain("on each email step");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects mixed html and blocks content in update_campaign", async () => {
    const result = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
      html: "<p>Hello</p>",
      blocks: [],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `html` or `blocks` when calling `update_campaign`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("allows emailPreset as the only update_campaign field", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Launch",
        subject: "Hello",
        emailPreset: "minimal",
      },
    });

    const result = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
      emailPreset: "minimal",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/campaigns/camp_123",
      {
        campaignId: "camp_123",
        emailPreset: "minimal",
      },
      undefined
    );
  });

  it("rejects emailPreset with html on update_campaign", async () => {
    const result = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
      html: "<p>Hello</p>",
      emailPreset: "minimal",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`emailPreset` is only supported for native Sequenzy blocks and cannot be combined with `html` when calling `update_campaign`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("allows labels as the only update_campaign field", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Launch",
        subject: "Hello",
        status: "draft",
        labels: ["edm"],
      },
    });

    const result = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
      labels: ["edm"],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/campaigns/camp_123",
      {
        campaignId: "camp_123",
        labels: ["edm"],
      },
      undefined
    );
  });

  it("forwards campaign copy recipients and clear values", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Launch",
        subject: "Hello",
        status: "draft",
        ccEmails: ["ops@example.com"],
        bccEmails: null,
      },
    });

    const result = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
      ccEmails: ["ops@example.com"],
      bccEmails: null,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/campaigns/camp_123",
      {
        campaignId: "camp_123",
        ccEmails: ["ops@example.com"],
        bccEmails: null,
      },
      undefined
    );
  });

  it("allows trackingCode as the only update_campaign field", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Launch",
        subject: "Hello",
        status: "draft",
        trackingCode: "AKL-01May2026",
      },
    });

    const result = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
      trackingCode: "AKL-01May2026",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/campaigns/camp_123",
      {
        campaignId: "camp_123",
        trackingCode: "AKL-01May2026",
      },
      undefined
    );
  });

  it("forwards sendTimeOptimization as the only update_campaign field", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        sendTimeOptimization: true,
        sendTimeWindowHours: 6,
      },
    });

    const result = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
      sendTimeOptimization: true,
      sendTimeWindowHours: 6,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/campaigns/camp_123",
      {
        campaignId: "camp_123",
        sendTimeOptimization: true,
        sendTimeWindowHours: 6,
      },
      undefined
    );
  });

  it("rejects an out-of-range sendTimeWindowHours on update_campaign", async () => {
    const result = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
      sendTimeWindowHours: 25,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`sendTimeWindowHours` must be an integer between 1 and 24"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("calls the schedule campaign API with supported fields", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Launch",
        subject: "Hello",
        status: "scheduled",
      },
      scheduledAt: "2026-06-01T14:00:00.000Z",
    });

    const result = await handleToolCall("schedule_campaign", {
      companyId: "comp_123",
      campaignId: "camp_123",
      scheduledAt: "2026-06-01T14:00:00Z",
      targetLists: { type: "all" },
      spreadOverHours: 6,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/schedule",
      {
        scheduledAt: "2026-06-01T14:00:00Z",
        targetLists: { type: "all" },
        spreadOverHours: 6,
      },
      "comp_123"
    );

    const payload = JSON.parse(result.content[0]?.text ?? "{}") as {
      campaign: { url: string; previewUrl: string };
      appUrls: { campaign: string; campaignPreview: string };
    };
    expect(payload.campaign.url).toBe(
      "https://sequenzy.com/dashboard/company/comp_123/campaign/camp_123"
    );
    expect(payload.campaign.previewUrl).toBe(
      "https://sequenzy.com/dashboard/company/comp_123/campaign/camp_123?step=review"
    );
    expect(payload.appUrls.campaignPreview).toBe(payload.campaign.previewUrl);
  });

  it("forwards sendTimeOptimization and sendTimeWindowHours to schedule_campaign", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Launch",
        subject: "Hello",
        status: "scheduled",
        sendTimeOptimization: true,
        sendTimeWindowHours: 8,
      },
      scheduledAt: "2026-06-01T14:00:00.000Z",
    });

    const result = await handleToolCall("schedule_campaign", {
      companyId: "comp_123",
      campaignId: "camp_123",
      scheduledAt: "2026-06-01T14:00:00Z",
      sendTimeOptimization: true,
      sendTimeWindowHours: 8,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/schedule",
      {
        scheduledAt: "2026-06-01T14:00:00Z",
        sendTimeOptimization: true,
        sendTimeWindowHours: 8,
      },
      "comp_123"
    );
  });

  it("forwards maxRecipients to the schedule endpoint and rejects invalid caps", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Launch",
        subject: "Hello",
        status: "scheduled",
        maxRecipients: 100,
      },
      scheduledAt: "2026-06-01T14:00:00.000Z",
    });

    const result = await handleToolCall("schedule_campaign", {
      campaignId: "camp_123",
      scheduledAt: "2026-06-01T14:00:00Z",
      maxRecipients: 100,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/schedule",
      { scheduledAt: "2026-06-01T14:00:00Z", maxRecipients: 100 },
      undefined
    );

    mockApiRequest.mockClear();
    for (const maxRecipients of [0, 1.5, "100", 10_000_001]) {
      const rejected = await handleToolCall("schedule_campaign", {
        campaignId: "camp_123",
        scheduledAt: "2026-06-01T14:00:00Z",
        maxRecipients,
      });
      expect(rejected.isError).toBe(true);
      expect(rejected.content[0]?.text).toContain(
        "`maxRecipients` must be an integer between 1 and 10,000,000, or null to remove the limit, when calling `schedule_campaign`."
      );
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("clears a draft's recipient cap through update_campaign with null", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: { id: "camp_123", name: "Launch", maxRecipients: null },
    });

    const result = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
      maxRecipients: null,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/campaigns/camp_123",
      { campaignId: "camp_123", maxRecipients: null },
      undefined
    );
  });

  it("exposes and forwards campaign attachments on create and update", async () => {
    for (const name of ["create_campaign", "update_campaign"]) {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema as
        | { properties?: Record<string, { items?: { required?: string[] } }> }
        | undefined;
      expect(schema?.properties?.["attachments"]?.items?.required).toEqual([
        "filename",
      ]);
    }

    const attachments = [
      {
        filename: "report.pdf",
        content: "UERG",
        contentType: "application/pdf",
      },
      { filename: "terms.pdf", path: "https://cdn.example.com/terms.pdf" },
    ];
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: { id: "camp_123", name: "Weekly" },
    });
    const created = await handleToolCall("create_campaign", {
      name: "Weekly",
      subject: "This week",
      html: "<p>Hi</p>",
      attachments,
    });
    expect(created.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns",
      expect.objectContaining({ attachments }),
      undefined
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: { id: "camp_123", name: "Weekly", attachments: null },
    });
    const cleared = await handleToolCall("update_campaign", {
      campaignId: "camp_123",
      attachments: null,
    });
    expect(cleared.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/campaigns/camp_123",
      { campaignId: "camp_123", attachments: null },
      undefined
    );
  });

  it("rejects an out-of-range sendTimeWindowHours on schedule_campaign", async () => {
    const result = await handleToolCall("schedule_campaign", {
      campaignId: "camp_123",
      scheduledAt: "2026-06-01T14:00:00Z",
      sendTimeWindowHours: 0,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`sendTimeWindowHours` must be an integer between 1 and 24"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards rules audience targeting to the schedule endpoint", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Launch",
        subject: "Hello",
        status: "scheduled",
      },
      scheduledAt: "2026-06-01T14:00:00.000Z",
    });

    const targetLists = {
      type: "rules",
      include: [{ type: "lists", listIds: ["list_123"] }],
      exclude: [{ type: "segments", segmentIds: ["seg_123"] }],
    };
    const result = await handleToolCall("schedule_campaign", {
      companyId: "comp_123",
      campaignId: "camp_123",
      scheduledAt: "2026-06-01T14:00:00Z",
      targetLists,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/schedule",
      {
        scheduledAt: "2026-06-01T14:00:00Z",
        targetLists,
      },
      "comp_123"
    );
  });

  it("rejects invalid schedule campaign arguments before hitting the API", async () => {
    const result = await handleToolCall("schedule_campaign", {
      campaignId: "camp_123",
      scheduledAt: "2026-06-01T14:00:00Z",
      targetLists: [],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`targetLists` must be an object when calling `schedule_campaign`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards recurringInterval to the schedule endpoint", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Monthly digest",
        subject: "Hello",
        status: "scheduled",
      },
      scheduledAt: "2026-06-01T14:00:00.000Z",
    });

    const result = await handleToolCall("schedule_campaign", {
      companyId: "comp_123",
      campaignId: "camp_123",
      scheduledAt: "2026-06-01T14:00:00Z",
      recurringInterval: "monthly",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/schedule",
      {
        scheduledAt: "2026-06-01T14:00:00Z",
        recurringInterval: "monthly",
      },
      "comp_123"
    );
  });

  it("rejects an invalid recurringInterval before hitting the API", async () => {
    const result = await handleToolCall("schedule_campaign", {
      campaignId: "camp_123",
      scheduledAt: "2026-06-01T14:00:00Z",
      recurringInterval: "daily",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`recurringInterval` must be 'weekly' or 'monthly' when calling `schedule_campaign`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("sync rules tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("fetches sync rules", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      syncRules: [],
      isDefault: true,
    });

    const result = await handleToolCall("get_sync_rules", {
      companyId: "comp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/sync-rules",
      undefined,
      "comp_123"
    );
  });

  it("replaces sync rules", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      syncRules: [],
      isDefault: false,
    });

    const syncRules = [
      {
        triggerEvent: "ecommerce.order_placed",
        actions: { addTags: ["vinyl-collector"], removeTags: [] },
        conditions: { purchasedProduct: { tags: ["Vinyl"] } },
      },
    ];
    const result = await handleToolCall("update_sync_rules", {
      companyId: "comp_123",
      syncRules,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sync-rules",
      { syncRules },
      "comp_123"
    );
  });

  it("resets sync rules with null", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      syncRules: [],
      isDefault: true,
    });

    const result = await handleToolCall("update_sync_rules", {
      syncRules: null,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sync-rules",
      { syncRules: null },
      undefined
    );
  });

  it("rejects non-array sync rules before hitting the API", async () => {
    const result = await handleToolCall("update_sync_rules", {
      syncRules: "nope",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`syncRules` must be an array of rules or null when calling `update_sync_rules`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("create_template tool validation", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("requires html or blocks content", async () => {
    const result = await handleToolCall("create_template", {
      name: "Welcome",
      subject: "Hello",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide exactly one of `prompt`, `html`, or `blocks` when calling `create_template`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects mixed html and blocks content", async () => {
    const result = await handleToolCall("create_template", {
      name: "Welcome",
      subject: "Hello",
      html: "<p>Hello</p>",
      blocks: [],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `html` or `blocks` when calling `create_template`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("passes template labels through to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      template: {
        id: "tmpl_123",
        name: "[Template] Welcome",
        subject: "Hello",
        labels: ["edm"],
      },
    });

    const result = await handleToolCall("create_template", {
      name: "Welcome",
      subject: "Hello",
      html: "<p>Hello</p>",
      labels: ["edm"],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/templates",
      {
        name: "Welcome",
        subject: "Hello",
        html: "<p>Hello</p>",
        labels: ["edm"],
      },
      undefined
    );
  });

  it("forwards prompt template creation directly to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      template: {
        id: "tmpl_123",
        name: "[Template] Welcome",
        subject: "Generated welcome",
        labels: [],
      },
    });

    const result = await handleToolCall("create_template", {
      companyId: "comp_123",
      name: "Welcome",
      prompt: "Welcome new customers",
      style: "branded",
      tone: "friendly",
      previewText: null,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/templates",
      {
        name: "Welcome",
        prompt: "Welcome new customers",
        style: "branded",
        tone: "friendly",
        previewText: null,
      },
      "comp_123"
    );
  });
});

describe("label list filters", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("passes template label filters as query parameters", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      companyId: "comp_123",
      emailLocalizationConfig: null,
      templates: [],
    });

    const result = await handleToolCall("list_templates", {
      companyId: "comp_123",
      label: "edm",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/templates?label=edm",
      undefined,
      "comp_123"
    );
  });

  it("passes template pagination as query parameters", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      companyId: "comp_123",
      emailLocalizationConfig: null,
      templates: [],
      pagination: {
        limit: 100,
        offset: 100,
        count: 0,
        total: 100,
        hasMore: false,
      },
    });

    const result = await handleToolCall("list_templates", {
      companyId: "comp_123",
      limit: 100,
      offset: 100,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/templates?limit=100&offset=100",
      undefined,
      "comp_123"
    );
  });

  it("rejects a template limit above the server maximum", async () => {
    const result = await handleToolCall("list_templates", { limit: 500 });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("`limit`");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("passes campaign label filters as query parameters", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaigns: [],
    });

    const result = await handleToolCall("list_campaigns", {
      companyId: "comp_123",
      status: "draft",
      label: "edm",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/campaigns?status=draft&label=edm",
      undefined,
      "comp_123"
    );
  });

  it("passes campaign pagination as query parameters", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaigns: [],
      pagination: {
        limit: 100,
        offset: 200,
        count: 0,
        total: 200,
        hasMore: false,
      },
    });

    const result = await handleToolCall("list_campaigns", {
      companyId: "comp_123",
      limit: 100,
      offset: 200,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/campaigns?limit=100&offset=200",
      undefined,
      "comp_123"
    );
  });

  it("exposes limit and offset inputs plus pagination output on list_campaigns", () => {
    const tool = tools.find((entry) => entry.name === "list_campaigns");
    const inputProperties = tool?.inputSchema.properties;

    expect(inputProperties).toHaveProperty("limit");
    expect(inputProperties).toHaveProperty("offset");
    expect(tool?.outputSchema?.properties).toHaveProperty("pagination");
    expect(tool?.description).toContain("sendTimeOptimization");
    expect(
      (
        tool?.outputSchema?.properties?.["campaigns"] as
          { description?: string } | undefined
      )?.description
    ).toContain("Send Time Optimization");
  });

  it("returns the pagination window from campaign list results", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaigns: [],
      pagination: {
        limit: 50,
        offset: 0,
        count: 50,
        total: 125,
        hasMore: true,
      },
    });

    const result = await handleToolCall("list_campaigns", {
      companyId: "comp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["pagination"]).toEqual({
      limit: 50,
      offset: 0,
      count: 50,
      total: 125,
      hasMore: true,
    });
  });

  it("returns rejection feedback from campaign list results", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaigns: [
        {
          id: "camp_123",
          name: "Launch",
          status: "rejected",
          rejectionComment: "Remove the misleading urgency claim.",
          rejectionCategory: "fixable_content",
          rejectedAt: "2026-12-12T10:00:00.000Z",
        },
      ],
    });

    const result = await handleToolCall("list_campaigns", {
      companyId: "comp_123",
      status: "rejected",
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["campaigns"]).toEqual([
      expect.objectContaining({
        id: "camp_123",
        name: "Launch",
        status: "rejected",
        rejectionComment: "Remove the misleading urgency claim.",
        rejectionCategory: "fixable_content",
        rejectedAt: "2026-12-12T10:00:00.000Z",
      }),
    ]);
  });
});

describe("saved form tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes plain schemas and the expected safety annotations", () => {
    const listTool = tools.find((tool) => tool.name === "list_forms");
    const createTool = tools.find((tool) => tool.name === "create_form");
    const embedTool = tools.find((tool) => tool.name === "get_form_embed");
    const createSchema = createTool?.inputSchema as
      | {
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
          required?: string[];
        }
      | undefined;

    expect(listTool?.annotations?.readOnlyHint).toBe(true);
    expect(embedTool?.annotations?.readOnlyHint).toBe(true);
    // Saved forms and popups go live for public site visitors, and their
    // overwrite and reactivate modes change existing contacts.
    expect(createTool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(createSchema?.additionalProperties).toBe(false);
    expect(createSchema?.required).toEqual(["name", "listIds"]);
    expect(createSchema?.properties).toHaveProperty("tagIds");
    expect(createSchema?.properties).toHaveProperty("redirectUrl");
    expect(embedTool?.inputSchema.required).toEqual(["formId"]);
  });

  it("preserves recovery provenance in submission results", async () => {
    const recovery = {
      evidenceType: "contact.added",
      evidenceId: "evt",
      recoveredAt: "2026-09-19T00:00:00.000Z",
      sourceAttribution: "inferred",
      timestampMeaning: "event_time",
    };
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      submissions: [
        {
          id: "r",
          payload: { email: "a@example.com", customAttributes: {}, recovery },
        },
      ],
      nextCursor: null,
    });
    const result = await handleToolCall("list_capture_submissions", {
      sourceType: "form",
      sourceId: "f",
    });
    expect(result.isError).toBeUndefined();
    expect(JSON.stringify(result)).toContain("event_time");
    expect(JSON.stringify(result)).toContain("inferred");
  });
  it("reads submission payloads with filters and CSV output", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      submissions: [],
      nextCursor: null,
      csv: "headers",
    });
    const result = await handleToolCall("list_capture_submissions", {
      companyId: "comp",
      sourceType: "form",
      sourceId: "form/a",
      field: "session",
      value: "10 am",
      format: "csv",
      limit: 5,
    });
    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/submissions/form/form%2Fa?field=session&value=10+am&format=csv&limit=5",
      undefined,
      "comp"
    );
  });
  it("rejects incomplete submission filters and invalid pagination", async () => {
    for (const args of [
      { field: "session" },
      { limit: 101 },
      { format: "xml" },
      { cursor: 5 },
    ]) {
      expect(
        (
          await handleToolCall("list_capture_submissions", {
            sourceType: "form",
            sourceId: "f",
            ...args,
          })
        ).isError
      ).toBe(true);
    }
  });

  it("routes list_forms to the authenticated Forms API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      companyId: "comp_123",
      forms: [],
    });

    const result = await handleToolCall("list_forms", {
      companyId: "comp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/forms",
      undefined,
      "comp_123"
    );
  });

  it("routes create_form with server-managed audience settings", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      form: { id: "form_123", name: "Astro newsletter" },
      embed: {
        actionUrl: "https://api.sequenzy.com/api/v1/forms/form_123",
      },
    });

    const result = await handleToolCall("create_form", {
      companyId: "comp_123",
      name: "Astro newsletter",
      listIds: ["list_123"],
      tagIds: ["tag_123"],
      duplicateStrategy: "merge",
      resubscribeBehavior: "double_opt_in",
      successMessage: "You're subscribed.",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/forms",
      {
        name: "Astro newsletter",
        listIds: ["list_123"],
        tagIds: ["tag_123"],
        duplicateStrategy: "merge",
        successMessage: "You're subscribed.",
        resubscribeBehavior: "double_opt_in",
      },
      "comp_123"
    );
  });

  it("rejects create_form when no usable list IDs are provided", async () => {
    const result = await handleToolCall("create_form", {
      name: "Newsletter",
      listIds: ["", "   "],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`listIds` must contain at least one list ID"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("passes create_form theme overrides through to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      form: { id: "form_123" },
    });

    const result = await handleToolCall("create_form", {
      name: "Branded form",
      listIds: ["list_123"],
      theme: { accentColor: "#0f766e" },
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/forms",
      {
        name: "Branded form",
        listIds: ["list_123"],
        theme: { accentColor: "#0f766e" },
      },
      undefined
    );
  });

  it("routes update_form edits to the form's PATCH endpoint", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      form: { id: "form/123", name: "Renamed" },
    });

    const result = await handleToolCall("update_form", {
      companyId: "comp_123",
      formId: "form/123",
      name: "Renamed",
      theme: { accentColor: "#0f766e" },
      blocks: [{ id: "form-heading", kind: "heading", content: "Hi" }],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/forms/form%2F123",
      {
        name: "Renamed",
        theme: { accentColor: "#0f766e" },
        blocks: [{ id: "form-heading", kind: "heading", content: "Hi" }],
      },
      "comp_123"
    );
  });

  it("routes resubscribeBehavior on update_form and update_popup", async () => {
    mockApiRequest.mockResolvedValue({ success: true });

    const formResult = await handleToolCall("update_form", {
      companyId: "comp_123",
      formId: "form_123",
      resubscribeBehavior: "double_opt_in",
    });
    const popupResult = await handleToolCall("update_popup", {
      companyId: "comp_123",
      popupId: "pop_123",
      resubscribeBehavior: "reactivate",
    });

    expect(formResult.isError).toBeUndefined();
    expect(popupResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/forms/form_123",
      { resubscribeBehavior: "double_opt_in" },
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/popups/pop_123",
      { resubscribeBehavior: "reactivate" },
      "comp_123"
    );
  });

  it("exposes botProtection as a boolean on form and popup write tools", () => {
    for (const name of [
      "create_form",
      "update_form",
      "create_popup",
      "update_popup",
    ]) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool?.inputSchema.properties?.["botProtection"]).toMatchObject({
        type: "boolean",
      });
      expect(tool?.inputSchema.required ?? []).not.toContain("botProtection");
    }
  });

  it("forwards botProtection on form and popup create and update", async () => {
    mockApiRequest.mockResolvedValue({ success: true });

    await handleToolCall("create_form", {
      companyId: "comp_123",
      name: "Newsletter",
      listIds: ["list_123"],
      botProtection: true,
    });
    await handleToolCall("update_form", {
      companyId: "comp_123",
      formId: "form_123",
      botProtection: false,
    });
    await handleToolCall("create_popup", {
      companyId: "comp_123",
      name: "Welcome offer",
      botProtection: true,
    });
    await handleToolCall("update_popup", {
      companyId: "comp_123",
      popupId: "pop_123",
      botProtection: false,
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/forms",
      { name: "Newsletter", listIds: ["list_123"], botProtection: true },
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/forms/form_123",
      { botProtection: false },
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/popups",
      expect.objectContaining({ name: "Welcome offer", botProtection: true }),
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/popups/pop_123",
      { botProtection: false },
      "comp_123"
    );
  });

  it("exposes and forwards submitTokenMode on form and popup write tools", async () => {
    for (const name of [
      "create_form",
      "update_form",
      "create_popup",
      "update_popup",
    ]) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool?.inputSchema.properties?.["submitTokenMode"]).toMatchObject({
        type: "string",
        enum: ["inherit", "enforce", "strict"],
      });
      expect(tool?.inputSchema.required ?? []).not.toContain("submitTokenMode");
    }

    mockApiRequest.mockResolvedValue({ success: true });
    await handleToolCall("update_form", {
      companyId: "comp_123",
      formId: "form_123",
      submitTokenMode: "strict",
    });
    await handleToolCall("create_popup", {
      companyId: "comp_123",
      name: "Welcome offer",
      submitTokenMode: "strict",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/forms/form_123",
      { submitTokenMode: "strict" },
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/popups",
      expect.objectContaining({ submitTokenMode: "strict" }),
      "comp_123"
    );
  });

  it("rejects unknown submitTokenMode values before calling the API", async () => {
    for (const [tool, args] of [
      ["create_form", { name: "Newsletter", listIds: ["list_123"] }],
      ["update_form", { formId: "form_123" }],
      ["create_popup", { name: "Welcome offer" }],
      ["update_popup", { popupId: "pop_123" }],
    ] as const) {
      const result = await handleToolCall(tool, {
        ...args,
        submitTokenMode: "off",
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("submitTokenMode");
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects unknown resubscribeBehavior values before calling the API", async () => {
    for (const [tool, args] of [
      ["create_form", { name: "Newsletter", listIds: ["list_123"] }],
      ["update_form", { formId: "form_123" }],
      ["create_popup", { name: "Welcome offer" }],
      ["update_popup", { popupId: "pop_123" }],
    ] as const) {
      const result = await handleToolCall(tool, {
        ...args,
        resubscribeBehavior: "always",
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("resubscribeBehavior");
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects update_form calls that change nothing", async () => {
    const result = await handleToolCall("update_form", {
      formId: "form_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at least one field to change"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("URL-encodes get_form_embed IDs and preserves secret-free snippets", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      form: { id: "form/123", status: "published" },
      embed: {
        actionUrl: "https://api.sequenzy.com/api/v1/forms/form%2F123",
        javascript:
          '<script async src="https://api.sequenzy.com/api/v1/forms/form%2F123/embed.js"></script>',
        nativeForm:
          '<form action="https://api.sequenzy.com/api/v1/forms/form%2F123" method="post"></form>',
        fetch: "new FormData(form)",
        recommendedSnippet: "javascript",
        reducedProtectionWarning:
          "Plain HTML and fetch code can't run Sequenzy's spam protection.",
      },
    });

    const result = await handleToolCall("get_form_embed", {
      companyId: "comp_123",
      formId: "form/123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/forms/embed/form%2F123",
      undefined,
      "comp_123"
    );
    expect(JSON.stringify(result.structuredContent)).not.toContain(
      "Authorization"
    );
    expect(JSON.stringify(result.structuredContent)).not.toContain("API_KEY");
    expect(result.structuredContent).toMatchObject({
      embed: {
        recommendedSnippet: "javascript",
        reducedProtectionWarning:
          "Plain HTML and fetch code can't run Sequenzy's spam protection.",
      },
    });
    // Agents are told to install the script and pass the warning on.
    const embedTool = tools.find((tool) => tool.name === "get_form_embed");
    expect(embedTool?.description).toContain("embed.recommendedSnippet");
    expect(embedTool?.description).toContain("embed.reducedProtectionWarning");
    expect(embedTool?.description).toContain("embed.placeholder");
  });
});

describe("saved popup tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes plain schemas and the expected safety annotations", () => {
    const listTool = tools.find((tool) => tool.name === "list_popups");
    const getTool = tools.find((tool) => tool.name === "get_popup");
    const createTool = tools.find((tool) => tool.name === "create_popup");
    const updateTool = tools.find((tool) => tool.name === "update_popup");
    const embedTool = tools.find((tool) => tool.name === "get_popup_embed");
    const deleteTool = tools.find((tool) => tool.name === "delete_popup");
    const createSchema = createTool?.inputSchema as
      | {
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
          required?: string[];
        }
      | undefined;
    const updateSchema = updateTool?.inputSchema as
      { properties?: Record<string, unknown> } | undefined;

    expect(listTool?.annotations?.readOnlyHint).toBe(true);
    expect(getTool?.annotations?.readOnlyHint).toBe(true);
    expect(embedTool?.annotations?.readOnlyHint).toBe(true);
    // Saved forms and popups go live for public site visitors, and their
    // overwrite and reactivate modes change existing contacts.
    expect(createTool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    // Deleting a popup also drops its view and conversion counts.
    expect(deleteTool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(createSchema?.additionalProperties).toBe(false);
    // Unlike forms, popups default to every list, so listIds stays optional.
    expect(createSchema?.required).toEqual(["name"]);
    expect(createSchema?.properties).toHaveProperty("trigger");
    expect(createSchema?.properties).toHaveProperty("targeting");
    expect(updateSchema?.properties).not.toHaveProperty("template");
    expect(embedTool?.inputSchema.required).toEqual(["popupId"]);
  });

  it("routes list_popups and get_popup to the authenticated API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      companyId: "comp_123",
      popups: [],
    });

    const listResult = await handleToolCall("list_popups", {
      companyId: "comp_123",
    });

    expect(listResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/popups",
      undefined,
      "comp_123"
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      popup: { id: "pop/123" },
    });

    const getResult = await handleToolCall("get_popup", {
      popupId: "pop/123",
    });

    expect(getResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "GET",
      "/api/v1/popups/pop%2F123",
      undefined,
      undefined
    );
  });

  it("routes create_popup with its template and behavior config", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      popup: { id: "pop_123", name: "Welcome offer" },
      embed: { scriptUrl: "https://sequenzy.com/embed/popups/pop_123" },
    });

    const result = await handleToolCall("create_popup", {
      companyId: "comp_123",
      name: "Welcome offer",
      template: "discount-offer",
      listIds: ["list_123"],
      duplicateStrategy: "merge",
      resubscribeBehavior: "reactivate",
      trigger: { type: "exit-intent" },
      targeting: { paths: ["/pricing"] },
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/popups",
      {
        name: "Welcome offer",
        template: "discount-offer",
        listIds: ["list_123"],
        duplicateStrategy: "merge",
        trigger: { type: "exit-intent" },
        targeting: { paths: ["/pricing"] },
        resubscribeBehavior: "reactivate",
      },
      "comp_123"
    );
  });

  it("forwards the scratch-to-reveal reward on create and update", async () => {
    const createTool = tools.find((tool) => tool.name === "create_popup");
    const updateTool = tools.find((tool) => tool.name === "update_popup");
    for (const tool of [createTool, updateTool]) {
      const schema = tool?.inputSchema as {
        properties?: Record<string, { type?: string; description?: string }>;
      };
      expect(schema.properties?.["reward"]?.type).toBe("object");
      expect(schema.properties?.["reward"]?.description).toContain(
        "{{discount.code}}"
      );
    }

    mockApiRequest.mockResolvedValue({ success: true, popup: { id: "p" } });
    const reward = {
      enabled: true,
      value: "10% off your first order",
      code: "WELCOME10",
      coverStyle: "holographic",
    };

    await handleToolCall("create_popup", {
      name: "Scratch card",
      template: "scratch-to-reveal",
      reward,
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/popups",
      { name: "Scratch card", template: "scratch-to-reveal", reward },
      undefined
    );

    await handleToolCall("update_popup", {
      popupId: "pop_123",
      reward: { coverPattern: "sparkle" },
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/popups/pop_123",
      { reward: { coverPattern: "sparkle" } },
      undefined
    );
  });

  it("creates a popup without listIds so it captures into every list", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      popup: { id: "pop_123" },
    });

    const result = await handleToolCall("create_popup", { name: "Newsletter" });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/popups",
      { name: "Newsletter" },
      undefined
    );
  });

  it("rejects an out-of-range create_popup status", async () => {
    const result = await handleToolCall("create_popup", {
      name: "Newsletter",
      status: "live",
    });

    expect(result.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("publishes and unpublishes through update_popup status", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      popup: { id: "pop_123", status: "draft" },
    });

    const result = await handleToolCall("update_popup", {
      companyId: "comp_123",
      popupId: "pop_123",
      status: "draft",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/popups/pop_123",
      { status: "draft" },
      "comp_123"
    );
  });

  it("rejects update_popup calls that change nothing", async () => {
    const result = await handleToolCall("update_popup", {
      popupId: "pop_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at least one field to change"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("keeps content out of list_popups unless asked", async () => {
    mockApiRequest.mockResolvedValue({ success: true, popups: [] });

    await handleToolCall("list_popups", {});
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "GET",
      "/api/v1/popups",
      undefined,
      undefined
    );

    await handleToolCall("list_popups", { includeContent: true });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "GET",
      "/api/v1/popups?includeContent=true",
      undefined,
      undefined
    );
  });

  it("routes duplicate_popup and marks it non-destructive", async () => {
    const duplicateTool = tools.find((tool) => tool.name === "duplicate_popup");
    expect(duplicateTool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      popup: { id: "pop_456", status: "draft" },
    });

    const result = await handleToolCall("duplicate_popup", {
      popupId: "pop/123",
      name: "Variant B",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/popups/pop%2F123/duplicate",
      { name: "Variant B" },
      undefined
    );
  });

  it("returns secret-free embed snippets and routes delete_popup", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      popup: { id: "pop/123", status: "published" },
      embed: {
        scriptUrl: "https://sequenzy.com/embed/popups/pop%2F123",
        javascript:
          '<script async src="https://sequenzy.com/embed/popups/pop%2F123"></script>',
      },
    });

    const embedResult = await handleToolCall("get_popup_embed", {
      companyId: "comp_123",
      popupId: "pop/123",
    });

    expect(embedResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/popups/embed/pop%2F123",
      undefined,
      "comp_123"
    );
    expect(JSON.stringify(embedResult.structuredContent)).not.toContain(
      "Authorization"
    );
    expect(JSON.stringify(embedResult.structuredContent)).not.toContain(
      "API_KEY"
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      popupId: "pop/123",
    });

    const deleteResult = await handleToolCall("delete_popup", {
      popupId: "pop/123",
    });

    expect(deleteResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "DELETE",
      "/api/v1/popups/pop%2F123",
      undefined,
      undefined
    );
  });
});

describe("landing page tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes landing page management tools with plain object schemas", () => {
    const toolNames = tools.map((tool) => tool.name);
    const createTool = tools.find(
      (tool) => tool.name === "create_landing_page"
    );
    const updateTool = tools.find(
      (tool) => tool.name === "update_landing_page"
    );
    const domainTool = tools.find(
      (tool) => tool.name === "update_landing_page_domain_settings"
    );
    const removeDomainTool = tools.find(
      (tool) => tool.name === "remove_landing_page_domain"
    );
    const createSchema = createTool?.inputSchema as
      | {
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
          required?: string[];
        }
      | undefined;
    const updateSchema = updateTool?.inputSchema as
      | {
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
          required?: string[];
        }
      | undefined;
    const domainSchema = domainTool?.inputSchema as
      | {
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        }
      | undefined;
    const removeDomainSchema = removeDomainTool?.inputSchema as
      | {
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
          required?: string[];
        }
      | undefined;
    const contentSchema = createSchema?.properties?.["content"] as
      { description?: string } | undefined;

    expect(toolNames).toContain("list_landing_pages");
    expect(toolNames).toContain("get_landing_page");
    expect(toolNames).toContain("get_landing_page_stats");
    expect(toolNames).toContain("render_landing_page");
    expect(toolNames).toContain("create_landing_page");
    expect(toolNames).toContain("update_landing_page");
    expect(toolNames).toContain("duplicate_landing_page");
    expect(toolNames).toContain("delete_landing_page");
    expect(toolNames).toContain("publish_landing_page");
    expect(toolNames).toContain("unpublish_landing_page");
    expect(toolNames).toContain("connect_landing_page_domain");
    expect(toolNames).toContain("update_landing_page_domain_settings");
    expect(toolNames).toContain("remove_landing_page_domain");
    expect(createSchema?.additionalProperties).toBe(false);
    expect(createSchema?.required).toBeUndefined();
    expect(contentSchema?.description).toContain("`top`");
    expect(contentSchema?.description).toContain("`#form`");
    expect(contentSchema?.description).toContain("`sectionAnimation`");
    expect(contentSchema?.description).toContain("`video`");
    expect(contentSchema?.description).toContain("YouTube URL");
    expect(contentSchema?.description).not.toContain("Vimeo");
    expect(contentSchema?.description).not.toContain("Loom");
    expect(createSchema?.properties).toHaveProperty("content");
    expect(createSchema?.properties).toHaveProperty("template");
    expect(updateSchema?.required).toEqual(["landingPageId"]);
    expect(updateSchema?.additionalProperties).toBe(false);
    expect(updateSchema?.properties).toHaveProperty("content");
    expect(domainSchema?.additionalProperties).toBe(false);
    expect(domainSchema?.properties).toHaveProperty("domain");
    expect(domainSchema?.properties).toHaveProperty("landingPageId");
    expect(domainSchema?.properties).toHaveProperty("verify");
    expect(removeDomainSchema?.required).toEqual(["landingPageId"]);
    expect(removeDomainSchema?.additionalProperties).toBe(false);
  });

  it("routes list_landing_pages to the landing page API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      companyId: "comp_123",
      landingPages: [],
    });

    const result = await handleToolCall("list_landing_pages", {
      companyId: "comp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/landing-pages",
      undefined,
      "comp_123"
    );
  });

  it("routes get_landing_page_stats with period and bot inclusion", async () => {
    const tool = tools.find((entry) => entry.name === "get_landing_page_stats");
    expect(tool?.annotations?.readOnlyHint).toBe(true);

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      stats: {
        visits: 12,
        uniqueVisits: 8,
        clicks: 3,
        subscribes: 2,
        conversionRate: 25,
        botVisits: 4,
      },
    });

    const result = await handleToolCall("get_landing_page_stats", {
      companyId: "comp_123",
      landingPageId: "lp_123",
      period: "30d",
      includeBots: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/landing-pages/lp_123/stats?period=30d&includeBots=true",
      undefined,
      "comp_123"
    );
  });

  it("is registered as read-only and routes render_landing_page", async () => {
    const tool = tools.find((entry) => entry.name === "render_landing_page");
    expect(tool).toBeDefined();
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.description).toContain("previewUrl");
    expect(tool?.description).toContain("without publishing");

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      landingPageId: "lp_123",
      previewUrl: "https://sequenzy.com/lp/preview/lp_123?token=abc",
      status: "draft",
      published: false,
    });

    const result = await handleToolCall("render_landing_page", {
      companyId: "comp_123",
      landingPageId: "lp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/landing-pages/lp_123/render",
      undefined,
      "comp_123"
    );
  });

  it("routes create_landing_page to the landing page API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      landingPage: {
        id: "lp_123",
        companyId: "comp_123",
        name: "Launch",
      },
    });

    const result = await handleToolCall("create_landing_page", {
      companyId: "comp_123",
      name: "Launch",
      template: "waitlist",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/landing-pages",
      {
        name: "Launch",
        template: "waitlist",
      },
      "comp_123"
    );
  });

  it("rejects empty update_landing_page calls before hitting the API", async () => {
    const result = await handleToolCall("update_landing_page", {
      companyId: "comp_123",
      landingPageId: "lp_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at least one of `name`, `slug`, or `content`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("routes publish_landing_page and unpublish_landing_page", async () => {
    mockApiRequest
      .mockResolvedValueOnce({
        success: true,
        landingPage: { id: "lp_123", companyId: "comp_123" },
      })
      .mockResolvedValueOnce({
        success: true,
        landingPage: { id: "lp_123", companyId: "comp_123" },
      });

    await handleToolCall("publish_landing_page", {
      companyId: "comp_123",
      landingPageId: "lp_123",
    });
    await handleToolCall("unpublish_landing_page", {
      companyId: "comp_123",
      landingPageId: "lp_123",
      slug: "draft-page",
    });

    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/landing-pages/lp_123/publish",
      {},
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "POST",
      "/api/v1/landing-pages/lp_123/unpublish",
      { slug: "draft-page" },
      "comp_123"
    );
  });

  it("routes duplicate_landing_page", async () => {
    mockApiRequest
      .mockResolvedValueOnce({
        success: true,
        landingPage: { id: "lp_456", companyId: "comp_123" },
      })
      .mockResolvedValueOnce({
        success: true,
        landingPage: { id: "lp_789", companyId: "comp_123" },
      });

    await handleToolCall("duplicate_landing_page", {
      companyId: "comp_123",
      landingPageId: "lp_123",
    });
    await handleToolCall("duplicate_landing_page", {
      companyId: "comp_123",
      landingPageId: "lp_123",
      name: "Spring Sale v2",
      slug: "spring-sale-v2",
    });

    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/landing-pages/lp_123/duplicate",
      {},
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "POST",
      "/api/v1/landing-pages/lp_123/duplicate",
      { name: "Spring Sale v2", slug: "spring-sale-v2" },
      "comp_123"
    );
  });

  it("routes landing page domain tools and validates empty settings updates", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      domain: { domain: "pages.example.com" },
    });

    const connectResult = await handleToolCall("connect_landing_page_domain", {
      companyId: "comp_123",
      domain: "pages.example.com",
    });
    const emptyUpdateResult = await handleToolCall(
      "update_landing_page_domain_settings",
      {
        companyId: "comp_123",
      }
    );

    expect(connectResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/landing-pages/domain",
      { domain: "pages.example.com" },
      "comp_123"
    );
    expect(emptyUpdateResult.isError).toBe(true);
    expect(emptyUpdateResult.content[0]?.text).toContain(
      "Provide `domain` or `verify: true`"
    );
  });

  it("routes dedicated page domain setup and verification to page-scoped endpoints", async () => {
    mockApiRequest
      .mockResolvedValueOnce({
        success: true,
        domain: { domain: "offer.example.com" },
      })
      .mockResolvedValueOnce({
        success: true,
        domain: { domain: "offer.example.com", domainStatus: "verified" },
      });

    await handleToolCall("connect_landing_page_domain", {
      companyId: "comp_123",
      landingPageId: "lp_123",
      domain: "offer.example.com",
    });
    await handleToolCall("update_landing_page_domain_settings", {
      companyId: "comp_123",
      landingPageId: "lp_123",
      verify: true,
    });

    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/landing-pages/lp_123/domain",
      { domain: "offer.example.com" },
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "POST",
      "/api/v1/landing-pages/lp_123/domain/verify",
      undefined,
      "comp_123"
    );
  });

  it("removes a dedicated landing page domain", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      domain: {
        domain: null,
        landingPageId: "lp/123",
        fallbackDomain: "pages.example.com",
      },
    });

    const result = await handleToolCall("remove_landing_page_domain", {
      companyId: "comp_123",
      landingPageId: "lp/123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/landing-pages/lp%2F123/domain",
      undefined,
      "comp_123"
    );
  });
});

describe("create_campaign tool validation", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes prompt generation fields in the schema", () => {
    const createCampaignTool = tools.find(
      (tool) => tool.name === "create_campaign"
    );
    const inputSchema = createCampaignTool?.inputSchema as
      | {
          required?: string[];
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["name"]);
    expect(inputSchema?.properties).toHaveProperty("prompt");
    expect(inputSchema?.properties).toHaveProperty("style");
    expect(inputSchema?.properties).toHaveProperty("tone");
    expect(inputSchema?.properties).toHaveProperty("labels");
    expect(inputSchema?.properties).toHaveProperty("trackingCode");
    expect(inputSchema?.properties).toHaveProperty("status");
    expect(inputSchema?.properties).toHaveProperty("sentAt");
    expect(inputSchema?.properties).toHaveProperty("previewText");
    expect(inputSchema?.properties).toHaveProperty("fromEmail");
    expect(inputSchema?.properties).toHaveProperty("replyTo");
    expect(inputSchema?.properties).toHaveProperty("emailPreset");
    expect(inputSchema?.properties?.["emailPreset"]).toMatchObject({
      enum: ["branded", "minimal"],
    });
    expect(
      (inputSchema?.properties?.["style"] as { description?: string })
        .description
    ).toContain("not Style > Format");
  });

  it("publishes concrete Poll and NPS block guidance", () => {
    const createCampaignTool = tools.find(
      (tool) => tool.name === "create_campaign"
    );
    const inputSchema = createCampaignTool?.inputSchema as
      | {
          properties?: Record<string, { description?: string }>;
        }
      | undefined;
    const blocksDescription = inputSchema?.properties?.["blocks"]?.description;

    expect(blocksDescription).toContain('"type": "poll"');
    expect(blocksDescription).toContain('"variant": "options"');
    expect(blocksDescription).toContain('"variant": "nps"');
    expect(blocksDescription).toContain('"attributeKey": "nps_score"');
  });

  it("publishes server-evaluated email block condition guidance", () => {
    const createCampaignTool = tools.find(
      (tool) => tool.name === "create_campaign"
    );
    const inputSchema = createCampaignTool?.inputSchema as
      | {
          properties?: Record<string, { description?: string }>;
        }
      | undefined;
    const blocksDescription = inputSchema?.properties?.["blocks"]?.description;

    expect(blocksDescription).toContain('"segment"');
    expect(blocksDescription).toContain('"event"');
    expect(blocksDescription).toContain('"smsStatus"');
    expect(blocksDescription).toContain("at_least");
    expect(blocksDescription).toContain("is_temporary_bounce");
    expect(blocksDescription).toContain("without a stored subscriber match");
  });

  it("requires subject when prompt is not provided", async () => {
    const result = await handleToolCall("create_campaign", {
      name: "Launch",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`subject` is required unless `prompt` is provided when calling `create_campaign`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards emailPreset with caller-supplied blocks", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Research",
        subject: "Quick question",
        emailPreset: "minimal",
      },
    });

    const result = await handleToolCall("create_campaign", {
      companyId: "comp_123",
      name: "Research",
      subject: "Quick question",
      emailPreset: "minimal",
      blocks: [{ type: "text", content: "<p>Could I ask a question?</p>" }],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns",
      {
        name: "Research",
        subject: "Quick question",
        emailPreset: "minimal",
        blocks: [{ type: "text", content: "<p>Could I ask a question?</p>" }],
      },
      "comp_123"
    );
  });

  it("rejects emailPreset with html on create_campaign", async () => {
    const result = await handleToolCall("create_campaign", {
      name: "Launch",
      subject: "Hello",
      html: "<p>Hello</p>",
      emailPreset: "minimal",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`emailPreset` is only supported for native Sequenzy blocks and cannot be combined with `html` when calling `create_campaign`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects an invalid emailPreset on create_campaign", async () => {
    const result = await handleToolCall("create_campaign", {
      name: "Launch",
      subject: "Hello",
      emailPreset: "promotional",
      blocks: [{ type: "text", content: "<p>Hello</p>" }],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`emailPreset` must be branded or minimal when calling `create_campaign`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects mixed html and blocks content", async () => {
    const result = await handleToolCall("create_campaign", {
      name: "Launch",
      subject: "Hello",
      html: "<p>Hello</p>",
      blocks: [],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `html` or `blocks` when calling `create_campaign`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects mixing prompt and html content", async () => {
    const result = await handleToolCall("create_campaign", {
      name: "Launch",
      subject: "Hello",
      prompt: "Announce the new dashboard",
      html: "<p>Hello</p>",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `prompt`, `html`, `blocks`, or `templateId` when calling `create_campaign`, not multiple content sources."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards prompt creation directly to the campaign API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Launch",
        subject: "Generated launch subject",
        status: "draft",
        labels: ["edm"],
      },
    });

    const result = await handleToolCall("create_campaign", {
      companyId: "comp_123",
      name: "Launch",
      prompt: "Announce the new dashboard",
      style: "branded",
      tone: "friendly",
      labels: ["edm"],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledTimes(1);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns",
      {
        name: "Launch",
        prompt: "Announce the new dashboard",
        style: "branded",
        tone: "friendly",
        labels: ["edm"],
      },
      "comp_123"
    );
  });

  it("forwards campaign sending identity fields", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: { id: "camp_123", name: "Launch", subject: "Hello" },
    });

    const result = await handleToolCall("create_campaign", {
      companyId: "comp_123",
      name: "Launch",
      subject: "Hello",
      fromEmail: "hello@example.com",
      fromName: "Acme",
      replyTo: "support@example.com",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns",
      {
        name: "Launch",
        subject: "Hello",
        fromEmail: "hello@example.com",
        fromName: "Acme",
        replyTo: "support@example.com",
      },
      "comp_123"
    );
  });

  it("passes tracking code when creating a prompt-based campaign", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Launch",
        subject: "Generated launch subject",
        status: "draft",
      },
    });

    const result = await handleToolCall("create_campaign", {
      name: "Launch",
      prompt: "Announce the new dashboard",
      trackingCode: "AKL-01May2026",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns",
      {
        name: "Launch",
        prompt: "Announce the new dashboard",
        trackingCode: "AKL-01May2026",
      },
      undefined
    );
  });

  it("passes imported sent status when creating a prompt-based campaign", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Launch",
        subject: "Generated launch subject",
        status: "sent",
        sentAt: "2026-05-01T14:00:00.000Z",
      },
    });

    const result = await handleToolCall("create_campaign", {
      name: "Launch",
      prompt: "Announce the new dashboard",
      status: "sent",
      sentAt: "2026-05-01T14:00:00Z",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns",
      {
        name: "Launch",
        prompt: "Announce the new dashboard",
        status: "sent",
        sentAt: "2026-05-01T14:00:00Z",
      },
      undefined
    );
  });
});

describe("generate_sequence compatibility", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("persists a disabled goal-based draft through the sequence creation path", async () => {
    mockApiRequest
      .mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_followup",
          name: "LoqAI cold outreach follow-ups",
          status: "draft",
          emailCount: 3,
        },
        message: "Sequence creation started.",
      })
      .mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_followup",
          name: "LoqAI cold outreach follow-ups",
          status: "draft",
          enrichmentStatus: "complete",
          emailCount: 3,
          enrichedCount: 3,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_followup",
          name: "LoqAI cold outreach follow-ups",
          status: "draft",
          enrichmentStatus: "complete",
          emailCount: 3,
          enrichedCount: 3,
          nodes: [],
        },
      });

    const result = await handleToolCall("generate_sequence", {
      companyId: "company_123",
      goal: "LoqAI cold outreach follow-ups",
      emailCount: 3,
      durationDays: 6,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledTimes(3);
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/sequences",
      {
        name: "LoqAI cold outreach follow-ups",
        goal: "LoqAI cold outreach follow-ups",
        emailCount: 3,
        durationDays: 6,
        trigger: "contact_added",
      },
      "company_123"
    );
    expect(mockApiRequest).not.toHaveBeenCalledWith(
      "POST",
      "/api/v1/generate/sequence",
      expect.anything(),
      expect.anything()
    );

    const payload = JSON.parse(result.content[0]?.text ?? "{}") as {
      deprecated?: boolean;
      deprecationMessage?: string;
      sequence?: { id?: string; status?: string };
    };
    expect(payload.deprecated).toBe(true);
    expect(payload.deprecationMessage).toContain("create_sequence");
    expect(payload.sequence).toMatchObject({
      id: "seq_followup",
      status: "draft",
    });
  });

  it("keeps polling for the full two-minute enrichment window", async () => {
    const immediateSetTimeout = ((callback: () => void) => {
      callback();
      return 0;
    }) as unknown as typeof setTimeout;
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(
      immediateSetTimeout
    );

    try {
      mockApiRequest.mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_slow",
          name: "Slow enrichment",
          status: "draft",
          emailCount: 3,
        },
        message: "Sequence creation started.",
      });

      for (let poll = 0; poll < 6; poll++) {
        mockApiRequest.mockResolvedValueOnce({
          success: true,
          sequence: {
            id: "seq_slow",
            name: "Slow enrichment",
            status: "draft",
            enrichmentStatus: "processing",
            emailCount: 3,
            enrichedCount: 2,
          },
        });
      }

      mockApiRequest.mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_slow",
          name: "Slow enrichment",
          status: "draft",
          enrichmentStatus: "complete",
          emailCount: 3,
          enrichedCount: 3,
        },
      });
      mockApiRequest.mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_slow",
          name: "Slow enrichment",
          status: "draft",
          enrichmentStatus: "complete",
          emailCount: 3,
          enrichedCount: 3,
          nodes: [],
        },
      });

      const result = await handleToolCall("generate_sequence", {
        companyId: "company_123",
        goal: "Slow enrichment",
        emailCount: 3,
      });

      expect(result.isError).toBeUndefined();
      expect(mockApiRequest).toHaveBeenNthCalledWith(
        1,
        "POST",
        "/api/v1/sequences",
        {
          name: "Slow enrichment",
          goal: "Slow enrichment",
          emailCount: 3,
          trigger: "contact_added",
          durationDays: 14,
        },
        "company_123"
      );
      expect(timeoutSpy).toHaveBeenCalledTimes(6);
      expect(mockApiRequest).toHaveBeenCalledTimes(9);
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});

describe("create_sequence tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes explicit steps and keeps goal optional in the schema", () => {
    const createSequenceTool = tools.find(
      (tool) => tool.name === "create_sequence"
    );
    const inputSchema = createSequenceTool?.inputSchema as
      | {
          required?: string[];
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["name"]);
    expect(inputSchema?.properties).toHaveProperty("goal");
    expect(inputSchema?.properties).toHaveProperty("durationDays");
    expect(inputSchema?.properties).toHaveProperty("steps");
    expect(inputSchema?.properties).toHaveProperty("sendingWindow");
    expect(inputSchema?.properties).toHaveProperty("stopCondition");
    expect(inputSchema?.properties).toHaveProperty("listScope");
    expect(inputSchema?.properties).toHaveProperty("fromEmail");
    expect(inputSchema?.properties).toHaveProperty("replyTo");
    const enrollmentFieldPath = inputSchema?.properties?.[
      "enrollmentFieldPath"
    ] as { description?: string } | undefined;
    expect(enrollmentFieldPath?.description).toContain(
      "Array traversal with [] is not supported"
    );
    const steps = inputSchema?.properties?.["steps"] as
      | {
          items?: {
            properties?: Record<string, unknown>;
          };
        }
      | undefined;
    expect(steps?.items?.properties).toHaveProperty("delayMs");
    expect(steps?.items?.properties).toHaveProperty("waitUntil");
    expect(steps?.items?.properties).toHaveProperty("nodeType");
    expect(steps?.items?.properties).toHaveProperty("config");
    expect(steps?.items?.properties).toHaveProperty("attachments");
    const createStepNodeType = steps?.items?.properties?.["nodeType"] as
      { enum?: string[] } | undefined;
    expect(createStepNodeType?.enum).toContain("action_update_attributes");
    const createStepConfig = steps?.items?.properties?.["config"] as
      { properties?: Record<string, unknown> } | undefined;
    expect(createStepConfig?.properties).toHaveProperty(
      "customAttributeUpdates"
    );
    expect(createSequenceTool?.description).toContain(
      "dynamically create a provider discount/code"
    );
    expect(createSequenceTool?.description).toContain("follow-up series");
    expect(createSequenceTool?.description?.length).toBeLessThan(1_000);
    const outputProperties = createSequenceTool?.outputSchema?.properties;
    expect(outputProperties).toHaveProperty("eventTrackingCode");
    expect(outputProperties).toHaveProperty("eventTracking");
    expect(outputProperties).toHaveProperty("requiredEvents");
    const discount = steps?.items?.properties?.["discount"] as
      | {
          properties?: {
            provider?: { enum?: string[]; description?: string };
            codePrefix?: { description?: string };
          };
        }
      | undefined;
    expect(discount?.properties?.provider?.enum).toEqual(["stripe", "shopify"]);
    expect(discount?.properties?.provider?.description).toContain(
      "dynamically create"
    );
    expect(discount?.properties?.codePrefix?.description).toContain(
      "subscriber/token suffix"
    );
    const delay = steps?.items?.properties?.["delay"] as
      { properties?: Record<string, unknown> } | undefined;
    expect(delay?.properties).toHaveProperty("mode");
    expect(delay?.properties).toHaveProperty("untilDateField");
    const stopCondition = inputSchema?.properties?.["stopCondition"] as
      | {
          properties?: {
            type?: { enum?: string[] };
            value?: { type?: string | string[]; description?: string };
            matchConfig?: {
              properties?: {
                mode?: { enum?: string[] };
                audience?: { enum?: string[] };
              };
            };
          };
        }
      | undefined;
    expect(stopCondition?.properties?.type?.enum).toContain(
      "removed_from_list"
    );
    expect(stopCondition?.properties?.type?.enum).toContain("entered_segment");
    expect(stopCondition?.properties?.type?.enum).toContain("goal_met");
    expect(stopCondition?.properties?.value?.description).toContain(
      "default-revenue"
    );
    expect(stopCondition?.properties?.type?.enum).toContain("field_changed");
    expect(stopCondition?.properties?.value?.type).toEqual(["string", "null"]);
    expect(
      stopCondition?.properties?.matchConfig?.properties?.mode?.enum
    ).toContain("entry_audience");
    expect(
      stopCondition?.properties?.matchConfig?.properties?.audience?.enum
    ).toEqual(["tag", "list"]);
  });

  it("creates a blank dashboard-compatible draft without AI polling", async () => {
    mockApiRequest
      .mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_blank",
          name: "Cancellation feedback",
          status: "draft",
          emailCount: 0,
          nodeCount: 2,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_blank",
          name: "Cancellation feedback",
          status: "draft",
          enrichmentStatus: "complete",
          emailCount: 0,
          enrichedCount: 0,
          nodes: [],
        },
      });

    const result = await handleToolCall("create_sequence", {
      companyId: "comp_123",
      name: "Cancellation feedback",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledTimes(2);
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/sequences",
      { name: "Cancellation feedback" },
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "GET",
      "/api/v1/sequences/seq_blank",
      undefined,
      "comp_123"
    );
    expect(result.content[0]?.text).toContain("blank draft");
  });

  it("forwards listScope for contact-added sequences", async () => {
    mockApiRequest
      .mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_any_list",
          name: "Newsletter welcome",
          status: "draft",
          emailCount: 0,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_any_list",
          name: "Newsletter welcome",
          status: "draft",
          enrichmentStatus: "complete",
          emailCount: 0,
          enrichedCount: 0,
          nodes: [],
        },
      });

    const result = await handleToolCall("create_sequence", {
      companyId: "comp_123",
      name: "Newsletter welcome",
      trigger: "contact_added",
      listScope: "any_list",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/sequences",
      {
        name: "Newsletter welcome",
        trigger: "contact_added",
        listScope: "any_list",
      },
      "comp_123"
    );
  });

  it("rejects invalid listScope combinations before creating", async () => {
    for (const args of [
      {
        name: "Conflicting scope",
        trigger: "contact_added",
        listId: "list-1",
        listScope: "any_list",
      },
      {
        name: "Wrong trigger",
        trigger: "tag_added",
        tagName: "vip",
        listScope: "any_list",
      },
    ]) {
      const result = await handleToolCall("create_sequence", args);
      expect(result.isError).toBe(true);
    }

    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("creates explicit discount sequences without polling for AI enrichment", async () => {
    const steps = [
      {
        type: "create_discount",
        discount: {
          discountType: "percent",
          percentOff: 20,
          duration: "once",
          appliesToAllPlans: true,
          maxRedemptions: 1,
          codePrefix: "WINBACK",
        },
      },
      {
        subject: "Come back with {{discount.code}}",
        delayMs: 86_400_000,
        html: "<p>Use {{discount.code}}</p>",
      },
    ];
    const sendingWindow = {
      enabled: true,
      timezone: "Europe/Kiev",
      startTime: "08:00",
      endTime: "20:00",
      days: ["monday", "tuesday", "wednesday", "thursday", "friday"],
    };

    mockApiRequest
      .mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_123",
          name: "Win-back Discount",
          status: "draft",
          emailCount: 1,
          discountCount: 1,
          nodeCount: 4,
        },
        message:
          "Sequence created with 1 email and 1 discount action. Use POST /api/v1/sequences/{id}/enable to activate.",
      })
      .mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_123",
          name: "Win-back Discount",
          status: "draft",
          enrichmentStatus: "complete",
          emailCount: 1,
          discountCount: 1,
          enrichedCount: 1,
          nodes: [],
        },
      });

    const result = await handleToolCall("create_sequence", {
      companyId: "comp_123",
      name: "Win-back Discount",
      trigger: "tag_added",
      tagName: "cancelled",
      sendingWindow,
      steps,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledTimes(2);
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/sequences",
      {
        name: "Win-back Discount",
        trigger: "tag_added",
        tagName: "cancelled",
        sendingWindow,
        steps,
      },
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "GET",
      "/api/v1/sequences/seq_123",
      undefined,
      "comp_123"
    );

    const payload = JSON.parse(result.content[0]?.text ?? "{}") as {
      message: string;
      sequence: { discountCount: number };
    };
    expect(payload.message).toContain("explicit steps");
    expect(payload.sequence.discountCount).toBe(1);
  });

  it("creates explicit Update Subscriber steps with event merge tags", async () => {
    const steps = [
      {
        type: "update_subscriber",
        nodeType: "action_update_attributes",
        config: {
          firstName: "{{event.firstName}}",
          customAttributeUpdates: [
            { name: "plan", value: "{{event.plan}}", valueType: "text" },
            { name: "mrr", value: "{{event.amount}}", valueType: "number" },
            {
              name: "active",
              value: "{{event.active}}",
              valueType: "boolean",
            },
          ],
        },
      },
    ];

    mockApiRequest
      .mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_123",
          name: "Purchase profile",
          status: "draft",
          emailCount: 0,
          subscriberUpdateCount: 1,
          nodeCount: 3,
        },
      })
      .mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_123",
          name: "Purchase profile",
          status: "draft",
          enrichmentStatus: "complete",
          emailCount: 0,
          enrichedCount: 0,
          nodes: [],
        },
      });

    const result = await handleToolCall("create_sequence", {
      companyId: "comp_123",
      name: "Purchase profile",
      trigger: "event_received",
      eventName: "saas.purchase",
      steps,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/sequences",
      {
        name: "Purchase profile",
        trigger: "event_received",
        eventName: "saas.purchase",
        steps,
      },
      "comp_123"
    );
  });

  it("returns custom-event tracking guidance after explicit sequence readback", async () => {
    const eventTrackingCode = `await fetch("https://api.sequenzy.com/api/v1/subscribers/events", {
  method: "POST",
  body: JSON.stringify({
    email: user.email,
    event: "trial.started",
    properties: { trial_id: "<trial_id>" },
  }),
});`;
    const eventTracking = {
      endpoint: "https://api.sequenzy.com/api/v1/subscribers/events",
      method: "POST",
      docsUrl:
        "https://docs.sequenzy.com/api-reference/subscribers/events/trigger",
      integrationGuide: {
        tool: "get_integration_guide",
        arguments: { use_case: "event_tracking" },
      },
      payloadContract: {
        required: ["event", "properties"],
        identity:
          "Provide email or externalId. Email is required when the subscriber does not already exist.",
        event: 'Must equal "trial.started".',
        properties:
          "Event metadata used by sequence filters, matching-field enrollment, and {{event.*}} merge tags.",
        requiredPropertyPaths: ["trial_id"],
      },
      examplePayload: {
        email: "user@example.com",
        event: "trial.started",
        properties: { trial_id: "<trial_id>" },
      },
    };

    mockApiRequest
      .mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_trial",
          name: "Trial Started",
          status: "draft",
          emailCount: 1,
          nodeCount: 3,
        },
        message: "Sequence created with 1 email.",
        eventTrackingCode,
        eventTracking,
        requiredEvents: ["trial.started"],
      })
      .mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_trial",
          name: "Trial Started",
          status: "draft",
          enrichmentStatus: "complete",
          emailCount: 1,
          enrichedCount: 1,
          nodes: [],
        },
      });

    const result = await handleToolCall("create_sequence", {
      companyId: "comp_123",
      name: "Trial Started",
      trigger: "event_received",
      eventName: "trial.started",
      enrollmentMode: "matching_field",
      enrollmentFieldPath: "trial_id",
      steps: [{ subject: "Welcome", html: "<p>Welcome</p>" }],
    });

    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content[0]?.text ?? "{}") as {
      eventTrackingCode?: string;
      eventTracking?: typeof eventTracking;
      requiredEvents?: string[];
    };
    expect(payload.eventTrackingCode).toBe(eventTrackingCode);
    expect(payload.eventTracking).toEqual(eventTracking);
    expect(payload.requiredEvents).toEqual(["trial.started"]);
    expect(result.structuredContent?.["eventTracking"]).toEqual(eventTracking);
  });
});

describe("update_sequence tool", () => {
  it("publishes recipient-impact counts for sequence graph mutations", () => {
    for (const toolName of ["update_sequence", "edit_sequence_graph"]) {
      const tool = tools.find((candidate) => candidate.name === toolName);
      const sequenceSchema = tool?.outputSchema?.properties?.["sequence"] as
        { properties?: Record<string, unknown> } | undefined;
      expect(sequenceSchema?.properties).toHaveProperty(
        "migratedRecipientCount"
      );
      expect(sequenceSchema?.properties).toHaveProperty(
        "completedRecipientCount"
      );
    }
  });

  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes stop condition and branch inputs in the schema", () => {
    const updateSequenceTool = tools.find(
      (tool) => tool.name === "update_sequence"
    );
    const inputSchema = updateSequenceTool?.inputSchema as
      | {
          required?: string[];
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["sequenceId"]);
    expect(inputSchema?.properties).toHaveProperty("enrollmentFieldPath");
    expect(inputSchema?.properties).toHaveProperty("clearEnrollmentFieldPath");
    expect(inputSchema?.properties).toHaveProperty("enrollmentPaused");
    expect(inputSchema?.properties).toHaveProperty("confirmStructuralChange");
    expect(inputSchema?.properties).toHaveProperty("confirmLiveChange");
    expect(inputSchema?.properties).toHaveProperty("sendingWindow");
    expect(inputSchema?.properties).toHaveProperty("clearSendingWindow");
    expect(inputSchema?.properties).toHaveProperty("bccEmails");
    expect(inputSchema?.properties).toHaveProperty("clearBccEmails");
    expect(inputSchema?.properties).toHaveProperty("fromEmail");
    expect(inputSchema?.properties).toHaveProperty("replyTo");
    expect(inputSchema?.properties).toHaveProperty("stopCondition");
    expect(inputSchema?.properties).toHaveProperty("branch");
    expect(inputSchema?.properties).toHaveProperty("insertSteps");
    expect(inputSchema?.properties).toHaveProperty("subscriberUpdateSteps");
    expect(inputSchema?.properties).toHaveProperty("trigger");
    expect(inputSchema?.properties).toHaveProperty("listScope");
    expect(inputSchema?.properties).toHaveProperty("integrationSlug");
    expect(inputSchema?.properties).toHaveProperty("customIntegration");
    const enrollmentFieldPath = inputSchema?.properties?.[
      "enrollmentFieldPath"
    ] as
      | {
          type?: string;
          anyOf?: unknown;
        }
      | undefined;
    expect(enrollmentFieldPath?.type).toBe("string");
    expect(enrollmentFieldPath?.anyOf).toBeUndefined();
    const branch = inputSchema?.properties?.["branch"] as
      | {
          properties?: {
            branches?: { items?: { properties?: Record<string, unknown> } };
            elseSteps?: unknown;
          };
        }
      | undefined;
    expect(branch?.properties?.branches?.items?.properties).toHaveProperty(
      "steps"
    );
    const branchConditionType = branch?.properties?.branches?.items?.properties
      ?.conditionType as { enum?: string[] } | undefined;
    expect(branchConditionType?.enum).toContain("in_segment");
    expect(branchConditionType?.enum).toContain("in_sequence");
    expect(branchConditionType?.enum).toContain("not_in_sequence");
    expect(branchConditionType?.enum).toContain("completed_sequence");
    expect(branchConditionType?.enum).toContain("not_completed_sequence");
    expect(branchConditionType?.enum).toContain("event_received");
    expect(branchConditionType?.enum).toContain("link_clicked");
    expect(branch?.properties?.branches?.items?.properties).toHaveProperty(
      "segmentId"
    );
    expect(branch?.properties?.branches?.items?.properties).toHaveProperty(
      "automationId"
    );
    expect(branch?.properties?.branches?.items?.properties).toHaveProperty(
      "eventName"
    );
    expect(branch?.properties?.branches?.items?.properties).toHaveProperty(
      "linkUrl"
    );
    expect(branch?.properties?.branches?.items?.properties).toHaveProperty(
      "activityScope"
    );
    expect(branch?.properties).toHaveProperty("elseSteps");
    const insertSteps = inputSchema?.properties?.["insertSteps"] as
      | {
          required?: string[];
          properties?: {
            afterNodeId?: unknown;
            steps?: { items?: { properties?: Record<string, unknown> } };
          };
        }
      | undefined;
    expect(insertSteps?.required).toEqual(["steps"]);
    expect(insertSteps?.properties).toHaveProperty("afterNodeId");
    expect(insertSteps?.properties?.steps?.items?.properties).toHaveProperty(
      "subject"
    );
    expect(insertSteps?.properties?.steps?.items?.properties).toHaveProperty(
      "blocks"
    );
    expect(insertSteps?.properties?.steps?.items?.properties).toHaveProperty(
      "waitUntil"
    );
    expect(insertSteps?.properties?.steps?.items?.properties).toHaveProperty(
      "senderProfileId"
    );
    expect(insertSteps?.properties?.steps?.items?.properties).toHaveProperty(
      "replyProfileId"
    );
    expect(insertSteps?.properties?.steps?.items?.properties).toHaveProperty(
      "attachments"
    );
    const emails = inputSchema?.properties?.["emails"] as
      { items?: { properties?: Record<string, unknown> } } | undefined;
    expect(emails?.items?.properties).toHaveProperty("fromEmail");
    expect(emails?.items?.properties).toHaveProperty("replyTo");
    expect(emails?.items?.properties).toHaveProperty("attachments");
    const insertedStepType = insertSteps?.properties?.steps?.items?.properties
      ?.type as { enum?: string[] } | undefined;
    const insertedStepNodeType = insertSteps?.properties?.steps?.items
      ?.properties?.nodeType as { enum?: string[] } | undefined;
    expect(insertedStepType?.enum).toContain("condition");
    expect(insertedStepType?.enum).not.toContain("ab_test");
    expect(insertedStepNodeType?.enum).toContain("logic_condition");
    expect(insertedStepNodeType?.enum).not.toContain("action_ab_test");
    const stopCondition = inputSchema?.properties?.["stopCondition"] as
      | {
          properties?: {
            type?: { enum?: string[] };
            value?: { type?: string | string[]; description?: string };
            matchConfig?: {
              properties?: {
                mode?: { enum?: string[] };
                audience?: { enum?: string[] };
              };
            };
          };
        }
      | undefined;
    expect(stopCondition?.properties?.type?.enum).toContain(
      "removed_from_list"
    );
    expect(stopCondition?.properties?.type?.enum).toContain("entered_segment");
    expect(stopCondition?.properties?.type?.enum).toContain("goal_met");
    expect(stopCondition?.properties?.value?.description).toContain(
      "default-revenue"
    );
    expect(stopCondition?.properties?.type?.enum).toContain("field_changed");
    expect(stopCondition?.properties?.value?.type).toEqual(["string", "null"]);
    expect(
      stopCondition?.properties?.matchConfig?.properties?.mode?.enum
    ).toContain("entry_audience");
    expect(
      stopCondition?.properties?.matchConfig?.properties?.audience?.enum
    ).toEqual(["tag", "list"]);
  });

  it("documents the config fields each path node type expects", () => {
    const updateSequence = tools.find(
      (tool) => tool.name === "update_sequence"
    );
    const inputSchema = updateSequence?.inputSchema as
      | {
          properties?: Record<
            string,
            {
              properties?: {
                steps?: {
                  items?: {
                    properties?: {
                      config?: {
                        description?: string;
                        properties?: Record<string, unknown>;
                      };
                    };
                  };
                };
              };
            }
          >;
        }
      | undefined;
    const stepConfig =
      inputSchema?.properties?.["insertSteps"]?.properties?.steps?.items
        ?.properties?.config;

    for (const field of [
      "tagId",
      "tagName",
      "listId",
      "eventName",
      "timeoutDays",
      "timeoutAction",
      "conditionType",
      "url",
      "customAttributeUpdates",
    ]) {
      expect(stepConfig?.properties).toHaveProperty(field);
    }
    expect(stepConfig?.description).toContain(
      "action_add_tag and action_remove_tag need tagId or tagName"
    );
    expect(stepConfig?.description).toContain(
      "action_add_to_list and action_remove_from_list need listId"
    );
  });

  it("forwards an atomic inbound-webhook trigger replacement", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, sequence: {} });
    const customIntegration = {
      name: "HeySummit",
      setupInstructions: "Add the generated URL as an event webhook.",
      samplePayload: { attendee: { email: "person@example.com" } },
      fieldMapping: { email: "attendee.email" },
    };

    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      trigger: "inbound_webhook",
      eventName: "summit.cancelled",
      customIntegration,
      confirmLiveChange: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        trigger: "inbound_webhook",
        eventName: "summit.cancelled",
        customIntegration,
        confirmLiveChange: true,
      },
      "comp_123"
    );
  });

  it("forwards listScope for a contact-added trigger replacement", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, sequence: {} });

    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      trigger: "contact_added",
      listScope: "any_list",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        trigger: "contact_added",
        listScope: "any_list",
      },
      "comp_123"
    );
  });

  it("rejects invalid listScope combinations before updating", async () => {
    for (const args of [
      {
        companyId: "comp_123",
        sequenceId: "seq_123",
        trigger: "contact_added",
        listId: "list-1",
        listScope: "any_list",
      },
      {
        companyId: "comp_123",
        sequenceId: "seq_123",
        trigger: "tag_added",
        tagName: "vip",
        listScope: "any_list",
      },
    ]) {
      const result = await handleToolCall("update_sequence", args);
      expect(result.isError).toBe(true);
    }

    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards sequence From and Reply-To overrides", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, sequence: {} });

    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      fromEmail: "hello@example.com",
      fromName: "Acme",
      replyTo: "support@example.com",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        fromEmail: "hello@example.com",
        fromName: "Acme",
        replyTo: "support@example.com",
      },
      "comp_123"
    );
  });

  it("forwards event-backed per-enrollment attachments", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, sequence: {} });
    const attachments = [
      {
        filename: "ticket-{{event.order_id}}.pdf",
        path: "{{event.ticket_url}}",
      },
    ];

    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      emails: [{ nodeId: "node_ticket", attachments }],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        emails: [{ nodeId: "node_ticket", attachments }],
      },
      "comp_123"
    );
  });

  it("rejects invalid per-step sender identity combinations before hitting the API", async () => {
    const cases: Array<{
      input: Record<string, unknown>;
      expectedMessage: string;
    }> = [
      {
        input: {
          emails: [
            {
              nodeId: "node_email",
              senderProfileId: "sender_123",
              fromEmail: "sender@example.com",
            },
          ],
        },
        expectedMessage: "either `senderProfileId` or `fromEmail`",
      },
      {
        input: {
          insertSteps: {
            afterNodeId: "node_email",
            steps: [
              {
                subject: "Inserted",
                html: "<p>Inserted.</p>",
                replyProfileId: "reply_123",
                replyTo: "reply@example.com",
              },
            ],
          },
        },
        expectedMessage: "either `replyProfileId` or `replyTo`",
      },
      {
        input: {
          branch: {
            afterNodeId: "node_email",
            branches: [
              {
                conditionType: "has_tag",
                tagName: "engaged",
                steps: [
                  {
                    subject: "Branch",
                    html: "<p>Branch.</p>",
                    replyToName: "Support",
                  },
                ],
              },
            ],
          },
        },
        expectedMessage: "`replyToName` requires `replyTo`",
      },
      {
        input: {
          insertSteps: {
            afterNodeId: "node_email",
            steps: [
              {
                type: "delay",
                delayMs: 60_000,
                fromName: "Ignored sender",
              },
            ],
          },
        },
        expectedMessage: "only supported for email steps",
      },
      {
        input: {
          branch: {
            afterNodeId: "node_email",
            branches: [
              {
                conditionType: "has_tag",
                tagName: "engaged",
                steps: [
                  {
                    type: "email",
                    nodeType: "action_add_tag",
                    config: { tagName: "follow-up" },
                    replyTo: "reply@example.com",
                  },
                ],
              },
            ],
          },
        },
        expectedMessage: "only supported for email steps",
      },
    ];

    for (const testCase of cases) {
      const result = await handleToolCall("update_sequence", {
        companyId: "comp_123",
        sequenceId: "seq_123",
        ...testCase.input,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(testCase.expectedMessage);
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards targeted Update Subscriber config replacements", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, sequence: {} });
    const subscriberUpdateSteps = [
      {
        nodeId: "node_update",
        config: {
          customAttributeUpdates: [
            { name: "mrr", value: "{{event.amount}}", valueType: "number" },
          ],
        },
      },
    ];

    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      subscriberUpdateSteps,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        subscriberUpdateSteps,
      },
      "comp_123"
    );
  });

  it("passes linear step insertion through to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        name: "Activation Sequence",
        status: "draft",
        updatedEmailCount: 0,
        insertedNodeIds: ["node_inserted"],
        insertedEmailIds: ["email_inserted"],
        insertedEmailCount: 1,
      },
    });

    const insertSteps = {
      afterNodeId: "node_migration_email",
      steps: [
        {
          name: "Migration check-in",
          subject: "Need help migrating?",
          blocks: [
            {
              id: "inserted-body",
              type: "text",
              content: "<p>Here is one more migration resource.</p>",
            },
          ],
        },
      ],
    };

    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      confirmStructuralChange: true,
      insertSteps,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        confirmStructuralChange: true,
        insertSteps,
      },
      "comp_123"
    );
  });

  it("passes branch and stop condition updates through to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        name: "Activation Sequence",
        status: "draft",
        updatedEmailCount: 0,
        stopCondition: { type: "has_tag", value: "customer" },
        addedBranchNodeId: "node_branch",
      },
    });

    const branch = {
      afterNodeId: "node_trigger",
      branches: [
        {
          conditionType: "has_tag",
          tagName: "trial_started",
          steps: [
            {
              subject: "Referral ask",
              blocks: [
                {
                  id: "if-body",
                  type: "text",
                  content: "<p>Can you refer us?</p>",
                },
              ],
            },
          ],
        },
      ],
      elseSteps: [
        {
          subject: "Improve ask",
          blocks: [
            {
              id: "else-body",
              type: "text",
              content: "<p>How can we improve?</p>",
            },
          ],
        },
      ],
    };
    const stopCondition = { type: "has_tag", value: "customer" };

    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      stopCondition,
      branch,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        stopCondition,
        branch,
      },
      "comp_123"
    );
  });

  it("passes enrollment pause updates through to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        name: "Activation Sequence",
        status: "active",
        enrollmentPaused: true,
      },
    });

    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      enrollmentPaused: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        enrollmentPaused: true,
      },
      "comp_123"
    );
  });

  it("maps clearEnrollmentFieldPath to a null API update", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        name: "Activation Sequence",
        status: "draft",
        enrollmentFieldPath: null,
      },
    });

    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      clearEnrollmentFieldPath: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        enrollmentFieldPath: null,
      },
      "comp_123"
    );
  });

  it("maps clearSendingWindow to a null API update", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        name: "Activation Sequence",
        status: "draft",
        sendingWindow: null,
      },
    });

    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      clearSendingWindow: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        sendingWindow: null,
      },
      "comp_123"
    );
  });

  it("forwards the frequency cap flag", async () => {
    mockApiRequest.mockResolvedValue({
      success: true,
      sequence: { id: "seq_123", name: "Activation", status: "draft" },
    });

    await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      frequencyCapEnabled: true,
    });
    await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      frequencyCapEnabled: false,
    });

    expect(mockApiRequest.mock.calls.slice(-2)).toEqual([
      [
        "PUT",
        "/api/v1/sequences/seq_123",
        { frequencyCapEnabled: true },
        "comp_123",
      ],
      [
        "PUT",
        "/api/v1/sequences/seq_123",
        { frequencyCapEnabled: false },
        "comp_123",
      ],
    ]);
  });

  it("rejects clearEnrollmentFieldPath with enrollmentFieldPath before hitting the API", async () => {
    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      enrollmentFieldPath: "order.id",
      clearEnrollmentFieldPath: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain(
      "Provide either `enrollmentFieldPath` or `clearEnrollmentFieldPath` when calling `update_sequence`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("maps clearBccEmails to a null API update", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        name: "Activation Sequence",
        status: "draft",
        bccEmails: null,
      },
    });

    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      clearBccEmails: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        bccEmails: null,
      },
      "comp_123"
    );
  });

  it("forwards bccEmails to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        name: "Activation Sequence",
        status: "draft",
        bccEmails: ["cs-team@example.com", "founder@example.com"],
      },
    });

    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      bccEmails: ["cs-team@example.com", "founder@example.com"],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        bccEmails: ["cs-team@example.com", "founder@example.com"],
      },
      "comp_123"
    );
  });

  it("rejects clearBccEmails with bccEmails before hitting the API", async () => {
    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      bccEmails: ["cs-team@example.com"],
      clearBccEmails: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain(
      "Provide either `bccEmails` or `clearBccEmails` when calling `update_sequence`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards the sequence-only redirect and preserves an explicit clear", async () => {
    for (const sequenceUnsubscribeRedirectUrl of [
      "https://example.com/thanks",
      null,
    ]) {
      mockApiRequest.mockResolvedValueOnce({
        success: true,
        sequence: {
          id: "seq_123",
          name: "Welcome",
          status: "draft",
          sequenceUnsubscribeRedirectUrl,
        },
      });
      const result = await handleToolCall("update_sequence", {
        companyId: "comp_123",
        sequenceId: "seq_123",
        sequenceUnsubscribeRedirectUrl,
      });
      expect(result.isError).toBeUndefined();
      expect(mockApiRequest).toHaveBeenLastCalledWith(
        "PUT",
        "/api/v1/sequences/seq_123",
        { sequenceUnsubscribeRedirectUrl },
        "comp_123"
      );
    }
  });

  it("forwards publicName and maps clearPublicName to null on update_sequence", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        name: "Internal Win-back",
        publicName: "Account Check-In",
        status: "draft",
      },
    });

    const setResult = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      publicName: "Account Check-In",
    });

    expect(setResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      { publicName: "Account Check-In" },
      "comp_123"
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        name: "Internal Win-back",
        publicName: null,
        status: "draft",
      },
    });

    const clearResult = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      clearPublicName: true,
    });

    expect(clearResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      { publicName: null },
      "comp_123"
    );
  });

  it("rejects clearPublicName with publicName before hitting the API", async () => {
    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      publicName: "Friendly Name",
      clearPublicName: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain(
      "Provide either `publicName` or `clearPublicName` when calling `update_sequence`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects clearSendingWindow with sendingWindow before hitting the API", async () => {
    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      sendingWindow: {
        enabled: true,
        timezone: "Europe/Kiev",
        startTime: "08:00",
        endTime: "20:00",
      },
      clearSendingWindow: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain(
      "Provide either `sendingWindow` or `clearSendingWindow` when calling `update_sequence`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects branch and linear insertion together before hitting the API", async () => {
    const result = await handleToolCall("update_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      branch: {
        afterNodeId: "node_email_1",
        branches: [{ conditionType: "has_tag", tagName: "activated" }],
        allowEmptyPaths: true,
      },
      insertSteps: {
        afterNodeId: "node_email_1",
        steps: [
          {
            subject: "Inserted",
            blocks: [
              {
                id: "inserted-body",
                type: "text",
                content: "<p>Inserted.</p>",
              },
            ],
          },
        ],
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain(
      "Provide either `branch` or `insertSteps` when calling `update_sequence`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("sequence node update tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes focused single-node and atomic batch schemas", () => {
    const singleTool = tools.find(
      (tool) => tool.name === "update_sequence_node"
    );
    const batchTool = tools.find(
      (tool) => tool.name === "update_sequence_nodes"
    );
    const singleSchema = singleTool?.inputSchema as
      | {
          required?: string[];
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        }
      | undefined;
    const batchSchema = batchTool?.inputSchema as
      | {
          required?: string[];
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(singleSchema?.required).toEqual([
      "sequenceId",
      "nodeId",
      "changes",
      "expectedUpdatedAt",
    ]);
    expect(singleSchema?.additionalProperties).toBe(false);
    expect(singleSchema?.properties).toHaveProperty("expectedUpdatedAt");
    expect(singleSchema?.properties).toHaveProperty("confirmLiveChange");
    const changesSchema = singleSchema?.properties?.["changes"] as
      | { description?: string; properties?: Record<string, unknown> }
      | undefined;
    expect(changesSchema?.properties?.["emailPreset"]).toMatchObject({
      type: "string",
      enum: ["branded", "minimal"],
    });
    // A per-email theme lever has to be visible on the changes schema, not
    // only accepted by the API: an agent that cannot see the field falls back
    // to moving the whole account's theme with update_company.
    expect(changesSchema?.properties?.["emailTheme"]).toMatchObject({
      type: ["object", "null"],
    });
    expect(JSON.stringify(changesSchema?.properties?.["emailTheme"])).toContain(
      '"background"'
    );
    expect(changesSchema?.description).toContain("emailTheme");
    expect(batchSchema?.required).toEqual(["sequenceId", "updates"]);
    expect(batchSchema?.additionalProperties).toBe(false);
    expect(singleTool?.description).toContain(
      "every stored sequence node type"
    );
    expect(batchTool?.description).toContain(
      "Either every node update commits"
    );
    expect(
      tools.find((tool) => tool.name === "get_sequence")?.description
    ).toContain("emailPreset");
    expect(
      tools.find((tool) => tool.name === "get_sequence")?.description
    ).toContain("that variant's full blocks");
    expect(
      tools.find((tool) => tool.name === "get_sequence")?.description
    ).toContain("enable it on the Sequenzy connector");
    expect(
      tools.find((tool) => tool.name === "get_sequence")?.description
    ).toContain("Send Time Optimization is not a company or sequence setting");
    expect(
      (changesSchema?.properties?.["emailPreset"] as { description?: string })
        .description
    ).toContain("supported custom HTML blocks");
    expect(singleTool?.annotations?.readOnlyHint).toBe(false);
    // Overwrites the step's content on what may be a live sequence.
    expect(singleTool?.annotations?.destructiveHint).toBe(true);
  });

  it("preserves per-email format patches in an atomic batch", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: { id: "seq_123", updatedNodeCount: 2 },
    });
    const updates = [
      {
        nodeId: "email_1",
        changes: { emailPreset: "minimal" },
        expectedUpdatedAt: "2026-07-14T10:00:00.000Z",
      },
      {
        nodeId: "email_2",
        changes: { emailPreset: "minimal" },
        expectedUpdatedAt: "2026-07-14T10:01:00.000Z",
      },
    ];

    const result = await handleToolCall("update_sequence_nodes", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      updates,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      { nodeUpdates: updates },
      "comp_123"
    );
  });

  it("returns the per-email format from get_sequence", async () => {
    const sequenceOutputSchema = tools.find(
      (tool) => tool.name === "get_sequence"
    )?.outputSchema?.properties?.["sequence"] as
      { description?: string } | undefined;
    expect(sequenceOutputSchema?.description).toContain("structuralStepNumber");

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        emails: [
          {
            nodeId: "email_1",
            emailId: "template_1",
            emailPreset: "minimal",
            blocks: [],
          },
        ],
      },
    });

    const result = await handleToolCall("get_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["sequence"]).toMatchObject({
      emails: [{ nodeId: "email_1", emailPreset: "minimal" }],
    });
  });

  it("forwards a per-email theme patch as an action_email node change", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        updatedNodeCount: 1,
        updatedNodes: [{ id: "email_1", nodeType: "action_email" }],
      },
    });

    const result = await handleToolCall("update_sequence_node", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      nodeId: "email_1",
      changes: { emailTheme: { colors: { background: "#ffffff" } } },
      expectedUpdatedAt: "2026-07-14T10:00:00.000Z",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        nodeUpdates: [
          {
            nodeId: "email_1",
            changes: { emailTheme: { colors: { background: "#ffffff" } } },
            expectedUpdatedAt: "2026-07-14T10:00:00.000Z",
          },
        ],
      },
      "comp_123"
    );
  });

  it("maps one delay patch to the sequence nodeUpdates API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        updatedNodeCount: 1,
        updatedNodes: [{ id: "delay_1", nodeType: "logic_delay" }],
      },
    });

    const result = await handleToolCall("update_sequence_node", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      nodeId: "delay_1",
      changes: { delay: { days: 7 } },
      expectedUpdatedAt: "2026-07-14T10:00:00.000Z",
      confirmLiveChange: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        confirmLiveChange: true,
        nodeUpdates: [
          {
            nodeId: "delay_1",
            changes: { delay: { days: 7 } },
            expectedUpdatedAt: "2026-07-14T10:00:00.000Z",
          },
        ],
      },
      "comp_123"
    );
  });

  it("maps a batch in order and rejects duplicate targets before the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: { id: "seq_123", updatedNodeCount: 2 },
    });
    const updates = [
      {
        nodeId: "delay_1",
        changes: { delay: { days: 7 } },
        expectedUpdatedAt: "2026-07-14T10:00:00.000Z",
      },
      {
        nodeId: "email_1",
        changes: { subject: "One week later" },
        expectedUpdatedAt: "2026-07-14T10:01:00.000Z",
      },
    ];

    const result = await handleToolCall("update_sequence_nodes", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      updates,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      { nodeUpdates: updates },
      "comp_123"
    );

    mockApiRequest.mockClear();
    const rejected = await handleToolCall("update_sequence_nodes", {
      sequenceId: "seq_123",
      updates: [
        {
          nodeId: "delay_1",
          changes: { delayMs: 60_000 },
          expectedUpdatedAt: "2026-07-14T10:00:00.000Z",
        },
        {
          nodeId: "delay_1",
          changes: { delayMs: 120_000 },
          expectedUpdatedAt: "2026-07-14T10:00:00.000Z",
        },
      ],
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.content[0]?.text).toContain("duplicate nodeId");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("edit_sequence_graph tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes a compatible, explicitly destructive graph editing schema", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "edit_sequence_graph"
    );
    const inputSchema = tool?.inputSchema as
      | {
          required?: string[];
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        }
      | undefined;
    const action = inputSchema?.properties?.["action"] as
      { enum?: string[] } | undefined;

    expect(inputSchema?.required).toEqual([
      "sequenceId",
      "action",
      "graphRevision",
    ]);
    expect(inputSchema?.additionalProperties).toBe(false);
    expect(inputSchema?.properties).toHaveProperty("nodeId");
    expect(inputSchema?.properties).toHaveProperty("afterNodeId");
    expect(inputSchema?.properties).toHaveProperty("beforeNodeId");
    expect(inputSchema?.properties).toHaveProperty("edges");
    expect(action?.enum).toEqual([
      "move_node",
      "delete_node",
      "duplicate_node",
      "replace_edges",
    ]);
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    expect(tool?.annotations?.destructiveHint).toBe(true);
  });

  it("moves an existing node before a shared continuation", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        graphEditAction: "move_node",
        movedNodeId: "node_ab_test",
      },
    });

    const result = await handleToolCall("edit_sequence_graph", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      action: "move_node",
      graphRevision: "revision-1",
      nodeId: "node_ab_test",
      beforeNodeId: "node_end",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        graphEdit: {
          action: "move_node",
          expectedRevision: "revision-1",
          nodeId: "node_ab_test",
          beforeNodeId: "node_end",
        },
      },
      "comp_123"
    );
  });

  it("exposes one tool per graph operation on the OpenAI profile", async () => {
    const openAiTools = getToolsForProfile(tools, "openai");
    const names = openAiTools.map((tool) => tool.name);
    expect(names).not.toContain("edit_sequence_graph");
    expect(tools.map((tool) => tool.name)).toContain("edit_sequence_graph");
    const source = tools.find((tool) => tool.name === "edit_sequence_graph");
    for (const split of OPENAI_SPLIT_TOOLS["edit_sequence_graph"] ?? []) {
      const tool = openAiTools.find(
        (candidate) => candidate.name === split.name
      );
      expect(tool?.inputSchema.properties).not.toHaveProperty("action");
      // Worded for the single operation: no internal action names.
      expect(JSON.stringify(tool)).not.toMatch(
        /move_node|duplicate_node|delete_node|replace_edges|edit_sequence_graph|\bAlways\b/
      );
      expect(tool?.inputSchema.required).toEqual([...split.required]);
      expect(tool?.annotations).toMatchObject({
        readOnlyHint: source?.annotations?.readOnlyHint,
        destructiveHint: source?.annotations?.destructiveHint,
        openWorldHint: source?.annotations?.openWorldHint,
      });
    }

    mockApiRequest.mockClear();
    mockApiRequest.mockResolvedValueOnce({ success: true, sequence: {} });
    const deleted = await handleToolCall(
      "delete_sequence_step",
      {
        companyId: "comp_123",
        sequenceId: "seq_123",
        graphRevision: "revision-3",
        nodeId: "node_email",
        confirmStructuralChange: true,
      },
      { profile: "openai" }
    );
    expect(deleted.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        confirmStructuralChange: true,
        graphEdit: {
          action: "delete_node",
          expectedRevision: "revision-3",
          nodeId: "node_email",
        },
      },
      "comp_123"
    );

    // Each split tool fixes its operation and rejects the others' fields.
    const withAction = await handleToolCall(
      "move_sequence_step",
      {
        sequenceId: "seq_123",
        graphRevision: "revision-3",
        nodeId: "node_email",
        afterNodeId: "node_start",
        action: "delete_node",
      },
      { profile: "openai" }
    );
    expect(withAction.isError).toBe(true);
    expect(withAction.content[0]?.text).toContain("action");

    const missingTarget = await handleToolCall(
      "move_sequence_step",
      {
        sequenceId: "seq_123",
        graphRevision: "revision-3",
        nodeId: "node_email",
      },
      { profile: "openai" }
    );
    expect(missingTarget.isError).toBe(true);
    expect(missingTarget.content[0]?.text).toContain("`move_sequence_step`");
    expect(missingTarget.content[0]?.text).not.toContain("edit_sequence_graph");
    expect(mockApiRequest).toHaveBeenCalledTimes(1);
  });

  it("forwards a complete branch-aware replacement topology", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, sequence: {} });

    const edges = [
      {
        sourceNodeId: "node_branch",
        targetNodeId: "node_if",
        condition: { branchId: "branch-0" },
      },
      {
        sourceNodeId: "node_branch",
        targetNodeId: "node_else",
        condition: { branchId: "else" },
      },
    ];
    const result = await handleToolCall("edit_sequence_graph", {
      sequenceId: "seq_123",
      action: "replace_edges",
      graphRevision: "revision-2",
      edges,
      confirmStructuralChange: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        confirmStructuralChange: true,
        graphEdit: {
          action: "replace_edges",
          expectedRevision: "revision-2",
          edges,
        },
      },
      undefined
    );
  });

  it("rejects positioned edits without exactly one anchor", async () => {
    const result = await handleToolCall("edit_sequence_graph", {
      sequenceId: "seq_123",
      action: "duplicate_node",
      graphRevision: "revision-1",
      nodeId: "node_ab_test",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide exactly one of `afterNodeId` or `beforeNodeId`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("insert_sequence_step tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes a focused insertion schema", () => {
    const insertSequenceStepTool = tools.find(
      (tool) => tool.name === "insert_sequence_step"
    );
    const inputSchema = insertSequenceStepTool?.inputSchema as
      | {
          required?: string[];
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["sequenceId"]);
    expect(inputSchema?.additionalProperties).toBe(false);
    expect(inputSchema?.properties).toHaveProperty("afterNodeId");
    expect(inputSchema?.properties).toHaveProperty("confirmStructuralChange");
    expect(inputSchema?.properties).toHaveProperty("subject");
    expect(inputSchema?.properties).toHaveProperty("previewText");
    expect(inputSchema?.properties).toHaveProperty("html");
    expect(inputSchema?.properties).toHaveProperty("blocks");
    expect(inputSchema?.properties).toHaveProperty("delay");
    expect(inputSchema?.properties).toHaveProperty("delayMs");
    expect(inputSchema?.properties).toHaveProperty("waitUntil");
    expect(inputSchema?.properties).toHaveProperty("type");
    expect(inputSchema?.properties).toHaveProperty("text");
    expect(inputSchema?.properties).toHaveProperty("ineligibleAction");
    expect(inputSchema?.properties).toHaveProperty("senderProfileId");
    expect(inputSchema?.properties).toHaveProperty("fromEmail");
    expect(inputSchema?.properties).toHaveProperty("fromName");
    expect(inputSchema?.properties).toHaveProperty("replyProfileId");
    expect(inputSchema?.properties).toHaveProperty("replyTo");
    expect(inputSchema?.properties).toHaveProperty("replyToName");
    expect(inputSchema?.properties).toHaveProperty("attachments");
    expect(inputSchema?.properties).toHaveProperty("eventName");
    expect(inputSchema?.properties).toHaveProperty("timeoutDays");
    expect(inputSchema?.properties).toHaveProperty("timeoutAction");
    expect(inputSchema?.properties).toHaveProperty("url");
    expect(inputSchema?.properties).toHaveProperty("method");
    expect(inputSchema?.properties).toHaveProperty("headers");
    expect(inputSchema?.properties).toHaveProperty("branches");
    expect(inputSchema?.properties).toHaveProperty("elseSteps");
    expect(inputSchema?.properties).toHaveProperty("elseTargetNodeId");
    const outputFields = inputSchema?.properties?.["outputFields"] as
      Record<string, unknown> | undefined;
    const outputFieldItems = outputFields?.["items"] as
      Record<string, unknown> | undefined;
    const outputFieldProperties = outputFieldItems?.["properties"] as
      Record<string, Record<string, unknown>> | undefined;
    expect(outputFieldProperties?.["maxLength"]).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 4000,
    });
    const typeSchema = inputSchema?.properties?.["type"] as
      { enum?: string[] } | undefined;
    expect(typeSchema?.enum).toEqual([
      "email",
      "sms",
      "push",
      "in_app",
      "delay",
      "create_discount",
      "update_subscriber",
      "add_tag",
      "remove_tag",
      "add_to_list",
      "remove_from_list",
      "webhook",
      "ai",
      "send_notification",
      "notify",
      "condition",
      "logic_wait_for_event",
      "logic_wait_until",
      "logic_branch",
    ]);
    const branchesSchema = inputSchema?.properties?.["branches"] as
      | {
          items?: { properties?: Record<string, unknown> };
        }
      | undefined;
    expect(branchesSchema?.items?.properties).toHaveProperty("conditionType");
    expect(branchesSchema?.items?.properties).toHaveProperty("activityScope");
    expect(branchesSchema?.items?.properties).toHaveProperty("targetNodeId");
  });

  it("wraps a typed wait-for-event node in a linear sequence insertion", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        insertedNodeIds: ["wait_reply"],
      },
    });

    const result = await handleToolCall("insert_sequence_step", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      type: "logic_wait_for_event",
      afterNodeId: "email_1",
      label: "Wait for a reply",
      eventName: "email.replied",
      timeoutDays: 5,
      timeoutAction: "exit",
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["insertedNodeIds"]).toEqual([
      "wait_reply",
    ]);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        insertSteps: {
          afterNodeId: "email_1",
          steps: [
            {
              nodeType: "logic_wait_for_event",
              config: {
                label: "Wait for a reply",
                eventName: "email.replied",
                timeoutDays: 5,
                timeoutAction: "exit",
              },
            },
          ],
        },
      },
      "comp_123"
    );
  });

  it("wraps a wait-until step in a linear sequence insertion", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: { id: "seq_123", insertedNodeIds: ["wait_vip"] },
    });

    const result = await handleToolCall("insert_sequence_step", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      type: "logic_wait_until",
      afterNodeId: "email_1",
      label: "Wait for VIP",
      conditions: [
        { conditionType: "has_tag", tagName: "vip" },
        { conditionType: "field_equals", fieldName: "plan", fieldValue: "pro" },
      ],
      conditionLogic: "any",
      timeout: { value: 3, unit: "days" },
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        insertSteps: {
          afterNodeId: "email_1",
          steps: [
            {
              nodeType: "logic_wait_until",
              config: {
                label: "Wait for VIP",
                conditions: [
                  { conditionType: "has_tag", tagName: "vip" },
                  {
                    conditionType: "field_equals",
                    fieldName: "plan",
                    fieldValue: "pro",
                  },
                ],
                conditionLogic: "any",
                timeout: { value: 3, unit: "days" },
                timeoutAction: "continue",
              },
            },
          ],
        },
      },
      "comp_123"
    );
  });

  it("rejects wait-until steps that are not set up before calling the API", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{}, "`conditions` must list at least one rule"],
      [{ conditions: ["vip"] }, "`conditions[0]` must be an object"],
      [{ conditions: [{}] }, "`conditions[0].conditionType` is required"],
      [
        { conditions: [{ conditionType: "in_list" }] },
        "`conditions[0].listId` is required",
      ],
      [
        { conditions: [{ conditionType: "not_in_sequence" }] },
        "`conditions[0].automationId` is required",
      ],
      [
        { conditions: [{ conditionType: "completed_sequence" }] },
        "`conditions[0].automationId` is required",
      ],
      [
        {
          conditions: [{ conditionType: "has_tag", tagName: "vip" }],
          conditionLogic: "some",
        },
        "`conditionLogic` must be `all` or `any`",
      ],
      [
        {
          conditions: [{ conditionType: "has_tag", tagName: "vip" }],
          timeout: { value: 0.5, unit: "days" },
        },
        "`timeout` must be",
      ],
      [
        {
          conditions: [{ conditionType: "has_tag", tagName: "vip" }],
          timeoutAction: "later",
        },
        "`timeoutAction` must be `continue` or `exit`",
      ],
    ];
    for (const [args, message] of cases) {
      mockApiRequest.mockClear();
      const result = await handleToolCall("insert_sequence_step", {
        companyId: "comp_123",
        sequenceId: "seq_123",
        type: "logic_wait_until",
        ...args,
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(message);
      expect(mockApiRequest).not.toHaveBeenCalled();
    }
  });

  it("passes waitUntilKeyDate through for delay and email steps", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: { id: "seq_123", insertedNodeIds: ["delay_bf"] },
    });
    const delayResult = await handleToolCall("insert_sequence_step", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      type: "delay",
      afterNodeId: "email_1",
      waitUntilKeyDate: { key: "black_friday_starts", days: 7 },
    });
    expect(delayResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        insertSteps: {
          afterNodeId: "email_1",
          steps: [
            {
              type: "delay",
              waitUntilKeyDate: { key: "black_friday_starts", days: 7 },
            },
          ],
        },
      },
      "comp_123"
    );

    mockApiRequest.mockClear();
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: { id: "seq_123", insertedNodeIds: ["email_final"] },
    });
    const emailResult = await handleToolCall("insert_sequence_step", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      afterNodeId: "email_1",
      subject: "Final hour",
      html: "<p>One hour left</p>",
      waitUntilKeyDate: {
        key: "black_friday_ends",
        hours: 1,
        pastAction: "exit",
      },
    });
    expect(emailResult.isError).toBeUndefined();
    const emailBody = mockApiRequest.mock.calls[0]?.[2] as {
      insertSteps: { steps: Array<Record<string, unknown>> };
    };
    expect(emailBody.insertSteps.steps[0]).toMatchObject({
      subject: "Final hour",
      waitUntilKeyDate: {
        key: "black_friday_ends",
        hours: 1,
        pastAction: "exit",
      },
    });
  });

  it("passes contact attribute date waits through insert_sequence_step", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: { id: "seq_123", insertedNodeIds: ["email_due"] },
    });
    const waitUntil = {
      field: "dueDate",
      source: "attribute",
      days: 28,
      direction: "before",
      pastAction: "skip",
    };

    const result = await handleToolCall("insert_sequence_step", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      afterNodeId: "email_1",
      subject: "4 weeks to go",
      html: "<p>Almost there</p>",
      waitUntil,
    });

    expect(result.isError).toBeUndefined();
    const body = mockApiRequest.mock.calls[0]?.[2] as {
      insertSteps: { steps: Array<Record<string, unknown>> };
    };
    expect(body.insertSteps.steps[0]).toMatchObject({ waitUntil });
  });

  it("describes the date source and past-date rule in the waitUntil schema", () => {
    expect(sequenceWaitUntilSchema.properties.source.enum).toEqual([
      "event",
      "attribute",
    ]);
    expect(sequenceWaitUntilSchema.properties.pastAction.enum).toEqual([
      "continue",
      "skip",
      "exit",
    ]);
    expect(sequenceDelaySchema.properties.untilDateSource.enum).toEqual([
      "event",
      "attribute",
    ]);
  });

  it("rejects an invalid typed wait-for-event before hitting the API", async () => {
    const result = await handleToolCall("insert_sequence_step", {
      sequenceId: "seq_123",
      type: "logic_wait_for_event",
      eventName: "email.replied",
      timeoutDays: 0,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("timeoutDays");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("wraps a typed outbound webhook in a linear sequence insertion", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        insertedNodeIds: ["webhook_crm"],
      },
    });

    const result = await handleToolCall("insert_sequence_step", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      type: "webhook",
      afterNodeId: "email_1",
      label: "Notify CRM",
      url: "https://example.com/hooks/sequence",
      method: "POST",
      headers: { Authorization: "Bearer secret" },
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["insertedNodeIds"]).toEqual([
      "webhook_crm",
    ]);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        insertSteps: {
          afterNodeId: "email_1",
          steps: [
            {
              type: "webhook",
              nodeType: "action_webhook",
              config: {
                label: "Notify CRM",
                url: "https://example.com/hooks/sequence",
                method: "POST",
                headers: { Authorization: "Bearer secret" },
              },
            },
          ],
        },
      },
      "comp_123"
    );
  });

  it("forwards call-webhook body, resultKey, and onError in a linear sequence insertion", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        insertedNodeIds: ["webhook_booking"],
      },
    });

    const result = await handleToolCall("insert_sequence_step", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      type: "webhook",
      afterNodeId: "email_1",
      label: "Fetch booking",
      url: "https://api.example.com/bookings/{{event.booking_id}}",
      method: "PUT",
      body: '{"email":"{{email}}"}',
      resultKey: "booking",
      onError: "continue",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        insertSteps: {
          afterNodeId: "email_1",
          steps: [
            {
              type: "webhook",
              nodeType: "action_webhook",
              config: {
                label: "Fetch booking",
                url: "https://api.example.com/bookings/{{event.booking_id}}",
                method: "PUT",
                body: '{"email":"{{email}}"}',
                resultKey: "booking",
                onError: "continue",
              },
            },
          ],
        },
      },
      "comp_123"
    );
  });

  it("forwards an AI step prompt, outputFields, and context selectors in a linear sequence insertion", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        insertedNodeIds: ["ai_winback"],
      },
    });

    const result = await handleToolCall("insert_sequence_step", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      type: "ai",
      afterNodeId: "trigger_1",
      label: "Draft winback copy",
      prompt: "Write a winback subject for {{first_name}}.",
      resultKey: "winback",
      outputFields: [
        { key: "subject_line", maxLength: 60, fallback: "We miss you" },
      ],
      includeEventProperties: true,
      includeAttributes: ["plan"],
      onError: "continue",
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["insertedNodeIds"]).toEqual([
      "ai_winback",
    ]);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        insertSteps: {
          afterNodeId: "trigger_1",
          steps: [
            {
              type: "ai",
              nodeType: "action_ai",
              config: {
                label: "Draft winback copy",
                prompt: "Write a winback subject for {{first_name}}.",
                resultKey: "winback",
                outputFields: [
                  {
                    key: "subject_line",
                    maxLength: 60,
                    fallback: "We miss you",
                  },
                ],
                includeEventProperties: true,
                includeAttributes: ["plan"],
                onError: "continue",
              },
            },
          ],
        },
      },
      "comp_123"
    );
  });

  it("rejects an AI step without outputFields before hitting the API", async () => {
    const result = await handleToolCall("insert_sequence_step", {
      sequenceId: "seq_123",
      type: "ai",
      prompt: "Write something nice.",
      resultKey: "copy",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("outputFields");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects an invalid webhook onError before hitting the API", async () => {
    const result = await handleToolCall("insert_sequence_step", {
      sequenceId: "seq_123",
      type: "webhook",
      url: "https://example.com/hooks/sequence",
      onError: "retry",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("onError");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects an invalid webhook method before hitting the API", async () => {
    const result = await handleToolCall("insert_sequence_step", {
      sequenceId: "seq_123",
      type: "webhook",
      url: "https://example.com/hooks/sequence",
      method: "HEAD",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("method");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects invalid webhook headers before hitting the API", async () => {
    const result = await handleToolCall("insert_sequence_step", {
      sequenceId: "seq_123",
      type: "webhook",
      url: "https://example.com/hooks/sequence",
      headers: { Authorization: 123 },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("headers");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("creates and wires a typed reply branch in one request", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        addedBranchNodeId: "branch_reply",
        addedBranchPathNodeIds: { replied: [], else: [] },
      },
    });

    const result = await handleToolCall("insert_sequence_step", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      type: "logic_branch",
      afterNodeId: "email_1",
      label: "Did they reply?",
      branches: [
        {
          id: "replied",
          label: "Replied",
          conditionType: "event_received",
          eventName: "email.replied",
          activityScope: "this_sequence",
          targetNodeId: "sequence_complete",
        },
      ],
      elseTargetNodeId: "email_2",
      confirmStructuralChange: true,
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.["addedBranchNodeId"]).toBe(
      "branch_reply"
    );
    expect(result.structuredContent?.["addedBranchPathNodeIds"]).toEqual({
      replied: [],
      else: [],
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        confirmStructuralChange: true,
        branch: {
          afterNodeId: "email_1",
          label: "Did they reply?",
          branches: [
            {
              id: "replied",
              label: "Replied",
              conditionType: "event_received",
              eventName: "email.replied",
              activityScope: "this_sequence",
              targetNodeId: "sequence_complete",
            },
          ],
          elseTargetNodeId: "email_2",
        },
      },
      "comp_123"
    );
  });

  it("requires every typed branch lane to have steps or an existing target", async () => {
    const result = await handleToolCall("insert_sequence_step", {
      sequenceId: "seq_123",
      type: "logic_branch",
      afterNodeId: "email_1",
      branches: [
        {
          conditionType: "event_received",
          eventName: "email.replied",
        },
      ],
      elseTargetNodeId: "email_2",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("targetNodeId");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects conflicting sender fields before hitting the API", async () => {
    const result = await handleToolCall("insert_sequence_step", {
      sequenceId: "seq_123",
      subject: "Need help migrating?",
      html: "<p>Hello</p>",
      senderProfileId: "sender_123",
      fromEmail: "sender@example.com",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "either `senderProfileId` or `fromEmail`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects email steps without a subject", async () => {
    const result = await handleToolCall("insert_sequence_step", {
      sequenceId: "seq_123",
      html: "<p>Missing subject</p>",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("subject");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("wraps an SMS step in update_sequence insertSteps", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        name: "Activation Sequence",
        status: "draft",
        updatedEmailCount: 0,
        insertedNodeIds: ["delay_inserted", "node_sms"],
      },
    });

    const result = await handleToolCall("insert_sequence_step", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      type: "sms",
      afterNodeId: "node_email",
      text: "Hey {{FIRST_NAME}}, your order shipped!",
      label: "Shipping text",
      ineligibleAction: "skip",
      delay: { days: 1 },
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        insertSteps: {
          afterNodeId: "node_email",
          steps: [
            {
              type: "sms",
              text: "Hey {{FIRST_NAME}}, your order shipped!",
              label: "Shipping text",
              ineligibleAction: "skip",
              delay: { days: 1 },
            },
          ],
        },
      },
      "comp_123"
    );
  });

  it("rejects SMS steps without text or blocks", async () => {
    const result = await handleToolCall("insert_sequence_step", {
      sequenceId: "seq_123",
      type: "sms",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("text");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects sender identity fields on SMS steps", async () => {
    const result = await handleToolCall("insert_sequence_step", {
      sequenceId: "seq_123",
      type: "sms",
      text: "Your order shipped!",
      fromEmail: "sender@example.com",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("only supported for email steps");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("passes smsSteps updates through update_sequence", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        name: "SMS Sequence",
        status: "draft",
        updatedEmailCount: 0,
        updatedSmsStepCount: 1,
      },
    });

    const result = await handleToolCall("update_sequence", {
      sequenceId: "seq_123",
      smsSteps: [
        {
          nodeId: "node_sms",
          text: "Updated message",
          ineligibleAction: "exit",
        },
      ],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        smsSteps: [
          {
            nodeId: "node_sms",
            text: "Updated message",
            ineligibleAction: "exit",
          },
        ],
      },
      undefined
    );
  });

  it("wraps one new delayed email step in update_sequence insertSteps", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        name: "Activation Sequence",
        status: "draft",
        updatedEmailCount: 0,
        insertedNodeIds: ["delay_inserted", "node_inserted"],
        insertedEmailIds: ["email_inserted"],
        insertedEmailCount: 1,
      },
    });

    const blocks = [
      {
        id: "inserted-body",
        type: "text",
        content: "<p>Here is one more migration resource.</p>",
      },
    ];

    const result = await handleToolCall("insert_sequence_step", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      afterNodeId: "node_migration_email",
      confirmStructuralChange: true,
      delay: { days: 2 },
      name: "Migration check-in",
      subject: "Need help migrating?",
      previewText: "A migration resource",
      blocks,
      fromEmail: "michael@example.com",
      fromName: "Michael",
      replyTo: "support@example.com",
      replyToName: "Support",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        confirmStructuralChange: true,
        insertSteps: {
          afterNodeId: "node_migration_email",
          steps: [
            {
              subject: "Need help migrating?",
              name: "Migration check-in",
              previewText: "A migration resource",
              blocks,
              delay: { days: 2 },
              fromEmail: "michael@example.com",
              fromName: "Michael",
              replyTo: "support@example.com",
              replyToName: "Support",
            },
          ],
        },
      },
      "comp_123"
    );
  });

  it("wraps one new wait-until-date email step in update_sequence insertSteps", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: {
        id: "seq_123",
        name: "Renewal Sequence",
        status: "draft",
        updatedEmailCount: 0,
        insertedNodeIds: ["delay_inserted", "node_inserted"],
        insertedEmailIds: ["email_inserted"],
        insertedEmailCount: 1,
      },
    });

    const result = await handleToolCall("insert_sequence_step", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      afterNodeId: "node_renewal_email",
      waitUntil: {
        field: "renews_at",
        direction: "before",
        offset: { days: 2 },
        missingAction: "exit",
      },
      subject: "Renewal reminder",
      html: "<p>Your renewal is coming up.</p>",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        insertSteps: {
          afterNodeId: "node_renewal_email",
          steps: [
            {
              subject: "Renewal reminder",
              html: "<p>Your renewal is coming up.</p>",
              waitUntil: {
                field: "renews_at",
                direction: "before",
                offset: { days: 2 },
                missingAction: "exit",
              },
            },
          ],
        },
      },
      "comp_123"
    );
  });

  it("rejects insert_sequence_step without email content before hitting the API", async () => {
    const result = await handleToolCall("insert_sequence_step", {
      sequenceId: "seq_123",
      subject: "Need help migrating?",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain(
      "Provide either `html` or `blocks` when calling `insert_sequence_step`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects mixed html and blocks content before hitting the API", async () => {
    const result = await handleToolCall("insert_sequence_step", {
      sequenceId: "seq_123",
      subject: "Need help migrating?",
      html: "<p>Hello</p>",
      blocks: [{ id: "body", type: "text", content: "<p>Hello</p>" }],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain(
      "Provide either `html` or `blocks` when calling `insert_sequence_step`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("sequence list lifecycle tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes duplicate and archive tools", () => {
    for (const toolName of [
      "duplicate_sequence",
      "archive_sequence",
      "unarchive_sequence",
    ]) {
      const tool = tools.find((candidate) => candidate.name === toolName);
      expect(tool?.inputSchema.type).toBe("object");
      expect(tool?.inputSchema.required).toEqual(["sequenceId"]);
    }
  });

  it("duplicates a sequence with an optional name", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: { id: "seq_copy", status: "draft" },
    });

    await handleToolCall("duplicate_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      name: "Independent copy",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/duplicate",
      { name: "Independent copy" },
      "comp_123"
    );
  });

  it("duplicates a sequence into another workspace when targetCompanyId is provided", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: { id: "seq_copy", companyId: "comp_target", status: "draft" },
    });

    await handleToolCall("duplicate_sequence", {
      companyId: "comp_source",
      sequenceId: "seq_123",
      targetCompanyId: "comp_target",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/duplicate",
      { targetCompanyId: "comp_target" },
      "comp_source"
    );
  });

  it("archives and restores a sequence", async () => {
    mockApiRequest.mockResolvedValue({
      success: true,
      sequence: { id: "seq_123" },
    });

    await handleToolCall("archive_sequence", { sequenceId: "seq_123" });
    await handleToolCall("unarchive_sequence", { sequenceId: "seq_123" });

    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/sequences/seq_123/archive",
      undefined,
      undefined
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "POST",
      "/api/v1/sequences/seq_123/unarchive",
      undefined,
      undefined
    );
  });

  it("forwards dashboard list filters and pagination", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequences: [],
      pagination: { limit: 25, offset: 50, total: 0 },
    });

    await handleToolCall("list_sequences", {
      companyId: "comp_123",
      status: "active",
      search: "cancellation",
      labels: ["Lifecycle", "Feedback"],
      limit: 25,
      offset: 50,
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/sequences?status=active&search=cancellation&limit=25&offset=50&labels=Lifecycle%2CFeedback",
      undefined,
      "comp_123"
    );
  });
});

describe("sequence template tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("lists templates for the company category or an explicit one", async () => {
    mockApiRequest.mockResolvedValue({ success: true, templates: [] });
    await handleToolCall("list_sequence_templates", { companyId: "comp_123" });
    await handleToolCall("list_sequence_templates", {
      companyId: "comp_123",
      websiteType: "mobile_app",
    });
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "GET",
      "/api/v1/sequences/templates",
      undefined,
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "GET",
      "/api/v1/sequences/templates?websiteType=mobile_app",
      undefined,
      "comp_123"
    );
  });

  it("creates a sequence from a template id", async () => {
    mockApiRequest.mockResolvedValue({
      success: true,
      sequence: { id: "seq_tpl" },
    });
    const result = await handleToolCall("create_sequence_from_template", {
      companyId: "comp_123",
      templateId: "mobile-trial-conversion",
      name: "  Trial to paid  ",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/from-template",
      { templateId: "mobile-trial-conversion", name: "Trial to paid" },
      "comp_123"
    );
    // The new draft's dashboard link, as the CLI prints it.
    expect(JSON.stringify(result.structuredContent)).toContain(
      "/sequences/seq_tpl"
    );
  });

  it("requires a template id and keeps root schemas plain objects", async () => {
    const missing = await handleToolCall("create_sequence_from_template", {
      companyId: "comp_123",
    });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toContain("templateId");
    expect(mockApiRequest).not.toHaveBeenCalled();
    for (const toolName of [
      "list_sequence_templates",
      "create_sequence_from_template",
    ]) {
      const tool = tools.find((candidate) => candidate.name === toolName);
      expect(tool?.inputSchema.type).toBe("object");
      expect(JSON.stringify(tool?.inputSchema)).not.toContain("anyOf");
    }
  });

  it("exposes websiteType on company create and update", async () => {
    const update = tools.find(
      (candidate) => candidate.name === "update_company"
    );
    expect(update?.inputSchema.properties?.["websiteType"]).toMatchObject({
      enum: expect.arrayContaining(["mobile_app", null]),
    });
    mockApiRequest.mockResolvedValue({ success: true, company: {} });
    await handleToolCall("update_company", {
      companyId: "comp_123",
      websiteType: "mobile_app",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/companies/comp_123",
      { websiteType: "mobile_app" }
    );
  });
});

describe("sequence goal tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes typed goal CRUD tools", () => {
    for (const toolName of [
      "list_sequence_goals",
      "create_sequence_goal",
      "update_sequence_goal",
      "delete_sequence_goal",
    ]) {
      const tool = tools.find((candidate) => candidate.name === toolName);
      expect(tool?.inputSchema.type).toBe("object");
      expect(tool?.inputSchema.required).toContain("sequenceId");
    }
    const createTool = tools.find(
      (candidate) => candidate.name === "create_sequence_goal"
    );
    expect(createTool?.inputSchema.properties).toHaveProperty("triggerType");
    expect(createTool?.inputSchema.properties).toHaveProperty("attributePath");
    expect(createTool?.inputSchema.properties).toHaveProperty("isActive");
    expect(
      createTool?.inputSchema.properties?.["attributionWindowHours"]
    ).toMatchObject({ type: "integer", minimum: 1, maximum: 720 });
  });

  it("forwards goal creation and deletion", async () => {
    mockApiRequest.mockResolvedValue({ success: true, goal: {} });
    await handleToolCall("create_sequence_goal", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      name: "Reactivated",
      triggerType: "event",
      triggerEventName: "account.reactivated",
      attributionWindowHours: 168,
      isActive: false,
    });
    await handleToolCall("delete_sequence_goal", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      goalId: "goal_123",
    });

    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/sequences/seq_123/goals",
      {
        name: "Reactivated",
        triggerType: "event",
        triggerEventName: "account.reactivated",
        attributionWindowHours: 168,
        isActive: false,
      },
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "DELETE",
      "/api/v1/sequences/seq_123/goals/goal_123",
      undefined,
      "comp_123"
    );
  });

  it("rejects schema-valid goal creations the API would refuse", async () => {
    const eventResult = await handleToolCall("create_sequence_goal", {
      sequenceId: "seq_123",
      name: "Reactivated",
    });
    expect(eventResult.isError).toBe(true);
    expect(eventResult.content[0]?.text).toContain("triggerEventName");

    const attributeResult = await handleToolCall("create_sequence_goal", {
      sequenceId: "seq_123",
      name: "Plan upgraded",
      triggerType: "attribute_change",
    });
    expect(attributeResult.isError).toBe(true);
    expect(attributeResult.content[0]?.text).toContain("attributePath");

    const changedToResult = await handleToolCall("create_sequence_goal", {
      sequenceId: "seq_123",
      name: "Plan upgraded",
      triggerType: "attribute_change",
      attributePath: "plan",
      attributeCondition: "changed_to",
    });
    expect(changedToResult.isError).toBe(true);
    expect(changedToResult.content[0]?.text).toContain("attributeValue");

    const updateResult = await handleToolCall("update_sequence_goal", {
      sequenceId: "seq_123",
      goalId: "goal_123",
      triggerEventName: "   ",
    });
    expect(updateResult.isError).toBe(true);
    expect(updateResult.content[0]?.text).toContain("triggerEventName");

    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("allows partial goal updates that keep the stored trigger fields", async () => {
    mockApiRequest.mockResolvedValue({ success: true, goal: {} });

    // The PATCH API preserves existing trigger fields when the type is
    // unchanged, so triggerType alone must be forwarded, not rejected.
    await handleToolCall("update_sequence_goal", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      goalId: "goal_123",
      triggerType: "event",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/sequences/seq_123/goals/goal_123",
      { triggerType: "event" },
      "comp_123"
    );
  });
});

describe("campaign goal tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes typed goal CRUD tools", () => {
    for (const toolName of [
      "list_campaign_goals",
      "create_campaign_goal",
      "update_campaign_goal",
      "delete_campaign_goal",
    ]) {
      const tool = tools.find((candidate) => candidate.name === toolName);
      expect(tool?.inputSchema.type).toBe("object");
      expect(tool?.inputSchema.required).toContain("campaignId");
    }
    const createTool = tools.find(
      (candidate) => candidate.name === "create_campaign_goal"
    );
    expect(createTool?.inputSchema.properties).toHaveProperty("triggerType");
    expect(createTool?.inputSchema.properties).toHaveProperty("attributePath");
    expect(createTool?.inputSchema.properties).toHaveProperty("isActive");
    expect(
      createTool?.inputSchema.properties?.["attributionWindowHours"]
    ).toMatchObject({ type: "integer", minimum: 1, maximum: 720 });
  });

  it("preserves automatically applied Settings goals in list output", async () => {
    const response = {
      success: true,
      goals: [],
      companyGoals: [
        {
          id: "settings",
          name: "iTICKET Order Placed",
          scope: "company",
          attributionWindowHours: 168,
          isActive: false,
        },
      ],
    };
    mockApiRequest.mockResolvedValue(response);
    const result = await handleToolCall("list_campaign_goals", {
      companyId: "comp_123",
      campaignId: "camp_123",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/campaigns/camp_123/goals",
      undefined,
      "comp_123"
    );
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining('"companyGoals"'),
    });
    expect(result.structuredContent).toMatchObject(response);
  });

  it("forwards goal creation and deletion", async () => {
    mockApiRequest.mockResolvedValue({ success: true, goal: {} });
    await handleToolCall("create_campaign_goal", {
      companyId: "comp_123",
      campaignId: "camp_123",
      name: "Recipient signed up",
      triggerType: "event",
      triggerEventName: "custom.signup",
      attributionWindowHours: 168,
      isActive: false,
    });
    await handleToolCall("delete_campaign_goal", {
      companyId: "comp_123",
      campaignId: "camp_123",
      goalId: "goal_123",
    });

    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/campaigns/camp_123/goals",
      {
        name: "Recipient signed up",
        triggerType: "event",
        triggerEventName: "custom.signup",
        attributionWindowHours: 168,
        isActive: false,
      },
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "DELETE",
      "/api/v1/campaigns/camp_123/goals/goal_123",
      undefined,
      "comp_123"
    );
  });

  it("rejects schema-valid goal creations the API would refuse", async () => {
    const eventResult = await handleToolCall("create_campaign_goal", {
      campaignId: "camp_123",
      name: "Recipient signed up",
    });
    expect(eventResult.isError).toBe(true);
    expect(eventResult.content[0]?.text).toContain("triggerEventName");
  });
});

describe("sequence inbound webhook tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes setup, readback, and secret rotation tools", () => {
    for (const toolName of [
      "get_sequence_inbound_webhook",
      "configure_sequence_inbound_webhook",
      "rotate_sequence_inbound_webhook_secret",
    ]) {
      const tool = tools.find((candidate) => candidate.name === toolName);
      expect(tool?.inputSchema.type).toBe("object");
      expect(tool?.inputSchema.required).toEqual(["sequenceId"]);
    }
    const configureTool = tools.find(
      (candidate) => candidate.name === "configure_sequence_inbound_webhook"
    );
    expect(configureTool?.inputSchema.properties).toHaveProperty(
      "fieldMapping"
    );
    expect(configureTool?.inputSchema.properties).toHaveProperty(
      "samplePayload"
    );
  });

  it("reads saved webhook condition previews with the endpoint", async () => {
    const tool = tools.find(
      (candidate) => candidate.name === "get_sequence_inbound_webhook"
    );
    expect(tool?.description).toContain("conditionPreviews");
    const conditionPreviews = [
      {
        nodeId: "branch",
        outcome: "path_2",
        results: [{ path: "items[].id", value: "1, 2", passed: true }],
      },
    ];
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      webhook: {},
      conditionPreviews,
    });
    const result = await handleToolCall("get_sequence_inbound_webhook", {
      companyId: "comp_123",
      sequenceId: "seq_123",
    });
    expect(result.isError).not.toBe(true);
    expect(result.content[0]?.text).toContain("path_2");
  });

  it("configures and rotates the sequence endpoint", async () => {
    mockApiRequest.mockResolvedValue({ success: true, webhook: {} });
    await handleToolCall("configure_sequence_inbound_webhook", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      fieldMapping: {
        email: "payload.email",
        properties: { reply: "payload.reply" },
      },
      clearSamplePayload: true,
    });
    await handleToolCall("rotate_sequence_inbound_webhook_secret", {
      companyId: "comp_123",
      sequenceId: "seq_123",
    });

    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "PUT",
      "/api/v1/sequences/seq_123/inbound-webhook",
      {
        fieldMapping: {
          email: "payload.email",
          properties: { reply: "payload.reply" },
        },
        samplePayload: null,
      },
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "POST",
      "/api/v1/sequences/seq_123/inbound-webhook/rotate-secret",
      undefined,
      "comp_123"
    );
  });

  it("rejects clear flags beside replacement values", async () => {
    const result = await handleToolCall("configure_sequence_inbound_webhook", {
      sequenceId: "seq_123",
      fieldMapping: { email: "payload.email" },
      clearFieldMapping: true,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "either `fieldMapping` or `clearFieldMapping`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it.each(["[0]", "[]"])(
    "documents and forwards subscription%s alongside branch actions",
    async (index) => {
      const tool = tools.find((entry) => entry.name === "insert_sequence_step");
      expect(
        JSON.stringify(tool?.inputSchema.properties?.["branches"])
      ).toContain(`event.subscription${index}.event`);
      const branches = [
        {
          conditionType: "field_equals",
          fieldName: `event.subscription${index}.event`,
          fieldValue: "subscribed",
          steps: [
            {
              nodeType: "action_add_tag",
              config: { tagName: "active-member" },
            },
          ],
        },
      ];
      mockApiRequest.mockResolvedValue({ success: true });
      const result = await handleToolCall("insert_sequence_step", {
        companyId: "comp_123",
        sequenceId: "seq_123",
        type: "logic_branch",
        afterNodeId: "node_trigger",
        branches,
        elseTargetNodeId: "node_complete",
      });
      expect(result.isError).not.toBe(true);
      expect(mockApiRequest.mock.calls[0]?.[2]).toMatchObject({
        branch: { branches },
      });
    }
  );

  it("forwards emailFallbacks, eventNamePath, and eventNamePrefix and accepts richer branch field operators", async () => {
    mockApiRequest.mockResolvedValue({ success: true, webhook: {} });
    const whRes = await handleToolCall("configure_sequence_inbound_webhook", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      fieldMapping: {
        email: "data.member.email",
        emailFallbacks: ["data.email"],
        eventNamePath: "event",
        eventNamePrefix: "memberpress",
        passthroughPayload: false,
        properties: { action: "event" },
      },
    });
    expect(whRes.isError).not.toBe(true);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123/inbound-webhook",
      {
        fieldMapping: {
          email: "data.member.email",
          emailFallbacks: ["data.email"],
          eventNamePath: "event",
          eventNamePrefix: "memberpress",
          passthroughPayload: false,
          properties: { action: "event" },
        },
      },
      "comp_123"
    );

    mockApiRequest.mockClear();
    mockApiRequest.mockResolvedValue({ success: true });
    const branchRes = await handleToolCall("insert_sequence_step", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      type: "logic_branch",
      afterNodeId: "node_trigger",
      allowEmptyPaths: true,
      branches: [
        {
          id: "b1",
          conditionType: "field_exists",
          fieldName: "event.coupon",
        },
        {
          id: "b2",
          conditionType: "field_not_exists",
          fieldName: "event.cancel_reason",
        },
        {
          id: "b3",
          conditionType: "field_one_of",
          fieldName: "event.action",
          fieldValue: "subscription-stopped, subscription-expired",
        },
        {
          id: "b4",
          conditionType: "field_not_equals",
          fieldName: "event.status",
          fieldValue: "active",
        },
      ],
    });
    expect(branchRes.isError).not.toBe(true);
    expect(mockApiRequest).toHaveBeenCalledTimes(1);
  });
});

describe("sequence enrollment pause tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes plain object schemas with sequenceId required", () => {
    for (const toolName of [
      "pause_sequence_enrollments",
      "resume_sequence_enrollments",
    ]) {
      const tool = tools.find((candidate) => candidate.name === toolName);
      const inputSchema = tool?.inputSchema as
        | {
            type?: string;
            required?: string[];
            properties?: Record<string, unknown>;
          }
        | undefined;

      expect(inputSchema?.type).toBe("object");
      expect(inputSchema?.required).toEqual(["sequenceId"]);
      expect(inputSchema?.properties).toHaveProperty("companyId");
      expect(inputSchema?.properties).toHaveProperty("sequenceId");
    }
  });

  it("pauses and resumes sequence enrollments through dedicated API routes", async () => {
    mockApiRequest
      .mockResolvedValueOnce({
        success: true,
        message: "Sequence enrollment paused",
        sequenceId: "seq_123",
        enrollmentPaused: true,
      })
      .mockResolvedValueOnce({
        success: true,
        message: "Sequence enrollment resumed",
        sequenceId: "seq_123",
        enrollmentPaused: false,
      });

    const pauseResult = await handleToolCall("pause_sequence_enrollments", {
      companyId: "comp_123",
      sequenceId: "seq_123",
    });
    const resumeResult = await handleToolCall("resume_sequence_enrollments", {
      companyId: "comp_123",
      sequenceId: "seq_123",
    });

    expect(pauseResult.isError).toBeUndefined();
    expect(resumeResult.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/sequences/seq_123/pause-enrollments",
      undefined,
      "comp_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "POST",
      "/api/v1/sequences/seq_123/resume-enrollments",
      undefined,
      "comp_123"
    );
  });
});

describe("list_sequence_enrollments tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("is published as a read-only tool requiring sequenceId", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "list_sequence_enrollments"
    );
    const inputSchema = tool?.inputSchema as
      | {
          type?: string;
          required?: string[];
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(inputSchema?.type).toBe("object");
    expect(inputSchema?.required).toEqual(["sequenceId"]);
    expect(inputSchema?.properties).toHaveProperty("currentNodeId");
    expect(inputSchema?.properties).toHaveProperty("status");
    expect(inputSchema?.properties).toHaveProperty("limit");
    expect(inputSchema?.properties).toHaveProperty("offset");
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.description).toContain(
      "Live sequence tests do not create enrollments"
    );

    const enrollmentsSchema = tool?.outputSchema?.properties?.[
      "enrollments"
    ] as
      | {
          items?: { properties?: Record<string, unknown> };
        }
      | undefined;
    expect(enrollmentsSchema?.items?.properties).toHaveProperty("enteredVia");
    expect(enrollmentsSchema?.items?.properties).toHaveProperty("entryContext");
    expect(enrollmentsSchema?.items?.properties).toHaveProperty(
      "branchDecisions"
    );
  });

  it("lists enrollments without filters", async () => {
    mockApiRequest.mockResolvedValue({
      success: true,
      sequenceId: "seq_123",
      enrollments: [],
      pagination: { limit: 50, offset: 0, count: 0, total: 0, hasMore: false },
    });

    const result = await handleToolCall("list_sequence_enrollments", {
      companyId: "comp_123",
      sequenceId: "seq_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/sequences/seq_123/enrollments",
      undefined,
      "comp_123"
    );
  });

  it("collapses array filters into comma-separated query values", async () => {
    mockApiRequest.mockResolvedValue({
      success: true,
      sequenceId: "seq_123",
      enrollments: [],
      pagination: { limit: 500, offset: 0, count: 0, total: 0, hasMore: false },
    });

    await handleToolCall("list_sequence_enrollments", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      currentNodeId: ["node_wave_1", "node_wave_2"],
      status: ["waiting"],
      subscriberId: ["sub_1"],
      email: "one@example.com",
      sort: "wait_until_asc",
      limit: 500,
      offset: 100,
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/sequences/seq_123/enrollments?currentNodeId=node_wave_1%2Cnode_wave_2&status=waiting&subscriberId=sub_1&email=one%40example.com&sort=wait_until_asc&limit=500&offset=100",
      undefined,
      "comp_123"
    );
  });

  it("requires sequenceId before calling the API", async () => {
    const result = await handleToolCall("list_sequence_enrollments", {});

    expect(result.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("get_sequence_enrollment tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("is published as a read-only tool requiring sequenceId and enrollmentId", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "get_sequence_enrollment"
    );
    const inputSchema = tool?.inputSchema as
      | {
          required?: string[];
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["sequenceId", "enrollmentId"]);
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.description).toContain("nodeHistory");
    expect(tool?.outputSchema?.properties).toHaveProperty("nodeHistory");
    expect(tool?.outputSchema?.properties).toHaveProperty(
      "nodeHistoryTruncated"
    );
    expect(tool?.outputSchema?.properties).toHaveProperty("nodeHistoryLimit");
    expect(tool?.outputSchema?.properties).toHaveProperty("historySource");
  });

  it("gets one enrollment", async () => {
    mockApiRequest.mockResolvedValue({
      success: true,
      sequenceId: "seq_123",
      enrollment: { enrollmentId: "tok_123" },
      nodeHistory: [],
      historySource: "none",
    });

    const result = await handleToolCall("get_sequence_enrollment", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      enrollmentId: "tok_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/sequences/seq_123/enrollments/tok_123",
      undefined,
      "comp_123"
    );
  });
});

describe("cancel_sequence_enrollments tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes a plain object schema with sequenceId required", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "cancel_sequence_enrollments"
    );
    const inputSchema = tool?.inputSchema as
      | {
          required?: string[];
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
          anyOf?: unknown;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["sequenceId"]);
    expect(inputSchema?.anyOf).toBeUndefined();
    expect(inputSchema?.additionalProperties).toBe(false);
    expect(inputSchema?.properties).toHaveProperty("cancelAll");
    expect(inputSchema?.properties).toHaveProperty("subscriberId");
    expect(inputSchema?.properties).toHaveProperty("subscriberIds");
    expect(inputSchema?.properties).toHaveProperty("fieldPath");
    expect(inputSchema?.properties).toHaveProperty("fieldValues");
    expect(inputSchema?.properties).toHaveProperty("dryRun");
    expect(inputSchema?.properties).toHaveProperty("reason");
  });

  it("passes field-value cancellation through to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequenceId: "seq_123",
      dryRun: false,
      matchedCount: 2,
      cancelledCount: 2,
    });

    const result = await handleToolCall("cancel_sequence_enrollments", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      fieldPath: "order.id",
      fieldValues: ["ord_1", "ord_2"],
      dryRun: false,
      reason: "Orders cancelled",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enrollments/cancel",
      {
        fieldPath: "order.id",
        fieldValues: ["ord_1", "ord_2"],
        dryRun: false,
        reason: "Orders cancelled",
      },
      "comp_123"
    );
  });

  it("passes cancelAll through to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequenceId: "seq_123",
      dryRun: false,
      matchedCount: 3522,
      cancelledCount: 1000,
      remainingCount: 2522,
    });

    const result = await handleToolCall("cancel_sequence_enrollments", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      cancelAll: true,
      dryRun: false,
      reason: "Lifecycle cutover",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enrollments/cancel",
      { cancelAll: true, dryRun: false, reason: "Lifecycle cutover" },
      "comp_123"
    );
  });

  it("trims and forwards a subscriberIds batch to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true });

    await handleToolCall("cancel_sequence_enrollments", {
      sequenceId: "seq_123",
      subscriberIds: [" sub_1 ", "sub_2", "sub_1"],
      dryRun: false,
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enrollments/cancel",
      { subscriberIds: ["sub_1", "sub_2", "sub_1"], dryRun: false },
      undefined
    );
  });

  it("rejects mixed subscriber and field-value targets before hitting the API", async () => {
    const result = await handleToolCall("cancel_sequence_enrollments", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      subscriberId: "sub_123",
      fieldValues: ["ord_1"],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide exactly one target when calling `cancel_sequence_enrollments`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects combining cancelAll with another target", async () => {
    const result = await handleToolCall("cancel_sequence_enrollments", {
      sequenceId: "seq_123",
      cancelAll: true,
      subscriberIds: ["sub_1"],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide exactly one target when calling `cancel_sequence_enrollments`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("move_sequence_enrollments tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("requires sequenceId and fromNodeId and exposes the guardrail arguments", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "move_sequence_enrollments"
    );
    const inputSchema = tool?.inputSchema as
      | {
          required?: string[];
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["sequenceId", "fromNodeId"]);
    expect(inputSchema?.additionalProperties).toBe(false);
    for (const key of [
      "targetNodeId",
      "limit",
      "sort",
      "subscriberIds",
      "dailyLimit",
      "tags",
      "reason",
      "dryRun",
    ]) {
      expect(inputSchema?.properties).toHaveProperty(key);
    }
  });

  it("forwards the bounded release to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequenceId: "seq_123",
      dryRun: false,
      movedCount: 180,
      remainingCount: 4140,
    });

    const result = await handleToolCall("move_sequence_enrollments", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      fromNodeId: "node_delay",
      targetNodeId: "node_email_2",
      limit: 180,
      sort: "wait_until_asc",
      dailyLimit: 500,
      tags: [" wave-3 "],
      reason: "Wave 3 release",
      dryRun: false,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enrollments/move",
      {
        fromNodeId: "node_delay",
        targetNodeId: "node_email_2",
        limit: 180,
        dailyLimit: 500,
        sort: "wait_until_asc",
        tags: ["wave-3"],
        reason: "Wave 3 release",
        dryRun: false,
      },
      "comp_123"
    );
  });

  it("omits the target so the API resolves the source step's next step", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true });

    await handleToolCall("move_sequence_enrollments", {
      sequenceId: "seq_123",
      fromNodeId: "node_delay",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enrollments/move",
      { fromNodeId: "node_delay" },
      undefined
    );
  });

  it("rejects a non-integer limit before hitting the API", async () => {
    const result = await handleToolCall("move_sequence_enrollments", {
      sequenceId: "seq_123",
      fromNodeId: "node_delay",
      limit: 12.5,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("`limit` must be an integer");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects an unknown sort before hitting the API", async () => {
    const result = await handleToolCall("move_sequence_enrollments", {
      sequenceId: "seq_123",
      fromNodeId: "node_delay",
      sort: "random",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("`sort` must be one of");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("is classified as a mutating, destructive, open-world tool", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "move_sequence_enrollments"
    );

    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
  });

  it("accepts the nullable fields returned by the default dry run", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "move_sequence_enrollments"
    );
    if (!tool?.outputSchema) {
      throw new Error("move_sequence_enrollments has no output schema");
    }

    const validation = new AjvJsonSchemaValidator().getValidator(
      tool.outputSchema as never
    )({
      success: true,
      sequenceId: "seq_123",
      dryRun: true,
      fromNodeId: "node_delay",
      targetNodeId: "node_email",
      sort: "wait_until_asc",
      requestedLimit: 100,
      effectiveLimit: 100,
      matchedCount: 0,
      movedCount: 0,
      remainingCount: 0,
      skippedCount: 0,
      dailyLimit: null,
      movedInWindow: 0,
      dailyRemaining: null,
      enqueuedCount: 0,
      enqueueErrors: [],
      tagResult: null,
      enrollments: [],
      hasMore: false,
      message: "No enrollments would move.",
    });

    expect(validation.errorMessage).toBeUndefined();
    expect(validation.valid).toBe(true);
  });
});

describe("realign_sequence_enrollments tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes a plain object schema with sequenceId required", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "realign_sequence_enrollments"
    );
    const inputSchema = tool?.inputSchema as
      | {
          required?: string[];
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
          anyOf?: unknown;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["sequenceId"]);
    expect(inputSchema?.anyOf).toBeUndefined();
    expect(inputSchema?.additionalProperties).toBe(false);
    expect(inputSchema?.properties).toHaveProperty("nodeIds");
    expect(inputSchema?.properties).toHaveProperty("subscriberIds");
    expect(inputSchema?.properties).toHaveProperty("cursor");
    expect(inputSchema?.properties).toHaveProperty("dryRun");
  });

  it("defaults to the whole sequence with no dryRun override", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequenceId: "seq_123",
      dryRun: true,
      realignedCount: 330,
    });

    const result = await handleToolCall("realign_sequence_enrollments", {
      companyId: "comp_123",
      sequenceId: "seq_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enrollments/realign-sending-window",
      {},
      "comp_123"
    );
  });

  it("forwards trimmed step and subscriber filters with dryRun false", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true });

    await handleToolCall("realign_sequence_enrollments", {
      sequenceId: "seq_123",
      nodeIds: [" node_1 ", "node_2"],
      subscriberIds: ["sub_1"],
      cursor: " next-page ",
      dryRun: false,
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enrollments/realign-sending-window",
      {
        nodeIds: ["node_1", "node_2"],
        subscriberIds: ["sub_1"],
        cursor: "next-page",
        dryRun: false,
      },
      undefined
    );
  });

  it("rejects a non-array nodeIds before hitting the API", async () => {
    const result = await handleToolCall("realign_sequence_enrollments", {
      sequenceId: "seq_123",
      nodeIds: "node_1",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`nodeIds` must be an array when calling `realign_sequence_enrollments`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("is annotated as mutating and destructive", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "realign_sequence_enrollments"
    );

    expect(tool?.annotations?.readOnlyHint).toBe(false);
    expect(tool?.annotations?.destructiveHint).toBe(true);
  });

  it("publishes and calls the read-only job status tool", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequenceId: "seq_123",
      dryRun: false,
      status: "running",
      jobId: "job_123",
      result: null,
      error: null,
    });

    const tool = tools.find(
      (candidate) => candidate.name === "get_sequence_enrollment_realignment"
    );
    expect(tool?.inputSchema.required).toEqual(["sequenceId", "jobId"]);
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });

    const result = await handleToolCall("get_sequence_enrollment_realignment", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      jobId: "job_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/sequences/seq_123/enrollments/realign-sending-window/jobs/job_123",
      undefined,
      "comp_123"
    );
  });
});

describe("dashboard URL helpers", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("generates dashboard URLs from explicit IDs", async () => {
    const urlTool = tools.find((tool) => tool.name === "get_app_urls");
    const urlSchema = urlTool?.inputSchema as
      { properties?: Record<string, unknown> } | undefined;
    const result = await handleToolCall("get_app_urls", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      campaignId: "camp_123",
      landingPageId: "lp_123",
      emailSendId: "send_123",
      settingsTab: "integrations",
    });

    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content[0]?.text ?? "{}") as {
      urls: {
        sequence: string;
        campaign: string;
        landingPage: string;
        emailSend: string;
        settingsTab: string;
      };
    };

    expect(urlSchema?.properties).toHaveProperty("landingPageId");
    expect(payload.urls.sequence).toBe(
      "https://sequenzy.com/dashboard/company/comp_123/sequences/seq_123"
    );
    expect(payload.urls.campaign).toBe(
      "https://sequenzy.com/dashboard/company/comp_123/campaign/camp_123"
    );
    expect(payload.urls.landingPage).toBe(
      "https://sequenzy.com/dashboard/company/comp_123/landing-pages/lp_123"
    );
    expect(payload.urls.emailSend).toBe(
      "https://sequenzy.com/dashboard/company/comp_123/sent-emails/send_123"
    );
    expect(payload.urls.settingsTab).toBe(
      "https://sequenzy.com/dashboard/company/comp_123/settings?tab=integrations"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("adds campaign edit and preview URLs to successful campaign tool responses", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_123",
        name: "Launch",
        subject: "Hello",
        status: "draft",
      },
    });

    const result = await handleToolCall("create_campaign", {
      companyId: "comp_123",
      name: "Launch",
      subject: "Hello",
    });

    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content[0]?.text ?? "{}") as {
      campaign: { url: string; previewUrl: string };
      appUrls: { campaign: string; campaignPreview: string };
    };

    expect(payload.campaign.url).toBe(
      "https://sequenzy.com/dashboard/company/comp_123/campaign/camp_123"
    );
    expect(payload.campaign.previewUrl).toBe(
      "https://sequenzy.com/dashboard/company/comp_123/campaign/camp_123?step=review"
    );
    expect(payload.appUrls.campaign).toBe(payload.campaign.url);
    expect(payload.appUrls.campaignPreview).toBe(payload.campaign.previewUrl);
    expect(result.content[1]?.text).toContain("send_test_email");
    expect(result.content[1]?.text).toContain("render_email");
    expect(result.structuredContent).not.toHaveProperty("nextStep");
  });

  it("does not append a test-send next-step note when importing an already-sent campaign", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: {
        id: "camp_sent",
        name: "Past launch",
        subject: "Already sent",
        status: "sent",
      },
    });

    const result = await handleToolCall("create_campaign", {
      companyId: "comp_123",
      name: "Past launch",
      subject: "Already sent",
      status: "sent",
      sentAt: "2026-01-01T00:00:00.000Z",
    });

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
  });
});

describe("create_list tool", () => {
  it("does not require segment filter fields in the published schema", () => {
    const createListTool = tools.find((tool) => tool.name === "create_list");
    const inputSchema = createListTool?.inputSchema as
      | {
          required?: string[];
          anyOf?: unknown;
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["name"]);
    expect(inputSchema?.anyOf).toBeUndefined();
    expect(inputSchema?.properties).not.toHaveProperty("filters");
    expect(inputSchema?.properties).not.toHaveProperty("root");
  });
});

describe("create_segment tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes segment filter fields and root shape in the schema", () => {
    const createSegmentTool = tools.find(
      (tool) => tool.name === "create_segment"
    );
    const inputSchema = createSegmentTool?.inputSchema as
      | {
          required?: string[];
          properties?: {
            filterJoinOperator?: unknown;
            root?: unknown;
            filters?: {
              items?: {
                properties?: {
                  field?: {
                    enum?: string[];
                    description?: string;
                  };
                  operator?: {
                    description?: string;
                  };
                  value?: {
                    description?: string;
                  };
                };
              };
            };
          };
          anyOf?: Array<{ required: string[] }>;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["name"]);
    expect(inputSchema?.anyOf).toBeUndefined();
    expect(inputSchema?.properties).toHaveProperty("filterJoinOperator");
    expect(inputSchema?.properties).toHaveProperty("root");
    expect(
      inputSchema?.properties?.filters?.items?.properties?.field?.enum
    ).toEqual(
      expect.arrayContaining([
        "emailProvider",
        "emailDelivered",
        "pollResponse",
        "stripeCurrentProduct",
        "stripeTrialProduct",
      ])
    );
    const fieldEnum =
      inputSchema?.properties?.filters?.items?.properties?.field?.enum;
    expect(fieldEnum).not.toContain("stripeTrialStarted");
    expect(fieldEnum).not.toContain("stripeTrialEnds");
    expect(
      inputSchema?.properties?.filters?.items?.properties?.operator?.description
    ).toContain("emailDelivered: is, is_not, at_least, less_than_count");
    expect(
      inputSchema?.properties?.filters?.items?.properties?.operator?.description
    ).toContain(
      "emailBounced: is, is_temporary_bounce, is_permanent_bounce, is_not, at_least, less_than_count"
    );
    expect(
      inputSchema?.properties?.filters?.items?.properties?.operator?.description
    ).toContain("tag: contains, not_contains, is_empty, is_not_empty");
    expect(
      inputSchema?.properties?.filters?.items?.properties?.operator?.description
    ).toContain("pollResponse: is");
    expect(
      inputSchema?.properties?.filters?.items?.properties?.field?.description
    ).toContain("field `pollResponse`, operator `is`");
    expect(
      inputSchema?.properties?.filters?.items?.properties?.value?.description
    ).toContain('{"v":1,"campaignId":"camp_123","blockId":"poll_1"');
    expect(
      inputSchema?.properties?.filters?.items?.properties?.value?.description
    ).toContain("one shared element");
    expect(
      inputSchema?.properties?.filters?.items?.properties?.value?.description
    ).toContain("negative filters like is_not/not_contains/is_empty");
    expect(createSegmentTool?.description).toContain(
      "positive attribute filters on the same array path"
    );
    expect(createSegmentTool?.description).toContain(
      "requires one array element to satisfy every condition"
    );
    expect(createSegmentTool?.description).toContain("combine independently");
  });

  it("rejects create_segment calls without filters or root before hitting the API", async () => {
    const result = await handleToolCall("create_segment", {
      companyId: "comp_123",
      name: "Missing filters",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain(
      "Provide either `filters` or `root` when calling `create_segment`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects create_segment calls with both filters and root before hitting the API", async () => {
    const result = await handleToolCall("create_segment", {
      companyId: "comp_123",
      name: "Ambiguous filters",
      filters: [
        {
          field: "tag",
          operator: "contains",
          value: "vip",
        },
      ],
      root: {
        kind: "group",
        joinOperator: "and",
        children: [],
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain(
      "Provide either `filters` or `root` when calling `create_segment`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects unsupported tag operators before hitting the API", async () => {
    const result = await handleToolCall("create_segment", {
      companyId: "comp_123",
      name: "Non-customers",
      filters: [
        {
          field: "tag",
          operator: "is_not",
          value: "customers",
        },
      ],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain(
      'Operator "is_not" is not supported for tag filters'
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects unsupported non-tag operators before hitting the API", async () => {
    const result = await handleToolCall("create_segment", {
      companyId: "comp_123",
      name: "Missing emails",
      filters: [
        {
          field: "email",
          operator: "is_empty",
          value: "",
        },
      ],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain(
      'Operator "is_empty" is not supported for email filters'
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("passes exact email operators through to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      segment: {
        id: "seg_exact_emails",
        name: "Exact emails",
        filters: [],
        filterJoinOperator: "and",
      },
    });

    const result = await handleToolCall("create_segment", {
      companyId: "comp_123",
      name: "Exact emails",
      filters: [
        {
          field: "email",
          operator: "is",
          value: "alice@example.com",
        },
      ],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/segments",
      expect.objectContaining({
        filters: [
          expect.objectContaining({
            field: "email",
            operator: "is",
            value: "alice@example.com",
          }),
        ],
      }),
      "comp_123"
    );
  });

  it("rejects attribute empty checks without a value before hitting the API", async () => {
    // The attribute name lives inside `value`, so unlike other empty checks
    // an attribute is_not_empty filter cannot omit it. This used to pass MCP
    // validation and 500 server-side with a raw TypeError.
    const result = await handleToolCall("create_segment", {
      companyId: "comp_123",
      name: "Stripe-linked",
      filters: [
        {
          field: "attribute",
          operator: "is_not_empty",
        },
      ],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.type).toBe("text");
    expect(result.content[0]?.text).toContain(
      'Attribute filters must include a value: "attributeName:value", or "attributeName:" for empty checks.'
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects invalid segment value formats before hitting the API", async () => {
    const invalidFilters = [
      {
        field: "attribute",
        operator: "is_empty",
        value: "plan",
        expected: 'Attribute filters must use "attributeName:value"',
      },
      {
        field: "event",
        operator: "is",
        value: "saas.purchase",
        expected: 'Event filters must use "eventName:timeRange"',
      },
      {
        field: "pollResponse",
        operator: "is",
        value: '{"v":1}',
        expected: "Poll response filter context is invalid",
      },
      {
        field: "stripeCurrentProduct",
        operator: "gt",
        value: "prod_123",
        expected: "Stripe current/trial date filters",
      },
    ];

    for (const invalidFilter of invalidFilters) {
      mockApiRequest.mockClear();
      const result = await handleToolCall("create_segment", {
        companyId: "comp_123",
        name: "Invalid value format",
        filters: [invalidFilter],
      });

      expect(result.isError).toBe(true);
      expect(result.content[0]?.type).toBe("text");
      expect(result.content[0]?.text).toContain(invalidFilter.expected);
      expect(mockApiRequest).not.toHaveBeenCalled();
    }
  });

  it("passes includeCounts through on list_segments only when explicitly enabled", async () => {
    mockApiRequest.mockResolvedValue({ success: true, segments: [] });

    await handleToolCall("list_segments", { companyId: "comp_123" });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/segments",
      undefined,
      "comp_123"
    );

    mockApiRequest.mockClear();
    await handleToolCall("list_segments", {
      companyId: "comp_123",
      includeCounts: true,
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/segments?includeCounts=true",
      undefined,
      "comp_123"
    );
  });

  it("passes filterJoinOperator through to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      segment: {
        id: "seg_123",
        name: "VIP or Churn Risk",
        filters: [],
        filterJoinOperator: "or",
      },
    });

    const result = await handleToolCall("create_segment", {
      companyId: "comp_123",
      name: "VIP or Churn Risk",
      filterJoinOperator: "or",
      filters: [
        {
          field: "tag",
          operator: "contains",
          value: "vip",
        },
      ],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/segments",
      expect.objectContaining({
        name: "VIP or Churn Risk",
        filterJoinOperator: "or",
      }),
      "comp_123"
    );
  });

  it("passes exact historical poll respondent filters through to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      segment: {
        id: "seg_poll_respondents",
        name: "Campaign detractors",
        filters: [],
        filterJoinOperator: "and",
      },
    });
    const value = JSON.stringify({
      v: 1,
      campaignId: "camp_123",
      blockId: "poll_nps_1",
      match: { kind: "npsBucket", bucket: "detractors" },
    });

    const result = await handleToolCall("create_segment", {
      companyId: "comp_123",
      name: "Campaign detractors",
      filters: [
        {
          field: "pollResponse",
          operator: "is",
          value,
        },
      ],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/segments",
      expect.objectContaining({
        name: "Campaign detractors",
        filters: [
          expect.objectContaining({
            field: "pollResponse",
            operator: "is",
            value,
          }),
        ],
      }),
      "comp_123"
    );
  });

  it("passes nested root through to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      segment: {
        id: "seg_123",
        name: "Active non-buyers",
        filters: [],
        filterJoinOperator: "and",
        format: "v2",
      },
    });

    const root = {
      kind: "group",
      joinOperator: "and",
      children: [
        {
          kind: "filter",
          field: "event",
          operator: "is_not",
          value: "saas.purchase:30d",
        },
      ],
    };

    const result = await handleToolCall("create_segment", {
      companyId: "comp_123",
      name: "Active non-buyers",
      root,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/segments",
      expect.objectContaining({
        name: "Active non-buyers",
        root: expect.objectContaining({
          kind: "group",
          id: expect.any(String),
          children: [
            expect.objectContaining({
              kind: "filter",
              id: expect.any(String),
              field: "event",
            }),
          ],
        }),
      }),
      "comp_123"
    );
  });
});

describe("product tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("upserts products through the Commerce API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      upserted: 1,
      products: [],
    });

    await handleToolCall("upsert_products", {
      companyId: "company_123",
      products: [
        {
          productId: "my-ebook",
          title: "The Ebook",
          priceCents: 1900,
          providerCreatedAt: "2025-04-03T12:30:00Z",
        },
      ],
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/products",
      {
        products: [
          {
            productId: "my-ebook",
            title: "The Ebook",
            priceCents: 1900,
            providerCreatedAt: "2025-04-03T12:30:00Z",
          },
        ],
      },
      "company_123"
    );
  });

  it("publishes nullable provider creation time for product upserts", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "upsert_products"
    );
    const products = tool?.inputSchema.properties?.["products"] as
      | {
          items?: { properties?: Record<string, { type?: unknown }> };
        }
      | undefined;

    expect(products?.items?.properties?.["providerCreatedAt"]?.type).toEqual([
      "string",
      "null",
    ]);
  });

  it("rejects upsert_products without a products array", async () => {
    const result = await handleToolCall("upsert_products", {});

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`products` must be a non-empty array"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("deletes a product by productId", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, deleted: true });

    await handleToolCall("delete_product", {
      productId: "my ebook",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/products/my%20ebook",
      undefined,
      undefined
    );
  });

  it("selects a Stripe integration for product sync", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, jobId: "job_123" });

    await handleToolCall("sync_products", {
      companyId: "company_123",
      integrationId: "int/selected",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/products/sync?integrationId=int%2Fselected",
      undefined,
      "company_123"
    );
  });

  it("rejects attach_product_file with both url and filePath", async () => {
    const result = await handleToolCall("attach_product_file", {
      productId: "prod_123",
      url: "https://example.com/file.pdf",
      filePath: "./file.pdf",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `url` or `filePath`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects attach_product_file with neither url nor filePath", async () => {
    const result = await handleToolCall("attach_product_file", {
      productId: "prod_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `url` or `filePath`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects filePath uploads when local file uploads are disabled", async () => {
    const result = await handleToolCall("attach_product_file", {
      productId: "prod_123",
      filePath: "./guide.pdf",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "only supported when the MCP server runs locally"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("attaches an external delivery URL", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, product: {} });

    await handleToolCall("attach_product_file", {
      productId: "prod_123",
      url: "https://example.com/guide.pdf",
      fileName: "guide.pdf",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/products/prod_123/delivery",
      { url: "https://example.com/guide.pdf", fileName: "guide.pdf" },
      undefined
    );
  });
});

describe("image asset tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
    mockApiUploadRequest.mockClear();
  });

  it("publishes portable upload sources and block crop controls", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "upload_image_asset"
    );
    const properties = tool?.inputSchema.properties as
      Record<string, Record<string, unknown>> | undefined;

    expect(properties).toHaveProperty("filePath");
    expect(properties).toHaveProperty("imageBase64");
    expect(properties?.["cropHeight"]?.["type"]).toBe("integer");
    expect(properties?.["objectFit"]?.["enum"]).toEqual(["cover", "contain"]);
    expect(tool?.outputSchema?.properties).toHaveProperty("asset");
    expect(tool?.outputSchema?.properties).toHaveProperty("imageBlock");
  });

  it("requires exactly one image byte source", async () => {
    const neither = await handleToolCall("upload_image_asset", {});
    const both = await handleToolCall("upload_image_asset", {
      filePath: "./shot.png",
      imageBase64: "AQID",
      filename: "shot.png",
    });

    expect(neither.isError).toBe(true);
    expect(neither.content[0]?.text).toContain(
      "Provide either `filePath` or `imageBase64`"
    );
    expect(both.isError).toBe(true);
    expect(both.content[0]?.text).toContain(
      "Provide either `filePath` or `imageBase64`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it.each([5.5 * 1024 * 1024, 10 * 1024 * 1024])(
    "uploads GIFs of %i bytes",
    async (size) => {
      mockApiRequest
        .mockResolvedValueOnce({
          uploadUrl: "https://api.sequenzy.com/upload",
          key: "header.gif",
          fileName: "header.gif",
        })
        .mockResolvedValueOnce({
          asset: {
            id: "media_gif",
            url: "https://images.sequenzy.com/header.gif",
          },
        });
      const result = await handleToolCall("upload_image_asset", {
        imageBase64: Buffer.alloc(size).toString("base64"),
        filename: "header.gif",
      });
      expect(result.isError).toBeUndefined();
      expect(mockApiUploadRequest.mock.calls[0]?.[1].byteLength).toBe(size);
    }
  );

  it("rejects oversized base64 images before starting an upload", async () => {
    const oversizedImageBase64 = Buffer.alloc(10 * 1024 * 1024 + 1).toString(
      "base64"
    );

    const result = await handleToolCall("upload_image_asset", {
      imageBase64: oversizedImageBase64,
      filename: "oversized.png",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("10MB or smaller");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects local file uploads on the hosted MCP server", async () => {
    const result = await handleToolCall("upload_image_asset", {
      filePath: "./shot.png",
      altText: "Product screenshot",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "only supported when the MCP server runs locally"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("uploads base64 bytes and returns a responsive cropped image block", async () => {
    const asset = {
      id: "media_123",
      filename: "product-shot.png",
      url: "https://images.example.com/email-images/company_123/product-shot.png",
      mimeType: "image/png",
      size: "3",
      width: "1440",
      height: "900",
      altText: "HeyStream product results",
      companyId: "company_123",
      createdAt: "2026-07-14T12:00:00.000Z",
    };
    mockApiRequest
      .mockResolvedValueOnce({
        uploadUrl:
          "https://api.sequenzy.com/api/v1/media/upload-bytes?key=product-shot.png",
        publicUrl: asset.url,
        key: "email-images/company_123/upload/product-shot.png",
        fileName: "product-shot.png",
      })
      .mockResolvedValueOnce({ success: true, asset });

    const result = await handleToolCall("upload_image_asset", {
      companyId: "company_123",
      imageBase64: "AQID",
      filename: "Product Shot.PNG",
      altText: "HeyStream product results",
      sourceWidth: 1440,
      sourceHeight: 900,
      displayWidthPercent: 92,
      cropHeight: 320,
      objectFit: "cover",
      align: "center",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiUploadRequest).toHaveBeenCalledWith(
      "https://api.sequenzy.com/api/v1/media/upload-bytes?key=product-shot.png",
      Buffer.from([1, 2, 3]),
      "image/png",
      "company_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/media/upload-url",
      {
        filename: "Product Shot.PNG",
        contentType: "image/png",
        fileSizeBytes: 3,
      },
      "company_123"
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "POST",
      "/api/v1/media/complete-upload",
      {
        key: "email-images/company_123/upload/product-shot.png",
        filename: "product-shot.png",
        contentType: "image/png",
        fileSizeBytes: 3,
        width: 1440,
        height: 900,
        altText: "HeyStream product results",
      },
      "company_123"
    );
    expect(result.structuredContent?.["asset"]).toEqual(asset);
    expect(result.structuredContent?.["imageBlock"]).toEqual({
      type: "image",
      src: asset.url,
      alt: "HeyStream product results",
      width: 92,
      widthType: "percent",
      height: 320,
      objectFit: "cover",
      align: "center",
    });
  });

  it("accepts URL-safe unpadded base64 and RFC 2397 data URLs with parameters, while rejecting malformed padding", async () => {
    mockApiRequest
      .mockResolvedValueOnce({
        uploadUrl:
          "https://api.sequenzy.com/api/v1/media/upload-bytes?key=a.png",
        key: "a.png",
        fileName: "a.png",
      })
      .mockResolvedValueOnce({
        success: true,
        asset: { id: "media_1", url: "https://images.example.com/a.png" },
      });

    // Bytes [251, 255] encode as "+/8=" in standard base64, "-_8" in URL-safe unpadded base64.
    const urlSafe = await handleToolCall("upload_image_asset", {
      imageBase64: "data:image/png;charset=utf-8;base64,-_8",
      filename: "a.png",
    });
    expect(urlSafe.isError).toBeUndefined();
    expect(mockApiUploadRequest).toHaveBeenCalledWith(
      "https://api.sequenzy.com/api/v1/media/upload-bytes?key=a.png",
      Buffer.from([251, 255]),
      "image/png",
      undefined
    );

    const badPadding = await handleToolCall("upload_image_asset", {
      imageBase64: "A==",
      filename: "a.png",
    });
    expect(badPadding.isError).toBe(true);
    expect(badPadding.content[0]?.text).toContain("valid base64");
  });

  it("infers image type and filename when imageBase64 omits filename and forgives optional layout hints", async () => {
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
    ]);
    mockApiRequest
      .mockResolvedValueOnce({
        uploadUrl:
          "https://api.sequenzy.com/api/v1/media/upload-bytes?key=hero-banner.png",
        key: "hero-banner.png",
        fileName: "hero-banner.png",
      })
      .mockResolvedValueOnce({
        success: true,
        asset: {
          id: "media_inferred",
          filename: "hero-banner.png",
          url: "https://images.example.com/hero-banner.png",
          altText: "Hero Banner!",
        },
      });

    const inferredPng = await handleToolCall("upload_image_asset", {
      imageBase64: pngBytes.toString("base64"),
      altText: "Hero Banner!",
      objectFit: "cover",
      sourceWidth: 800,
    });
    expect(inferredPng.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      1,
      "POST",
      "/api/v1/media/upload-url",
      {
        filename: "hero-banner.png",
        contentType: "image/png",
        fileSizeBytes: pngBytes.byteLength,
      },
      undefined
    );
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      2,
      "POST",
      "/api/v1/media/complete-upload",
      {
        key: "hero-banner.png",
        filename: "hero-banner.png",
        contentType: "image/png",
        fileSizeBytes: pngBytes.byteLength,
        altText: "Hero Banner!",
      },
      undefined
    );
    expect(inferredPng.structuredContent?.["imageBlock"]).toEqual({
      type: "image",
      src: "https://images.example.com/hero-banner.png",
      alt: "Hero Banner!",
      width: 100,
      widthType: "percent",
    });

    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    mockApiRequest
      .mockResolvedValueOnce({
        uploadUrl:
          "https://api.sequenzy.com/api/v1/media/upload-bytes?key=image.jpg",
        key: "image.jpg",
        fileName: "image.jpg",
      })
      .mockResolvedValueOnce({
        success: true,
        asset: {
          id: "media_jpg",
          filename: "image.jpg",
          url: "https://images.example.com/image.jpg",
          altText: "image",
        },
      });

    const inferredJpeg = await handleToolCall("upload_image_asset", {
      imageBase64: `data:image/jpeg;base64,${jpegBytes.toString("base64")}`,
    });
    expect(inferredJpeg.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenNthCalledWith(
      3,
      "POST",
      "/api/v1/media/upload-url",
      {
        filename: "image.jpg",
        contentType: "image/jpeg",
        fileSizeBytes: jpegBytes.byteLength,
      },
      undefined
    );

    mockApiRequest
      .mockResolvedValueOnce({
        uploadUrl:
          "https://api.sequenzy.com/api/v1/media/upload-bytes?key=image.png",
        key: "image.png",
        fileName: "image.png",
      })
      .mockResolvedValueOnce({
        success: true,
        asset: {
          id: "media_octet",
          filename: "image.png",
          url: "https://images.example.com/image.png",
          altText: "image",
        },
      })
      .mockResolvedValueOnce({
        uploadUrl:
          "https://api.sequenzy.com/api/v1/media/upload-bytes?key=image.png",
        key: "image.png",
        fileName: "image.png",
      })
      .mockResolvedValueOnce({
        success: true,
        asset: {
          id: "media_empty_mime",
          filename: "image.png",
          url: "https://images.example.com/image.png",
          altText: "image",
        },
      });

    const octetStreamPng = await handleToolCall("upload_image_asset", {
      imageBase64: `data:application/octet-stream;base64,${pngBytes.toString("base64")}`,
    });
    expect(octetStreamPng.isError).toBeUndefined();

    const emptyMediaTypePng = await handleToolCall("upload_image_asset", {
      imageBase64: `data:;base64,${pngBytes.toString("base64")}`,
    });
    expect(emptyMediaTypePng.isError).toBeUndefined();

    const svgRejected = await handleToolCall("upload_image_asset", {
      imageBase64: `data:image/svg+xml;base64,${Buffer.from("<svg></svg>").toString("base64")}`,
    });
    expect(svgRejected.isError).toBe(true);
    expect(svgRejected.content[0]?.text).toContain("Unsupported image type");
  });

  describe("crop_image_asset", () => {
    const original =
      "https://images.sequenzy.com/email-images/company_123/u1/team.jpg";
    const asset = {
      id: "media_crop",
      filename: "team-cropped.jpg",
      url: "https://images.sequenzy.com/email-images/company_123/u2/team-cropped.jpg",
      mimeType: "image/jpeg",
      size: "1000",
      width: "800",
      height: "450",
      altText: "Team at the offsite",
      companyId: "company_123",
      createdAt: "2026-11-10T12:00:00.000Z",
    };
    const crop = {
      sourceSrc: original,
      croppedSrc: asset.url,
      x: 0,
      y: 0.125,
      width: 1,
      height: 0.75,
    };

    it("publishes a plain object schema with crop and aspect options", () => {
      const tool = tools.find(
        (candidate) => candidate.name === "crop_image_asset"
      );
      expect(tool?.inputSchema.type).toBe("object");
      expect(tool?.inputSchema.required).toEqual(["sourceUrl"]);
      expect(JSON.stringify(tool?.inputSchema)).not.toContain("anyOf");
      const properties = tool?.inputSchema.properties as Record<
        string,
        unknown
      >;
      expect(Object.keys(properties)).toEqual(
        expect.arrayContaining([
          "sourceUrl",
          "crop",
          "aspectRatio",
          "focusX",
          "focusY",
        ])
      );
    });

    it("crops through the public API and returns a block with its crop record", async () => {
      mockApiRequest.mockResolvedValueOnce({
        success: true,
        asset,
        crop,
        sourceWidth: 1600,
        sourceHeight: 1200,
      });

      const result = await handleToolCall("crop_image_asset", {
        companyId: "company_123",
        sourceUrl: ` ${original} `,
        aspectRatio: "16:9",
        focusY: 0.4,
        altText: " Team at the offsite ",
        displayWidthPercent: 80,
        align: "left",
      });

      expect(result.isError).toBeUndefined();
      expect(mockApiRequest).toHaveBeenCalledWith(
        "POST",
        "/api/v1/media/crop",
        {
          sourceUrl: original,
          aspectRatio: "16:9",
          focusY: 0.4,
          altText: "Team at the offsite",
        },
        "company_123"
      );
      expect(result.structuredContent?.["crop"]).toEqual(crop);
      expect(result.structuredContent?.["imageBlock"]).toEqual({
        type: "image",
        src: asset.url,
        alt: "Team at the offsite",
        width: 80,
        widthType: "percent",
        align: "left",
        crop,
      });
    });

    it("sends an explicit crop rectangle", async () => {
      mockApiRequest.mockResolvedValueOnce({
        success: true,
        asset,
        crop,
        sourceWidth: 1600,
        sourceHeight: 1200,
      });
      const result = await handleToolCall("crop_image_asset", {
        sourceUrl: original,
        crop: { x: 0, y: 0.125, width: 1, height: 0.75 },
      });
      expect(result.isError).toBeUndefined();
      expect(mockApiRequest.mock.calls[0]?.[2]).toEqual({
        sourceUrl: original,
        crop: { x: 0, y: 0.125, width: 1, height: 0.75 },
      });
    });

    it.each([
      [{}, "`sourceUrl` is required"],
      [{ sourceUrl: original }, "Provide either `crop` or `aspectRatio`"],
      [
        {
          sourceUrl: original,
          aspectRatio: "1:1",
          crop: { x: 0, y: 0, width: 1, height: 1 },
        },
        "Provide either `crop` or `aspectRatio`",
      ],
      [
        { sourceUrl: original, crop: { x: 0, y: 0, width: 2, height: 1 } },
        "`crop` must have numeric",
      ],
      [{ sourceUrl: original, crop: "0,0,1,1" }, "`crop` must have numeric"],
      [
        {
          sourceUrl: original,
          crop: { x: 0, y: 0, width: 1, height: 1 },
          focusX: 0.5,
        },
        "only apply with `aspectRatio`",
      ],
      [{ sourceUrl: original, aspectRatio: { w: 1 } }, "`aspectRatio` must be"],
      [
        { sourceUrl: original, aspectRatio: "1:1", focusX: 3 },
        "`focusX` must be",
      ],
      [
        { sourceUrl: original, aspectRatio: "1:1", align: "middle" },
        "`align` must be",
      ],
      [
        { sourceUrl: original, aspectRatio: "1:1", altText: "a".repeat(501) },
        "500 characters",
      ],
    ])("rejects invalid input %#", async (args, message) => {
      const result = await handleToolCall("crop_image_asset", args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(message);
      expect(mockApiRequest).not.toHaveBeenCalled();
    });
  });
});

describe("campaign lifecycle tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes campaign lifecycle tools", () => {
    const toolNames = tools.map((tool) => tool.name);

    expect(toolNames).toContain("cancel_campaign");
    expect(toolNames).toContain("unschedule_campaign");
    expect(toolNames).toContain("pause_campaign");
    expect(toolNames).toContain("resume_campaign");
    expect(toolNames).toContain("delete_campaign");
    expect(toolNames).toContain("duplicate_campaign");
  });

  it("calls the campaign cancel API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: { id: "camp_123", name: "Launch", status: "cancelled" },
    });

    const result = await handleToolCall("cancel_campaign", {
      companyId: "comp_123",
      campaignId: "camp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/cancel",
      undefined,
      "comp_123"
    );
  });

  it("calls the campaign unschedule API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: { id: "camp_123", name: "Launch", status: "draft" },
    });

    const result = await handleToolCall("unschedule_campaign", {
      companyId: "comp_123",
      campaignId: "camp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/unschedule",
      undefined,
      "comp_123"
    );
    expect(result.structuredContent?.["campaign"]).toMatchObject({
      id: "camp_123",
      status: "draft",
    });
  });

  it("saves a campaign audience as a segment through save_campaign_audience_as_segment", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaignId: "camp_123",
      segment: {
        id: "seg_456",
        name: "Launch cohort",
        filters: [
          { id: "f1", field: "attribute", operator: "is", value: "plan:pro" },
        ],
        filterJoinOperator: "and",
        format: "v1",
      },
      omitsManualAdjustments: false,
      includesOpenerExclusions: false,
    });

    const result = await handleToolCall("save_campaign_audience_as_segment", {
      companyId: "comp_123",
      campaignId: "camp_123",
      name: "Launch cohort",
      description: "Active pro users",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/save-segment",
      { name: "Launch cohort", description: "Active pro users" },
      "comp_123"
    );
    expect(result.structuredContent?.["campaignId"]).toBe("camp_123");
    expect(result.structuredContent?.["omitsManualAdjustments"]).toBe(false);
  });

  it("calls the campaign share-link API and returns the public URL", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      shareUrl: "https://track.example.com/view/campaign/tok_abc",
      shareToken: "tok_abc",
      created: true,
    });

    const result = await handleToolCall("share_campaign", {
      companyId: "comp_123",
      campaignId: "camp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/share-link",
      undefined,
      "comp_123"
    );
    expect(result.structuredContent?.["shareUrl"]).toBe(
      "https://track.example.com/view/campaign/tok_abc"
    );
    expect(result.structuredContent?.["created"]).toBe(true);
  });

  it("revokes the campaign share link", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, revoked: true });

    const result = await handleToolCall("unshare_campaign", {
      companyId: "comp_123",
      campaignId: "camp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/campaigns/camp_123/share-link",
      undefined,
      "comp_123"
    );
    expect(result.structuredContent?.["revoked"]).toBe(true);
  });

  it("publishes a campaign to the public archive", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaignId: "camp_123",
      publicArchive: true,
      archiveSlug: "spring-launch",
      archiveUrl: "https://sequenzy.com/lp/archive/company_123/spring-launch",
      archiveLive: false,
    });

    const result = await handleToolCall("publish_campaign_to_archive", {
      companyId: "comp_123",
      campaignId: "camp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/public-archive",
      undefined,
      "comp_123"
    );
    expect(result.structuredContent?.["archiveUrl"]).toBe(
      "https://sequenzy.com/lp/archive/company_123/spring-launch"
    );
    expect(result.structuredContent?.["archiveLive"]).toBe(false);
  });

  it("unpublishes a campaign from the public archive", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaignId: "camp_123",
      publicArchive: false,
      archiveSlug: "spring-launch",
      archiveUrl: null,
      archiveLive: false,
    });

    const result = await handleToolCall("unpublish_campaign_from_archive", {
      companyId: "comp_123",
      campaignId: "camp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/campaigns/camp_123/public-archive",
      undefined,
      "comp_123"
    );
    expect(result.structuredContent?.["publicArchive"]).toBe(false);
    expect(result.structuredContent?.["archiveUrl"]).toBeNull();
  });

  it("requires campaignId when publishing to the archive", async () => {
    for (const name of [
      "publish_campaign_to_archive",
      "unpublish_campaign_from_archive",
    ]) {
      const result = await handleToolCall(name, {});

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(
        `\`campaignId\` is required when calling \`${name}\`.`
      );
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("surfaces a non-email campaign rejection when publishing", async () => {
    mockApiRequest.mockRejectedValueOnce(
      new Error("Only email campaigns can be published to the archive.")
    );

    const result = await handleToolCall("publish_campaign_to_archive", {
      campaignId: "camp_sms",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Only email campaigns can be published to the archive."
    );
  });

  it("requires campaignId when sharing a campaign", async () => {
    const result = await handleToolCall("share_campaign", {});

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`campaignId` is required when calling `share_campaign`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("calls the template share-link API and returns the public URL", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      shareUrl: "https://track.example.com/view/email/tok_abc",
      shareToken: "tok_abc",
      created: true,
    });

    const result = await handleToolCall("share_template", {
      companyId: "comp_123",
      templateId: "order-confirmation",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/templates/order-confirmation/share-link",
      undefined,
      "comp_123"
    );
    expect(result.structuredContent?.["shareUrl"]).toBe(
      "https://track.example.com/view/email/tok_abc"
    );
    expect(result.structuredContent?.["created"]).toBe(true);
  });

  it("revokes the template share link", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, revoked: true });

    const result = await handleToolCall("unshare_template", {
      companyId: "comp_123",
      templateId: "tmpl_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/templates/tmpl_123/share-link",
      undefined,
      "comp_123"
    );
    expect(result.structuredContent?.["revoked"]).toBe(true);
  });

  it("requires templateId when sharing a template", async () => {
    const result = await handleToolCall("share_template", {});

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`templateId` is required when calling `share_template`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("requires campaignId when unscheduling a campaign", async () => {
    const result = await handleToolCall("unschedule_campaign", {});

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`campaignId` is required when calling `unschedule_campaign`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("requires campaignId when cancelling a campaign", async () => {
    const result = await handleToolCall("cancel_campaign", {});

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`campaignId` is required when calling `cancel_campaign`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("calls the campaign pause API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: { id: "camp_123", name: "Launch", status: "paused" },
    });

    const result = await handleToolCall("pause_campaign", {
      campaignId: "camp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/pause",
      undefined,
      undefined
    );
  });

  it("forwards spreadOverHours when resuming a campaign", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: { id: "camp_123", name: "Launch", status: "sending" },
    });

    const result = await handleToolCall("resume_campaign", {
      companyId: "comp_123",
      campaignId: "camp_123",
      spreadOverHours: 6,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/resume",
      { spreadOverHours: 6 },
      "comp_123"
    );
  });

  it("resumes a campaign with an empty body when spreadOverHours is omitted", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: { id: "camp_123", name: "Launch", status: "sending" },
    });

    const result = await handleToolCall("resume_campaign", {
      campaignId: "camp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/resume",
      {},
      undefined
    );
  });

  it("rejects invalid spreadOverHours before hitting the API", async () => {
    const result = await handleToolCall("resume_campaign", {
      campaignId: "camp_123",
      spreadOverHours: 100,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`spreadOverHours` must be an integer between 1 and 72 when calling `resume_campaign`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("calls the campaign delete API", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true });

    const result = await handleToolCall("delete_campaign", {
      companyId: "comp_123",
      campaignId: "camp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/campaigns/camp_123",
      undefined,
      "comp_123"
    );
  });

  it("duplicates a campaign with mode and variantId", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      campaign: { id: "camp_456", name: "Launch (Copy)", status: "draft" },
    });

    const result = await handleToolCall("duplicate_campaign", {
      campaignId: "camp_123",
      mode: "variant",
      variantId: "var_b",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/campaigns/camp_123/duplicate",
      { mode: "variant", variantId: "var_b" },
      undefined
    );
  });

  it("rejects duplicate_campaign variant mode without variantId", async () => {
    const result = await handleToolCall("duplicate_campaign", {
      campaignId: "camp_123",
      mode: "variant",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`variantId` is required when calling `duplicate_campaign` with mode `variant`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("A/B test lifecycle tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes A/B test lifecycle tools", () => {
    const toolNames = tools.map((tool) => tool.name);

    expect(toolNames).toContain("create_ab_test");
    expect(toolNames).toContain("update_ab_test");
    expect(toolNames).toContain("add_ab_test_variant");
    expect(toolNames).toContain("delete_ab_test_variant");
    expect(toolNames).toContain("delete_ab_test");
  });

  it("creates an A/B test with supported fields", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      abTest: { id: "ab_123", status: "draft" },
    });

    const result = await handleToolCall("create_ab_test", {
      companyId: "comp_123",
      campaignId: "camp_123",
      name: "Subject test",
      testPercentage: 30,
      testDurationMinutes: 60,
      winnerCriteria: "click_rate",
      variants: [{ subject: "Variant B subject" }],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/ab-tests",
      {
        campaignId: "camp_123",
        name: "Subject test",
        testPercentage: 30,
        testDurationMinutes: 60,
        winnerCriteria: "click_rate",
        variants: [{ subject: "Variant B subject" }],
      },
      "comp_123"
    );
  });

  it("converts a sequence email node into an A/B test", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      abTest: { id: "ab_123", status: "draft" },
    });

    const result = await handleToolCall("create_ab_test", {
      companyId: "comp_123",
      automationNodeId: "node_123",
      confirmLiveChange: true,
      testType: "content",
      winnerCriteria: "open_rate",
      testPercentage: 50,
      testDurationMinutes: 15,
      winnerThreshold: 150,
      variants: [{ subject: "Variant B subject" }],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/ab-tests",
      {
        automationNodeId: "node_123",
        confirmLiveChange: true,
        testType: "content",
        winnerCriteria: "open_rate",
        testPercentage: 50,
        testDurationMinutes: 15,
        winnerThreshold: 150,
        variants: [{ subject: "Variant B subject" }],
      },
      "comp_123"
    );
  });

  it("updates sequence A/B test settings", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      abTest: {
        id: "ab_123",
        kind: "sequence",
        settings: {
          testType: "content",
          winnerCriteria: "open_rate",
          winnerThreshold: 150,
        },
      },
    });

    const result = await handleToolCall("update_ab_test", {
      companyId: "comp_123",
      abTestId: "ab_123",
      testType: "content",
      winnerCriteria: "open_rate",
      winnerThreshold: 150,
      confirmLiveChange: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/ab-tests/ab_123",
      {
        testType: "content",
        winnerCriteria: "open_rate",
        winnerThreshold: 150,
        confirmLiveChange: true,
      },
      "comp_123"
    );
  });

  it("forwards goal and event winner targets to the A/B test API", async () => {
    mockApiRequest.mockResolvedValue({ success: true });
    const updated = await handleToolCall("update_ab_test", {
      abTestId: "ab_123",
      winnerCriteria: "goal_value",
      winnerGoalId: " default-revenue ",
    });
    expect(updated.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/ab-tests/ab_123",
      { winnerCriteria: "goal_value", winnerGoalId: "default-revenue" },
      undefined
    );

    await handleToolCall("create_ab_test", {
      campaignId: "camp_1",
      winnerCriteria: "event_rate",
      winnerEventName: "trial.converted",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/ab-tests",
      {
        campaignId: "camp_1",
        winnerCriteria: "event_rate",
        winnerEventName: "trial.converted",
      },
      undefined
    );

    const rejected = await handleToolCall("update_ab_test", {
      abTestId: "ab_123",
      winnerCriteria: "revenue",
    });
    expect(rejected.isError).toBe(true);
  });

  it("rejects update_ab_test calls without a setting", async () => {
    const result = await handleToolCall("update_ab_test", {
      abTestId: "ab_123",
      confirmLiveChange: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at least one of `name`, `testPercentage`, `testDurationMinutes`, `winnerCriteria`, `winnerGoalId`, `winnerEventName`, `testType`, `winnerThreshold`, `autoSelectWinner`, or `endTestNow`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("updates automatic winner selection for a sequence test", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      abTest: { id: "ab_123", kind: "sequence", autoSelectWinner: true },
    });

    const result = await handleToolCall("update_ab_test", {
      companyId: "comp_123",
      abTestId: "ab_123",
      autoSelectWinner: true,
      confirmLiveChange: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/ab-tests/ab_123",
      { autoSelectWinner: true, confirmLiveChange: true },
      "comp_123"
    );

    const invalid = await handleToolCall("update_ab_test", {
      companyId: "comp_123",
      abTestId: "ab_123",
      autoSelectWinner: "off",
    });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0]?.text).toContain(
      "`autoSelectWinner` must be a boolean when calling `update_ab_test`."
    );
    expect(
      mockApiRequest.mock.calls.filter(([method]) => method === "PATCH")
    ).toHaveLength(1);
  });

  it("requires exactly one A/B test owner before hitting the API", async () => {
    const result = await handleToolCall("create_ab_test", {});

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide exactly one of `campaignId` or `automationNodeId`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects out-of-range testPercentage before hitting the API", async () => {
    const result = await handleToolCall("create_ab_test", {
      campaignId: "camp_123",
      testPercentage: 60,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`testPercentage` must be an integer between 5 and 50 when calling `create_ab_test`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects variants without subjects before hitting the API", async () => {
    const result = await handleToolCall("create_ab_test", {
      campaignId: "camp_123",
      variants: [{ previewText: "No subject here" }],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`variants` item 1 must include a non-empty `subject` when calling `create_ab_test`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("requires competing variants for sequence A/B conversions", async () => {
    for (const variants of [undefined, []] as const) {
      const result = await handleToolCall("create_ab_test", {
        automationNodeId: "node_123",
        ...(variants === undefined ? {} : { variants }),
      });

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(
        "`variants` must include at least one competing variant"
      );
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects more variants than the API supports", async () => {
    const result = await handleToolCall("create_ab_test", {
      campaignId: "camp_123",
      variants: Array.from({ length: 5 }, (_, index) => ({
        subject: `Variant ${index + 1}`,
      })),
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`variants` supports at most four extra variants"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("adds a variant to a draft A/B test", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      abTest: { id: "ab_123", status: "draft" },
    });

    const result = await handleToolCall("add_ab_test_variant", {
      abTestId: "ab_123",
      subject: "Variant C subject",
      previewText: "Preview",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/ab-tests/ab_123/variants",
      { subject: "Variant C subject", previewText: "Preview" },
      undefined
    );
  });

  it("deletes an A/B test variant", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      abTest: { id: "ab_123", status: "draft" },
    });

    const result = await handleToolCall("delete_ab_test_variant", {
      abTestId: "ab_123",
      variantId: "var_b",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/ab-tests/ab_123/variants/var_b",
      undefined,
      undefined
    );
  });

  it("deletes an A/B test", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true });

    const result = await handleToolCall("delete_ab_test", {
      companyId: "comp_123",
      abTestId: "ab_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/ab-tests/ab_123",
      undefined,
      "comp_123"
    );
  });
});

describe("list management tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("updates a list with only the provided fields", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      list: { id: "list_123", name: "Newsletter", isPrivate: true },
    });

    const result = await handleToolCall("update_list", {
      companyId: "comp_123",
      listId: "list_123",
      name: "Newsletter",
      isPrivate: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/lists/list_123",
      { name: "Newsletter", isPrivate: true },
      "comp_123"
    );
  });

  it("creates a private list with member unsubscribe through the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      list: {
        id: "members",
        name: "Members",
        isPrivate: true,
        allowMemberUnsubscribe: true,
      },
    });
    const result = await handleToolCall("create_list", {
      name: "Members",
      isPrivate: true,
      allowMemberUnsubscribe: true,
    });
    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/lists",
      { name: "Members", isPrivate: true, allowMemberUnsubscribe: true },
      undefined
    );
  });

  it("enables and clears member unsubscribe without changing list visibility", async () => {
    for (const allowMemberUnsubscribe of [true, false]) {
      mockApiRequest.mockResolvedValueOnce({
        success: true,
        list: { id: "list_123", allowMemberUnsubscribe },
      });
      const result = await handleToolCall("update_list", {
        listId: "list_123",
        allowMemberUnsubscribe,
      });
      expect(result.isError).toBeUndefined();
      expect(mockApiRequest).toHaveBeenLastCalledWith(
        "PATCH",
        "/api/v1/lists/list_123",
        { allowMemberUnsubscribe },
        undefined
      );
    }
  });
  it("rejects non-boolean member unsubscribe values", async () => {
    const result = await handleToolCall("update_list", {
      listId: "list_123",
      allowMemberUnsubscribe: null,
    });
    expect(result.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects update_list calls without update fields", async () => {
    const result = await handleToolCall("update_list", {
      listId: "list_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at least one of `name`, `description`, `isPrivate`, `allowMemberUnsubscribe`, or `unsubscribeListOnly` when calling `update_list`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("creates, updates, and validates unsubscribeListOnly through MCP list tools", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      list: {
        id: "brand_1",
        name: "PodChapters",
        isPrivate: false,
        allowMemberUnsubscribe: false,
        unsubscribeListOnly: true,
      },
    });
    const created = await handleToolCall("create_list", {
      name: "PodChapters",
      unsubscribeListOnly: true,
    });
    expect(created.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/lists",
      { name: "PodChapters", unsubscribeListOnly: true },
      undefined
    );

    for (const unsubscribeListOnly of [true, false]) {
      mockApiRequest.mockResolvedValueOnce({
        success: true,
        list: { id: "brand_1", unsubscribeListOnly },
      });
      const updated = await handleToolCall("update_list", {
        listId: "brand_1",
        unsubscribeListOnly,
      });
      expect(updated.isError).toBeUndefined();
      expect(mockApiRequest).toHaveBeenLastCalledWith(
        "PATCH",
        "/api/v1/lists/brand_1",
        { unsubscribeListOnly },
        undefined
      );
    }

    const invalid = await handleToolCall("update_list", {
      listId: "brand_1",
      unsubscribeListOnly: null,
    });
    expect(invalid.isError).toBe(true);
  });

  it("deletes a list", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      removedMemberships: 12,
    });

    const result = await handleToolCall("delete_list", {
      listId: "list_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/lists/list_123",
      undefined,
      undefined
    );
  });

  it("removes subscribers from a list by email", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      removed: 2,
      notFound: ["missing@example.com"],
    });

    const result = await handleToolCall("remove_subscribers_from_list", {
      companyId: "comp_123",
      listId: "list_123",
      emails: ["a@example.com", " b@example.com ", "missing@example.com"],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/lists/list_123/subscribers/remove",
      {
        emails: ["a@example.com", "b@example.com", "missing@example.com"],
      },
      "comp_123"
    );
  });

  it("rejects remove_subscribers_from_list calls without emails", async () => {
    const result = await handleToolCall("remove_subscribers_from_list", {
      listId: "list_123",
      emails: [],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`emails` must include at least one email address when calling `remove_subscribers_from_list`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects remove_subscribers_from_list batches above 500 emails", async () => {
    const emails = Array.from(
      { length: 501 },
      (_, index) => `user${index}@example.com`
    );

    const result = await handleToolCall("remove_subscribers_from_list", {
      listId: "list_123",
      emails,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`emails` must include no more than 500 email addresses when calling `remove_subscribers_from_list`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("update_segment tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("normalizes filters and passes updates through to the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      segment: { id: "seg_123", name: "VIPs", filters: [] },
    });

    const result = await handleToolCall("update_segment", {
      companyId: "comp_123",
      segmentId: "seg_123",
      name: "VIPs",
      filterJoinOperator: "or",
      filters: [
        {
          field: "tag",
          operator: "contains",
          value: "vip",
        },
      ],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/segments/seg_123",
      {
        name: "VIPs",
        filterJoinOperator: "or",
        filters: [
          expect.objectContaining({
            id: expect.any(String),
            field: "tag",
            operator: "contains",
            value: "vip",
          }),
        ],
      },
      "comp_123"
    );
  });

  it("rejects update_segment calls without update fields", async () => {
    const result = await handleToolCall("update_segment", {
      segmentId: "seg_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at least one of `name`, `filters`, `root`, or `filterJoinOperator` when calling `update_segment`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects update_segment calls with both filters and root", async () => {
    const result = await handleToolCall("update_segment", {
      segmentId: "seg_123",
      filters: [{ field: "tag", operator: "contains", value: "vip" }],
      root: { kind: "group", joinOperator: "and", children: [] },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `filters` or `root` when calling `update_segment`, not both."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects unsupported segment operators before hitting the API", async () => {
    const result = await handleToolCall("update_segment", {
      segmentId: "seg_123",
      filters: [{ field: "tag", operator: "is_not", value: "vip" }],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      'Operator "is_not" is not supported for tag filters'
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("documents that delete_segment requires segments:delete", () => {
    const tool = tools.find((candidate) => candidate.name === "delete_segment");
    expect(tool?.description).toContain(
      "Requires the segments:delete scope; segments:write is not enough."
    );
  });

  it("deletes a segment", async () => {
    const result = await handleToolCall("delete_segment", {
      companyId: "comp_123",
      segmentId: "seg_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/segments/seg_123",
      undefined,
      "comp_123"
    );
  });

  it("returns how many contacts a deleted sequence dropped", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      message: "Sequence deleted",
      sequenceId: "seq_1",
      contactsInSequence: 12,
    });

    const result = await handleToolCall("delete_sequence", {
      sequenceId: "seq_1",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/sequences/seq_1",
      undefined,
      undefined
    );
    expect(result.structuredContent).toMatchObject({ contactsInSequence: 12 });
    const tool = tools.find(
      (candidate) => candidate.name === "delete_sequence"
    );
    expect(tool?.description).toContain("contactsInSequence");
    expect(
      tool?.outputSchema?.properties?.["contactsInSequence"]
    ).toBeDefined();
  });

  it("returns the sequences and campaigns that used a deleted segment", async () => {
    const affectedSequences = [
      { id: "seq_1", name: "Win-back", status: "active", usages: ["trigger"] },
    ];
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      affectedSequences,
      affectedCampaigns: [],
      affectedSegments: [],
      affectedAudienceSyncs: [],
    });

    const result = await handleToolCall("delete_segment", {
      segmentId: "seg_123",
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      success: true,
      affectedSequences,
    });
    const tool = tools.find((candidate) => candidate.name === "delete_segment");
    expect(tool?.description).toContain("affectedSequences");
    expect(tool?.outputSchema?.properties?.["affectedSequences"]).toBeDefined();
  });
});

describe("tag management tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("creates a tag with a color", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      tag: { id: "tag_123", name: "vip", color: "emerald" },
    });

    const result = await handleToolCall("create_tag", {
      companyId: "comp_123",
      name: "vip",
      color: "emerald",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/tags",
      { name: "vip", color: "emerald" },
      "comp_123"
    );
  });

  it("creates a tag without a color", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      tag: { id: "tag_123", name: "vip", color: "gray" },
    });

    const result = await handleToolCall("create_tag", {
      name: "vip",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/tags",
      { name: "vip" },
      undefined
    );
  });

  it("rejects invalid tag colors before hitting the API", async () => {
    const result = await handleToolCall("create_tag", {
      name: "vip",
      color: "magenta",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`color` must be one of gray, red, orange, amber, yellow, lime, green, emerald, teal, cyan, sky, blue, indigo, violet, purple, fuchsia, pink, rose when calling `create_tag`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("updates a tag color", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      tag: { id: "tag_123", name: "vip", color: "blue" },
    });

    const result = await handleToolCall("update_tag", {
      tagId: "tag_123",
      color: "blue",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/tags/tag_123",
      { color: "blue" },
      undefined
    );
  });

  it("renames a tag", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      tag: { id: "tag_123", name: "vip-customers", color: "blue" },
      contactsUpdated: 42,
    });

    const result = await handleToolCall("update_tag", {
      tagId: "tag_123",
      name: "VIP Customers",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/tags/tag_123",
      { name: "VIP Customers" },
      undefined
    );
  });

  it("renames and recolors a tag in one call", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true });

    await handleToolCall("update_tag", {
      tagId: "tag_123",
      name: "vip",
      color: "blue",
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/tags/tag_123",
      { name: "vip", color: "blue" },
      undefined
    );
  });

  it("requires a name or a color when updating a tag", async () => {
    const result = await handleToolCall("update_tag", {
      tagId: "tag_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "update_tag requires name, color or both"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("merges one tag into another", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      tag: { id: "tag_456", name: "motionlens", color: "gray" },
      contactsUpdated: 7,
    });

    const result = await handleToolCall("merge_tags", {
      companyId: "comp_123",
      tagId: "tag_123",
      targetTagId: "tag_456",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/tags/tag_123/merge",
      { targetTagId: "tag_456" },
      "comp_123"
    );
  });

  it("requires both tags when merging", async () => {
    const result = await handleToolCall("merge_tags", { tagId: "tag_123" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`targetTagId` is required when calling `merge_tags`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("deletes a tag", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true });

    const result = await handleToolCall("delete_tag", {
      companyId: "comp_123",
      tagId: "tag_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/tags/tag_123",
      undefined,
      "comp_123"
    );
  });
});

describe("sequence audience enrollment tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes plain object schemas for the audience tools", () => {
    for (const name of [
      "enroll_sequence_audience",
      "list_sequence_audience_enrollments",
      "get_sequence_audience_enrollment",
      "cancel_sequence_audience_enrollment",
    ]) {
      const tool = tools.find((candidate) => candidate.name === name);
      const inputSchema = tool?.inputSchema as
        { type?: string; properties?: Record<string, unknown> } | undefined;
      expect(inputSchema?.type).toBe("object");
      expect(inputSchema?.properties).toHaveProperty("sequenceId");
    }
    const enroll = tools.find(
      (candidate) => candidate.name === "enroll_sequence_audience"
    );
    expect((enroll?.inputSchema as { required?: string[] }).required).toEqual([
      "sequenceId",
      "audience",
    ]);
  });

  it("estimates by default and starts a run with dryRun false", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      matchingCount: 120,
      alreadyEnrolledCount: 20,
      enrollableCount: 100,
    });
    const estimate = await handleToolCall("enroll_sequence_audience", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      audience: { type: "lists", listIds: ["list_1"] },
    });
    expect(estimate.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enroll-audience/estimate",
      { audience: { type: "lists", listIds: ["list_1"] } },
      "comp_123"
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      audienceEnrollment: { id: "run_1", status: "queued" },
    });
    const started = await handleToolCall("enroll_sequence_audience", {
      sequenceId: "seq_123",
      audience: { type: "all" },
      targetNodeId: " node_1 ",
      dryRun: false,
    });
    expect(started.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enroll-audience",
      { audience: { type: "all" }, targetNodeId: "node_1" },
      undefined
    );
  });

  it("passes scheduledFor through when starting and rejects bad values", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      audienceEnrollment: { id: "run_3", status: "queued" },
    });
    const scheduled = await handleToolCall("enroll_sequence_audience", {
      sequenceId: "seq_123",
      audience: { type: "all" },
      dryRun: false,
      scheduledFor: "2026-11-15T09:00:00Z",
    });
    expect(scheduled.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enroll-audience",
      { audience: { type: "all" }, scheduledFor: "2026-11-15T09:00:00Z" },
      undefined
    );
    mockApiRequest.mockClear();
    const invalid = await handleToolCall("enroll_sequence_audience", {
      sequenceId: "seq_123",
      audience: { type: "all" },
      dryRun: false,
      scheduledFor: "next tuesday",
    });
    expect(invalid.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("passes run data through when starting and rejects non-object data", async () => {
    const enroll = tools.find(
      (candidate) => candidate.name === "enroll_sequence_audience"
    );
    const dataSchema = (
      enroll?.inputSchema as { properties: Record<string, { type?: string }> }
    ).properties["data"];
    expect(dataSchema?.type).toBe("object");
    expect(JSON.stringify(enroll?.inputSchema)).not.toContain('"anyOf"');

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      audienceEnrollment: {
        id: "run_4",
        status: "queued",
        data: { jackpot_amount: 1400000000 },
      },
    });
    const started = await handleToolCall("enroll_sequence_audience", {
      sequenceId: "seq_123",
      audience: { type: "segment", segmentId: "seg_players" },
      dryRun: false,
      data: { jackpot_amount: 1400000000, draw_date: "2026-10-14" },
    });
    expect(started.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enroll-audience",
      {
        audience: { type: "segment", segmentId: "seg_players" },
        data: { jackpot_amount: 1400000000, draw_date: "2026-10-14" },
      },
      undefined
    );

    // Estimates never send data but say that it applies on start.
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      matchingCount: 1,
      alreadyEnrolledCount: 0,
      enrollableCount: 1,
    });
    const estimate = await handleToolCall("enroll_sequence_audience", {
      sequenceId: "seq_123",
      audience: { type: "all" },
      data: { jackpot_amount: 1 },
    });
    expect(estimate.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enroll-audience/estimate",
      { audience: { type: "all" } },
      undefined
    );
    expect(JSON.stringify(estimate.content)).toContain(
      "data applies when a run starts"
    );

    // {} means "no data", like the REST API and CLI.
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      audienceEnrollment: { id: "run_5", status: "queued", data: null },
    });
    const emptyData = await handleToolCall("enroll_sequence_audience", {
      sequenceId: "seq_123",
      audience: { type: "all" },
      dryRun: false,
      data: {},
    });
    expect(emptyData.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enroll-audience",
      { audience: { type: "all" } },
      undefined
    );

    mockApiRequest.mockClear();
    for (const data of [[1], "jackpot"]) {
      const invalid = await handleToolCall("enroll_sequence_audience", {
        sequenceId: "seq_123",
        audience: { type: "all" },
        dryRun: false,
        data,
      });
      expect(invalid.isError).toBe(true);
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("maps audienceAutoEnroll and clearAudienceAutoEnroll on update_sequence", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: { id: "seq_123" },
    });
    await handleToolCall("update_sequence", {
      sequenceId: "seq_123",
      audienceAutoEnroll: { audience: { type: "lists", listIds: ["list_1"] } },
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      {
        audienceAutoEnroll: {
          audience: { type: "lists", listIds: ["list_1"] },
        },
      },
      undefined
    );
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: { id: "seq_123" },
    });
    await handleToolCall("update_sequence", {
      sequenceId: "seq_123",
      clearAudienceAutoEnroll: true,
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_123",
      { audienceAutoEnroll: null },
      undefined
    );
    const both = await handleToolCall("update_sequence", {
      sequenceId: "seq_123",
      clearAudienceAutoEnroll: true,
      audienceAutoEnroll: { audience: { type: "all" } },
    });
    expect(both.isError).toBe(true);
  });

  it("treats a string dryRun as its boolean meaning and rejects other types", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      audienceEnrollment: { id: "run_2", status: "queued" },
    });
    const started = await handleToolCall("enroll_sequence_audience", {
      sequenceId: "seq_123",
      audience: { type: "all" },
      dryRun: "false",
    });
    expect(started.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enroll-audience",
      { audience: { type: "all" } },
      undefined
    );
    mockApiRequest.mockClear();
    const invalid = await handleToolCall("enroll_sequence_audience", {
      sequenceId: "seq_123",
      audience: { type: "all" },
      dryRun: "nope",
    });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0]?.text).toContain("dryRun");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects an audience without a valid type or required ids", async () => {
    const missingType = await handleToolCall("enroll_sequence_audience", {
      sequenceId: "seq_123",
      audience: { listIds: ["list_1"] },
    });
    expect(missingType.isError).toBe(true);
    const missingLists = await handleToolCall("enroll_sequence_audience", {
      sequenceId: "seq_123",
      audience: { type: "lists", listIds: [] },
    });
    expect(missingLists.isError).toBe(true);
    const missingSegment = await handleToolCall("enroll_sequence_audience", {
      sequenceId: "seq_123",
      audience: { type: "segment" },
    });
    expect(missingSegment.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("lists, polls and cancels runs", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      audienceEnrollments: [],
    });
    await handleToolCall("list_sequence_audience_enrollments", {
      sequenceId: "seq_123",
      limit: 5,
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/sequences/seq_123/audience-enrollments?limit=5",
      undefined,
      undefined
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      audienceEnrollment: { id: "run_1", status: "running" },
    });
    await handleToolCall("get_sequence_audience_enrollment", {
      sequenceId: "seq_123",
      runId: "run_1",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "GET",
      "/api/v1/sequences/seq_123/audience-enrollments/run_1",
      undefined,
      undefined
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      audienceEnrollment: { id: "run_1", status: "cancelled" },
    });
    await handleToolCall("cancel_sequence_audience_enrollment", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      runId: "run_1",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/audience-enrollments/run_1/cancel",
      undefined,
      "comp_123"
    );
  });
});

describe("sequence key dates through MCP", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("accepts manual triggers, keyDates and waitUntilKeyDate steps on create", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: { id: "seq_bf", keyDates: { timezone: "UTC", dates: [] } },
    });
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequence: { id: "seq_bf", keyDates: { timezone: "UTC", dates: [] } },
    });
    const result = await handleToolCall("create_sequence", {
      name: "Black Friday countdown",
      trigger: "manual",
      keyDates: {
        timezone: "America/New_York",
        dates: [
          { label: "Black Friday starts", at: "2026-11-27T00:00:00-05:00" },
        ],
      },
      steps: [
        {
          subject: "7 days to go",
          html: "<p>Soon</p>",
          waitUntilKeyDate: { key: "black_friday_starts", days: 7 },
        },
      ],
    });
    if (result.isError) {
      throw new Error(JSON.stringify(result.content));
    }
    const [, path, body] = mockApiRequest.mock.calls[0] as [
      string,
      string,
      Record<string, unknown>,
    ];
    expect(path).toBe("/api/v1/sequences");
    expect(body.trigger).toBe("manual");
    expect(body.keyDates).toMatchObject({ timezone: "America/New_York" });
    expect(
      (body.steps as Array<Record<string, unknown>>)[0]?.waitUntilKeyDate
    ).toEqual({ key: "black_friday_starts", days: 7 });
  });

  it("passes the countdown send spread through with the key dates", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, sequence: {} });
    const result = await handleToolCall("update_sequence", {
      sequenceId: "seq_bf",
      keyDates: {
        timezone: "America/New_York",
        dates: [{ label: "Black Friday starts", at: "2026-11-27T00:00:00" }],
        sendWindow: { spreadOverHours: 6 },
      },
    });
    if (result.isError) {
      throw new Error(JSON.stringify(result.content));
    }
    const [, , body] = mockApiRequest.mock.calls[0] as [
      string,
      string,
      Record<string, unknown>,
    ];
    expect(body.keyDates).toMatchObject({
      sendWindow: { spreadOverHours: 6 },
    });
  });

  it("clears key dates on update and rejects keyDates together with clearKeyDates", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, sequence: {} });
    await handleToolCall("update_sequence", {
      sequenceId: "seq_bf",
      clearKeyDates: true,
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/seq_bf",
      { keyDates: null },
      undefined
    );

    const conflict = await handleToolCall("update_sequence", {
      sequenceId: "seq_bf",
      clearKeyDates: true,
      keyDates: { timezone: "UTC", dates: [] },
    });
    expect(conflict.isError).toBe(true);
  });
});

describe("enroll_subscribers_in_sequence tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes optional email and subscriber ID targets", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "enroll_subscribers_in_sequence"
    );
    const inputSchema = tool?.inputSchema as
      | {
          required?: string[];
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(inputSchema?.required).toEqual(["sequenceId"]);
    expect(inputSchema?.properties).toHaveProperty("emails");
    expect(inputSchema?.properties).toHaveProperty("subscriberIds");
    expect(inputSchema?.properties).toHaveProperty("targetNodeId");
  });

  it("enrolls subscribers with a target node", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      enrolled: 2,
      skipped: 0,
      notFound: [],
      targetNodeId: "node_email_1",
      scheduledFor: "2026-06-11T00:00:00.000Z",
    });

    const result = await handleToolCall("enroll_subscribers_in_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      emails: ["a@example.com", "b@example.com"],
      targetNodeId: "node_email_1",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enroll",
      {
        emails: ["a@example.com", "b@example.com"],
        targetNodeId: "node_email_1",
      },
      "comp_123"
    );
  });

  it("enrolls subscribers by ID with a target node", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      enrolled: 2,
      skipped: 0,
      notFound: [],
      targetNodeId: "node_email_1",
      scheduledFor: "2026-06-11T00:00:00.000Z",
    });

    const result = await handleToolCall("enroll_subscribers_in_sequence", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      subscriberIds: [" sub_123 ", "sub_456"],
      targetNodeId: "node_email_1",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enroll",
      {
        subscriberIds: ["sub_123", "sub_456"],
        targetNodeId: "node_email_1",
      },
      "comp_123"
    );
  });

  it("enrolls subscribers by email and ID in one call", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      enrolled: 2,
      skipped: 0,
      notFound: [],
      targetNodeId: "node_email_1",
      scheduledFor: "2026-06-11T00:00:00.000Z",
    });

    const result = await handleToolCall("enroll_subscribers_in_sequence", {
      sequenceId: "seq_123",
      emails: ["a@example.com"],
      subscriberIds: ["sub_123"],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/enroll",
      {
        emails: ["a@example.com"],
        subscriberIds: ["sub_123"],
      },
      undefined
    );
  });

  it("rejects enrollment batches above 500 total targets", async () => {
    const emails = Array.from(
      { length: 500 },
      (_, index) => `user${index}@example.com`
    );

    const result = await handleToolCall("enroll_subscribers_in_sequence", {
      sequenceId: "seq_123",
      emails,
      subscriberIds: ["sub_501"],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`emails` and `subscriberIds` must include no more than 500 total targets when calling `enroll_subscribers_in_sequence`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects enrollment calls without emails or subscriber IDs", async () => {
    const result = await handleToolCall("enroll_subscribers_in_sequence", {
      sequenceId: "seq_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide `emails` or `subscriberIds` when calling `enroll_subscribers_in_sequence`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects empty subscriber ID arrays", async () => {
    const result = await handleToolCall("enroll_subscribers_in_sequence", {
      sequenceId: "seq_123",
      subscriberIds: [],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`subscriberIds` must include at least one subscriber ID when calling `enroll_subscribers_in_sequence`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("simulate_sequence tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("is a read-only dry run that does not require a subscriber", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "simulate_sequence"
    );
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.description).toContain("without sending mail");
    expect(tool?.description).toContain("enable_sequence");
    expect(tool?.description).toContain("subscribers:read");
    expect(tool?.outputSchema?.properties).toHaveProperty("enrollment");
    expect(tool?.outputSchema?.properties).toHaveProperty("readiness");
    expect(tool?.outputSchema?.properties).toHaveProperty("path");
    expect(tool?.inputSchema.properties?.["limit"]).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 25,
    });
  });

  it("calls the simulate endpoint without a subscriber", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequenceId: "seq_123",
      sequenceName: "Welcome",
      status: "draft",
      sendsMail: false,
      enrollment: {
        triggerType: "contact_added",
        currentlyMatchingCount: 4,
        autoEnrollOnActivateCount: 0,
      },
      readiness: { ready: true, errors: [], warnings: [] },
      path: null,
    });

    const result = await handleToolCall("simulate_sequence", {
      companyId: "company_123",
      sequenceId: "seq_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/sequences/seq_123/simulate",
      undefined,
      "company_123"
    );
    expect(result.structuredContent?.["enrollment"]).toMatchObject({
      currentlyMatchingCount: 4,
    });
  });

  it("rejects subscriberId and email together before calling the API", async () => {
    const result = await handleToolCall("simulate_sequence", {
      sequenceId: "seq_123",
      subscriberId: "sub_1",
      email: "maya@example.com",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Pass `subscriberId` or `email`, not both"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards a bounded sample limit", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true });

    const result = await handleToolCall("simulate_sequence", {
      sequenceId: "seq_123",
      limit: 25,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/sequences/seq_123/simulate?limit=25",
      undefined,
      undefined
    );
  });

  it("rejects an out-of-range sample limit", async () => {
    const result = await handleToolCall("simulate_sequence", {
      sequenceId: "seq_123",
      limit: 26,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`limit` must be an integer between 1 and 25"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("send_sequence_test_email tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes a direct multi-recipient sequence-step test schema", () => {
    const tool = tools.find(
      (candidate) => candidate.name === "send_sequence_test_email"
    );
    const inputSchema = tool?.inputSchema as
      | {
          required?: string[];
          properties?: Record<string, unknown>;
        }
      | undefined;

    expect(inputSchema?.required).toEqual([
      "sequenceId",
      "nodeId",
      "recipients",
    ]);
    expect(inputSchema?.properties).toHaveProperty("recipients");
    expect(tool?.outputSchema?.properties).toHaveProperty("results");
    expect(tool?.description).toContain("nodeType is action_email");
    expect(tool?.description).toContain(
      "action_ab_test steps are not supported"
    );
    expect(JSON.stringify(inputSchema?.properties?.["nodeId"])).toContain(
      "Do not pass an action_ab_test node"
    );
  });

  it("queues tests for multiple normalized reviewers", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      sequenceId: "seq_123",
      nodeId: "node_email_2",
      results: [
        {
          recipientEmail: "one@example.com",
          emailSendId: "send_1",
          jobId: "job_1",
        },
        {
          recipientEmail: "two@example.com",
          emailSendId: "send_2",
          jobId: "job_2",
        },
      ],
    });

    const result = await handleToolCall("send_sequence_test_email", {
      companyId: "comp_123",
      sequenceId: "seq_123",
      nodeId: "node_email_2",
      recipients: [" One@Example.com ", "two@example.com", "one@example.com"],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/nodes/node_email_2/test",
      { recipients: ["one@example.com", "two@example.com"] },
      "comp_123"
    );
    expect(result.structuredContent?.["results"]).toHaveLength(2);
  });

  it("rejects empty recipient lists before calling the API", async () => {
    const result = await handleToolCall("send_sequence_test_email", {
      sequenceId: "seq_123",
      nodeId: "node_email_2",
      recipients: [],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`recipients` must include at least one email address"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("forwards render-only custom attributes and rejects non-objects", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, results: [] });

    await handleToolCall("send_sequence_test_email", {
      sequenceId: "seq_123",
      nodeId: "node_email_2",
      recipients: ["one@example.com"],
      customAttributes: { trader_type: "prop_firm" },
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq_123/nodes/node_email_2/test",
      {
        recipients: ["one@example.com"],
        customAttributes: { trader_type: "prop_firm" },
      },
      undefined
    );

    mockApiRequest.mockClear();
    const result = await handleToolCall("send_sequence_test_email", {
      sequenceId: "seq_123",
      nodeId: "node_email_2",
      recipients: ["one@example.com"],
      customAttributes: ["prop_firm"],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`customAttributes` must be an object"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("team tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("requires a workspace and forwards only the confirmed SSO policy and revision", async () => {
    expect(
      tools.find((t) => t.name === "update_workspace_sso")?.inputSchema.required
    ).toEqual(["companyId", "action", "revision"]);
    mockApiRequest.mockResolvedValueOnce({ success: true, sso: {} });
    await handleToolCall("get_workspace_sso", { companyId: "a" });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/team/sso",
      undefined,
      "a"
    );
    mockApiRequest.mockResolvedValueOnce({ success: true, sso: {} });
    await handleToolCall("update_workspace_sso", {
      companyId: "a",
      action: "disable",
      revision: "rev",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/team/sso",
      { action: "disable", revision: "rev" },
      "a"
    );
    for (const action of ["promote", "cancelRotation"]) {
      mockApiRequest.mockResolvedValueOnce({ success: true, sso: {} });
      await handleToolCall("update_workspace_sso", {
        companyId: "a",
        action,
        revision: "updated",
      });
      expect(mockApiRequest).toHaveBeenCalledWith(
        "POST",
        "/api/v1/team/sso",
        { action, revision: "updated" },
        "a"
      );
    }
    expect(
      (
        await handleToolCall("update_workspace_sso", {
          companyId: "a",
          action: "configure",
          revision: "rev",
        })
      ).isError
    ).toBe(true);
  });

  it("lists team members", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      members: [],
    });

    const result = await handleToolCall("list_team_members", {
      companyId: "comp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/team",
      undefined,
      "comp_123"
    );
  });

  it("invites a team member with role and billing access", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      invitation: {
        id: "inv_123",
        email: "teammate@example.com",
        role: "admin",
        canManageBilling: true,
        status: "pending",
      },
    });

    const result = await handleToolCall("invite_team_member", {
      companyId: "comp_123",
      email: "teammate@example.com",
      role: "admin",
      canManageBilling: true,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/team/invitations",
      {
        email: "teammate@example.com",
        role: "admin",
        canManageBilling: true,
      },
      "comp_123"
    );
  });

  it("invites a restricted team member", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      invitation: {
        id: "inv_123",
        email: "limited@example.com",
        role: "restricted",
        canManageBilling: false,
        status: "pending",
      },
    });

    const result = await handleToolCall("invite_team_member", {
      email: "limited@example.com",
      role: "restricted",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/team/invitations",
      {
        email: "limited@example.com",
        role: "restricted",
      },
      undefined
    );
  });

  it("rejects unsupported team roles before hitting the API", async () => {
    const result = await handleToolCall("invite_team_member", {
      email: "teammate@example.com",
      role: "owner",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`role` must be one of admin, marketer, viewer, restricted when calling `invite_team_member`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("cancels a team invitation", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true });

    const result = await handleToolCall("cancel_team_invitation", {
      invitationId: "inv_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/team/invitations/inv_123",
      undefined,
      undefined
    );
  });
});

describe("inbox tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("lists conversations with filters", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      conversations: [],
      pagination: { page: 2, limit: 50, total: 0, totalPages: 0 },
    });

    const result = await handleToolCall("list_conversations", {
      companyId: "comp_123",
      status: "open",
      search: "refund",
      unread: true,
      page: 2,
      limit: 50,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/conversations?status=open&search=refund&unread=true&page=2&limit=50",
      undefined,
      "comp_123"
    );
  });

  it("lists conversations without filters", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      conversations: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
    });

    const result = await handleToolCall("list_conversations", {});

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/conversations",
      undefined,
      undefined
    );
  });

  it("gets a conversation by ID", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      conversation: { id: "conv_123", status: "open", messages: [] },
    });

    const result = await handleToolCall("get_conversation", {
      conversationId: "conv_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/conversations/conv_123",
      undefined,
      undefined
    );
  });

  it("replies to a conversation with an outbound message", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      message: { id: "msg_123", type: "outbound" },
    });

    const result = await handleToolCall("reply_to_conversation", {
      companyId: "comp_123",
      conversationId: "conv_123",
      bodyText: "Thanks for reaching out!",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/conversations/conv_123/messages",
      {
        type: "outbound",
        bodyText: "Thanks for reaching out!",
      },
      "comp_123"
    );
  });

  it("adds an internal note to a conversation", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      message: { id: "msg_123", type: "note" },
    });

    const result = await handleToolCall("reply_to_conversation", {
      conversationId: "conv_123",
      type: "note",
      bodyText: "Customer is on the enterprise plan.",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/conversations/conv_123/messages",
      {
        type: "note",
        bodyText: "Customer is on the enterprise plan.",
      },
      undefined
    );
  });

  it("replies from a chosen sender profile", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      message: { id: "msg_123", type: "outbound" },
    });

    const result = await handleToolCall("reply_to_conversation", {
      conversationId: "conv_123",
      bodyText: "Happy to help",
      senderProfileId: "sp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/conversations/conv_123/messages",
      {
        type: "outbound",
        bodyText: "Happy to help",
        senderProfileId: "sp_123",
      },
      undefined
    );
  });

  it("rejects a blank sender profile instead of using the default sender", async () => {
    const result = await handleToolCall("reply_to_conversation", {
      conversationId: "conv_123",
      bodyText: "Hi",
      senderProfileId: "  ",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`senderProfileId` must be a non-empty sender profile ID"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects a sender profile on internal notes before hitting the API", async () => {
    const result = await handleToolCall("reply_to_conversation", {
      conversationId: "conv_123",
      type: "note",
      bodyText: "Internal",
      senderProfileId: "sp_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "`senderProfileId` applies to outbound replies"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects outbound replies without a body before hitting the API", async () => {
    const result = await handleToolCall("reply_to_conversation", {
      conversationId: "conv_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide `bodyText` or `bodyHtml` when calling `reply_to_conversation` with an outbound message."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("updates conversation status", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      conversation: { id: "conv_123", status: "closed" },
    });

    const result = await handleToolCall("update_conversation_status", {
      conversationId: "conv_123",
      status: "closed",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/conversations/conv_123/status",
      { status: "closed" },
      undefined
    );
  });

  it("updates the status of several conversations at once", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      status: "closed",
      requested: 2,
      updated: 1,
      unchanged: 0,
      notFound: 1,
      updatedIds: ["conv_1"],
      unchangedIds: [],
      notFoundIds: ["conv_2"],
    });

    const result = await handleToolCall("bulk_update_conversation_status", {
      companyId: "comp_123",
      conversationIds: [" conv_1 ", "conv_2", "conv_1"],
      status: "closed",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/conversations/bulk/status",
      { conversationIds: ["conv_1", "conv_2"], status: "closed" },
      "comp_123"
    );
  });

  it("validates bulk conversation status input before hitting the API", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { conversationIds: [], status: "closed" },
        "`conversationIds` must include at least one conversation ID",
      ],
      [
        {
          conversationIds: Array.from({ length: 101 }, (_, i) => `c_${i}`),
          status: "closed",
        },
        "`conversationIds` accepts at most 100 IDs",
      ],
      [{ conversationIds: ["conv_1"], status: "archived" }, "`status`"],
    ];

    for (const [args, message] of cases) {
      const result = await handleToolCall(
        "bulk_update_conversation_status",
        args
      );
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(message);
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("moves conversations to Spam and validates the request", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      spam: true,
      requested: 1,
      updated: 1,
      unchanged: 0,
      notFound: 0,
      updatedIds: ["conv_1"],
      unchangedIds: [],
      notFoundIds: [],
    });
    const result = await handleToolCall("bulk_update_conversation_spam", {
      companyId: "comp_123",
      conversationIds: ["conv_1", " conv_1 "],
      spam: true,
    });
    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/conversations/bulk/spam",
      { conversationIds: ["conv_1"], spam: true },
      "comp_123"
    );

    mockApiRequest.mockClear();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ conversationIds: [], spam: true }, "at least one conversation ID"],
      [
        {
          conversationIds: Array.from({ length: 101 }, (_, i) => `c_${i}`),
          spam: true,
        },
        "at most 100 IDs",
      ],
      [
        { conversationIds: ["conv_1"], spam: "yes" },
        "`spam` must be true or false",
      ],
    ];
    for (const [args, message] of cases) {
      const invalid = await handleToolCall(
        "bulk_update_conversation_spam",
        args
      );
      expect(invalid.isError).toBe(true);
      expect(invalid.content[0]?.text).toContain(message);
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("filters conversations by Spam folder and inbox address", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, conversations: [] });
    await handleToolCall("list_conversations", {
      spam: true,
      recipient: "admin@acme.com",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/conversations?spam=true&recipient=admin%40acme.com",
      undefined,
      undefined
    );

    mockApiRequest.mockClear();
    const invalid = await handleToolCall("list_conversations", {
      spam: "true",
    });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0]?.text).toContain("`spam` must be a boolean");
    expect(mockApiRequest).not.toHaveBeenCalled();

    mockApiRequest.mockResolvedValueOnce({ success: true, addresses: [] });
    await handleToolCall("list_conversation_recipients", {
      companyId: "comp_123",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/conversations/recipients",
      undefined,
      "comp_123"
    );
  });

  it("routes the inbox tools to the public API", async () => {
    for (const [name, args, method, path, body] of [
      ["list_inboxes", {}, "GET", "/api/v1/conversations/inboxes", undefined],
      [
        "create_inbox",
        { name: "hotel", domain: "acme.com" },
        "POST",
        "/api/v1/conversations/inboxes",
        { name: "hotel", domain: "acme.com" },
      ],
      [
        "delete_inbox",
        { inbox: "hotel@acme.com" },
        "DELETE",
        "/api/v1/conversations/inboxes/hotel%40acme.com",
        undefined,
      ],
    ] as const) {
      mockApiRequest.mockClear();
      mockApiRequest.mockResolvedValueOnce({ success: true });
      await handleToolCall(name, { ...args, companyId: "comp_123" });
      expect(mockApiRequest).toHaveBeenCalledWith(
        method,
        path,
        body,
        "comp_123"
      );
    }
    mockApiRequest.mockClear();
    expect((await handleToolCall("create_inbox", {})).isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("routes the receiving domain tools to the public API", async () => {
    const receivingDomain = {
      id: "rd_123",
      domain: "support.acme.com",
      status: "pending",
      records: [
        {
          type: "MX",
          name: "support.acme.com",
          value: "inbound-smtp.us-east-1.amazonaws.com",
          priority: 10,
          status: "pending",
        },
      ],
      error: null,
      claimExpiresAt: "2026-10-17T00:00:00.000Z",
      verifiedAt: null,
      lastCheckedAt: null,
      createdAt: "2026-10-10T00:00:00.000Z",
    };

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      receivingDomains: [receivingDomain],
    });
    const listed = await handleToolCall("list_receiving_domains", {
      companyId: "comp_123",
    });
    expect(listed.isError).toBeUndefined();
    expect(listed.structuredContent).toMatchObject({
      receivingDomains: [{ domain: "support.acme.com", status: "pending" }],
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "GET",
      "/api/v1/receiving-domains",
      undefined,
      "comp_123"
    );

    mockApiRequest.mockResolvedValueOnce({
      success: true,
      created: true,
      receivingDomain,
    });
    const added = await handleToolCall("add_receiving_domain", {
      domain: " support.acme.com ",
    });
    expect(added.structuredContent).toMatchObject({ created: true });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/receiving-domains",
      { domain: "support.acme.com" },
      undefined
    );

    for (const [toolName, method, path] of [
      ["get_receiving_domain", "GET", "/api/v1/receiving-domains/rd%2F1"],
      [
        "verify_receiving_domain",
        "POST",
        "/api/v1/receiving-domains/rd%2F1/verify",
      ],
      ["remove_receiving_domain", "DELETE", "/api/v1/receiving-domains/rd%2F1"],
    ] as const) {
      mockApiRequest.mockResolvedValueOnce({ success: true, receivingDomain });
      const result = await handleToolCall(toolName, {
        companyId: "comp_123",
        domain: "rd/1",
      });
      expect(result.isError).toBeUndefined();
      expect(mockApiRequest).toHaveBeenLastCalledWith(
        method,
        path,
        undefined,
        "comp_123"
      );
    }

    mockApiRequest.mockClear();
    for (const toolName of [
      "add_receiving_domain",
      "get_receiving_domain",
      "verify_receiving_domain",
      "remove_receiving_domain",
    ]) {
      const invalid = await handleToolCall(toolName, { domain: "  " });
      expect(invalid.isError).toBe(true);
      expect(invalid.content[0]?.text).toContain("`domain` is required");
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("classifies the receiving domain tools and drops the unshipped inbound tools", () => {
    const annotationsFor = (name: string) =>
      tools.find((tool) => tool.name === name)?.annotations;
    for (const name of ["list_receiving_domains", "get_receiving_domain"]) {
      expect(annotationsFor(name)).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
    }
    // The first domain changes every reply address; a failed check stops a
    // verified domain receiving.
    for (const name of ["add_receiving_domain", "verify_receiving_domain"]) {
      expect(annotationsFor(name)).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      });
    }
    expect(annotationsFor("remove_receiving_domain")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(
      tools.find((tool) => tool.name === "remove_receiving_domain")?.description
    ).toContain("Destructive");

    const names = new Set(tools.map((tool) => tool.name));
    expect(names.has("get_sending_domain_inbound")).toBe(false);
    expect(names.has("set_sending_domain_inbound_host")).toBe(false);
  });

  it("offers the opt-in email.received, domain.verified, and domain.failed webhook events", () => {
    for (const name of ["create_webhook", "update_webhook"]) {
      const events = tools.find((tool) => tool.name === name)?.inputSchema
        .properties?.["events"] as { items?: { enum?: string[] } } | undefined;
      expect(events?.items?.enum).toContain("email.received");
      expect(events?.items?.enum).toContain("domain.verified");
      expect(events?.items?.enum).toContain("domain.failed");
    }
  });

  it("removes a custom sending domain via remove_sending_domain", async () => {
    const tool = tools.find((entry) => entry.name === "remove_sending_domain");
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      deleted: true,
      id: "dom_1",
      domain: "mail.example.com",
      defaultSenderProfileId: "sp_1",
      restoredDomain: null,
    });

    const result = await handleToolCall("remove_sending_domain", {
      domain: "mail.example.com",
      companyId: "comp_1",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/websites/mail.example.com",
      undefined,
      "comp_1"
    );
  });

  it("marks a conversation as read", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      updated: 3,
    });

    const result = await handleToolCall("mark_conversation_read", {
      conversationId: "conv_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/conversations/conv_123/read",
      undefined,
      undefined
    );
  });

  it("gets the inbox address", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      inbox: { address: "inbox+c@inbound.sequenzy.com" },
    });

    const result = await handleToolCall("get_inbox_address", {
      companyId: "comp_1",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/conversations/inbox-address",
      undefined,
      "comp_1"
    );
  });

  it("updates and resets the inbox address", async () => {
    mockApiRequest.mockClear();
    mockApiRequest.mockResolvedValue({ success: true, inbox: {} });

    await handleToolCall("update_inbox_address", {
      localPart: "support",
      domain: "acme.com",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PUT",
      "/api/v1/conversations/inbox-address",
      { localPart: "support", domain: "acme.com" },
      undefined
    );

    await handleToolCall("update_inbox_address", { reset: true });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PUT",
      "/api/v1/conversations/inbox-address",
      { localPart: null, domain: null },
      undefined
    );

    mockApiRequest.mockClear();
    for (const args of [
      {},
      { localPart: "support" },
      { reset: true, domain: "acme.com" },
      { reset: "yes" },
    ]) {
      const result = await handleToolCall("update_inbox_address", args);
      expect(result.isError).toBe(true);
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("marks a conversation unread", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      conversation: { id: "conv_123", hasUnread: true },
    });

    const result = await handleToolCall("mark_conversation_unread", {
      conversationId: "conv_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/conversations/conv_123/unread",
      undefined,
      undefined
    );
  });

  it("forwards a message", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      forward: { id: "msg_fwd", to: "a@example.com" },
    });

    const result = await handleToolCall("forward_conversation_message", {
      conversationId: "conv 1",
      messageId: "msg/1",
      to: "a@example.com",
      senderProfileId: "sp_1",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/conversations/conv%201/messages/msg%2F1/forward",
      { to: "a@example.com", senderProfileId: "sp_1" },
      undefined
    );
  });

  it("validates forward arguments before calling the API", async () => {
    mockApiRequest.mockClear();
    for (const args of [
      { conversationId: "c", messageId: "m" },
      { conversationId: "c", to: "a@example.com" },
      {
        conversationId: "c",
        messageId: "m",
        to: "a@example.com",
        senderProfileId: " ",
      },
    ]) {
      const result = await handleToolCall("forward_conversation_message", args);
      expect(result.isError).toBe(true);
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("sends reply attachments and validates them", async () => {
    mockApiRequest.mockClear();
    mockApiRequest.mockResolvedValueOnce({ success: true, message: {} });

    const ok = await handleToolCall("reply_to_conversation", {
      conversationId: "conv_1",
      bodyText: "Attached",
      attachments: [
        { filename: "a.pdf", content: "UERG", contentType: "application/pdf" },
      ],
    });
    expect(ok.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/conversations/conv_1/messages",
      {
        type: "outbound",
        bodyText: "Attached",
        attachments: [
          {
            filename: "a.pdf",
            content: "UERG",
            contentType: "application/pdf",
          },
        ],
      },
      undefined
    );

    mockApiRequest.mockClear();
    for (const attachments of [
      "a.pdf",
      [{ filename: "a.pdf" }],
      [{ filename: "a.pdf", content: "x", contentType: 1 }],
      Array.from({ length: 11 }, () => ({ filename: "a", content: "x" })),
      [{ filename: "a.pdf", content: "x".repeat(20_971_521) }],
    ]) {
      const result = await handleToolCall("reply_to_conversation", {
        conversationId: "conv_1",
        bodyText: "x",
        attachments,
      });
      expect(result.isError).toBe(true);
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("outbound webhook tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("lists webhooks", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      webhooks: [],
    });

    const result = await handleToolCall("list_webhooks", {
      companyId: "comp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/webhooks",
      undefined,
      "comp_123"
    );
  });

  it("creates a webhook with subscribed events", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      webhook: { id: "wh_123", name: "Prod", status: "enabled" },
      signingSecret: "whsec_test",
    });

    const result = await handleToolCall("create_webhook", {
      companyId: "comp_123",
      name: "Prod",
      url: "https://example.com/webhooks/sequenzy",
      events: [
        "email.delivered",
        "email.replied",
        "campaign.sent",
        "subscriber.unsubscribed",
        "subscriber.list_subscribed",
        "subscriber.list_unsubscribed",
      ],
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/webhooks",
      {
        name: "Prod",
        url: "https://example.com/webhooks/sequenzy",
        events: [
          "email.delivered",
          "email.replied",
          "campaign.sent",
          "subscriber.unsubscribed",
          "subscriber.list_subscribed",
          "subscriber.list_unsubscribed",
        ],
      },
      "comp_123"
    );

    const payload = JSON.parse(result.content[0]?.text ?? "{}") as {
      signingSecret: string;
    };
    expect(payload.signingSecret).toBe("whsec_test");
  });

  it("accepts campaign.sent and rejects unsupported webhook event types before hitting the API", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      webhook: { id: "wh_123", signingSecret: "whsec_test" },
    });

    const accepted = await handleToolCall("create_webhook", {
      name: "Prod",
      url: "https://example.com/webhooks/sequenzy",
      events: ["email.delivered", "campaign.sent"],
    });

    expect(accepted.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/webhooks",
      {
        name: "Prod",
        url: "https://example.com/webhooks/sequenzy",
        events: ["email.delivered", "campaign.sent"],
      },
      undefined
    );
    mockApiRequest.mockClear();

    const result = await handleToolCall("create_webhook", {
      name: "Prod",
      url: "https://example.com/webhooks/sequenzy",
      events: ["email.delivered", "campaign.exploded"],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("`events` item 2 must be one of");
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("updates a webhook with provided fields only", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      webhook: { id: "wh_123", status: "disabled" },
    });

    const result = await handleToolCall("update_webhook", {
      webhookId: "wh_123",
      status: "disabled",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/webhooks/wh_123",
      { status: "disabled" },
      undefined
    );
  });

  it("rejects update_webhook calls without update fields", async () => {
    const result = await handleToolCall("update_webhook", {
      webhookId: "wh_123",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide at least one of `name`, `url`, `events`, or `status` when calling `update_webhook`."
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("deletes a webhook", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true });

    const result = await handleToolCall("delete_webhook", {
      webhookId: "wh_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/webhooks/wh_123",
      undefined,
      undefined
    );
  });

  it("sends a webhook test event", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      delivery: { id: "del_123", status: "succeeded" },
    });

    const result = await handleToolCall("test_webhook", {
      webhookId: "wh_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/webhooks/wh_123/test",
      undefined,
      undefined
    );
  });

  it("lists webhook deliveries with a limit", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      deliveries: [],
      limit: 5,
    });

    const result = await handleToolCall("list_webhook_deliveries", {
      webhookId: "wh_123",
      limit: 5,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/webhooks/wh_123/deliveries?limit=5",
      undefined,
      undefined
    );
  });

  it("replays a webhook delivery", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      delivery: { id: "del_123", status: "pending" },
    });

    const result = await handleToolCall("replay_webhook_delivery", {
      companyId: "comp_123",
      webhookId: "wh_123",
      deliveryId: "del_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/webhooks/wh_123/deliveries/del_123/replay",
      undefined,
      "comp_123"
    );
  });
});

describe("audience sync tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("registers all audience sync tools", () => {
    const names = new Set(tools.map((tool) => tool.name));

    for (const expected of [
      "list_audience_syncs",
      "list_ad_accounts",
      "create_audience_sync",
      "update_audience_sync",
      "delete_audience_sync",
      "sync_audience_now",
    ]) {
      expect(names.has(expected)).toBe(true);
    }
  });

  it("lists audience syncs", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, audienceSyncs: [] });

    const result = await handleToolCall("list_audience_syncs", {
      companyId: "comp_123",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/audience-syncs",
      undefined,
      "comp_123"
    );
  });

  it("rejects create_audience_sync without a segment input before hitting the API", async () => {
    const result = await handleToolCall("create_audience_sync", {
      adAccountId: "act_123",
      audienceName: "Recent buyers",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "Provide either `segmentId` or `predefinedSegmentId`"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects create_audience_sync with both segment inputs", async () => {
    const result = await handleToolCall("create_audience_sync", {
      segmentId: "seg_123",
      predefinedSegmentId: "recent-buyers",
      adAccountId: "act_123",
      audienceName: "Recent buyers",
    });

    expect(result.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("creates an audience sync from a predefined template", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      audienceSync: { id: "sync_123" },
    });

    const result = await handleToolCall("create_audience_sync", {
      companyId: "comp_123",
      predefinedSegmentId: "recent-buyers",
      adAccountId: "act_123",
      audienceName: "Sequenzy - Recent buyers",
      frequency: "hourly",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/audience-syncs",
      {
        segmentId: undefined,
        predefinedSegmentId: "recent-buyers",
        adAccountId: "act_123",
        audienceName: "Sequenzy - Recent buyers",
        frequency: "hourly",
      },
      "comp_123"
    );
  });

  it("updates, deletes, and runs a sync via the expected endpoints", async () => {
    mockApiRequest.mockResolvedValue({ success: true });

    await handleToolCall("update_audience_sync", {
      syncId: "sync_123",
      isActive: false,
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/audience-syncs/sync_123",
      { isActive: false },
      undefined
    );

    await handleToolCall("delete_audience_sync", { syncId: "sync_123" });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/audience-syncs/sync_123",
      undefined,
      undefined
    );

    await handleToolCall("sync_audience_now", { syncId: "sync_123" });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/audience-syncs/sync_123/sync",
      undefined,
      undefined
    );
  });
});

describe("send_test_sms tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("publishes the company rolling-day test-send limit", () => {
    const tool = tools.find((candidate) => candidate.name === "send_test_sms");

    expect(tool?.description).toContain(
      "100 test sends per company per rolling 24 hours"
    );
    expect(tool?.description).not.toContain("per hour");
  });

  it("posts a test SMS send", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      smsSendId: "sms_test",
      toPhone: "+15550100123",
      message: "Test SMS queued to +15550100123.",
    });

    const result = await handleToolCall("send_test_sms", {
      companyId: "comp_123",
      to: "+15550100123",
      text: "Test from Sequenzy",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sms/test",
      { to: "+15550100123", text: "Test from Sequenzy" },
      "comp_123"
    );
  });

  it("requires a destination phone", async () => {
    const result = await handleToolCall("send_test_sms", {
      text: "Missing phone",
    });

    expect(result.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("update_sms_number_label tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("updates and clears an SMS number label", async () => {
    mockApiRequest.mockResolvedValue({ success: true });

    await handleToolCall("update_sms_number_label", {
      companyId: "comp_123",
      numberId: "num/123",
      label: " Marketing ",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/sms/numbers/num%2F123",
      { label: "Marketing" },
      "comp_123"
    );

    await handleToolCall("update_sms_number_label", {
      numberId: "num_123",
      label: "",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/sms/numbers/num_123",
      { label: null },
      undefined
    );
  });
});

describe("update_sms_number_label link shortening", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("patches only linkShorteningEnabled when it is the sole field", async () => {
    mockApiRequest.mockResolvedValue({ success: true });

    await handleToolCall("update_sms_number_label", {
      numberId: "num_123",
      linkShorteningEnabled: false,
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/sms/numbers/num_123",
      { linkShorteningEnabled: false },
      undefined
    );
  });

  it("rejects a non-boolean linkShorteningEnabled before calling the API", async () => {
    const result = await handleToolCall("update_sms_number_label", {
      numberId: "num_123",
      linkShorteningEnabled: "off",
    });
    expect(result.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("is update_sms_number_settings on the OpenAI profile", async () => {
    mockApiRequest.mockResolvedValue({ success: true });

    await handleToolCall(
      "update_sms_number_settings",
      { numberId: "num_123", brandPrefix: "Acme", linkShorteningEnabled: true },
      { profile: "openai" }
    );
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PATCH",
      "/api/v1/sms/numbers/num_123",
      { brandPrefix: "Acme", linkShorteningEnabled: true },
      undefined
    );

    mockApiRequest.mockClear();
    const invalid = await handleToolCall(
      "update_sms_number_settings",
      { numberId: "num_123", linkShorteningEnabled: "off" },
      { profile: "openai" }
    );
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0]?.text).toContain(
      "update_sms_number_settings `linkShorteningEnabled`"
    );
    expect(JSON.stringify(invalid)).not.toContain("update_sms_number_label");

    const legacy = await handleToolCall(
      "update_sms_number_label",
      { numberId: "num_123", label: "Support" },
      { profile: "openai" }
    );
    expect(legacy.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("release_sms_number tool", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("calls the DELETE endpoint for the given number", async () => {
    mockApiRequest.mockResolvedValue({ success: true });

    await handleToolCall("release_sms_number", {
      companyId: "comp_123",
      numberId: "num/123",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "DELETE",
      "/api/v1/sms/numbers/num%2F123",
      undefined,
      "comp_123"
    );

    await handleToolCall("release_sms_number", {
      numberId: "num_123",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "DELETE",
      "/api/v1/sms/numbers/num_123",
      undefined,
      undefined
    );
  });
});

describe("recipient suppression tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("lists suppressed recipients with search and pagination", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      suppressions: [
        {
          email: "escalated@example.com",
          suppressionType: "soft_bounce_escalation",
          reason: "bounced",
          scope: "company",
          delistable: true,
        },
      ],
      total: 1,
      page: 2,
      limit: 10,
      hasMore: false,
    });

    const result = await handleToolCall("list_recipient_suppressions", {
      companyId: "w5icln9p0l2sopp8anjcxx2d",
      search: "example.com",
      page: 2,
      limit: 10,
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/suppressions?search=example.com&page=2&limit=10",
      undefined,
      "w5icln9p0l2sopp8anjcxx2d"
    );
  });

  it("lists suppressed recipients with no filters", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      suppressions: [],
      total: 0,
      page: 1,
      limit: 25,
      hasMore: false,
    });

    const result = await handleToolCall("list_recipient_suppressions", {});

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/suppressions",
      undefined,
      undefined
    );
  });

  it("rejects an out-of-range suppression list limit", async () => {
    const result = await handleToolCall("list_recipient_suppressions", {
      limit: 500,
    });

    expect(result.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("checks one exact recipient suppression", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      suppression: { email: "me@moltencoffee.shop", suppressed: true },
    });

    const result = await handleToolCall("get_recipient_suppression", {
      companyId: "w5icln9p0l2sopp8anjcxx2d",
      email: "me@moltencoffee.shop",
      region: "us-east-1",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/suppressions/me%40moltencoffee.shop?region=us-east-1",
      undefined,
      "w5icln9p0l2sopp8anjcxx2d"
    );
  });

  it("removes one exact workspace soft-bounce escalation", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      removed: true,
      removedSesRegions: [],
    });

    const result = await handleToolCall("remove_recipient_suppression", {
      email: "me@moltencoffee.shop",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "DELETE",
      "/api/v1/suppressions/me%40moltencoffee.shop",
      undefined,
      undefined
    );
  });
});

describe("buildInsertSequenceStepBody webhook steps", () => {
  const baseArgs = {
    type: "webhook",
    url: "https://api.example.com/lookup",
  };

  it("keeps a string body, resultKey, and onError", async () => {
    const { buildInsertSequenceStepBody } =
      await import("./sequence-validation");

    const body = buildInsertSequenceStepBody({
      ...baseArgs,
      method: "POST",
      body: '{"email":"{{email}}"}',
      resultKey: "lookup",
      onError: "continue",
    });

    expect(body.insertSteps).toEqual({
      steps: [
        {
          type: "webhook",
          nodeType: "action_webhook",
          config: {
            label: "Webhook",
            url: "https://api.example.com/lookup",
            method: "POST",
            body: '{"email":"{{email}}"}',
            resultKey: "lookup",
            onError: "continue",
          },
        },
      ],
    });
  });

  it("rejects a non-string body instead of dropping it", async () => {
    const { buildInsertSequenceStepBody } =
      await import("./sequence-validation");

    // An object body used to be silently discarded, so the step was created
    // sending the default payload with no indication the template was lost.
    expect(() =>
      buildInsertSequenceStepBody({
        ...baseArgs,
        method: "POST",
        body: { email: "{{email}}" },
      })
    ).toThrow("`body` must be a JSON string");
  });

  it("rejects a non-string resultKey instead of dropping it", async () => {
    const { buildInsertSequenceStepBody } =
      await import("./sequence-validation");

    expect(() =>
      buildInsertSequenceStepBody({ ...baseArgs, resultKey: 7 })
    ).toThrow("`resultKey` must be a string");
  });
});

describe("buildInsertSequenceStepBody random split branches", () => {
  const randomSplitArgs = {
    sequenceId: "seq_1",
    type: "logic_branch",
    afterNodeId: "node_wait",
    splitMode: "random",
    randomPercentages: [50, 50],
    branches: [
      {
        id: "discount",
        label: "10% off",
        steps: [{ subject: "Here is 10% off", html: "<p>Come back</p>" }],
      },
      {
        id: "bonus",
        label: "Free shipping",
        steps: [{ subject: "Free shipping", html: "<p>Come back</p>" }],
      },
    ],
  };

  it("builds a weighted split without requiring conditionType", async () => {
    const { buildInsertSequenceStepBody } =
      await import("./sequence-validation");

    const body = buildInsertSequenceStepBody(randomSplitArgs);
    const branch = (body as { branch: Record<string, unknown> }).branch;

    expect(branch["splitMode"]).toBe("random");
    expect(branch["randomPercentages"]).toEqual([50, 50]);
    expect(branch["branches"]).toEqual([
      {
        id: "discount",
        label: "10% off",
        steps: [{ subject: "Here is 10% off", html: "<p>Come back</p>" }],
      },
      {
        id: "bonus",
        label: "Free shipping",
        steps: [{ subject: "Free shipping", html: "<p>Come back</p>" }],
      },
    ]);
  });

  it("rejects percentages that do not sum to 100", async () => {
    const { buildInsertSequenceStepBody } =
      await import("./sequence-validation");

    expect(() =>
      buildInsertSequenceStepBody({
        ...randomSplitArgs,
        randomPercentages: [50, 40],
      })
    ).toThrow("must sum to 100");
  });

  it("rejects a percentage count that does not match the branches", async () => {
    const { buildInsertSequenceStepBody } =
      await import("./sequence-validation");

    expect(() =>
      buildInsertSequenceStepBody({
        ...randomSplitArgs,
        randomPercentages: [100],
      })
    ).toThrow("one percentage per entry in `branches`");
  });

  it("rejects an else path, which a random split can never reach", async () => {
    const { buildInsertSequenceStepBody } =
      await import("./sequence-validation");

    expect(() =>
      buildInsertSequenceStepBody({
        ...randomSplitArgs,
        elseSteps: [{ subject: "Fallback", html: "<p>Fallback</p>" }],
      })
    ).toThrow("not valid when `splitMode` is `random`");
  });

  it("rejects a conditionType on a random branch", async () => {
    const { buildInsertSequenceStepBody } =
      await import("./sequence-validation");

    expect(() =>
      buildInsertSequenceStepBody({
        ...randomSplitArgs,
        branches: [
          { id: "a", conditionType: "has_tag", tagName: "vip", steps: [] },
          { id: "b", steps: [] },
        ],
      })
    ).toThrow("must be omitted when `splitMode` is `random`");
  });

  it("rejects condition resource fields on a random branch", async () => {
    const { buildInsertSequenceStepBody } =
      await import("./sequence-validation");

    expect(() =>
      buildInsertSequenceStepBody({
        ...randomSplitArgs,
        branches: [
          { id: "a", tagName: "vip", steps: [] },
          { id: "b", steps: [] },
        ],
      })
    ).toThrow("`branches[0].tagName` must be omitted");
  });

  it("rejects randomPercentages on a condition split", async () => {
    const { buildInsertSequenceStepBody } =
      await import("./sequence-validation");

    expect(() =>
      buildInsertSequenceStepBody({
        sequenceId: "seq_1",
        type: "logic_branch",
        afterNodeId: "node_wait",
        randomPercentages: [50, 50],
        branches: [
          {
            conditionType: "has_tag",
            tagName: "vip",
            steps: [{ subject: "VIP", html: "<p>VIP</p>" }],
          },
        ],
        elseSteps: [{ subject: "Standard", html: "<p>Standard</p>" }],
      })
    ).toThrow("only valid when `splitMode` is `random`");
  });

  it("still requires conditionType on a condition split", async () => {
    const { buildInsertSequenceStepBody } =
      await import("./sequence-validation");

    expect(() =>
      buildInsertSequenceStepBody({
        sequenceId: "seq_1",
        type: "logic_branch",
        afterNodeId: "node_wait",
        branches: [{ id: "a", steps: [{ subject: "A", html: "<p>A</p>" }] }],
        elseSteps: [{ subject: "B", html: "<p>B</p>" }],
      })
    ).toThrow("conditionType");
  });
});

describe("email component tools", () => {
  beforeEach(() => {
    mockApiRequest.mockReset();
  });

  it("reads the company's default footer", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      component: {
        id: "cmp_1",
        name: "Default Footer",
        defaultSlot: "footer",
        componentType: "footer",
        version: 3,
        blocks: [{ id: "b1", type: "footer", showUnsubscribe: true }],
      },
    });

    const result = await handleToolCall("get_default_email_component", {
      companyId: "company_123",
      slot: "footer",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/email-components/defaults/footer",
      undefined,
      "company_123"
    );
    expect(result.structuredContent?.["component"]).toEqual(
      expect.objectContaining({ defaultSlot: "footer" })
    );
  });

  it("writes the default footer through the defaults route", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      component: { id: "cmp_1", defaultSlot: "footer", version: 4 },
    });

    const blocks = [{ id: "b1", type: "footer", variant: "full" }];
    await handleToolCall("set_default_email_component", {
      companyId: "company_123",
      slot: "footer",
      blocks,
    });

    // The upsert route, not a plain create: a company has exactly one default
    // footer, and a second create would violate the unique index.
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/email-components/defaults/footer",
      { blocks },
      "company_123"
    );
  });

  it("passes defaultsOnly through as a query parameter", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, components: [] });

    await handleToolCall("list_email_components", {
      companyId: "company_123",
      defaultsOnly: true,
    });

    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/email-components?defaultsOnly=true",
      undefined,
      "company_123"
    );
  });

  it("omits blocks from an update that does not send them", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      component: { id: "cmp_1", version: 2 },
    });

    await handleToolCall("update_email_component", {
      companyId: "company_123",
      componentId: "cmp_1",
      name: "Renamed",
    });

    // An absent `blocks` must not become an empty list: that would wipe the
    // component's content on a rename.
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/email-components/cmp_1",
      { name: "Renamed" },
      "company_123"
    );
  });

  it("duplicates a component through the duplicate route", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      component: { id: "cmp_2", name: "Promo (Copy)", defaultSlot: null },
    });

    const result = await handleToolCall("duplicate_email_component", {
      companyId: "company_123",
      componentId: "cmp/1",
    });

    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/email-components/cmp%2F1/duplicate",
      {},
      "company_123"
    );
    expect(result.structuredContent?.["component"]).toEqual(
      expect.objectContaining({ id: "cmp_2", name: "Promo (Copy)" })
    );
  });

  it("passes a name for the copy and requires a component ID", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      component: { id: "cmp_2", name: "Winter promo" },
    });

    await handleToolCall("duplicate_email_component", {
      componentId: "cmp_1",
      name: "Winter promo",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/email-components/cmp_1/duplicate",
      { name: "Winter promo" },
      undefined
    );

    mockApiRequest.mockClear();
    const missing = await handleToolCall("duplicate_email_component", {});
    expect(missing.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("rejects a single block object passed where a list is required", async () => {
    const result = await handleToolCall("create_email_component", {
      companyId: "company_123",
      name: "Promo",
      blocks: { id: "b1", type: "text", content: "<p>Hi</p>" },
    });

    expect(result.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("live sequence test tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });
  it("blocks restricted event text before an OpenAI live run while preserving standard calls", async () => {
    const args = {
      sequenceId: "seq",
      subscriberId: "sub",
      customVariables: { payload: [{ note: "SSN: 111-22-3333" }] },
    };
    const blocked = await handleToolCall("start_sequence_test_run", args, {
      profile: "openai",
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]?.text).toContain("Restricted personal data");
    expect(mockApiRequest).not.toHaveBeenCalled();

    mockApiRequest.mockResolvedValue({
      run: { id: "run-1", status: "queued" },
    });
    const standard = await handleToolCall("start_sequence_test_run", args);
    expect(standard.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq/test-runs",
      { subscriberId: "sub", customVariables: args.customVariables },
      undefined
    );
  });
  it("preserves ordinary typed event data on the OpenAI profile", async () => {
    const customVariables = {
      cart: { total: 12, paid: false, note: null },
      event_ids: ["a", "b"],
    };
    mockApiRequest.mockResolvedValue({
      run: { id: "run-1", status: "queued" },
    });
    const result = await handleToolCall(
      "start_sequence_test_run",
      { sequenceId: "seq", subscriberId: "sub", customVariables },
      { profile: "openai" }
    );
    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq/test-runs",
      { subscriberId: "sub", customVariables },
      undefined
    );
  });
  it("preserves nested event data and exposes run status", async () => {
    mockApiRequest.mockResolvedValueOnce({
      run: { id: "run-1", status: "queued" },
    });
    const customVariables = {
      cart_id: "cart",
      event_ids: ["a", "b"],
      cart: { total: 12, paid: false },
    };
    const result = await handleToolCall("start_sequence_test_run", {
      sequenceId: "seq/1",
      subscriberId: "sub-1",
      companyId: "company-1",
      customVariables,
      speedMultiplier: 240,
    });
    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq%2F1/test-runs",
      { subscriberId: "sub-1", customVariables, speedMultiplier: 240 },
      "company-1"
    );
    expect(result.structuredContent?.["run"]).toMatchObject({ id: "run-1" });
    expect(
      tools.find((tool) => tool.name === "start_sequence_test_run")?.annotations
        ?.readOnlyHint
    ).toBe(false);
    expect(
      tools.find((tool) => tool.name === "get_sequence_test_run")?.annotations
        ?.readOnlyHint
    ).toBe(true);
  });
  it("allows omitted properties and gets a run", async () => {
    mockApiRequest.mockResolvedValue({
      run: { id: "run-1", status: "completed" },
    });
    await handleToolCall("start_sequence_test_run", {
      sequenceId: "seq",
      subscriberId: "sub",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/sequences/seq/test-runs",
      { subscriberId: "sub" },
      undefined
    );
    await handleToolCall("get_sequence_test_run", {
      sequenceId: "seq",
      runId: "run/1",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/sequences/seq/test-runs/run%2F1",
      undefined,
      undefined
    );
  });
  it.each([null, [], "bad", 2].map((value) => ({ value })))(
    "rejects invalid properties %j",
    async ({ value }) => {
      const result = await handleToolCall("start_sequence_test_run", {
        sequenceId: "seq",
        subscriberId: "sub",
        customVariables: value,
      });
      expect(result.isError).toBe(true);
      expect(mockApiRequest).not.toHaveBeenCalled();
    }
  );
  it("rejects missing subscriber and invalid speed", async () => {
    expect(
      (await handleToolCall("start_sequence_test_run", { sequenceId: "seq" }))
        .isError
    ).toBe(true);
    expect(
      (
        await handleToolCall("start_sequence_test_run", {
          sequenceId: "seq",
          subscriberId: "sub",
          speedMultiplier: 1,
        })
      ).isError
    ).toBe(true);
  });
});

describe("structured MCP request failures", () => {
  beforeEach(() => mockApiRequest.mockReset());
  it("keeps isError and formatted text while adding machine recovery fields", async () => {
    mockApiRequest.mockRejectedValueOnce(
      new McpApiError(
        "Workspace access denied",
        403,
        "private diagnostic",
        "FORBIDDEN"
      )
    );
    const result = await handleToolCall("list_campaigns", {
      companyId: "other-company",
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      success: false,
      error: { code: "FORBIDDEN", statusCode: 403 },
    });
    expect(result.content[0]?.text).toContain("Sequenzy MCP error:");
    expect(mockApiRequest).toHaveBeenCalledTimes(1);
  });
  it("includes structured local-validation errors without an API request", async () => {
    const result = await handleToolCall("unknown_tool", {});
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      success: false,
      error: { code: "TOOL_ERROR" },
    });
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("transactional labels", () => {
  beforeEach(() => mockApiRequest.mockReset());
  it.each([[], ["Receipts", "Billing"]].map((labels) => [labels]))(
    "forwards label-only replacement %j",
    async (labels) => {
      mockApiRequest.mockResolvedValue({
        success: true,
        transactional: { id: "txn", slug: "receipt", labels },
      });
      const result = await handleToolCall("update_transactional_email", {
        companyId: "company-1",
        idOrSlug: "receipt",
        labels,
      });
      expect(result.isError).not.toBe(true);
      expect(mockApiRequest).toHaveBeenCalledWith(
        "PATCH",
        "/api/v1/transactional/receipt",
        { labels },
        "company-1"
      );
      expect(result.content[0]?.text).toContain('"labels"');
    }
  );
  it("creates with labels and filters by label names", async () => {
    mockApiRequest.mockResolvedValue({
      success: true,
      transactional: { id: "txn", slug: "receipt" },
    });
    await handleToolCall("create_transactional_email", {
      name: "Receipt",
      subject: "Receipt",
      html: "<p>Thanks</p>",
      labels: ["Billing"],
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/transactional",
      {
        name: "Receipt",
        subject: "Receipt",
        html: "<p>Thanks</p>",
        labels: ["Billing"],
      },
      undefined
    );
    await handleToolCall("list_transactional_emails", {
      labels: ["Billing", "Account"],
      status: "active",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/transactional?label=Billing&label=Account&status=active",
      undefined,
      undefined
    );
  });
  it.each([null, "Billing", [2], [" "]].map((labels) => [labels]))(
    "rejects invalid labels %j",
    async (labels) => {
      const result = await handleToolCall("update_transactional_email", {
        idOrSlug: "receipt",
        labels,
      });
      expect(result.isError).toBe(true);
      expect(mockApiRequest).not.toHaveBeenCalled();
    }
  );
  it.each([
    "list_transactional_emails",
    "create_transactional_email",
    "update_transactional_email",
  ])("publishes compatible labels on %s", (name) => {
    expect(
      tools.find((tool) => tool.name === name)?.inputSchema.properties?.labels
    ).toMatchObject({ type: "array", items: { type: "string" } });
  });
});

describe("provider migration controls", () => {
  it("uses the reviewed company and requires confirmation for each change", async () => {
    mockApiRequest.mockReset();
    mockApiRequest.mockResolvedValue({ success: true, data: { id: "run_1" } });
    expect(
      tools.find((t) => t.name === "start_migration")?.inputSchema.required
    ).toContain("confirm");
    await handleToolCall("discover_marketo_migration", {
      credential: "secure-fixture",
      companyId: "test",
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/migrations/marketo",
      { credential: "secure-fixture" },
      "test"
    );
    const args = { runId: "run_1", companyId: "test" };
    await handleToolCall("get_migration_run", args);
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "GET",
      "/api/v1/migrations/run_1",
      undefined,
      "test"
    );
    for (const name of [
      "approve_migration_plan",
      "start_migration",
      "cancel_migration",
    ])
      expect((await handleToolCall(name, args)).isError).toBe(true);
    expect(mockApiRequest).toHaveBeenCalledTimes(2);
    const selection = {
      reviewedAt: "timestamp",
      resourceIds: ["lists"],
      resourceOptions: { lists: { selectedIds: ["1"] } },
    };
    await handleToolCall("approve_migration_plan", {
      ...args,
      confirm: true,
      ...selection,
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "POST",
      "/api/v1/migrations/run_1/approve-plan",
      selection,
      "test"
    );
    for (const action of ["start", "cancel"]) {
      await handleToolCall(`${action}_migration`, {
        ...args,
        confirm: true,
        ...(action === "start" ? { reviewedAt: "approved" } : {}),
      });
      expect(mockApiRequest).toHaveBeenLastCalledWith(
        "POST",
        `/api/v1/migrations/run_1/${action}`,
        action === "start" ? { reviewedAt: "approved" } : undefined,
        "test"
      );
    }
  });
});

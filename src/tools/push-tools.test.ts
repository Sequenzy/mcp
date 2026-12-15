import { beforeEach, describe, expect, it, mock } from "bun:test";

type ApiRequestMock = (
  method: string,
  path: string,
  body?: unknown,
  companyIdOverride?: string
) => Promise<unknown>;

const mockApiRequest = mock<ApiRequestMock>(async () => ({ success: true }));
const mockSelectedCompanyId = mock<() => string | null>(() => null);

await mock.module("../runtime.js", () => ({
  areLocalFileUploadsEnabled: () => false,
  apiRequest: mockApiRequest,
  apiUploadRequest: mock(async () => undefined),
  getSelectedCompanyId: mockSelectedCompanyId,
  getCompanyKeyIdentity: () => null,
  setSelectedCompanyId: () => undefined,
}));

const { handleToolCall, tools } = await import("./index.js");
const { OPENAI_EXCLUDED_TOOL_NAMES } = await import("./openai-profile.js");
const { getToolsForProfile } = await import("./profiles.js");
const { pushToolDefinitions } = await import("./definitions/push.js");

describe("push MCP tools", () => {
  beforeEach(() => {
    mockApiRequest.mockReset();
    mockApiRequest.mockResolvedValue({ success: true });
    mockSelectedCompanyId.mockReset();
    mockSelectedCompanyId.mockReturnValue(null);
  });

  const cases: [string, Record<string, unknown>, string, string, unknown][] = [
    [
      "get_push_settings",
      { companyId: "c1" },
      "GET",
      "/api/v1/push/settings",
      undefined,
    ],
    [
      "update_web_push_settings",
      { companyId: "c1", enabled: true },
      "PUT",
      "/api/v1/push/settings/web",
      { enabled: true },
    ],
    [
      "set_apns_credentials",
      {
        companyId: "c1",
        keyId: "ABC123DEFG",
        teamId: "DEF123GHIJ",
        bundleId: "com.example.app",
        privateKey: "-----BEGIN PRIVATE KEY-----",
        environment: "sandbox",
      },
      "PUT",
      "/api/v1/push/settings/ios",
      {
        keyId: "ABC123DEFG",
        teamId: "DEF123GHIJ",
        bundleId: "com.example.app",
        privateKey: "-----BEGIN PRIVATE KEY-----",
        environment: "sandbox",
      },
    ],
    [
      "remove_apns_credentials",
      { companyId: "c1" },
      "DELETE",
      "/api/v1/push/settings/ios",
      undefined,
    ],
    [
      "set_fcm_credentials",
      { companyId: "c1", serviceAccount: "{}" },
      "PUT",
      "/api/v1/push/settings/android",
      { serviceAccount: "{}" },
    ],
    [
      "remove_fcm_credentials",
      { companyId: "c1" },
      "DELETE",
      "/api/v1/push/settings/android",
      undefined,
    ],
    [
      "list_push_devices",
      { companyId: "c1", email: "a@b.co", platform: "ios", limit: 10 },
      "GET",
      "/api/v1/push/devices?email=a%40b.co&platform=ios&limit=10",
      undefined,
    ],
    [
      "register_push_device",
      { companyId: "c1", platform: "ios", token: "abcd", email: "a@b.co" },
      "POST",
      "/api/v1/push/devices",
      { platform: "ios", token: "abcd", email: "a@b.co" },
    ],
    [
      "remove_push_device",
      { companyId: "c1", deviceId: "d/1" },
      "DELETE",
      "/api/v1/push/devices/d%2F1",
      undefined,
    ],
    [
      "send_test_push",
      { companyId: "c1", email: "a@b.co", title: "Hi", platforms: ["web"] },
      "POST",
      "/api/v1/push/test",
      { email: "a@b.co", title: "Hi", platforms: ["web"] },
    ],
    [
      "list_push_campaigns",
      { companyId: "c1", status: "sent" },
      "GET",
      "/api/v1/push/campaigns?status=sent",
      undefined,
    ],
    [
      "get_push_campaign",
      { companyId: "c1", campaignId: "p1" },
      "GET",
      "/api/v1/push/campaigns/p1",
      undefined,
    ],
    [
      "create_push_campaign",
      {
        companyId: "c1",
        name: "Sale",
        title: "24h",
        targetLists: { type: "all" },
      },
      "POST",
      "/api/v1/push/campaigns",
      { name: "Sale", targetLists: { type: "all" }, title: "24h" },
    ],
    [
      "update_push_campaign",
      { companyId: "c1", campaignId: "p1", body: "New", url: null },
      "PATCH",
      "/api/v1/push/campaigns/p1",
      { body: "New", url: null },
    ],
    [
      "estimate_push_campaign_recipients",
      { companyId: "c1", targetLists: { type: "all" } },
      "POST",
      "/api/v1/push/campaigns/estimate",
      { targetLists: { type: "all" } },
    ],
    [
      "send_push_campaign",
      {
        companyId: "c1",
        campaignId: "p1",
        scheduledAt: "2030-01-01T00:00:00Z",
      },
      "POST",
      "/api/v1/push/campaigns/p1/send",
      { scheduledAt: "2030-01-01T00:00:00Z" },
    ],
    [
      "unschedule_push_campaign",
      { companyId: "c1", campaignId: "p1" },
      "POST",
      "/api/v1/push/campaigns/p1/unschedule",
      undefined,
    ],
    [
      "cancel_push_campaign",
      { companyId: "c1", campaignId: "p1" },
      "POST",
      "/api/v1/push/campaigns/p1/cancel",
      undefined,
    ],
    [
      "duplicate_push_campaign",
      { companyId: "c1", campaignId: "p1", name: "Copy" },
      "POST",
      "/api/v1/push/campaigns/p1/duplicate",
      { name: "Copy" },
    ],
    [
      "get_push_campaign_stats",
      { companyId: "c1", campaignId: "p1" },
      "GET",
      "/api/v1/push/campaigns/p1/stats",
      undefined,
    ],
    [
      "translate_push_campaign",
      { companyId: "c1", campaignId: "p1", locales: ["de"], overwrite: true },
      "POST",
      "/api/v1/push/campaigns/p1/translate",
      { locales: ["de"], overwrite: true },
    ],
    [
      "translate_push_content",
      {
        companyId: "c1",
        title: "Hi",
        localizations: [{ locale: "fr", title: "Salut", body: "" }],
      },
      "POST",
      "/api/v1/push/translate",
      {
        title: "Hi",
        localizations: [{ locale: "fr", title: "Salut", body: "" }],
      },
    ],
  ];

  for (const [tool, args, method, path, body] of cases) {
    it(`${tool} calls ${method} ${path.split("?")[0]}`, async () => {
      const result = await handleToolCall(tool, args);
      expect(result.isError).toBeUndefined();
      expect(mockApiRequest).toHaveBeenCalledWith(method, path, body, "c1");
    });
  }

  it("covers every push tool", () => {
    const pushTools = pushToolDefinitions.map((tool) => tool.name);
    expect(pushTools.sort()).toEqual(cases.map(([tool]) => tool).sort());
    for (const name of pushTools) {
      expect(tools.some((tool) => tool.name === name)).toBe(true);
    }
  });

  it("passes push campaign timing through to update and send", async () => {
    await handleToolCall("update_push_campaign", {
      companyId: "c1",
      campaignId: "p1",
      sendTimeOptimization: true,
      sendTimeWindowHours: 6,
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/push/campaigns/p1",
      { sendTimeOptimization: true, sendTimeWindowHours: 6 },
      "c1"
    );
    await handleToolCall("send_push_campaign", {
      companyId: "c1",
      campaignId: "p1",
      scheduledAt: "2030-01-01T13:00:00Z",
      sendInRecipientTimezone: true,
      scheduledTimezone: "America/New_York",
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/push/campaigns/p1/send",
      {
        scheduledAt: "2030-01-01T13:00:00Z",
        sendInRecipientTimezone: true,
        scheduledTimezone: "America/New_York",
      },
      "c1"
    );
  });

  it("asks the estimate for timing coverage when requested", async () => {
    await handleToolCall("estimate_push_campaign_recipients", {
      companyId: "c1",
      targetLists: { type: "all" },
      includeTimingCoverage: true,
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "POST",
      "/api/v1/push/campaigns/estimate",
      { targetLists: { type: "all" }, includeTimingCoverage: true },
      "c1"
    );
  });

  it("declares timing inputs as plain properties", () => {
    for (const name of ["update_push_campaign", "send_push_campaign"]) {
      const tool = pushToolDefinitions.find((entry) => entry.name === name);
      const properties = tool?.inputSchema.properties as Record<
        string,
        { type: unknown }
      >;
      expect(properties["sendInRecipientTimezone"]?.type).toBe("boolean");
      expect(properties["scheduledTimezone"]?.type).toEqual(["string", "null"]);
      expect(properties["sendTimeOptimization"]?.type).toBe("boolean");
      expect(properties["sendTimeWindowHours"]?.type).toBe("integer");
    }
  });

  it("validates required inputs before calling the API", async () => {
    for (const [tool, args] of [
      ["update_web_push_settings", { companyId: "c1" }],
      ["send_test_push", { companyId: "c1", title: "Hi" }],
      ["estimate_push_campaign_recipients", { companyId: "c1" }],
      ["get_push_campaign", { companyId: "c1" }],
      ["translate_push_content", { companyId: "c1" }],
      ["translate_push_campaign", { companyId: "c1" }],
    ] as const) {
      const result = await handleToolCall(tool, args);
      expect(result.isError).toBe(true);
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("keeps credential tools off the OpenAI-reviewed surface", async () => {
    expect(OPENAI_EXCLUDED_TOOL_NAMES.has("set_apns_credentials")).toBe(true);
    expect(OPENAI_EXCLUDED_TOOL_NAMES.has("set_fcm_credentials")).toBe(true);
    expect(OPENAI_EXCLUDED_TOOL_NAMES.has("register_push_device")).toBe(true);
    expect(OPENAI_EXCLUDED_TOOL_NAMES.has("send_push_campaign")).toBe(false);

    const openAiTools = getToolsForProfile(tools, "openai");
    const openAiNames = new Set(openAiTools.map((tool) => tool.name));
    expect(openAiNames.has("set_apns_credentials")).toBe(false);
    expect(openAiNames.has("set_fcm_credentials")).toBe(false);
    expect(openAiNames.has("register_push_device")).toBe(false);
    expect(openAiNames.has("get_push_settings")).toBe(true);
    expect(openAiNames.has("remove_apns_credentials")).toBe(true);
    expect(openAiNames.has("remove_fcm_credentials")).toBe(true);

    const removeApnsDesc =
      openAiTools.find((tool) => tool.name === "remove_apns_credentials")
        ?.description ?? "";
    const removeFcmDesc =
      openAiTools.find((tool) => tool.name === "remove_fcm_credentials")
        ?.description ?? "";
    expect(removeApnsDesc).toContain(
      "npx -y @sequenzy/cli@latest push ios set"
    );
    expect(removeFcmDesc).toContain(
      "npx -y @sequenzy/cli@latest push android set"
    );

    const blocked = await handleToolCall(
      "set_apns_credentials",
      {
        companyId: "c1",
        keyId: "ABC123DEFG",
        teamId: "DEF123GHIJ",
        bundleId: "com.example.app",
        privateKey: "-----BEGIN PRIVATE KEY-----",
      },
      { profile: "openai" }
    );
    expect(blocked.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it("exposes browserless CLI setup commands from get_push_settings on both standard and OpenAI profiles", async () => {
    const apiPayload = {
      success: true,
      push: {
        web: { enabled: false, vapidPublicKey: null },
        ios: {
          configured: false,
          keyId: null,
          teamId: null,
          bundleId: null,
          environment: null,
          lastError: null,
          lastErrorAt: null,
        },
        android: {
          configured: false,
          projectId: null,
          clientEmail: null,
          lastError: null,
          lastErrorAt: null,
        },
        defaultIconUrl: null,
        brandIconUrl: null,
        devices: {
          active: { web: 0, ios: 0, android: 0 },
          identifiedActive: 0,
          totalActive: 0,
        },
      },
      message:
        "Push is not set up yet. Enable web push or add APNs/Firebase credentials.",
    };

    for (const profile of ["standard", "openai"] as const) {
      mockApiRequest.mockResolvedValueOnce(apiPayload);
      const result = await handleToolCall(
        "get_push_settings",
        { companyId: "c1" },
        { profile }
      );
      expect(result.isError).toBeUndefined();
      const structured = result.structuredContent as {
        cliSetup?: {
          ios?: { command: string; stdinCommand: string; note: string };
          android?: { command: string; stdinCommand: string; note: string };
          statusCommand?: string;
          requiredScope?: string;
          requiredRole?: string;
          usageNote?: string;
        };
      };
      expect(structured.cliSetup?.ios?.command).toContain(
        "npx -y @sequenzy/cli@latest push ios set --key-file"
      );
      expect(structured.cliSetup?.ios?.command).toContain("--company c1");
      expect(structured.cliSetup?.ios?.stdinCommand).toContain("--key-file -");
      expect(structured.cliSetup?.ios?.stdinCommand).toContain(
        "--company c1 < AuthKey_KEYID.p8"
      );
      expect(structured.cliSetup?.ios?.note).toContain(
        "directly to Sequenzy for encrypted storage"
      );
      expect(structured.cliSetup?.ios?.note).not.toContain(
        "stays on your machine"
      );
      expect(structured.cliSetup?.android?.command).toContain(
        "npx -y @sequenzy/cli@latest push android set --service-account-file"
      );
      expect(structured.cliSetup?.android?.command).toContain("--company c1");
      expect(structured.cliSetup?.android?.stdinCommand).toContain(
        "--service-account-file -"
      );
      expect(structured.cliSetup?.android?.stdinCommand).toContain(
        "--company c1 < ./firebase-key.json"
      );
      expect(structured.cliSetup?.android?.note).toContain(
        "directly to Sequenzy for encrypted storage"
      );
      expect(structured.cliSetup?.android?.note).not.toContain(
        "stays on your machine"
      );
      expect(structured.cliSetup?.statusCommand).toBe(
        "npx -y @sequenzy/cli@latest push settings --company c1 --json"
      );
      expect(structured.cliSetup?.requiredScope).toBe("integrations:manage");
      expect(structured.cliSetup?.requiredRole).toContain("owner or admin");
      expect(structured.cliSetup?.usageNote).toContain(
        "npx -y @sequenzy/cli@latest"
      );
    }
  });

  it("explains that CLI uploads push keys directly to Sequenzy for encrypted storage rather than staying local", async () => {
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      push: {},
      message: "ok",
    });
    const result = await handleToolCall("get_push_settings", {});
    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as {
      cliSetup: {
        ios: { note: string };
        android: { note: string };
      };
    };
    for (const note of [
      structured.cliSetup.ios.note,
      structured.cliSetup.android.note,
    ]) {
      expect(note).toContain("directly to Sequenzy for encrypted storage");
      expect(note).not.toContain("stays on your machine");
    }
  });

  it("binds cliSetup commands using runtime company precedence and blocks shell injection", async () => {
    const apiPayload = { success: true, push: {}, message: "ok" };

    type CliSetupResult = {
      cliSetup: {
        ios: { command: string; stdinCommand: string; note: string };
        android: { command: string; stdinCommand: string; note: string };
        statusCommand: string;
        usageNote: string;
      };
    };

    const getCliSetup = async (args: Record<string, unknown>) => {
      mockApiRequest.mockResolvedValueOnce(apiPayload);
      const result = await handleToolCall("get_push_settings", args);
      expect(result.isError).toBeUndefined();
      return (result.structuredContent as CliSetupResult).cliSetup;
    };

    // 1. Selected company binds every write and status command when companyId is omitted.
    mockSelectedCompanyId.mockReturnValue("cmp_selected_1");
    const fromSelected = await getCliSetup({});
    expect(fromSelected.ios.command).toContain("--company cmp_selected_1");
    expect(fromSelected.ios.stdinCommand).toContain(
      "--company cmp_selected_1 < AuthKey_KEYID.p8"
    );
    expect(fromSelected.android.command).toContain("--company cmp_selected_1");
    expect(fromSelected.android.stdinCommand).toContain(
      "--company cmp_selected_1 < ./firebase-key.json"
    );
    expect(fromSelected.statusCommand).toBe(
      "npx -y @sequenzy/cli@latest push settings --company cmp_selected_1 --json"
    );

    // 2. Explicit companyId overrides selected company (matching runtime.ts precedence).
    const explicitOverrides = await getCliSetup({
      companyId: "cmp_explicit_2",
    });
    for (const cmd of [
      explicitOverrides.ios.command,
      explicitOverrides.ios.stdinCommand,
      explicitOverrides.android.command,
      explicitOverrides.android.stdinCommand,
      explicitOverrides.statusCommand,
    ]) {
      expect(cmd).toContain("--company cmp_explicit_2");
      expect(cmd).not.toContain("cmp_selected_1");
    }

    // 3. Empty explicit companyId matches runtime.ts (`"" ?? selected === ""` -> no x-company-id header).
    const emptyExplicit = await getCliSetup({ companyId: "" });
    for (const cmd of [
      emptyExplicit.ios.command,
      emptyExplicit.ios.stdinCommand,
      emptyExplicit.android.command,
      emptyExplicit.android.stdinCommand,
      emptyExplicit.statusCommand,
    ]) {
      expect(cmd).not.toContain("--company");
      expect(cmd).not.toContain("cmp_selected_1");
    }

    // 4. Unbound when neither explicit nor selected company is set.
    mockSelectedCompanyId.mockReturnValue(null);
    const unbound = await getCliSetup({});
    expect(unbound.statusCommand).toBe(
      "npx -y @sequenzy/cli@latest push settings --json"
    );
    expect(unbound.ios.command).not.toContain("--company");
    expect(unbound.android.command).not.toContain("--company");

    // 5. Authoritative API companyId overrides a mismatched companyId arg (e.g.
    //    company-scoped key for A called with companyId: B) and binds default-workspace calls.
    mockSelectedCompanyId.mockReturnValue("cmp_selected_1");
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      companyId: "cmp_auth_a",
      push: {},
      message: "ok",
    });
    const fromAuthOverride = (
      (await handleToolCall("get_push_settings", { companyId: "cmp_other_b" }))
        .structuredContent as CliSetupResult
    ).cliSetup;
    for (const cmd of [
      fromAuthOverride.ios.command,
      fromAuthOverride.ios.stdinCommand,
      fromAuthOverride.android.command,
      fromAuthOverride.android.stdinCommand,
      fromAuthOverride.statusCommand,
    ]) {
      expect(cmd).toContain("--company cmp_auth_a");
      expect(cmd).not.toContain("cmp_other_b");
      expect(cmd).not.toContain("cmp_selected_1");
    }

    mockSelectedCompanyId.mockReturnValue(null);
    mockApiRequest.mockResolvedValueOnce({
      success: true,
      companyId: "cmp_default_a",
      push: {},
      message: "ok",
    });
    const fromDefaultAuth = (
      (await handleToolCall("get_push_settings", {}))
        .structuredContent as CliSetupResult
    ).cliSetup;
    expect(fromDefaultAuth.statusCommand).toBe(
      "npx -y @sequenzy/cli@latest push settings --company cmp_default_a --json"
    );
    expect(fromDefaultAuth.ios.stdinCommand).toContain(
      "--company cmp_default_a < AuthKey_KEYID.p8"
    );

    // 6. Shell-injection payloads in explicit, selected, or API-returned companyId are never interpolated.
    for (const unsafeId of [
      "c1; rm -rf /",
      "$(whoami)",
      "`id`",
      "c1' && echo pwn",
      "-c evil",
      "c1\nid",
    ]) {
      mockSelectedCompanyId.mockReturnValue(null);
      const fromUnsafeExplicit = await getCliSetup({ companyId: unsafeId });
      mockSelectedCompanyId.mockReturnValue(unsafeId);
      const fromUnsafeSelected = await getCliSetup({});
      mockSelectedCompanyId.mockReturnValue(null);
      mockApiRequest.mockResolvedValueOnce({
        success: true,
        companyId: unsafeId,
        push: {},
        message: "ok",
      });
      const fromUnsafeResponse = (
        (await handleToolCall("get_push_settings", {}))
          .structuredContent as CliSetupResult
      ).cliSetup;
      for (const setup of [
        fromUnsafeExplicit,
        fromUnsafeSelected,
        fromUnsafeResponse,
      ]) {
        const serialized = JSON.stringify(setup);
        expect(serialized).not.toContain(unsafeId);
        expect(setup.ios.command).not.toContain("--company");
        expect(setup.ios.stdinCommand).not.toContain("--company");
        expect(setup.android.command).not.toContain("--company");
        expect(setup.android.stdinCommand).not.toContain("--company");
        expect(setup.statusCommand).toBe(
          "npx -y @sequenzy/cli@latest push settings --json"
        );
      }
    }
  });

  it("passes language versions on push campaigns and sequence steps", async () => {
    const localizations = [{ locale: "de", title: "Hallo", body: "" }];
    await handleToolCall("update_push_campaign", {
      companyId: "c1",
      campaignId: "p1",
      localizations,
    });
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PATCH",
      "/api/v1/push/campaigns/p1",
      { localizations },
      "c1"
    );
    mockApiRequest.mockResolvedValueOnce({ success: true, sequence: {} });
    await handleToolCall("insert_sequence_step", {
      companyId: "c1",
      sequenceId: "s1",
      type: "push",
      title: "Hi",
      localizations,
    });
    expect(mockApiRequest).toHaveBeenLastCalledWith(
      "PUT",
      "/api/v1/sequences/s1",
      {
        insertSteps: {
          steps: [{ type: "push", title: "Hi", localizations }],
        },
      },
      "c1"
    );
  });

  it("inserts push sequence steps", async () => {
    mockApiRequest.mockResolvedValueOnce({ success: true, sequence: {} });
    const result = await handleToolCall("insert_sequence_step", {
      companyId: "c1",
      sequenceId: "s1",
      type: "push",
      afterNodeId: "n1",
      title: "Welcome",
      body: "Tap to start",
      url: "https://example.com",
      platforms: ["ios"],
    });
    expect(result.isError).toBeUndefined();
    expect(mockApiRequest).toHaveBeenCalledWith(
      "PUT",
      "/api/v1/sequences/s1",
      {
        insertSteps: {
          afterNodeId: "n1",
          steps: [
            {
              type: "push",
              title: "Welcome",
              body: "Tap to start",
              url: "https://example.com",
              platforms: ["ios"],
            },
          ],
        },
      },
      "c1"
    );
    const empty = await handleToolCall("insert_sequence_step", {
      companyId: "c1",
      sequenceId: "s1",
      type: "push",
    });
    expect(empty.isError).toBe(true);
  });
});

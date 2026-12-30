import { describe, expect, it, mock } from "bun:test";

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

const { getSegmentFilterValidationError } =
  await import("./segment-validation.js");
describe("lead scoring MCP", () => {
  it("registers input/output schemas, validates scores and sends scoped API commands", async () => {
    const config = { enabled: false, rules: [], decay: null, thresholds: [] };
    const edit = { revision: 4, config };
    for (const [name, args, path] of [
      ["get_lead_scoring", {}, ""],
      ["list_lead_destinations", {}, "/destinations"],
      ["get_lead_score", { subscriberId: "s 1" }, "/subscribers/s%201"],
      ["list_lead_score_changes", { after: 8 }, "/changes?after=8"],
      ["update_lead_scoring", edit, ""],
    ] as const) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.inputSchema.type).toBe("object");
      expect(tool?.outputSchema).toBeDefined();
      await handleToolCall(name, { ...args, companyId: "workspace" });
      const write = name === "update_lead_scoring";
      expect(mockApiRequest).toHaveBeenLastCalledWith(
        write ? "POST" : "GET",
        "/api/v1/lead-scoring" + path,
        write ? edit : undefined,
        "workspace"
      );
    }
    await handleToolCall("update_lead_scoring", { config });
    await handleToolCall("list_lead_score_changes", { after: -1 });
    expect(mockApiRequest).toHaveBeenCalledTimes(5);
    expect(
      getSegmentFilterValidationError({
        field: "leadScore",
        operator: "gte",
        value: "-10",
      })
    ).toBeNull();
    expect(
      getSegmentFilterValidationError({
        field: "leadScore",
        operator: "lt",
        value: "10.5",
      })
    ).not.toBeNull();
  });
});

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
  apiUploadRequest: async () => undefined,
  getSelectedCompanyId: () => null,
  getCompanyKeyIdentity: () => null,
  setSelectedCompanyId: () => undefined,
}));

const { handleToolCall, tools } = await import("./index.js");

describe("sequence revision tools", () => {
  beforeEach(() => {
    mockApiRequest.mockClear();
  });

  it("exposes all 9 sequence draft and version tools with plain object schemas", () => {
    const names = [
      "create_sequence_draft",
      "update_sequence_draft",
      "get_sequence_draft",
      "list_sequence_drafts",
      "apply_sequence_draft",
      "discard_sequence_draft",
      "list_sequence_versions",
      "get_sequence_version",
      "restore_sequence_version",
    ];
    for (const name of names) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool).toBeDefined();
      expect(tool?.inputSchema.type).toBe("object");
      expect(JSON.stringify(tool?.inputSchema)).not.toContain("anyOf");
    }
  });

  it("forwards includeIds and draftId query params on get_sequence_definition", async () => {
    await handleToolCall("get_sequence_definition", {
      sequenceId: "seq_1",
      includeIds: true,
      draftId: "draft_1",
      format: "raw",
      companyId: "comp_1",
    });

    expect(mockApiRequest.mock.calls[0]).toEqual([
      "GET",
      "/api/v1/sequences/seq_1/definition?format=raw&includeIds=true&draftId=draft_1",
      undefined,
      "comp_1",
    ]);
  });

  it("creates, updates, fetches, lists, applies, and discards sequence drafts", async () => {
    await handleToolCall("create_sequence_draft", {
      sequenceId: "seq_1",
      fromLive: true,
      title: "Tighten onboarding",
      summary: "Shorten day-2 wait",
      companyId: "comp_1",
    });
    expect(mockApiRequest.mock.calls[0]).toEqual([
      "POST",
      "/api/v1/sequences/seq_1/drafts",
      {
        fromLive: true,
        title: "Tighten onboarding",
        summary: "Shorten day-2 wait",
      },
      "comp_1",
    ]);

    await handleToolCall("update_sequence_draft", {
      sequenceId: "seq_1",
      draftId: "draft_1",
      definition: { name: "Onboarding", steps: [] },
      expectedDraftVersion: 2,
      rebase: true,
      format: "raw",
    });
    expect(mockApiRequest.mock.calls[1]?.slice(0, 3)).toEqual([
      "PUT",
      "/api/v1/sequences/seq_1/drafts/draft_1",
      {
        definition: { name: "Onboarding", steps: [] },
        expectedDraftVersion: 2,
        rebase: true,
        format: "raw",
      },
    ]);

    await handleToolCall("get_sequence_draft", {
      sequenceId: "seq_1",
      draftId: "draft_1",
      format: "raw",
    });
    expect(mockApiRequest.mock.calls[2]?.slice(0, 2)).toEqual([
      "GET",
      "/api/v1/sequences/seq_1/drafts/draft_1?format=raw",
    ]);

    await handleToolCall("list_sequence_drafts", {
      sequenceId: "seq_1",
      status: "open",
      includeDiscarded: true,
      limit: 10,
    });
    expect(mockApiRequest.mock.calls[3]?.slice(0, 2)).toEqual([
      "GET",
      "/api/v1/sequences/seq_1/drafts?status=open&includeDiscarded=true&limit=10",
    ]);

    await handleToolCall("apply_sequence_draft", {
      sequenceId: "seq_1",
      draftId: "draft_1",
      dryRun: true,
      confirmLiveChange: true,
      overwriteConflicts: false,
    });
    expect(mockApiRequest.mock.calls[4]?.slice(0, 3)).toEqual([
      "POST",
      "/api/v1/sequences/seq_1/drafts/draft_1/apply",
      {
        dryRun: true,
        confirmLiveChange: true,
        overwriteConflicts: false,
      },
    ]);

    await handleToolCall("discard_sequence_draft", {
      sequenceId: "seq_1",
      draftId: "draft_1",
    });
    expect(mockApiRequest.mock.calls[5]?.slice(0, 3)).toEqual([
      "POST",
      "/api/v1/sequences/seq_1/drafts/draft_1/discard",
      {},
    ]);
  });

  it("lists, fetches, and restores sequence versions", async () => {
    await handleToolCall("list_sequence_versions", {
      sequenceId: "seq_1",
      limit: 20,
    });
    expect(mockApiRequest.mock.calls[0]?.slice(0, 2)).toEqual([
      "GET",
      "/api/v1/sequences/seq_1/versions?limit=20",
    ]);

    await handleToolCall("get_sequence_version", {
      sequenceId: "seq_1",
      versionId: "ver_1",
      format: "raw",
    });
    expect(mockApiRequest.mock.calls[1]?.slice(0, 2)).toEqual([
      "GET",
      "/api/v1/sequences/seq_1/versions/ver_1?format=raw",
    ]);

    await handleToolCall("restore_sequence_version", {
      sequenceId: "seq_1",
      versionId: "ver_1",
      asDraft: false,
      confirmLiveChange: true,
    });
    expect(mockApiRequest.mock.calls[2]?.slice(0, 3)).toEqual([
      "POST",
      "/api/v1/sequences/seq_1/versions/ver_1/restore",
      {
        asDraft: false,
        confirmLiveChange: true,
      },
    ]);
  });

  it("validates create_sequence_draft inputs before hitting the API", async () => {
    const missing = await handleToolCall("create_sequence_draft", {
      sequenceId: "seq_1",
    });
    expect(JSON.stringify(missing)).toContain(
      "create_sequence_draft requires either definition or fromLive: true"
    );
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

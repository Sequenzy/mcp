import { beforeEach, describe, expect, it, mock } from "bun:test";

const mockApiRequest = mock(async (..._args: unknown[]): Promise<unknown> => ({
  enrollments: [],
}));

await mock.module("../runtime.js", () => ({
  areLocalFileUploadsEnabled: () => false,
  apiRequest: mockApiRequest,
  apiUploadRequest: async () => undefined,
  getSelectedCompanyId: () => "company_123",
  getCompanyKeyIdentity: () => null,
  setSelectedCompanyId: () => undefined,
}));

const { handleToolCall, tools } = await import("./index.js");
const { withOpenAiDefaultArguments } = await import("./openai-profile.js");
const { getToolsForProfile } = await import("./profiles.js");

function inputProperty(
  profile: "standard" | "openai",
  toolName: string,
  property: string
) {
  const tool = getToolsForProfile(tools, profile).find(
    (candidate) => candidate.name === toolName
  );
  return tool?.inputSchema.properties?.[property];
}

function requestedPath(): string {
  return String(mockApiRequest.mock.calls.at(-1)?.[1]);
}

beforeEach(() => {
  mockApiRequest.mockClear();
});

// OpenAI holds a published tool whose definition changes until it reviews it
// again, so these must stay byte-identical to the approved plugin 1.0.4 text.
describe("OpenAI-approved tool definitions", () => {
  it("lists list_email_sends bounceType exactly as approved", () => {
    expect(inputProperty("openai", "list_email_sends", "bounceType")).toEqual({
      type: "string",
      description: "Bounce type: Permanent or Transient.",
    });
    expect(
      JSON.stringify(
        inputProperty("standard", "list_email_sends", "bounceType")
      )
    ).toContain("Blocked");
  });

  it("lists list_sequence_enrollments status exactly as approved", () => {
    expect(
      inputProperty("openai", "list_sequence_enrollments", "status")
    ).toEqual({
      type: "array",
      items: {
        type: "string",
        enum: ["active", "waiting", "completed", "failed", "cancelled"],
      },
      description:
        "Enrollment statuses to include. Defaults to active and waiting, which is every contact still moving through the sequence.",
    });
    expect(
      JSON.stringify(
        inputProperty("standard", "list_sequence_enrollments", "status")
      )
    ).toContain("paused");
  });

  it("keeps create_sequence and update_sequence on their approved OpenAI fields", () => {
    const heldFields = [
      "publicName",
      "sequenceUnsubscribeRedirectUrl",
      "sendToNotSubscribed",
      "fieldName",
      "fieldOperator",
      "fieldValue",
      "fieldValues",
      "fieldFromValue",
    ];
    for (const toolName of ["create_sequence", "update_sequence"] as const) {
      const openAiTrigger = inputProperty("openai", toolName, "trigger") as {
        enum?: string[];
        description?: string;
      };
      const standardTrigger = inputProperty(
        "standard",
        toolName,
        "trigger"
      ) as {
        enum?: string[];
      };

      expect(openAiTrigger.enum).not.toContain("field_changed");
      expect(standardTrigger.enum).toContain("field_changed");
      expect(openAiTrigger.description).toContain(
        "Use only ordinary business, contact, marketing, and commerce data."
      );

      for (const field of heldFields) {
        expect(inputProperty("openai", toolName, field)).toBeUndefined();
        expect(inputProperty("standard", toolName, field)).toBeDefined();
      }
      if (toolName === "update_sequence") {
        expect(
          inputProperty("openai", toolName, "clearPublicName")
        ).toBeUndefined();
        expect(
          inputProperty("standard", toolName, "clearPublicName")
        ).toBeDefined();
        const openAiUpdateTool = getToolsForProfile(tools, "openai").find(
          (candidate) => candidate.name === "update_sequence"
        );
        expect(openAiUpdateTool?.description).not.toContain("publicName");
      }

      // Approved trigger keeps the full notice and subsequent data-bearing
      // fields continue deduplicating against `trigger`.
      const openAiTool = getToolsForProfile(tools, "openai").find(
        (candidate) => candidate.name === toolName
      );
      const serialized = JSON.stringify(openAiTool?.inputSchema);
      const fullNoticeCount =
        serialized.split(
          "Use only ordinary business, contact, marketing, and commerce data."
        ).length - 1;
      expect(fullNoticeCount).toBe(1);
    }
  });

  it("scans fieldFromValue as data-bearing on the OpenAI surface", async () => {
    const result = await handleToolCall(
      "create_sequence",
      {
        name: "Bad",
        trigger: "contact_added",
        fieldFromValue: "Diagnosis: Type 2 diabetes",
      },
      { profile: "openai" }
    );
    expect(result.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe("OpenAI default arguments", () => {
  it("lists only active and waiting enrollments when status is omitted", async () => {
    const result = await handleToolCall(
      "list_sequence_enrollments",
      { sequenceId: "seq_1" },
      { profile: "openai" }
    );

    expect(result.isError).not.toBe(true);
    expect(requestedPath()).toBe(
      "/api/v1/sequences/seq_1/enrollments?status=active%2Cwaiting"
    );
  });

  it("keeps an explicit status on the OpenAI surface", async () => {
    await handleToolCall(
      "list_sequence_enrollments",
      { sequenceId: "seq_1", status: ["completed"] },
      { profile: "openai" }
    );

    expect(requestedPath()).toBe(
      "/api/v1/sequences/seq_1/enrollments?status=completed"
    );
  });

  it("leaves the standard surface on the API default", async () => {
    await handleToolCall(
      "list_sequence_enrollments",
      { sequenceId: "seq_1" },
      { profile: "standard" }
    );

    expect(requestedPath()).toBe("/api/v1/sequences/seq_1/enrollments");
  });

  it("returns arguments unchanged for tools without defaults", () => {
    const args = { sequenceId: "seq_1" };
    expect(withOpenAiDefaultArguments("list_email_sends", args)).toBe(args);
    const explicit = { status: ["failed"] };
    expect(
      withOpenAiDefaultArguments("list_sequence_enrollments", explicit)
    ).toBe(explicit);
  });
});

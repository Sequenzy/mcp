import { beforeEach, describe, expect, it, mock } from "bun:test";

type ApiRequestMock = (
  method: string,
  path: string,
  body?: unknown,
  companyId?: string
) => Promise<unknown>;

const mockApiRequest = mock<ApiRequestMock>(async () => {
  throw new Error("apiRequest should not be called");
});

await mock.module("../runtime.js", () => ({
  areLocalFileUploadsEnabled: () => false,
  apiRequest: mockApiRequest,
  apiUploadRequest: mock(async () => {
    throw new Error("apiUploadRequest should not be called");
  }),
  getSelectedCompanyId: () => null,
  getCompanyKeyIdentity: () => null,
  setSelectedCompanyId: mock(),
}));

const { handleToolCall, tools } = await import("./index.js");

interface PropertySchema {
  type?: string | string[];
  enum?: string[];
  items?: { properties?: Record<string, PropertySchema> };
}

function findProperties(name: string): Record<string, PropertySchema> {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`${name} is not registered`);
  const schema = tool.inputSchema as {
    type: string;
    properties: Record<string, PropertySchema>;
  };
  expect(schema.type).toBe("object");
  expect(JSON.stringify(schema)).not.toContain('"anyOf"');
  return schema.properties;
}

describe("alternative sequence triggers", () => {
  beforeEach(() => {
    mockApiRequest.mockReset();
    mockApiRequest.mockResolvedValue({
      success: true,
      sequence: { id: "seq_123", status: "draft" },
    });
  });

  it.each(["create_sequence", "update_sequence"])(
    "declares and sends rules with %s",
    async (name) => {
      const schema = findProperties(name)["additionalTriggers"];
      expect(schema?.items?.properties?.["triggerType"]?.enum).toEqual([
        "event_received",
        "tag_added",
        "contact_added",
        "field_changed",
        "segment_entered",
        "segment_exited",
        "inactivity",
        "frequency",
      ]);
      const trigger = {
        trigger: "inbound_webhook",
        eventName: "incoming",
        additionalTriggers: [
          { triggerType: "event_received", eventName: "signup" },
          { triggerType: "tag_added", tagName: "trial" },
          { triggerType: "contact_added", listScope: "any_list" },
          {
            triggerType: "field_changed",
            fieldName: "plan",
            fieldValue: "pro",
          },
        ],
      };
      const result = await handleToolCall(name, {
        companyId: "comp_123",
        ...trigger,
        ...(name === "create_sequence"
          ? { name: "Welcome" }
          : { sequenceId: "seq_123" }),
      });
      expect(result.isError).toBeUndefined();
      expect(mockApiRequest.mock.calls[0]?.[2]).toMatchObject(trigger);
    }
  );

  it("does not default an omitted primary to every new contact", async () => {
    const result = await handleToolCall("create_sequence", {
      companyId: "comp_123",
      name: "Welcome",
      additionalTriggers: [{ triggerType: "tag_added", tagName: "vip" }],
    });
    expect(result.isError).toBe(true);
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

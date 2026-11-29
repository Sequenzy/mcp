import type { Tool } from "../../mcp-types.js";

const companyId = {
  type: "string" as const,
  description: "Company ID override.",
};
const operationId = {
  type: "string" as const,
  description: "Operation ID.",
};

export const subscriberOperationToolDefinitions: Tool[] = [
  {
    name: "start_subscriber_operation",
    description:
      "Background add_tags or update_attributes for a filtered audience. Poll get/list_subscriber_operation. Reuse requestKey on retry (changed inputs: 409). Needs subscribers:tag (+tags:write for new tags) or subscribers:write; automations:trigger if triggerAutomations is true.",
    inputSchema: {
      type: "object",
      properties: {
        companyId,
        kind: {
          type: "string",
          enum: ["add_tags", "update_attributes"],
          description: "Operation kind.",
        },
        requestKey: {
          type: "string",
          description: "Idempotency key.",
        },
        audience: {
          type: "object",
          description: "Omit for all contacts. Use root or filters.",
          properties: {
            subscriberIds: {
              type: "array",
              items: { type: "string" },
              description: "Up to 1,000 IDs.",
            },
            filters: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  field: { type: "string" },
                  operator: { type: "string" },
                  value: { type: "string" },
                },
                required: ["id", "field", "operator", "value"],
              },
            },
            root: {
              type: "object",
              properties: {
                kind: { type: "string" },
                id: { type: "string" },
                joinOperator: { type: "string" },
                children: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {},
                    additionalProperties: true,
                  },
                },
              },
              description: "Filter group (max depth 8).",
            },
            filterJoinOperator: { type: "string", enum: ["and", "or"] },
            activeOnly: { type: "boolean" },
            search: { type: "string" },
            listId: { type: "string" },
          },
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "add_tags: 1-25 tags.",
        },
        attributes: {
          type: "object",
          properties: {},
          additionalProperties: true,
          description:
            "update_attributes: 1-50 custom attributes (JSON values or null to clear).",
        },
        onlyIfMissing: {
          type: "boolean",
          description: "update_attributes: skip set values; default false.",
        },
        triggerAutomations: {
          type: "boolean",
          description: "Default false.",
        },
      },
      required: ["kind", "requestKey"],
    },
  },
  {
    name: "list_subscriber_operations",
    description: "List 20 recent background contact operations.",
    inputSchema: { type: "object", properties: { companyId } },
  },
  {
    name: "get_subscriber_operation",
    description: "Read background operation progress and failures.",
    inputSchema: {
      type: "object",
      properties: { companyId, operationId },
      required: ["operationId"],
    },
  },
  {
    name: "cancel_subscriber_operation",
    description:
      "Stop future pages of a queued/running operation. Applied changes stay.",
    inputSchema: {
      type: "object",
      properties: { companyId, operationId },
      required: ["operationId"],
    },
  },
];

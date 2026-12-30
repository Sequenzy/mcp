import type { Tool } from "../../mcp-types.js";

const companyId = {
  type: "string",
  description:
    "Company ID. If not provided, uses the currently selected company.",
};
const text = { type: "string" };
const integer = { type: "integer" };
const nullableId = {
  type: ["string", "null"],
  description: "Choose from list_lead_destinations. Null disables this action.",
};

export const scoringToolDefinitions: Tool[] = [
  {
    name: "get_lead_scoring",
    description:
      "Read rules, revision and an unsaved starter preset at revision zero.",
    inputSchema: { type: "object", properties: { companyId } },
  },
  {
    name: "list_lead_destinations",
    description:
      "List verified teammates and active manual sequences for qualification.",
    inputSchema: { type: "object", properties: { companyId } },
  },
  {
    name: "get_lead_score",
    description:
      "Read a contact’s score, stages, profile matches and last 25 changes.",
    inputSchema: {
      type: "object",
      properties: { companyId, subscriberId: text },
      required: ["subscriberId"],
    },
  },
  {
    name: "list_lead_score_changes",
    description:
      "Read up to 100 score and stage changes. Resume with nextCursor as after.",
    inputSchema: {
      type: "object",
      properties: { companyId, after: { type: "integer", minimum: 0 } },
    },
  },
  {
    name: "update_lead_scoring",
    description:
      "Replace the complete workspace scoring model after approval. Re-read on stale revision. Active manual sequences can message customers. Use null destinations for scoring alone.",
    inputSchema: {
      type: "object",
      properties: {
        companyId,
        revision: { type: "integer", minimum: 0 },
        config: {
          type: "object",
          required: ["enabled", "rules", "thresholds", "decay"],
          properties: {
            enabled: { type: "boolean" },
            rules: {
              type: "array",
              maxItems: 50,
              items: {
                type: "object",
                required: ["type", "name", "points"],
                properties: {
                  type: {
                    type: "string",
                    enum: ["event", "engagement", "profile"],
                  },
                  name: {
                    type: "string",
                    description:
                      "Exact event name, email.opened or email.clicked for engagement, or profile field name.",
                  },
                  points: {
                    type: "integer",
                    minimum: -10000,
                    maximum: 10000,
                    description: "Nonzero signed points.",
                  },
                  operator: {
                    type: "string",
                    enum: ["equals", "contains", "gte", "lte", "exists"],
                    description: "Required for profile only.",
                  },
                  value: {
                    type: "string",
                    description:
                      "Required for profile only. Empty string for exists.",
                  },
                },
              },
            },
            decay: {
              type: ["object", "null"],
              description:
                "Remove points every idle interval down to zero. Null disables.",
              properties: { days: integer, points: integer },
              required: ["days", "points"],
            },
            thresholds: {
              type: "array",
              maxItems: 10,
              items: {
                type: "object",
                properties: {
                  name: text,
                  score: integer,
                  sequenceId: nullableId,
                  notifyUserId: nullableId,
                },
                required: ["name", "score", "sequenceId", "notifyUserId"],
              },
            },
          },
        },
      },
      required: ["revision", "config"],
    },
  },
];

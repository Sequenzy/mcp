import type { Tool } from "../../mcp-types.js";

const fieldMappingSchema = {
  type: "object" as const,
  properties: {
    email: { type: "string" as const },
    emailFallbacks: {
      type: "array" as const,
      items: { type: "string" as const },
      maxItems: 5,
      description:
        "Optional fallback dot-paths tried in order when the primary email path is missing or invalid.",
    },
    firstName: { type: "string" as const },
    lastName: { type: "string" as const },
    properties: {
      type: "object" as const,
      additionalProperties: { type: "string" as const },
    },
    eventNamePath: {
      type: "string" as const,
      description:
        "Optional payload dot-path whose scalar value derives the emitted event name (<prefix>.<value>).",
    },
    eventNamePrefix: {
      type: "string" as const,
      description:
        "Optional prefix for derived event names. Defaults to the webhook's base eventName.",
    },
    passthroughPayload: {
      type: "boolean" as const,
      description:
        "When true (default when omitted), sanitized payload fields up to 4 segments deep and 16 KiB are passed through as trigger data alongside explicit properties aliases.",
    },
  },
  required: ["email"],
  additionalProperties: false,
};

export const inboundWebhookToolDefinitions: Tool[] = [
  {
    name: "list_inbound_webhooks",
    description:
      "List workspace inbound webhooks (both standalone and sequence-attached) with setup status, enabled state, masked secret prefix, last received time, and attached sequence summary. Secret ingest URLs are omitted; call get_inbound_webhook (requires webhooks:write) to read a full URL.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "create_inbound_webhook",
    description:
      "Create a standalone workspace inbound webhook URL that turns incoming HTTP payloads from external apps into Sequenzy contacts and events. Optionally pass integrationSlug and integrationEventKey (for example cal-com / booking_created) to apply preset mapping defaults. Returns the live ingest URL.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        name: {
          type: "string",
          description: "Display name for this inbound webhook.",
        },
        eventName: {
          type: "string",
          description:
            "Base event name emitted when payloads arrive (optional when using a preset that provides a default).",
        },
        integrationSlug: {
          type: "string",
          description:
            "Optional catalog preset slug (e.g. cal-com, typeform, calendly).",
        },
        integrationEventKey: {
          type: "string",
          description:
            "Optional catalog preset event key (e.g. all_events). Requires integrationSlug.",
        },
        fieldMapping: fieldMappingSchema,
        samplePayload: {
          type: "object",
          description: "Optional representative raw webhook payload.",
          additionalProperties: true,
        },
        isEnabled: {
          type: "boolean",
          description:
            "Whether incoming payloads are processed (defaults to true).",
        },
        optInMode: {
          type: "string",
          enum: ["default", "confirmed", "not_subscribed"],
          description:
            "Opt-in behavior for brand-new contacts created by this webhook. 'default' follows workspace double opt-in; 'confirmed' subscribes brand-new contacts immediately without double opt-in (never reactivating existing unsubscribed/bounced contacts); 'not_subscribed' creates brand-new contacts as not_subscribed without sending double opt-in emails, joining default lists, or triggering contact_added automations. Defaults to 'default'.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "get_inbound_webhook",
    description:
      "Read one workspace inbound webhook, including its ingest URL, field mapping, sample payload, mappingCheck, and attached sequence summary.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        webhookId: {
          type: "string",
          description: "Inbound webhook ID.",
        },
      },
      required: ["webhookId"],
      additionalProperties: false,
    },
  },
  {
    name: "update_inbound_webhook",
    description:
      "Update a workspace inbound webhook's name, base eventName (standalone webhooks only; attached webhooks return 409), isEnabled pause/resume toggle, fieldMapping, or samplePayload. Paused webhooks return HTTP 200 to external senders without creating contacts or triggering events.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        webhookId: {
          type: "string",
          description: "Inbound webhook ID.",
        },
        name: {
          type: "string",
          description: "New display name.",
        },
        eventName: {
          type: "string",
          description:
            "New base event name (only allowed for standalone webhooks).",
        },
        isEnabled: {
          type: "boolean",
          description:
            "Set false to pause ingestion (returns 200 skipped) or true to resume.",
        },
        optInMode: {
          type: "string",
          enum: ["default", "confirmed", "not_subscribed"],
          description:
            "Opt-in behavior for brand-new contacts created by this webhook. Use 'default' to follow workspace double opt-in, 'confirmed' to skip double opt-in for trusted purchase/signup webhooks, or 'not_subscribed' to record contacts without subscribing them or sending confirmation emails.",
        },
        fieldMapping: fieldMappingSchema,
        samplePayload: {
          type: "object",
          description: "Representative raw webhook payload for mapping setup.",
          additionalProperties: true,
        },
        clearFieldMapping: {
          type: "boolean",
          description:
            "Set true to clear the saved mapping and return the webhook to pending_setup.",
        },
        clearSamplePayload: {
          type: "boolean",
          description: "Set true to clear the saved sample payload.",
        },
      },
      required: ["webhookId"],
      additionalProperties: false,
    },
  },
  {
    name: "rotate_inbound_webhook_secret",
    description:
      "Rotate a workspace inbound webhook's secret and return a new ingest URL. The previous URL stops working immediately.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        webhookId: {
          type: "string",
          description: "Inbound webhook ID.",
        },
      },
      required: ["webhookId"],
      additionalProperties: false,
    },
  },
  {
    name: "detach_inbound_webhook",
    description:
      "Detach a sequence-attached inbound webhook so it becomes a standalone workspace webhook with the exact same ingest URL, and convert the host sequence's trigger node to an event_received trigger listening to the webhook's base eventName. Requires both webhooks:write and sequences:write. Idempotent if already standalone.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        webhookId: {
          type: "string",
          description: "Inbound webhook ID to detach.",
        },
      },
      required: ["webhookId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_inbound_webhook_deliveries",
    description:
      "List recent inbound webhook delivery logs (last 14 days) for debugging payloads, extracted emails, derived event names, and processing errors. Does not expose the webhook secret URL.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        webhookId: {
          type: "string",
          description: "Inbound webhook ID.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum deliveries to return (default 25, max 100).",
        },
        status: {
          type: "string",
          enum: ["processed", "captured_sample", "skipped_paused", "failed"],
          description: "Optional delivery status filter.",
        },
      },
      required: ["webhookId"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_inbound_webhook",
    description:
      "Permanently delete a standalone inbound webhook so its URL returns 404. Fails with 409 if the webhook is still attached to a sequence trigger; change the trigger or delete the sequence first, or pause the webhook with update_inbound_webhook (isEnabled: false) instead.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        webhookId: {
          type: "string",
          description: "Inbound webhook ID to delete.",
        },
      },
      required: ["webhookId"],
      additionalProperties: false,
    },
  },
];

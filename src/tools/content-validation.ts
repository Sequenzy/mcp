import {
  validateHtmlOrBlocksArgs,
  validateLabelsArg,
} from "./argument-validation.js";
import { isRecord, optionalString } from "./common-primitives.js";
import {
  discountMergeTagsHint,
  sequenceEmailBlocksDescription,
  sequenceWaitUntilKeyDateSchema,
  sequenceWaitUntilSchema,
  sequenceWaitUntilWeekdaySchema,
  sequenceDelaySchema,
} from "./descriptions.js";

export function validateCreateCampaignContentArgs(
  args: Record<string, unknown>
): void {
  validateHtmlOrBlocksArgs("create_campaign", args);
  validateLabelsArg("create_campaign", args);

  const hasPrompt = optionalString(args, "prompt") !== undefined;
  const hasHtml = args.html !== undefined;
  const hasBlocks = args.blocks !== undefined;
  const hasTemplate = args.templateId !== undefined;

  if (args.prompt !== undefined && !hasPrompt) {
    throw new Error("`prompt` cannot be empty when calling `create_campaign`.");
  }

  if (hasPrompt && (hasHtml || hasBlocks || hasTemplate)) {
    throw new Error(
      "Provide either `prompt`, `html`, `blocks`, or `templateId` when calling `create_campaign`, not multiple content sources."
    );
  }

  if (!hasPrompt && (args.style !== undefined || args.tone !== undefined)) {
    throw new Error(
      "`style` and `tone` can only be used with `prompt` when calling `create_campaign`."
    );
  }

  validateEmailPresetArg("create_campaign", args);

  if (!hasPrompt && optionalString(args, "subject") === undefined) {
    throw new Error(
      "`subject` is required unless `prompt` is provided when calling `create_campaign`."
    );
  }
}

export function validateEmailPresetArg(
  toolName: string,
  args: Record<string, unknown>
): void {
  if (args.emailPreset === undefined) {
    return;
  }

  if (args.emailPreset !== "branded" && args.emailPreset !== "minimal") {
    throw new Error(
      `\`emailPreset\` must be branded or minimal when calling \`${toolName}\`.`
    );
  }

  if (args.html !== undefined) {
    throw new Error(
      `\`emailPreset\` is only supported for native Sequenzy blocks and cannot be combined with \`html\` when calling \`${toolName}\`.`
    );
  }
}

export function validateCreateTemplateContentArgs(
  args: Record<string, unknown>
): void {
  validateHtmlOrBlocksArgs("create_template", args);
  validateLabelsArg("create_template", args);
  const hasPrompt = optionalString(args, "prompt") !== undefined;
  const sources = [
    hasPrompt,
    args.html !== undefined,
    args.blocks !== undefined,
  ].filter(Boolean).length;
  if (args.prompt !== undefined && !hasPrompt) {
    throw new Error("`prompt` cannot be empty when calling `create_template`.");
  }
  if (sources !== 1) {
    throw new Error(
      "Provide exactly one of `prompt`, `html`, or `blocks` when calling `create_template`."
    );
  }
  if (!hasPrompt && (args.style !== undefined || args.tone !== undefined)) {
    throw new Error(
      "`style` and `tone` can only be used with `prompt` when calling `create_template`."
    );
  }
  if (!hasPrompt && optionalString(args, "subject") === undefined) {
    throw new Error(
      "`subject` is required unless `prompt` is provided when calling `create_template`."
    );
  }
}

const MAX_CAMPAIGN_RECIPIENT_LIMIT = 10_000_000;

export function validateCampaignDeliveryPacingArgs(
  toolName: "update_campaign" | "schedule_campaign" | "send_campaign",
  args: Record<string, unknown>
): void {
  if (
    args.sendTimeOptimization !== undefined &&
    typeof args.sendTimeOptimization !== "boolean"
  ) {
    throw new Error(
      `\`sendTimeOptimization\` must be a boolean when calling \`${toolName}\`.`
    );
  }

  if (args.sendTimeWindowHours !== undefined) {
    if (
      typeof args.sendTimeWindowHours !== "number" ||
      !Number.isInteger(args.sendTimeWindowHours) ||
      args.sendTimeWindowHours < 1 ||
      args.sendTimeWindowHours > 24
    ) {
      throw new Error(
        `\`sendTimeWindowHours\` must be an integer between 1 and 24 when calling \`${toolName}\`.`
      );
    }
  }

  if (
    args.maxRecipients !== undefined &&
    args.maxRecipients !== null &&
    (typeof args.maxRecipients !== "number" ||
      !Number.isInteger(args.maxRecipients) ||
      args.maxRecipients < 1 ||
      args.maxRecipients > MAX_CAMPAIGN_RECIPIENT_LIMIT)
  ) {
    throw new Error(
      `\`maxRecipients\` must be an integer between 1 and 10,000,000, or null to remove the limit, when calling \`${toolName}\`.`
    );
  }
}

export function validateSendCampaignArgs(args: Record<string, unknown>): void {
  if (optionalString(args, "campaignId") === undefined) {
    throw new Error("`campaignId` is required when calling `send_campaign`.");
  }

  if (args.targetLists !== undefined && !isRecord(args.targetLists)) {
    throw new Error(
      "`targetLists` must be an object when calling `send_campaign`."
    );
  }

  if (args.listIds !== undefined && args.targetLists !== undefined) {
    throw new Error(
      "Provide either `listIds` or `targetLists` when calling `send_campaign`, not both."
    );
  }

  if (
    args.listIds !== undefined &&
    (!Array.isArray(args.listIds) ||
      args.listIds.length === 0 ||
      args.listIds.some((listId) => typeof listId !== "string"))
  ) {
    throw new Error(
      "`listIds` must be a non-empty array of list ID strings when calling `send_campaign`."
    );
  }

  validateCampaignDeliveryPacingArgs("send_campaign", args);

  if (args.spreadOverHours !== undefined && args.spreadOverHours !== null) {
    if (
      typeof args.spreadOverHours !== "number" ||
      !Number.isInteger(args.spreadOverHours) ||
      args.spreadOverHours < 1 ||
      args.spreadOverHours > 72
    ) {
      throw new Error(
        "`spreadOverHours` must be an integer between 1 and 72 when calling `send_campaign`."
      );
    }
  }
}

export function validateScheduleCampaignArgs(
  args: Record<string, unknown>
): void {
  if (optionalString(args, "scheduledAt") === undefined) {
    throw new Error(
      "`scheduledAt` is required when calling `schedule_campaign`."
    );
  }

  if (args.targetLists !== undefined && !isRecord(args.targetLists)) {
    throw new Error(
      "`targetLists` must be an object when calling `schedule_campaign`."
    );
  }

  if (args.listIds !== undefined && args.targetLists !== undefined) {
    throw new Error(
      "Provide either `listIds` or `targetLists` when calling `schedule_campaign`, not both."
    );
  }

  if (
    args.listIds !== undefined &&
    (!Array.isArray(args.listIds) ||
      args.listIds.length === 0 ||
      args.listIds.some((listId) => typeof listId !== "string"))
  ) {
    throw new Error(
      "`listIds` must be a non-empty array of list ID strings when calling `schedule_campaign`."
    );
  }

  validateCampaignDeliveryPacingArgs("schedule_campaign", args);

  if (args.spreadOverHours !== undefined) {
    if (
      typeof args.spreadOverHours !== "number" ||
      !Number.isInteger(args.spreadOverHours) ||
      args.spreadOverHours < 1 ||
      args.spreadOverHours > 72
    ) {
      throw new Error(
        "`spreadOverHours` must be an integer between 1 and 72 when calling `schedule_campaign`."
      );
    }
  }

  if (
    args.sendInRecipientTimezone !== undefined &&
    typeof args.sendInRecipientTimezone !== "boolean"
  ) {
    throw new Error(
      "`sendInRecipientTimezone` must be a boolean when calling `schedule_campaign`."
    );
  }

  if (
    args.scheduledTimezone !== undefined &&
    (typeof args.scheduledTimezone !== "string" ||
      args.scheduledTimezone.trim() === "")
  ) {
    throw new Error(
      "`scheduledTimezone` must be a non-empty IANA timezone string (e.g. America/New_York) when calling `schedule_campaign`."
    );
  }

  if (
    args.sendInRecipientTimezone === true &&
    args.scheduledTimezone === undefined
  ) {
    throw new Error(
      "`scheduledTimezone` is required when `sendInRecipientTimezone` is true - it is the IANA zone the scheduledAt wall-clock time refers to."
    );
  }

  if (
    args.recurringInterval !== undefined &&
    args.recurringInterval !== "weekly" &&
    args.recurringInterval !== "monthly"
  ) {
    throw new Error(
      "`recurringInterval` must be 'weekly' or 'monthly' when calling `schedule_campaign`."
    );
  }
}

export function buildLandingPageUpdateBody(
  toolName: string,
  args: Record<string, unknown>,
  options: { requireUpdate: boolean }
): Record<string, unknown> {
  const allowedKeys = new Set([
    "companyId",
    "landingPageId",
    "name",
    "slug",
    "content",
  ]);
  const unsupportedKeys = Object.keys(args).filter(
    (key) => !allowedKeys.has(key)
  );

  if (unsupportedKeys.length > 0) {
    throw new Error(
      `\`${toolName}\` accepts only \`name\`, \`slug\`, and \`content\` update fields. Unsupported field${unsupportedKeys.length === 1 ? "" : "s"}: ${unsupportedKeys.map((key) => `\`${key}\``).join(", ")}.`
    );
  }

  if (
    options.requireUpdate &&
    args.name === undefined &&
    args.slug === undefined &&
    args.content === undefined
  ) {
    throw new Error(
      `Provide at least one of \`name\`, \`slug\`, or \`content\` when calling \`${toolName}\`.`
    );
  }

  return {
    ...(args.name !== undefined && { name: args.name }),
    ...(args.slug !== undefined && { slug: args.slug }),
    ...(args.content !== undefined && { content: args.content }),
  };
}

export function buildLandingPageDomainSettingsBody(
  args: Record<string, unknown>
): Record<string, unknown> {
  const allowedKeys = new Set([
    "companyId",
    "domain",
    "landingPageId",
    "verify",
  ]);
  const unsupportedKeys = Object.keys(args).filter(
    (key) => !allowedKeys.has(key)
  );

  if (unsupportedKeys.length > 0) {
    throw new Error(
      `\`update_landing_page_domain_settings\` accepts only \`landingPageId\`, \`domain\`, and \`verify\`. Unsupported field${unsupportedKeys.length === 1 ? "" : "s"}: ${unsupportedKeys.map((key) => `\`${key}\``).join(", ")}.`
    );
  }

  if (args.domain === undefined && args.verify !== true) {
    throw new Error(
      "Provide `domain` or `verify: true` when calling `update_landing_page_domain_settings`."
    );
  }

  return {
    ...(args.domain !== undefined && { domain: args.domain }),
    ...(typeof args.verify === "boolean" && { verify: args.verify }),
  };
}

export function validateCreateTransactionalContentArgs(
  args: Record<string, unknown>
): void {
  validateHtmlOrBlocksArgs("create_transactional_email", args);

  const hasPrompt = optionalString(args, "prompt") !== undefined;
  const hasHtml = args.html !== undefined;
  const hasBlocks = args.blocks !== undefined;

  if (args.prompt !== undefined && !hasPrompt) {
    throw new Error(
      "`prompt` cannot be empty when calling `create_transactional_email`."
    );
  }

  if (hasPrompt && (hasHtml || hasBlocks)) {
    throw new Error(
      "Provide either `prompt`, `html`, or `blocks` when calling `create_transactional_email`, not multiple content sources."
    );
  }

  if (!hasPrompt && (args.style !== undefined || args.tone !== undefined)) {
    throw new Error(
      "`style` and `tone` can only be used with `prompt` when calling `create_transactional_email`."
    );
  }

  if (!hasPrompt && !hasHtml && !hasBlocks) {
    throw new Error(
      "Provide either `prompt`, `html`, or `blocks` when calling `create_transactional_email`."
    );
  }

  if (!hasPrompt && optionalString(args, "subject") === undefined) {
    throw new Error(
      "`subject` is required unless `prompt` is provided when calling `create_transactional_email`."
    );
  }
}

export const subscriberUpdateConfigSchema = {
  type: "object",
  description:
    "Update Subscriber config. firstName, lastName, and customAttributeUpdates values may use trigger-event merge tags such as {{event.plan}}. Number and boolean values must be a literal or one standalone merge tag and are coerced after resolution.",
  properties: {
    label: { type: "string" },
    firstName: {
      type: ["string", "null"],
      description: "First name literal or merge tag; null clears the field.",
    },
    lastName: {
      type: ["string", "null"],
      description: "Last name literal or merge tag; null clears the field.",
    },
    status: {
      type: "string",
      enum: ["active", "unsubscribed", "bounced"],
    },
    customAttributeUpdates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          value: {
            type: ["string", "number", "boolean", "null"],
            description:
              "Literal scalar, null to delete, or a standalone merge tag such as {{event.plan}}, {{event.amount}}, or {{event.active}}.",
          },
          valueType: {
            type: "string",
            enum: ["text", "number", "boolean"],
          },
        },
        required: ["name", "value"],
      },
    },
  },
  additionalProperties: true,
};

export const sequencePathStepConfigSchema = {
  type: "object",
  description:
    "Config for advanced nodeType steps. Required fields depend on nodeType: action_add_tag and action_remove_tag need tagId or tagName; action_add_to_list and action_remove_from_list need listId; action_update_attributes uses the Update Subscriber fields (firstName, lastName, status, customAttributeUpdates) and may use trigger-event merge tags; logic_wait_for_event needs eventName plus optional timeoutDays and timeoutAction; logic_wait_until needs conditions, optional conditionLogic/timeout/timeoutAction; logic_condition needs conditionType plus that condition's resource field; action_webhook needs an HTTPS url plus optional method, headers, body, resultKey, and onError; action_ai generates short per-contact fragments (a sentence or two each) that later email steps insert with {{ai.KEY.field}} merge tags, not whole emails, and needs prompt, resultKey, and outputFields plus optional includeTags, includeEventProperties, includeRecentEvents, recentEventLimit, includeAttributes, and onError; logic_delay uses delayDays/delayHours/delayMinutes. Fields that do not apply to the node type are dropped.",
  properties: {
    ...subscriberUpdateConfigSchema.properties,
    tagId: {
      type: "string",
      description:
        "action_add_tag / action_remove_tag: tag ID. Pass a name in tagName instead, because tag actions resolve tagId by ID only. has_tag / does_not_have_tag also accept a tag name here. Missing tag definitions are created automatically.",
    },
    tagName: {
      type: "string",
      description:
        "action_add_tag / action_remove_tag / has_tag / does_not_have_tag: tag name. Use instead of tagId when you only know the name.",
    },
    listId: {
      type: "string",
      description:
        "action_add_to_list / action_remove_from_list / in_list: list ID. It must match an existing list in this company; listName is filled in for you.",
    },
    listName: {
      type: "string",
      description: "Optional cached list display name for list actions.",
    },
    eventName: {
      type: "string",
      description:
        "logic_wait_for_event and event_received conditions: event to wait for or check, for example email.replied.",
    },
    timeoutDays: {
      type: "number",
      description:
        "logic_wait_for_event: maximum wait in whole days from 1 to 365. Defaults to 7.",
    },
    timeoutAction: {
      type: "string",
      enum: ["continue", "exit"],
      description:
        "logic_wait_for_event: continue to the next node or exit the sequence when the timeout is reached. Defaults to continue.",
    },
    conditionType: {
      type: "string",
      enum: [
        "has_tag",
        "does_not_have_tag",
        "in_list",
        "in_segment",
        "in_sequence",
        "not_in_sequence",
        "completed_sequence",
        "not_completed_sequence",
        "event_received",
        "link_clicked",
        "field_equals",
        "field_not_equals",
        "field_contains",
        "field_greater_than",
        "field_less_than",
        "field_exists",
        "field_not_exists",
        "field_one_of",
        "has_phone",
        "sms_subscribed",
        "has_push_device",
      ],
      description:
        "logic_condition: condition evaluated before continuing. in_sequence, not_in_sequence, completed_sequence and not_completed_sequence require automationId (targeting another sequence in the same company). has_phone, sms_subscribed and has_push_device need no resource fields. has_push_device passes when the contact has an active push device on a platform the workspace has push credentials for, unless its app reports notifications denied or not yet asked.",
    },
    segmentId: {
      type: "string",
      description: "logic_condition: segment ID for in_segment.",
    },
    segmentName: {
      type: "string",
      description: "Optional cached segment display name.",
    },
    automationId: {
      type: "string",
      description:
        "logic_condition: target sequence ID (must be another sequence in the same company) for in_sequence, not_in_sequence, completed_sequence, or not_completed_sequence.",
    },
    automationName: {
      type: "string",
      description: "Optional cached sequence display name.",
    },
    linkUrl: {
      type: "string",
      description:
        "logic_condition: optional URL substring for link_clicked. Omit to match any tracked click.",
    },
    activityScope: {
      type: "string",
      enum: ["ever", "this_sequence", "previous_email"],
      description:
        "logic_condition: scope for event_received and link_clicked. Use this_sequence to restrict activity to the current enrollment.",
    },
    fieldName: {
      type: "string",
      description:
        "logic_condition: subscriber attribute or trigger field such as event.subscription[0].event or event.subscription[].event for any item.",
    },
    fieldValue: {
      type: "string",
      description: "logic_condition: comparison value for field comparisons.",
    },
    url: {
      type: "string",
      description:
        "action_webhook: destination HTTPS URL called when a subscriber reaches this step. Supports merge tags like {{email}} and {{event.order_id}} resolved at execution time.",
    },
    method: {
      type: "string",
      enum: ["POST", "GET", "PUT", "PATCH", "DELETE"],
      description: "action_webhook: HTTP method. Defaults to POST.",
    },
    headers: {
      type: "object",
      description:
        "action_webhook: optional string-valued request headers. Values support merge tags. Secret values are redacted on sequence reads.",
      additionalProperties: { type: "string" },
    },
    body: {
      type: "string",
      description:
        'action_webhook: optional JSON body template for POST/PUT/PATCH. Must be valid JSON as written, with merge tags inside quoted string values ({"email": "{{email}}"}); a tag in a bare value position is rejected. Tags are resolved at execution time; when omitted, the default payload with subscriber and sequence context is sent.',
    },
    resultKey: {
      type: "string",
      description:
        "action_webhook / action_ai: where the result is saved. Later steps reference it via {{webhooks.KEY.data.field}} (webhook) or {{ai.KEY.field}} (AI) merge tags. Required for action_ai. Must start with a letter; letters, numbers, underscores; max 64 chars.",
    },
    onError: {
      type: "string",
      enum: ["continue", "exit", "fail"],
      description:
        "action_webhook / action_ai: behavior when the step fails. continue proceeds to the next step, exit ends the sequence for the subscriber, fail marks the enrollment failed. Defaults to fail for webhooks and continue for AI steps (fallbacks fill the output fields).",
    },
    prompt: {
      type: "string",
      description:
        "action_ai: prompt template sent to the model, resolved per contact at execution time. Supports merge tags like {{first_name}}, {{event.plan}}, and {{webhooks.KEY.data.field}}. Max 8000 chars.",
    },
    outputFields: {
      type: "array",
      description:
        "action_ai: named values the model must return (1-10). Each key becomes a {{ai.KEY.<key>}} merge tag for later steps. fallback is used when generation fails, so emails still send with sensible copy. Combined field maxLength values must fit the step's conservative 2000-token multilingual response budget plus JSON overhead.",
      items: {
        type: "object",
        properties: {
          key: {
            type: "string",
            description:
              "Field key, e.g. subject_line. Must start with a letter; letters, numbers, underscores; max 64 chars; unique within the step.",
          },
          description: {
            type: "string",
            description:
              "What the model should produce for this field, e.g. 'A subject line under 50 characters'. Max 300 chars.",
          },
          maxLength: {
            type: "integer",
            minimum: 1,
            maximum: 4000,
            description:
              "Hard cap on stored characters (1-4000). Defaults to 500. Output beyond it is cut.",
          },
          fallback: {
            type: "string",
            description:
              "Text used verbatim when generation fails or the model omits the field.",
          },
        },
        required: ["key"],
        additionalProperties: false,
      },
    },
    includeTags: {
      type: "boolean",
      description:
        "action_ai: include the contact's tags in the prompt context.",
    },
    includeEventProperties: {
      type: "boolean",
      description:
        "action_ai: include the enrollment's trigger event name and properties in the prompt context.",
    },
    includeRecentEvents: {
      type: "boolean",
      description:
        "action_ai: include the contact's most recent custom events (newest first) in the prompt context.",
    },
    recentEventLimit: {
      type: "number",
      description:
        "action_ai: how many recent events to include when includeRecentEvents is true (1-50, default 10).",
    },
    includeAttributes: {
      type: "array",
      items: { type: "string" },
      description:
        "action_ai: custom attribute keys to include in the prompt context (max 30). Only the listed keys are sent.",
    },
    delayDays: {
      type: "number",
      description: "logic_delay: whole days to wait.",
    },
    delayHours: {
      type: "number",
      description: "logic_delay: hours to wait.",
    },
    delayMinutes: {
      type: "number",
      description: "logic_delay: minutes to wait.",
    },
  },
  additionalProperties: true,
} as const;

export const sequenceEmailStepIdentityProperties = {
  senderProfileId: {
    type: "string",
    description:
      "Sender profile for this step's From identity. Mutually exclusive with fromEmail.",
  },
  fromEmail: {
    type: "string",
    description:
      "From address for this step. Its domain must be configured and verified. Mutually exclusive with senderProfileId.",
  },
  fromName: {
    type: "string",
    description:
      "Display name override for this step. Alone it only changes the visible name; with fromEmail it also names a newly created sender profile.",
  },
  replyProfileId: {
    type: "string",
    description:
      "Reply profile for this step's Reply-To. Mutually exclusive with replyTo.",
  },
  replyTo: {
    type: "string",
    description:
      "Reply-To address for this step. Mutually exclusive with replyProfileId.",
  },
  replyToName: {
    type: "string",
    description:
      "Reply-To display name override for this step. Requires replyTo; omit it when using replyProfileId, which already carries its own display name.",
  },
} as const;

/**
 * In-app step fields shared by create_sequence, sequence paths and
 * insert_sequence_step. title, body and imageUrl are shared with push steps.
 */
export const inAppStepProperties = {
  kind: {
    type: "string",
    enum: ["message", "card", "placement"],
    description:
      "In-app: message (default, shown once), card, or placement (shown inline in a placement slot; needs `placement`).",
  },
  placement: {
    type: "string",
    description:
      "In-app kind placement: key of the workspace placement to fill (list_in_app_placements).",
  },
  priority: {
    type: "string",
    enum: ["low", "medium", "high"],
    description:
      "In-app kind placement: high, medium (default) or low. The highest-priority open item for a placement shows; ties go to the newest.",
  },
  layout: {
    type: "string",
    enum: ["card", "banner", "hero"],
    description:
      "In-app kind placement: card (default; image over the text, link buttons), banner (compact row with an image thumbnail and a filled button) or hero (text over the image, filled button).",
  },
  format: {
    type: "string",
    enum: ["modal", "banner", "fullscreen", "html"],
    description:
      "In-app message format (default modal). html: custom HTML in `html`; title becomes its accessible name.",
  },
  showCloseButton: {
    type: "boolean",
    description:
      "In-app format html: native close button (default true); off when the HTML closes itself.",
  },
  position: {
    type: "string",
    enum: ["top", "bottom", "center"],
    description:
      "In-app position. Banners: top or bottom (default). Modals: bottom (a sheet, default) or center.",
  },
  eyebrow: {
    type: "string",
    maxLength: 40,
    description:
      "In-app: short line above the title, e.g. '3 days left'. Merge tags work.",
  },
  imagePlacement: {
    type: "string",
    enum: ["top", "background"],
    description:
      "In-app modals and full screens with an image: top (default, image above the text) or background (image fills the message, text on a dark scrim).",
  },
  buttons: {
    type: "array",
    maxItems: 2,
    items: { type: "object" },
    description:
      "In-app: up to 2 {label, action: open_url|dismiss|request_push_permission, url} buttons; request_push_permission asks for notification permission.",
  },
  data: {
    type: "object",
    description: "In-app: string key/values passed to the app.",
  },
  expiresAfterDays: {
    type: "number",
    description: "In-app: days in the feed (messages default 30).",
  },
  pinned: { type: "boolean", description: "In-app cards: show first." },
  style: {
    type: "object",
    description:
      "In-app look: {preset: brand|soft|bold|dark, backgroundColor, textColor, buttonColor, buttonTextColor (#rrggbb), cornerRadius 0-32, buttonRadius 0-40}. Colors default to the brand; updates merge, null resets.",
  },
} as const;

export const sequencePathStepSchema = {
  type: "object",
  description:
    "A typed step to create inside a sequence path, including email, SMS, delay, discount, subscriber actions, conditions, waits, webhooks, and AI steps.",
  properties: {
    type: {
      type: "string",
      enum: [
        "email",
        "sms",
        "push",
        "in_app",
        "delay",
        "create_discount",
        "discount",
        "update_subscriber",
        "condition",
        "webhook",
        "ai",
        "send_notification",
        "notify",
      ],
      description:
        "Sequence path step type. Omit for email steps; use delay for fixed/date waits or update_subscriber for action_update_attributes. For an event gate, use nodeType:'logic_wait_for_event' with an explicit config object. A path is one linear chain, so it cannot contain a nested 'logic_branch' step: end the path with the step the nested branch should follow, then insert that branch with its own insert_sequence_step call using an afterNodeId from addedBranchPathNodeIds.",
    },
    nodeType: {
      type: "string",
      enum: [
        "logic_delay",
        "action_email",
        "action_sms",
        "action_push",
        "action_in_app",
        "action_create_discount",
        "action_add_tag",
        "action_remove_tag",
        "action_add_to_list",
        "action_remove_from_list",
        "action_update_attributes",
        "logic_wait_for_event",
        "logic_wait_until",
        "logic_condition",
        "action_webhook",
        "action_ai",
        "action_notify",
      ],
      description:
        "Advanced sequence path node type. Prefer type unless creating a non-email action. Tag, list, subscriber-update, wait, condition, webhook, and AI node types carry their fields in config, for example nodeType:'action_add_tag' with config:{ tagName:'newsletter-confirmed' }. SMS steps still use the step-level text/imageUrls/ineligibleAction, discount steps the step-level discount fields, and delays the step-level delay/delayMs/waitUntil.",
    },
    config: sequencePathStepConfigSchema,
    subject: {
      type: "string",
      description:
        "Email or notification subject. Required for email and send_notification steps.",
    },
    notifyAdmins: {
      type: "boolean",
      description:
        "For send_notification steps: notify workspace owner and admins (defaults to true).",
    },
    recipients: {
      type: "array",
      items: { type: "string" },
      description:
        "For send_notification steps: up to 10 explicit workspace member or same-domain teammate email addresses.",
    },
    previewText: {
      type: "string",
      description: "Email preview text.",
    },
    blocks: {
      type: "array",
      description: sequenceEmailBlocksDescription,
      items: { type: "object" },
    },
    html: {
      type: "string",
      description:
        "HTML content for email steps. Stored as one raw HTML block. Use this for imported provider HTML. In-app format html: the message document (100 KB max; see validate_in_app_html).",
    },
    isTransactional: {
      type: "boolean",
      description: "Email only: omit the marketing unsubscribe footer.",
    },
    ccEmails: {
      type: "array",
      items: { type: "string" },
      description: "Email only: addresses CC'd on this step.",
    },
    bccEmails: {
      type: "array",
      items: { type: "string" },
      description:
        "Email only: addresses BCC'd on this step in addition to sequence BCC.",
    },
    attachments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          filename: { type: "string" },
          path: { type: "string" },
        },
        required: ["filename", "path"],
      },
      description:
        "Email only: URL-backed file attachments (max 10, 15MB total per email). path may be a public HTTPS URL or an {{event.*}} URL template resolved from the enrollment event at send time.",
    },
    text: {
      type: "string",
      description: "SMS only: plain-text message body.",
    },
    imageUrls: {
      type: "array",
      items: { type: "string" },
      description: "SMS only: up to two public MMS image URLs.",
    },
    title: {
      type: "string",
      description: "Push and in-app: title.",
    },
    body: {
      type: "string",
      description: "Push and in-app: message text.",
    },
    url: {
      type: ["string", "null"],
      description: "Push only: https link or app deep link opened on tap.",
    },
    imageUrl: {
      type: ["string", "null"],
      description: "Push and in-app: optional https image.",
    },
    iconUrl: {
      type: ["string", "null"],
      description: "Push only: optional https web push icon.",
    },
    platforms: {
      type: "array",
      items: { type: "string", enum: ["web", "ios", "android"] },
      description: "Push only: limit delivery to these platforms.",
    },
    ...inAppStepProperties,
    ineligibleAction: {
      type: "string",
      enum: ["skip", "exit"],
      description:
        "SMS and push: behavior when the contact cannot receive the message.",
    },
    delay: sequenceDelaySchema,
    delayMs: {
      type: "number",
      description:
        "Delay in milliseconds. Useful for standalone type:'delay' steps.",
    },
    waitUntil: sequenceWaitUntilSchema,
    waitUntilWeekday: sequenceWaitUntilWeekdaySchema,
    waitUntilKeyDate: sequenceWaitUntilKeyDateSchema,
    name: {
      type: "string",
      description: "Email template name for email steps.",
    },
    senderProfileId: {
      type: "string",
      description:
        "Sender profile for this email step. Omit to inherit the effective identity of the nearest sequence email. After a branch merge, only fields shared by every incoming path are inherited; conflicting fields use sequence or company defaults.",
    },
    fromEmail: {
      type: "string",
      description:
        "From address for this email step. Its domain must be verified. Mutually exclusive with senderProfileId.",
    },
    fromName: {
      type: "string",
      description:
        "Display name override for this email step. With fromEmail, also names a newly created sender profile.",
    },
    replyProfileId: {
      type: "string",
      description:
        "Reply profile for this email step. Omit to inherit the effective Reply-To of the nearest sequence email. After a branch merge, only fields shared by every incoming path are inherited; conflicting fields use sequence or company defaults.",
    },
    replyTo: {
      type: "string",
      description:
        "Reply-To address for this email step. Mutually exclusive with replyProfileId.",
    },
    replyToName: {
      type: "string",
      description:
        "Reply-To display name override for this email step. Requires replyTo; omit it when using replyProfileId, which already carries its own display name.",
    },
    discount: {
      type: "object",
      description: `Discount configuration for create_discount steps. Same shape as create_sequence steps.${discountMergeTagsHint}`,
      additionalProperties: true,
    },
    label: {
      type: "string",
      description: "Node label for discount or advanced node steps.",
    },
    provider: {
      type: "string",
      enum: ["stripe", "shopify"],
      description:
        "Discount provider. Use stripe to dynamically create a Stripe coupon plus promotion code, or shopify to dynamically create a Shopify Admin discount code.",
    },
    discountType: {
      type: "string",
      enum: ["percent", "amount"],
    },
    percentOff: { type: "number" },
    amountOff: { type: "number" },
    currency: { type: "string" },
    duration: {
      type: "string",
      enum: ["once", "forever", "repeating"],
    },
    durationInMonths: { type: "number" },
    appliesToAllPlans: { type: "boolean" },
    planIds: { type: "array", items: { type: "string" } },
    codePrefix: { type: "string" },
    maxRedemptions: { type: "number" },
    lockToSubscriber: { type: "boolean" },
    expiresAt: { type: "string" },
    expiresInHours: { type: "number" },
  },
  additionalProperties: false,
} as const;

export const sequenceBranchConditionSchema = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description:
        "Optional stable path ID. Defaults to branch-0, branch-1, and so on. The value 'else' is reserved.",
    },
    label: {
      type: "string",
      description: "Display label, for example 'Replied in this sequence'.",
    },
    conditionType: {
      type: "string",
      enum: [
        "has_tag",
        "does_not_have_tag",
        "in_list",
        "in_segment",
        "in_sequence",
        "not_in_sequence",
        "completed_sequence",
        "not_completed_sequence",
        "event_received",
        "link_clicked",
        "field_equals",
        "field_not_equals",
        "field_contains",
        "field_greater_than",
        "field_less_than",
        "field_exists",
        "field_not_exists",
        "field_one_of",
        "has_phone",
        "sms_subscribed",
        "has_push_device",
      ],
      description:
        "Condition for this path. in_sequence, not_in_sequence, completed_sequence and not_completed_sequence require automationId (targeting another sequence in the same company). has_phone, sms_subscribed and has_push_device need no resource fields. has_push_device passes when the contact has an active push device on a platform the workspace has push credentials for, unless its app reports notifications denied or not yet asked. Required unless the branch sets splitMode 'random', where paths are chosen by percentage and this field must be omitted.",
    },
    tagName: {
      type: "string",
      description:
        "Tag name for has_tag and does_not_have_tag. This can be used instead of tagId.",
    },
    tagId: {
      type: "string",
      description: "Tag ID or tag name for has_tag and does_not_have_tag.",
    },
    listId: {
      type: "string",
      description: "List ID for in_list.",
    },
    segmentId: {
      type: "string",
      description: "Segment ID for in_segment.",
    },
    segmentName: {
      type: "string",
      description: "Optional display name for in_segment.",
    },
    automationId: {
      type: "string",
      description:
        "Target sequence ID (must be another sequence in the same company) for in_sequence, not_in_sequence, completed_sequence, or not_completed_sequence.",
    },
    automationName: {
      type: "string",
      description: "Optional display name for sequence-membership conditions.",
    },
    eventName: {
      type: "string",
      description: "Event name for event_received, for example email.replied.",
    },
    linkUrl: {
      type: "string",
      description:
        "Optional URL substring for link_clicked. Omit to match any tracked click.",
    },
    activityScope: {
      type: "string",
      enum: ["ever", "this_sequence", "previous_email"],
      description:
        "Scope for event_received and link_clicked. Use this_sequence to restrict activity to the current enrollment.",
    },
    fieldName: {
      type: "string",
      description:
        "Subscriber attribute or entry event field for field conditions. Use event.subscription[0].event to read the first subscription or event.subscription[].event to match any item.",
    },
    fieldValue: {
      type: "string",
      description: "Comparison value for field conditions.",
    },
    targetNodeId: {
      type: "string",
      description:
        "Optional existing node to route this branch path to. Use a node ID from get_sequence, including the sequence completion node when this path should stop. If steps are also provided, they run before this target.",
    },
    steps: {
      type: "array",
      description:
        "Optional new steps for this path. When targetNodeId is also set, the last new step connects to that existing node.",
      items: sequencePathStepSchema,
    },
  },
  // conditionType cannot be listed here because random splits legitimately omit
  // it; the write path rejects a condition split that leaves it out.
  additionalProperties: false,
} as const;

export const sequenceBranchesDescription =
  "Branch paths. On the default condition split they are evaluated in order and an else fallback is created automatically. On a random split (splitMode 'random') each entry is a weighted variant, conditionType and condition-specific fields are omitted, and there is no else path. Each path can create steps, route directly to an existing targetNodeId, or do both.";

export const sequenceBranchSplitModeSchema = {
  type: "string",
  enum: ["condition", "random"],
  description:
    "How subscribers are routed. 'condition' (default) evaluates each branch's conditionType in order. 'random' assigns each subscriber a path by percentage when they reach the node, which is how you build a concurrent A/B split inside a sequence - for example testing two abandoned-cart offers against each other at the same time instead of running them one after another. Random splits require randomPercentages, omit conditionType and condition-specific fields on every branch, and must not define an else path. To A/B test the content of a single existing email step instead of branching the flow, use create_ab_test with automationNodeId, which tracks variants and picks a winner for you.",
} as const;

export const sequenceBranchRandomPercentagesSchema = {
  type: "array",
  items: { type: "number" },
  description:
    "Required when splitMode is 'random': one non-negative percentage per entry in branches, in the same order, summing to 100. For an even two-way test use [50, 50].",
} as const;

export function extractResultError(result: unknown): Error | null {
  if (!result || typeof result !== "object") {
    return null;
  }

  const record = result as Record<string, unknown>;

  if (record.success !== false) {
    return null;
  }

  if (typeof record.error === "string") {
    return new Error(record.error);
  }

  if (
    record.error &&
    typeof record.error === "object" &&
    typeof (record.error as { message?: unknown }).message === "string"
  ) {
    return new Error((record.error as { message: string }).message);
  }

  if (typeof record.message === "string") {
    return new Error(record.message);
  }

  return new Error("The tool returned an unsuccessful response.");
}

import type { JsonSchemaObject, Tool } from "../mcp-types.js";

import { emailBlockGuidanceHint } from "./descriptions.js";
import { OPENAI_SIZE_TEXT_REWRITES } from "./openai-size-rewrites.js";
import { stripLocalFileUploadParams } from "./remote-file-uploads.js";
import { collapseRepeatedSchemasAcrossTools } from "./schema-collapse.js";
import {
  compactToolDescription,
  compactToolSchema,
  deduplicateSiblingParamDescriptions,
} from "./schema-compact.js";

/**
 * Meta's Muse connector directory rejects large `tools/list` responses (the
 * standard surface is ~1.6 MB). The Muse surface is the everyday email
 * marketing workflow: account, subscribers, lists/tags/segments, campaigns,
 * sequences, templates, transactional sends, stats and the inbox. Builders
 * whose schemas alone are tens of kilobytes (create_sequence, update_sequence,
 * insert_sequence_step) are left out; generate_sequence and the example and
 * edit_sequence_emails tools cover the same work. Keep the list under the
 * byte budget pinned in muse-profile.test.ts.
 */
export const MUSE_TOOL_NAMES = [
  "get_account",
  "send_verification_email",
  "get_workspace_brief",
  "select_company",
  "create_company",
  "get_design_md",
  "get_company",
  "get_app_urls",
  "add_subscriber",
  "get_subscriber",
  "update_subscriber",
  "remove_subscriber",
  "search_subscribers",
  "get_subscriber_activity",
  "list_subscriber_attributes",
  "bulk_add_subscriber_tags",
  "bulk_remove_subscriber_tags",
  "trigger_subscriber_event",
  "trigger_subscriber_events",
  "create_subscriber_import",
  "get_subscriber_import",
  "preview_subscriber_sequences",
  "list_lists",
  "create_list",
  "add_subscribers_to_list",
  "remove_subscribers_from_list",
  "list_tags",
  "create_tag",
  "list_segments",
  "get_segment_count",
  "list_campaigns",
  "get_campaign",
  "get_campaign_audience",
  "create_campaign",
  "update_campaign",
  "duplicate_campaign",
  "send_test_email",
  "schedule_campaign",
  "unschedule_campaign",
  "pause_campaign",
  "resume_campaign",
  "cancel_campaign",
  "get_campaign_stats",
  "get_email_block_schema",
  "upload_image_asset",
  "crop_image_asset",
  "generate_email",
  "generate_subject_lines",
  "list_sequences",
  "get_sequence",
  "generate_sequence",
  "create_sequence_from_example",
  "edit_sequence_emails",
  "simulate_sequence",
  "enable_sequence",
  "disable_sequence",
  "enroll_subscribers_in_sequence",
  "get_sequence_stats",
  "get_sequence_path_stats",
  "get_conditional_block_stats",
  "list_templates",
  "get_template",
  "create_template_from_example",
  "update_template",
  "list_transactional_emails",
  "get_transactional_email",
  "send_email",
  "list_sender_profiles",
  "update_sender_profile",
  "list_websites",
  "add_sending_domain",
  "check_website",
  "verify_sending_domain",
  "get_sending_status",
  "get_stats",
  "get_stats_breakdown",
  "list_email_sends",
  "get_email_send",
  "list_conversations",
  "get_conversation",
  "reply_to_conversation",
  "get_inbox_address",
] as const;

const MUSE_TOOL_NAME_SET: ReadonlySet<string> = new Set(MUSE_TOOL_NAMES);

const COMPACT_SHARED_BLOCK_GUIDANCE_TOOLS: ReadonlySet<string> = new Set([
  "create_template_from_example",
  "edit_sequence_emails",
  "update_campaign",
  "update_template",
]);

const COMPACT_SHARED_GUIDANCE_POINTER =
  " The rest of the block guidance (merge tags, conditions, button colors, polls, images, video, and core examples) is the same as for the `blocks` field of create_campaign; call `get_email_block_schema` for any block type's fields.";

const COMPACT_REPEATED_GUIDANCE_POINTER =
  " The rest of the block guidance (merge tags, conditions, button colors, polls, images, video, and core examples) is the same as for the first `blocks` field in this tool; call `get_email_block_schema` for any block type's fields.";

let cachedCompactBlockGuidance: string | undefined;

function applyCompactSizeRewrites(text: string): string {
  return OPENAI_SIZE_TEXT_REWRITES.reduce(
    (current, [pattern, replacement]) => current.replace(pattern, replacement),
    text
  );
}

function compactBlockGuidance(): string {
  cachedCompactBlockGuidance ??= applyCompactSizeRewrites(
    emailBlockGuidanceHint
  );
  return cachedCompactBlockGuidance;
}

function rewriteCompactSchemaText(
  toolName: string,
  schema: JsonSchemaObject
): JsonSchemaObject {
  const guidance = compactBlockGuidance();
  let seen = COMPACT_SHARED_BLOCK_GUIDANCE_TOOLS.has(toolName);
  const pointer = seen
    ? COMPACT_SHARED_GUIDANCE_POINTER
    : COMPACT_REPEATED_GUIDANCE_POINTER;

  const visit = (value: unknown): unknown => {
    if (typeof value === "string") {
      const shortened = applyCompactSizeRewrites(value);
      if (!shortened.includes(guidance)) return shortened;
      if (!seen) {
        seen = true;
        return shortened;
      }
      return shortened.replace(guidance, () => pointer);
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, visit(nested)])
    );
  };

  return visit(schema) as JsonSchemaObject;
}

/** Output schema levels kept on the curated surfaces; deeper values accept anything. */
const MUSE_OUTPUT_SCHEMA_DEPTH = 3;

function isSchemaObject(value: unknown): value is JsonSchemaObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The full output schemas would nearly double the listing, so curated surfaces
 * get their outline: field names, types, enums and required keys, without
 * descriptions and cut off below MUSE_OUTPUT_SCHEMA_DEPTH. Every cut only
 * loosens the schema, so any result that matches the standard schema still
 * matches.
 */
export function outlineOutputSchema(
  schema: JsonSchemaObject,
  depth = MUSE_OUTPUT_SCHEMA_DEPTH
): JsonSchemaObject {
  if (depth <= 0) return {};
  const outline: JsonSchemaObject = {};
  if (schema.type !== undefined) outline.type = schema.type;
  if (Array.isArray(schema.enum)) outline.enum = schema.enum;
  if (isSchemaObject(schema.properties)) {
    outline.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([key, value]) => [
        key,
        isSchemaObject(value) ? outlineOutputSchema(value, depth - 1) : {},
      ])
    );
    if (schema.required) outline.required = schema.required;
  }
  if (isSchemaObject(schema.items)) {
    outline.items = outlineOutputSchema(schema.items, depth - 1);
  }
  return outline;
}

const CURATED_TOOL_DESC_MAX_CHARS = 180;
const CURATED_PARAM_DESC_MAX_CHARS = 115;
const CURATED_NESTED_PARAM_DESC_MAX_CHARS = 85;

/**
 * Muse-specific description rewrites for tools whose standard descriptions
 * reference tools absent from the curated Muse surface.
 */
const MUSE_TOOL_DESCRIPTION_OVERRIDES: Readonly<Record<string, string>> = {
  get_workspace_brief:
    "Start here. Check sending.status, sending.sender (ready, shared, reason), and permissions.canSendTest, canSendCampaigns and canSendTransactional before suggesting DNS changes.",
  send_test_email:
    "After approval, queue one campaign test to the confirmed address. Each call sends another copy. Check emailSendId with get_email_send before any retry. The campaign stays unscheduled.",
  create_company:
    "Create a company with a website domain (or noWebsite + name). Requires a personal account key; polls brand setup.",
  get_design_md:
    "Read the company's design.md brief (brand colors, fonts, layout tokens, voice, and design direction) before writing emails.",
  get_account:
    "Get your Sequenzy account information (not customer B2B accounts), available companies, API key permission scopes, and the API Keys management URL.",
  get_sequence:
    "Get sequence details, editable step content, and graph topology.",
  generate_sequence:
    "Create and save a disabled AI-generated email sequence draft from a goal. The saved draft appears in list_sequences.",
  list_websites:
    "List sending domains with DNS verification, sending readiness, and SPF/DKIM/MAIL FROM status.",
  add_sending_domain:
    "Add and configure a custom sending domain for the selected company. Confirm the target company first, then publish the returned DNS records before calling verify_sending_domain.",
  check_website:
    "Read a sending domain's DNS verification and sending readiness. Call verify_sending_domain to run a fresh check.",
  verify_sending_domain:
    "Run a fresh DNS check for a configured sending domain and return DNS verification and sending readiness (read readiness.reason when readyToSend is false).",
  upload_image_asset:
    "Upload a PNG, JPEG, GIF, or WebP image (up to 10MB) using imageBase64 and filename; returns a hosted URL and ready-to-insert imageBlock.",
};

const MUSE_SCHEMA_TEXT_REWRITES: ReadonlyArray<readonly [RegExp, string]> = [
  [/from list_templates or create_template\./g, "from list_templates."],
  [
    /Explicit selected contacts, including frozen groups from create_campaign_for_audience\./g,
    "Explicit selected subscriber IDs to include.",
  ],
  [
    /Company category, recorded as the user's choice\.[^"]*/g,
    "Company category (omit to let website processing detect it).",
  ],
];

function applyMuseSchemaTextRewrites(
  schema: JsonSchemaObject
): JsonSchemaObject {
  const visit = (value: unknown): unknown => {
    if (typeof value === "string") {
      return MUSE_SCHEMA_TEXT_REWRITES.reduce(
        (current, [pattern, replacement]) =>
          current.replace(pattern, replacement),
        value
      );
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, visit(nested)])
    );
  };
  return visit(schema) as JsonSchemaObject;
}

function resolveMuseToolDescription(tool: Tool): string | undefined {
  const override = MUSE_TOOL_DESCRIPTION_OVERRIDES[tool.name];
  if (override) {
    return override;
  }
  if (!tool.description) {
    return undefined;
  }
  return compactToolDescription(tool.description, {
    maxChars: CURATED_TOOL_DESC_MAX_CHARS,
    toolName: tool.name,
  });
}

function buildCompactProfileTools(
  tools: readonly Tool[],
  allowedNames: ReadonlySet<string>,
  options: { markAllWritesDestructive?: boolean } = {}
): Tool[] {
  const compacted = tools
    .filter((tool) => allowedNames.has(tool.name))
    .map(stripLocalFileUploadParams)
    .map(({ outputSchema, ...tool }) => {
      const description = resolveMuseToolDescription(tool);
      return {
        ...tool,
        ...(description ? { description } : {}),
        ...(options.markAllWritesDestructive &&
        tool.annotations &&
        tool.annotations.readOnlyHint !== true
          ? {
              annotations: {
                ...tool.annotations,
                destructiveHint: true,
              },
            }
          : {}),
        inputSchema: compactToolSchema(
          tool.name,
          applyMuseSchemaTextRewrites(
            rewriteCompactSchemaText(tool.name, tool.inputSchema)
          ),
          {
            maxParamChars: CURATED_PARAM_DESC_MAX_CHARS,
            maxNestedParamChars: CURATED_NESTED_PARAM_DESC_MAX_CHARS,
            canonicalBlocksTool: "create_campaign",
          }
        ) as Tool["inputSchema"],
        ...(outputSchema
          ? { outputSchema: outlineOutputSchema(outputSchema, 2) }
          : {}),
      };
    });

  return collapseRepeatedSchemasAcrossTools(
    deduplicateSiblingParamDescriptions(compacted),
    180
  );
}

/**
 * Same definitions and handlers as the standard surface, filtered to the Muse
 * list, with compact input-schema prose and outlined output schemas to keep
 * `tools/list` well under 200 KB. Tool results still carry the full
 * structuredContent.
 */
export function getMuseTools(tools: readonly Tool[]): Tool[] {
  return buildCompactProfileTools(tools, MUSE_TOOL_NAME_SET);
}

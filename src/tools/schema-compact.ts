import type { JsonSchemaObject, Tool } from "../mcp-types.js";

import { OPENAI_RESTRICTED_DATA_NOTICE } from "./openai-profile-schemas.js";

function isSchemaObject(value: unknown): value is JsonSchemaObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const ABBREVIATIONS = /(?:e\.g|i\.e|vs|etc|Dr|Mr|Ms|Inc|LLC|No)\.$/;

/**
 * Splits prose into sentences while ignoring periods inside parentheses,
 * brackets, braces, backticks, and common abbreviations.
 */
export function splitSentences(text: string): string[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  const parts: string[] = [];
  let current = "";
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let inBacktick = false;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charAt(i);
    if (ch === "`") inBacktick = !inBacktick;
    if (!inBacktick) {
      if (ch === "(") paren++;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "{") brace++;
      else if (ch === "}") brace = Math.max(0, brace - 1);
      else if (ch === "[") bracket++;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
    }
    current += ch;
    const next = normalized[i + 1];
    const after = normalized[i + 2];
    if (
      !inBacktick &&
      paren === 0 &&
      brace === 0 &&
      bracket === 0 &&
      (ch === "." || ch === "!" || ch === "?") &&
      next === " " &&
      after !== undefined &&
      /[A-Z`"'0-9{]/.test(after) &&
      !ABBREVIATIONS.test(current)
    ) {
      parts.push(current.trim());
      current = "";
      i++;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/**
 * Sentences in tool descriptions that carry review disclosures, safety
 * warnings, or hard API preconditions and must never be dropped by compaction.
 */
const MUST_KEEP_TOOL_SENTENCE =
  /does not sell products|back-in-stock emails|Stripe, Shopify or Clerk|inferred email design direction|Each successful|reissues it with a new link|cannot send the campaign twice|update_ab_test_variant|needs a Sequenzy API key|public mailing list|private mailbox|omits the endpoint secret|credential-bearing|stored subscriber ID is unavailable|Anyone with the hosted URL|not your customers' B2B|not the members of your Sequenzy|unschedule|pause_campaign|Mutually exclusive|Cannot be undone|idempotencyKey|before retrying|retry with the same|waiting_approval|instead of scheduling again|Relay any response|push (?:ios|android) set/i;

const BOILERPLATE_TOOL_SENTENCE =
  /^(?:Returns |Each item |Response |The response |Requires [a-z_:, /]+\.?$|Read-only\.?$)/;

/**
 * Hand-tuned, search-optimized summaries for high-traffic tools whose raw
 * descriptions are either multi-paragraph essays or lose key discovery terms
 * when truncated to their opening sentence. Every entry preserves compliance
 * rules and omits words blocked on the OpenAI surface.
 */
const COMPACT_TOOL_DESCRIPTION_OVERRIDES: Readonly<Record<string, string>> = {
  get_company:
    "Read company profile, brand colors, AI writing context, emailTheme, emailPreset, footerStyle/footerMode/footerTheme, reply tracking, localization, and darkModeLogoUrl.",
  get_notification_preferences:
    "Read workspace email notification preferences for the connected user (new subscribers, campaign sends, bounce/complaint alerts, replies, and account health).",
  get_account_health:
    "Read the company's account health and deliverability report: domain/DNS/DMARC status, bounce and complaint rates, sunsetting, frequency cap, and setup fixes. Confirm with the user before changing the frequency cap.",
  create_campaign:
    "Create a draft email campaign (omit content for empty draft; pass prompt for AI copy, blocks for native editor blocks, or html for imported markup; company logo and footer apply automatically to blocks).",
  list_campaigns:
    "List email and SMS campaigns with status, emailPreset (branded or minimal), and delivery pacing (STO is campaign-only; sequences use sendingWindow). Default limit 50, max 100.",
  update_campaign:
    "Update a draft campaign's content, audience, sender identity, emailPreset, delivery pacing, or recipient limit (unschedule scheduled campaigns first with unschedule_campaign). To fix a sending campaign, call pause_campaign, update only content fields, then resume_campaign without sending duplicates.",
  get_campaign_stats:
    "Get campaign performance stats: opens, clicks, bounces, replies, attributed conversions, revenueCents, goals funnel, product recommendations, clickedLinks, and Poll/NPS summaries.",
  list_campaign_replies:
    "List subscriber replies to a campaign, newest first, with sender email/name, matched send, and reply snippet.",
  create_segment:
    "Create a dynamic subscriber segment from flat filter rules (filters + filterJoinOperator) or nested AND/OR groups (root).",
  get_sequence_stats:
    "Get sequence performance stats per email step (sent, delivered, opens, clicks, bounces, replies, unsubscribes). Use get_sequence_path_stats for branch and goal conversion rates.",
  get_sequence_path_stats:
    "Get sequence branch split counts and post-step cohort conversion rates per branch, condition, and action step.",
  get_sequence_recurring_enrollment:
    "Read a manual-trigger sequence's recurring enrollment schedule (audience, daily/weekly/monthly cadence, and next run).",
  get_tracking_settings:
    "Read company open, click, and reply tracking defaults (account-wide and Transactional API), link tracking domain, and signup consent settings.",
  update_tracking_settings:
    "Update account-wide and Transactional API open, click, and reply tracking defaults and signup consent settings.",
  get_email_design_system:
    "Read the company's email design system (colors, typography, layout, tone) applied to AI-generated campaigns and sequences.",
  list_sequence_templates:
    "List ready-made lifecycle sequence templates (welcome, onboarding, trial, abandoned cart, win-back) by business type.",
  get_attio_mapping:
    "Inspect a connected Attio integration's two-way sync mapping between Sequenzy lists and Attio people lists.",
  list_integration_suggestions:
    "Suggest integrations to connect next based on tools detected on the company's website during onboarding.",
  get_shopify_automation_settings:
    "Read connected Shopify store automation settings (browse abandonment, abandoned cart, post-purchase, back-in-stock).",
  list_recipient_suppressions:
    "List suppressed recipient addresses this company cannot email (hard bounces, complaints, and global invalid-recipient blocks).",
  list_poll_responses:
    "List individual Poll and NPS responses for a campaign, newest first, with respondent email and selected answer or score.",
};

export interface CompactToolDescriptionOptions {
  maxChars: number;
  effects?: string;
  toolName?: string;
}

/**
 * Compacts a verbose tool description to its lead sentence plus any compliance,
 * safety, or precondition sentences, always preserving an appended `effects`
 * sentence verbatim at the end.
 */
export function compactToolDescription(
  description: string,
  options: CompactToolDescriptionOptions
): string {
  const effects = options.effects ?? "";
  let base = description.trim();
  let hadEffects = false;
  if (effects && base.endsWith(effects)) {
    base = base.slice(0, -effects.length).trim();
    hadEffects = true;
  }

  const override = options.toolName
    ? COMPACT_TOOL_DESCRIPTION_OVERRIDES[options.toolName]
    : undefined;
  if (override) {
    return hadEffects
      ? [override, effects].filter(Boolean).join(" ")
      : override;
  }

  const sentences = splitSentences(base);
  const used = new Set<number>();
  if (sentences[0]) used.add(0);
  for (let i = 1; i < sentences.length; i++) {
    const sentence = sentences[i];
    if (sentence && MUST_KEEP_TOOL_SENTENCE.test(sentence)) used.add(i);
  }

  let total = sentences.filter((_, i) => used.has(i)).join(" ").length;
  for (let i = 1; i < sentences.length; i++) {
    if (used.has(i)) continue;
    const sentence = sentences[i];
    if (!sentence || BOILERPLATE_TOOL_SENTENCE.test(sentence)) continue;
    if (total + 1 + sentence.length <= options.maxChars) {
      used.add(i);
      total += 1 + sentence.length;
    }
  }

  let ordered = sentences.filter((_, i) => used.has(i)).join(" ");
  if (!MUST_KEEP_TOOL_SENTENCE.test(ordered)) {
    ordered = ordered
      .replace(/ Read-only\.$/, "")
      .replace(/ Requires [a-z_:, /]+\.$/, "")
      .trim();
  }
  const withTerminal =
    ordered && !/[.!?]$/.test(ordered) ? `${ordered}.` : ordered;
  return hadEffects
    ? [withTerminal, effects].filter(Boolean).join(" ")
    : withTerminal;
}

const PHRASE_TIGHTENERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Optional /, ""],
  [/^Whether (?:to )?/, ""],
  [/(?:^|(?<=\. ))Set to true to /g, "True to "],
  [/(?:^|(?<=\. ))If true, /g, "True: "],
  [/(?:^|(?<=\. ))Pass null to /g, "Null to "],
  [/(?:^|(?<=\. ))Omit to /g, "Omit: "],
  [
    /\bIf not provided, uses the currently selected company\b/gi,
    "Default: selected company",
  ],
  [
    /\bIf omitted, uses the currently selected company\b/gi,
    "Default: selected company",
  ],
  [
    /\bInclude machine-classified bot opens\/clicks \(default false\)\./g,
    "Include bot opens/clicks (default false).",
  ],
  [/\bDefaults to /g, "Default: "],
  [/\bDefault is /g, "Default: "],
  [/\bMaximum number of /g, "Max "],
  [/\bNumber of results to skip for pagination\b/gi, "Pagination offset"],
  [
    /\bPagination cursor from (?:the |a )?previous response\b/gi,
    "Next-page cursor",
  ],
  [/\bPage number, starting at 1\. Default: 1\./g, "Page (default 1)."],
  [/\bRows to return, /g, "Max rows, "],
  [/\bISO 8601 date-time string\b/gi, "ISO 8601"],
  [/\bISO 8601 timestamp\b/gi, "ISO 8601"],
  [/\bISO 8601 date\b/gi, "ISO date"],
  [
    /\bBrand-derived\. Send back the value a theme read returned so a copied theme renders the same; null removes it\./g,
    "Brand-derived; resend read value or null to remove.",
  ],
  [
    /\bOffset (days|hours|minutes) shorthand\. Ignored when offset is provided\./g,
    "Offset $1 (if no offset).",
  ],
  [/\bAlias for ([a-zA-Z0-9_]+)\./g, "Alias: $1."],
  [/\bFor mode:'([a-z_]+)', /g, "$1: "],
];

function tightenParamPhrases(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PHRASE_TIGHTENERS) {
    out = out.replace(pattern, replacement);
  }
  out = out.replace(/\s{2,}/g, " ").trim();
  if (out.length > 0 && /^[a-z]/.test(out)) {
    out = out.charAt(0).toUpperCase() + out.slice(1);
  }
  return out;
}

const MUST_KEEP_PARAM_SENTENCE =
  /Mutually exclusive|Same schema as|Same data restrictions|fieldPath is required|Default:|Defaults to|\{\{|ISO |YYYY|HH:mm|E\.164|max \d|up to \d|1-\d|0-\d|Must |Required|null clears|null removes|get_email_block_schema/i;

const ENUM_FILLER_WORDS = new Set([
  "one",
  "of",
  "or",
  "and",
  "required",
  "optional",
  "type",
  "mode",
  "status",
  "filter",
  "by",
  "values",
  "value",
  "the",
  "a",
  "an",
  "for",
  "kind",
  "format",
  "direction",
  "source",
  "action",
  "must",
  "be",
]);

function isTrivialEnumRestatement(desc: string, enumVals: unknown[]): boolean {
  if (enumVals.length === 0) return false;
  const tokens = desc
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0 || tokens.length > enumVals.length * 2 + 4) {
    return false;
  }
  const enumSet = new Set(enumVals.map((val) => String(val).toLowerCase()));
  return tokens.every(
    (word) => enumSet.has(word) || ENUM_FILLER_WORDS.has(word)
  );
}

function isTrivialNestedRestatement(desc: string): boolean {
  if (desc.length > 65) return false;
  return !/default|must|max|min|px|%|hex|iso|utc|hh:mm|\d|null|alias|http|\{\{|e\.g\.|required|only|mutually|same /i.test(
    desc
  );
}

/**
 * Authoring parameters whose hand-crafted descriptions hold dense syntax rules
 * (block examples, segment operators, popup/landing-page slots, node patches)
 * and must not be sentence-trimmed.
 */
export const PROTECTED_COMPACT_PARAM_PATHS: ReadonlySet<string> = new Set([
  "create_template.blocks",
  "create_campaign.blocks",
  "create_segment.filters",
  "create_segment.filters[].field",
  "create_segment.filters[].operator",
  "create_segment.filters[].value",
  "create_popup.blocks",
  "create_popup.reward",
  "update_form.blocks",
  "update_sequence_node.changes",
  "create_sequence.trigger",
  "create_sequence.stopCondition",
  "create_sequence.stopCondition.type",
  "create_sequence.enrollmentMode",
  "create_campaign.targetLists",
  "create_landing_page.content",
]);

const CROSS_TOOL_PARAM_POINTERS: Readonly<Record<string, string>> = {
  "update_popup.blocks":
    "Complete replacement popup blocks array (start from get_popup; same schema as `create_popup.blocks`).",
  "update_popup.reward":
    "Scratch-to-reveal reward (merged; same fields as `create_popup.reward`).",
  "update_in_app_campaign.message":
    "In-app message config (same fields as `create_in_app_campaign.message`).",
  "update_landing_page.content":
    "Complete landing page JSON (same schema and slots as `create_landing_page.content`).",
  "update_sequence_nodes.updates[].changes":
    "Type-aware node patch per update (same patch fields as `update_sequence_node.changes`).",
};

function splitTrailingNotice(desc: string): { body: string; notice: string } {
  const fullIndex = desc.indexOf(OPENAI_RESTRICTED_DATA_NOTICE);
  if (fullIndex !== -1) {
    return {
      body: desc.slice(0, fullIndex).trim(),
      notice: desc.slice(fullIndex).trim(),
    };
  }
  const refIndex = desc.indexOf("Same data restrictions as ");
  if (refIndex !== -1) {
    return {
      body: desc.slice(0, refIndex).trim(),
      notice: desc.slice(refIndex).trim(),
    };
  }
  return { body: desc, notice: "" };
}

export interface CompactToolSchemaOptions {
  /** Top-level property names kept byte-identical (approved OpenAI snapshots). */
  approvedProperties?: ReadonlySet<string>;
  /** Maximum description length for non-protected top-level parameters. */
  maxParamChars?: number;
  /** Maximum description length for non-protected nested parameters (depth >= 2). */
  maxNestedParamChars?: number;
  /** Deduplicate OPENAI_RESTRICTED_DATA_NOTICE after the first protected field. */
  deduplicateNotices?: boolean;
  /** Rewrite secondary `blocks` descriptions to point at this canonical tool. */
  canonicalBlocksTool?: string;
}

/**
 * Compacts parameter descriptions and drops redundant boolean
 * `additionalProperties` flags while keeping every property name, type, enum,
 * required array, object-valued `additionalProperties`, approved property, and
 * compliance disclosure intact.
 */
export function compactToolSchema(
  toolName: string,
  schema: JsonSchemaObject,
  options: CompactToolSchemaOptions = {}
): JsonSchemaObject {
  const maxParamChars = options.maxParamChars ?? 100;
  const maxNestedParamChars = options.maxNestedParamChars ?? 75;
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter(
          (item): item is string => typeof item === "string"
        )
      : []
  );
  let firstProtectedField: string | undefined;

  const compactDescription = (
    node: JsonSchemaObject,
    key: string | undefined,
    path: string,
    depth: number,
    raw: string
  ): string | undefined => {
    const fullPath = `${toolName}.${path}`;
    let desc = raw;

    // Optional companyId repeats the same default across ~410 tools; server
    // instructions and select_company already cover company selection.
    if (
      key === "companyId" &&
      depth === 1 &&
      !required.has("companyId") &&
      /^Company ID\b/.test(desc) &&
      !desc.includes("get_account")
    ) {
      return undefined;
    }

    const pointer = CROSS_TOOL_PARAM_POINTERS[fullPath];
    if (pointer) {
      const { notice } = splitTrailingNotice(desc);
      desc = [pointer, notice].filter(Boolean).join(" ");
    }

    if (
      options.canonicalBlocksTool &&
      key === "blocks" &&
      toolName !== options.canonicalBlocksTool &&
      (desc.includes("The rest of the block guidance") ||
        desc.includes("Minimal valid core examples"))
    ) {
      const { notice } = splitTrailingNotice(desc);
      const hasFormatHint = desc.includes(
        "preserves the step's current Style > Format"
      );
      const formatSuffix = hasFormatHint
        ? " Preserves step's Style > Format (pass `emailPreset` to change)."
        : "";
      const basePointer = `Sequenzy email blocks (same format, styles, conditions, merge tags as \`${options.canonicalBlocksTool}.blocks\`; call \`get_email_block_schema\` for fields).${formatSuffix}`;
      desc = [basePointer, notice].filter(Boolean).join(" ");
    }

    if (
      options.deduplicateNotices &&
      desc.includes(OPENAI_RESTRICTED_DATA_NOTICE)
    ) {
      if (!firstProtectedField && depth === 1 && key) {
        firstProtectedField = key;
      } else if (firstProtectedField && key !== firstProtectedField) {
        desc = desc.replace(
          OPENAI_RESTRICTED_DATA_NOTICE,
          `Same data restrictions as \`${firstProtectedField}\`.`
        );
      }
    }

    if (PROTECTED_COMPACT_PARAM_PATHS.has(fullPath)) return desc;

    const { body: initialBody, notice } = splitTrailingNotice(desc);
    let body = initialBody;
    let schemaRef = "";
    const refMatch = body.match(/Same schema as `[^`]+`(?: in this tool)?\.$/);
    if (refMatch) {
      schemaRef = refMatch[0];
      body = body.slice(0, body.length - schemaRef.length).trim();
    }
    const suffix = [schemaRef, notice].filter(Boolean).join(" ");

    if (!suffix && depth === 1 && key) {
      if (
        /Id$/.test(key) &&
        /^[A-Z][A-Za-z0-9 /&'-]{1,40} ID\.?$/.test(body.trim())
      ) {
        return undefined;
      }
      const compactAlpha = body
        .toLowerCase()
        .replace(/^optional\s+/, "")
        .replace(/[^a-z]/g, "");
      if (
        /^(?:Optional )?[A-Za-z0-9 /&-]{2,32}\.?$/.test(body.trim()) &&
        compactAlpha.length >= 4 &&
        key.toLowerCase().includes(compactAlpha.slice(0, 6)) &&
        !/\d|default|iso|utc|hex|url|email|phone|null/i.test(body)
      ) {
        return undefined;
      }
    }

    if (
      !suffix &&
      Array.isArray(node.enum) &&
      isTrivialEnumRestatement(body, node.enum)
    ) {
      return undefined;
    }

    if (!suffix && depth >= 2 && key && isTrivialNestedRestatement(body)) {
      return undefined;
    }

    body = tightenParamPhrases(body);

    const limit = depth >= 2 ? maxNestedParamChars : maxParamChars;
    if (body.length > limit) {
      const sentences = splitSentences(body);
      const used = new Set<number>();
      if (sentences[0]) used.add(0);
      let total = (sentences[0] ?? "").length;
      for (let i = 1; i < sentences.length; i++) {
        const sentence = sentences[i];
        if (
          sentence &&
          MUST_KEEP_PARAM_SENTENCE.test(sentence) &&
          total + 1 + sentence.length <= limit + 50
        ) {
          used.add(i);
          total += 1 + sentence.length;
        }
      }
      body = sentences.filter((_, i) => used.has(i)).join(" ");
    }

    const result = [body, suffix].filter(Boolean).join(" ");
    return result || undefined;
  };

  const visit = (
    node: unknown,
    key: string | undefined,
    path: string,
    depth: number
  ): unknown => {
    if (Array.isArray(node)) {
      return node.map((item) => visit(item, key, path, depth));
    }
    if (!isSchemaObject(node)) return node;
    if (depth === 1 && key && options.approvedProperties?.has(key)) {
      if (
        options.deduplicateNotices &&
        !firstProtectedField &&
        typeof node.description === "string" &&
        node.description.includes(OPENAI_RESTRICTED_DATA_NOTICE)
      ) {
        firstProtectedField = key;
      }
      return node;
    }

    const out: JsonSchemaObject = {};
    for (const [k, value] of Object.entries(node)) {
      // Boolean additionalProperties adds bytes without changing accepted shapes
      // (the API validates unknown keys); object-valued additionalProperties
      // describes map values and must stay.
      if (k === "additionalProperties" && typeof value === "boolean") continue;
      if (k === "description" && typeof value === "string") {
        const compacted = compactDescription(node, key, path, depth, value);
        if (compacted) out[k] = compacted;
        continue;
      }
      if (k === "properties" && isSchemaObject(value)) {
        out[k] = Object.fromEntries(
          Object.entries(value).map(([propName, propSchema]) => [
            propName,
            visit(
              propSchema,
              propName,
              path ? `${path}.${propName}` : propName,
              depth + 1
            ),
          ])
        );
        continue;
      }
      if (k === "items") {
        out[k] = visit(value, key, `${path}[]`, depth);
        continue;
      }
      out[k] = visit(value, key, path, depth);
    }
    return out;
  };

  return visit(schema, undefined, "", 0) as JsonSchemaObject;
}

/**
 * Omits top-level parameter descriptions on sibling tools (`update_<X>` vs
 * `create_<X>`, `insert_sequence_step` vs `create_sequence.steps[]`,
 * `schedule_campaign` vs `create_campaign`, goal mutations vs
 * `create_campaign_goal`) ONLY when the non-notice description body is
 * byte-identical, so update-specific rules (such as "null clears") stay intact.
 */
export function deduplicateSiblingParamDescriptions(
  tools: readonly Tool[]
): Tool[] {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  const referencePropsFor = (
    tool: Tool
  ): Record<string, unknown> | undefined => {
    if (tool.name.startsWith("update_")) {
      const creator = byName.get(`create_${tool.name.slice("update_".length)}`);
      if (creator?.inputSchema.properties) {
        return creator.inputSchema.properties;
      }
    }
    if (tool.name === "insert_sequence_step") {
      const steps =
        byName.get("create_sequence")?.inputSchema.properties?.steps;
      if (
        isSchemaObject(steps) &&
        isSchemaObject(steps.items) &&
        isSchemaObject(steps.items.properties)
      ) {
        return steps.items.properties;
      }
    }
    if (tool.name === "schedule_campaign") {
      return byName.get("create_campaign")?.inputSchema.properties;
    }
    if (
      tool.name === "create_sequence_goal" ||
      tool.name === "update_sequence_goal"
    ) {
      return byName.get("create_campaign_goal")?.inputSchema.properties;
    }
    if (tool.name === "preview_template_from_example") {
      return byName.get("create_template_from_example")?.inputSchema.properties;
    }
    if (tool.name === "preview_sequence_from_example") {
      return byName.get("create_sequence_from_example")?.inputSchema.properties;
    }
    if (tool.name === "add_ab_test_variant") {
      return byName.get("update_ab_test_variant")?.inputSchema.properties;
    }
    if (tool.name === "create_form") {
      return byName.get("create_popup")?.inputSchema.properties;
    }
    return undefined;
  };

  return tools.map((tool) => {
    const referenceProps = referencePropsFor(tool);
    const props = tool.inputSchema.properties;
    if (!referenceProps || !props) return tool;

    let changed = false;
    const nextProps: Record<string, unknown> = { ...props };

    for (const [key, value] of Object.entries(props)) {
      const reference = referenceProps[key];
      if (!isSchemaObject(value) || !isSchemaObject(reference)) continue;
      if (
        typeof value.description !== "string" ||
        typeof reference.description !== "string"
      ) {
        continue;
      }
      const targetSplit = splitTrailingNotice(value.description);
      const refSplit = splitTrailingNotice(reference.description);
      if (
        targetSplit.body &&
        targetSplit.body === refSplit.body &&
        !/Same schema as|get_email_block_schema/.test(targetSplit.body)
      ) {
        changed = true;
        if (targetSplit.notice) {
          nextProps[key] = { ...value, description: targetSplit.notice };
        } else {
          const { description: _dropped, ...rest } = value;
          nextProps[key] = rest;
        }
      }
    }

    if (!changed) return tool;
    return {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: nextProps,
      },
    };
  });
}

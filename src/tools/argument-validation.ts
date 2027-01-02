import { isRecord } from "./common-primitives.js";
import {
  getSegmentFilterValidationError,
  collectSegmentFilterValidationErrors,
} from "./segment-validation.js";

const MAX_REPLY_TO_ADDRESSES = 5;
const MAX_REPLY_TO_HEADER_LENGTH = 255;
const HEADER_EMAIL_PATTERN = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
const INVALID_REPLY_TO_MESSAGE =
  "Reply-To must be an email address or a comma-separated list of addresses";

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.charCodeAt(index);
    if (codePoint <= 31 || codePoint === 127) {
      return true;
    }
  }
  return false;
}

function isValidBareHeaderEmail(value: string): boolean {
  if (hasControlCharacters(value)) return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 255 &&
    HEADER_EMAIL_PATTERN.test(trimmed)
  );
}

function findClosingDoubleQuote(value: string, openIndex: number): number {
  for (let index = openIndex + 1; index < value.length; index += 1) {
    const ch = value[index];
    if (ch === "\\") {
      index += 1;
      if (index >= value.length) return -1;
      continue;
    }
    if (ch === '"') return index;
  }
  return -1;
}

function findClosingAngleBracket(value: string, openIndex: number): number {
  for (let index = openIndex + 1; index < value.length; index += 1) {
    const ch = value[index];
    if (ch === ">") return index;
    if (ch === "<" || ch === '"' || ch === ",") return -1;
  }
  return -1;
}

function validateDisplayNameDelimiters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index];
    if (ch === '"') {
      const closing = findClosingDoubleQuote(value, index);
      if (closing === -1) return false;
      index = closing;
      continue;
    }
    if (ch === "<" || ch === ">") return false;
  }
  return true;
}

function decodeSegmentDisplayName(rawName: string): string {
  const isDoubleQuoted =
    rawName.length >= 2 &&
    rawName.startsWith('"') &&
    findClosingDoubleQuote(rawName, 0) === rawName.length - 1;
  if (isDoubleQuoted) {
    return rawName.slice(1, -1).replace(/\\([\\"])/g, "$1");
  }
  if (rawName.length >= 2 && rawName.startsWith("'") && rawName.endsWith("'")) {
    return rawName.slice(1, -1);
  }
  return rawName;
}

function formatNamedMailboxLength(
  rawName: string,
  email: string
): number | null {
  if (!HEADER_EMAIL_PATTERN.test(email)) return null;
  if (!rawName) return email.length;
  if (!validateDisplayNameDelimiters(rawName)) return null;
  const normalizedName = decodeSegmentDisplayName(rawName)
    .trim()
    .replace(/\s+/g, " ");
  if (!normalizedName) return email.length;
  const escaped = normalizedName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return escaped.length + email.length + 5;
}

function normalizeMailboxSegmentLength(segment: string): number | null {
  const trimmed = segment.trim();
  if (!trimmed || hasControlCharacters(trimmed)) return null;
  const namedMatch = trimmed.match(/^(.*?)\s*<([^<>]+)>$/);
  if (!namedMatch) {
    return HEADER_EMAIL_PATTERN.test(trimmed) ? trimmed.length : null;
  }
  return formatNamedMailboxLength(
    namedMatch[1]?.trim() ?? "",
    namedMatch[2]?.trim() ?? ""
  );
}

function scanMailboxListToken(
  value: string,
  index: number
): { nextIndex: number; enteredAngle: boolean } | null {
  const ch = value[index];
  if (ch === '"') {
    const closing = findClosingDoubleQuote(value, index);
    return closing === -1 ? null : { nextIndex: closing, enteredAngle: false };
  }
  if (ch === "<") {
    const closing = findClosingAngleBracket(value, index);
    return closing === -1 ? null : { nextIndex: closing, enteredAngle: true };
  }
  if (ch === ">") return null;
  return { nextIndex: index, enteredAngle: false };
}

function splitMailboxListSegments(input: string): string[] | null {
  if (hasControlCharacters(input)) return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const segments: string[] = [];
  let sawAngleInSegment = false;
  let segmentStart = 0;

  for (let index = 0; index < trimmed.length; index += 1) {
    const ch = trimmed[index];
    if (ch === ",") {
      const segment = trimmed.slice(segmentStart, index).trim();
      if (!segment) return null;
      segments.push(segment);
      segmentStart = index + 1;
      sawAngleInSegment = false;
      continue;
    }
    if (sawAngleInSegment) {
      if (!/\s/.test(ch ?? "")) return null;
      continue;
    }
    const token = scanMailboxListToken(trimmed, index);
    if (!token) return null;
    index = token.nextIndex;
    sawAngleInSegment = token.enteredAngle;
  }

  const tail = trimmed.slice(segmentStart).trim();
  if (!tail) return null;
  segments.push(tail);
  return segments;
}

function toReplyToStringEntries(value: unknown): string[] | null {
  if (typeof value === "string") {
    return [value];
  }
  if (
    Array.isArray(value) &&
    value.every((entry): entry is string => typeof entry === "string")
  ) {
    return value;
  }
  return null;
}

function validateReplyToSegments(entries: string[], callSuffix: string): void {
  let total = 0;
  let normalizedLength = 0;
  for (const entry of entries) {
    const segments = splitMailboxListSegments(entry);
    if (!segments) {
      throw new Error(`${INVALID_REPLY_TO_MESSAGE} ${callSuffix}.`);
    }
    for (const segment of segments) {
      total += 1;
      if (total > MAX_REPLY_TO_ADDRESSES) {
        throw new Error(
          `${INVALID_REPLY_TO_MESSAGE} (at most ${MAX_REPLY_TO_ADDRESSES} addresses) ${callSuffix}.`
        );
      }
      const segmentLength = normalizeMailboxSegmentLength(segment);
      if (segmentLength === null) {
        throw new Error(`${INVALID_REPLY_TO_MESSAGE} ${callSuffix}.`);
      }
      normalizedLength += (total > 1 ? 2 : 0) + segmentLength;
      if (normalizedLength > MAX_REPLY_TO_HEADER_LENGTH) {
        throw new Error(
          `${INVALID_REPLY_TO_MESSAGE} (at most ${MAX_REPLY_TO_HEADER_LENGTH} characters) ${callSuffix}.`
        );
      }
    }
  }
}

function validateReplyToAddressList(
  value: unknown,
  options: { toolName: string; callSuffix: string; hasReplyToName: boolean }
): void {
  const { callSuffix, hasReplyToName } = options;
  if (hasReplyToName) {
    if (typeof value !== "string" || !isValidBareHeaderEmail(value)) {
      throw new Error(
        `\`replyTo\` must be a bare email address when \`replyToName\` is set ${callSuffix}. Omit \`replyToName\` if \`replyTo\` already includes a display name.`
      );
    }
    return;
  }

  const entries = toReplyToStringEntries(value);
  if (!entries || entries.length === 0) {
    throw new Error(`${INVALID_REPLY_TO_MESSAGE} ${callSuffix}.`);
  }
  validateReplyToSegments(entries, callSuffix);
}

export function validateHtmlOrBlocksArgs(
  toolName: string,
  args: Record<string, unknown>,
  options?: {
    requireContent?: boolean | undefined;
  }
): void {
  if (args.html !== undefined && args.blocks !== undefined) {
    throw new Error(
      `Provide either \`html\` or \`blocks\` when calling \`${toolName}\`, not both.`
    );
  }

  if (args.blocks !== undefined && !Array.isArray(args.blocks)) {
    throw new Error(
      `\`blocks\` must be an array when calling \`${toolName}\`.`
    );
  }

  if (
    options?.requireContent &&
    args.html === undefined &&
    args.blocks === undefined
  ) {
    throw new Error(
      `Provide either \`html\` or \`blocks\` when calling \`${toolName}\`.`
    );
  }
}

export function validateLabelsArg(
  toolName: string,
  args: Record<string, unknown>
): void {
  if (args.labels === undefined) {
    return;
  }

  if (!Array.isArray(args.labels)) {
    throw new Error(
      `\`labels\` must be an array when calling \`${toolName}\`.`
    );
  }

  if (
    args.labels.some(
      (label) => typeof label !== "string" || label.trim().length === 0
    )
  ) {
    throw new Error(
      `\`labels\` must contain only non-empty strings when calling \`${toolName}\`.`
    );
  }
}

export function validateSequenceListScopeArgs(
  toolName: string,
  args: Record<string, unknown>,
  options: { defaultTrigger?: string | undefined } = {}
): void {
  validateSequenceAudienceArgs(toolName, args, options);

  if (args.listScope === undefined) {
    return;
  }

  if (args.listId !== undefined || args.listIds !== undefined) {
    throw new Error(
      `Provide either listId/listIds or listScope when calling ${toolName}, not both.`
    );
  }

  const trigger = args.trigger ?? options.defaultTrigger;
  if (trigger !== "contact_added") {
    throw new Error(
      `listScope only applies to a contact_added trigger when calling ${toolName}.`
    );
  }
}

/**
 * Reject audience arrays aimed at the wrong trigger type, and empty entries.
 * Caught here rather than server-side so the model gets a corrective error it
 * can act on instead of a sequence that silently triggers on nothing.
 */
function validateSequenceAudienceArgs(
  toolName: string,
  args: Record<string, unknown>,
  options: { defaultTrigger?: string | undefined } = {}
): void {
  const trigger = args.trigger ?? options.defaultTrigger;

  const validAdditionalTriggerTypes = new Set([
    "event_received",
    "tag_added",
    "contact_added",
    "field_changed",
    "segment_entered",
    "segment_exited",
    "inactivity",
    "frequency",
  ]);
  if (args.additionalTriggers !== undefined) {
    if (
      !args.trigger ||
      !Array.isArray(args.additionalTriggers) ||
      args.additionalTriggers.length > 9
    ) {
      throw new Error(
        "Provide trigger and an additionalTriggers array of up to nine rules."
      );
    }
    for (const rule of args.additionalTriggers) {
      if (
        !isRecord(rule) ||
        typeof rule.triggerType !== "string" ||
        !validAdditionalTriggerTypes.has(rule.triggerType)
      ) {
        throw new Error(
          "Each additionalTriggers item needs a valid non-manual, non-webhook triggerType."
        );
      }
    }
  }

  for (const [field, expectedTrigger] of [
    ["listIds", "contact_added"],
    ["tagNames", "tag_added"],
  ] as const) {
    const value = args[field];
    if (value === undefined) continue;

    if (!Array.isArray(value) || value.length === 0) {
      throw new Error(
        `\`${field}\` must be a non-empty array of strings when calling \`${toolName}\`.`
      );
    }
    if (
      value.some((entry) => typeof entry !== "string" || entry.trim() === "")
    ) {
      throw new Error(
        `\`${field}\` must contain only non-empty strings when calling \`${toolName}\`.`
      );
    }
    if (trigger !== undefined && trigger !== expectedTrigger) {
      throw new Error(
        `\`${field}\` only applies to a ${expectedTrigger} trigger when calling \`${toolName}\`.`
      );
    }
  }
}

export function validateCreateSegmentArgs(args: Record<string, unknown>): void {
  const hasFilters = args.filters !== undefined;
  const hasRoot = args.root !== undefined;

  if (hasFilters && hasRoot) {
    throw new Error(
      "Provide either `filters` or `root` when calling `create_segment`, not both."
    );
  }

  if (!hasFilters && !hasRoot) {
    throw new Error(
      "Provide either `filters` or `root` when calling `create_segment`."
    );
  }

  if (hasFilters) {
    if (!Array.isArray(args.filters)) {
      throw new Error(
        "`filters` must be an array when calling `create_segment`."
      );
    }

    if (args.filters.length === 0) {
      throw new Error(
        "`filters` must include at least one filter when calling `create_segment`."
      );
    }
  }

  if (hasRoot && (typeof args.root !== "object" || args.root === null)) {
    throw new Error("`root` must be an object when calling `create_segment`.");
  }

  const validationErrors = hasFilters
    ? (args.filters as unknown[]).flatMap((filter) => {
        const error = getSegmentFilterValidationError(filter);
        return error ? [error] : [];
      })
    : collectSegmentFilterValidationErrors(args.root);

  if (validationErrors.length > 0) {
    throw new Error(
      validationErrors[0] ?? "Invalid segment filter in `create_segment`."
    );
  }
}

export function validateUpdateSegmentArgs(args: Record<string, unknown>): void {
  const hasFilters = args.filters !== undefined;
  const hasRoot = args.root !== undefined;

  if (hasFilters && hasRoot) {
    throw new Error(
      "Provide either `filters` or `root` when calling `update_segment`, not both."
    );
  }

  if (
    args.name === undefined &&
    args.filterJoinOperator === undefined &&
    !hasFilters &&
    !hasRoot
  ) {
    throw new Error(
      "Provide at least one of `name`, `filters`, `root`, or `filterJoinOperator` when calling `update_segment`."
    );
  }

  if (hasFilters) {
    if (!Array.isArray(args.filters)) {
      throw new Error(
        "`filters` must be an array when calling `update_segment`."
      );
    }

    if (args.filters.length === 0) {
      throw new Error(
        "`filters` must include at least one filter when calling `update_segment`."
      );
    }
  }

  if (hasRoot && (typeof args.root !== "object" || args.root === null)) {
    throw new Error("`root` must be an object when calling `update_segment`.");
  }

  const validationErrors = hasFilters
    ? (args.filters as unknown[]).flatMap((filter) => {
        const error = getSegmentFilterValidationError(filter);
        return error ? [error] : [];
      })
    : hasRoot
      ? collectSegmentFilterValidationErrors(args.root)
      : [];

  if (validationErrors.length > 0) {
    throw new Error(
      validationErrors[0] ?? "Invalid segment filter in `update_segment`."
    );
  }
}

/**
 * `update_company` fields that upload the founder photo through
 * PUT /companies/:id/founder-photo instead of the PATCH body.
 */
export const COMPANY_PHOTO_UPLOAD_FIELDS = [
  "founderPhotoFilePath",
  "founderPhotoBase64",
] as const;

export const COMPANY_UPDATE_FIELDS = [
  "name",
  "description",
  "logoUrl",
  "darkModeLogoUrl",
  "founderName",
  "founderPhotoUrl",
  "primaryColor",
  "brandColors",
  "valueProps",
  "testimonials",
  "toneVoice",
  "companyContext",
  "emailDesignPrompt",
  "emailLengthPreference",
  "emailStylePreference",
  "websiteType",
  "emailPreset",
  "footerStyle",
  "footerMode",
  "footerTheme",
  "socialLinks",
  "privacyPolicyUrl",
  "termsUrl",
  "address",
  "language",
  "pricing",
  "fontFamily",
  "emailTheme",
  "emailDirection",
  "senderProfileId",
  "fromEmail",
  "fromName",
  "replyProfileId",
  "replyTo",
  "replyToName",
  "replyTrackingEnabled",
  "replyTrackingDomainMode",
  "forwardReplies",
  "transactionalReplyTrackingEnabled",
  "defaultSubscriberListIds",
  "renameMatchingFooters",
  "previousCompanyName",
] as const;

export function validateOptionalObjectArg(
  toolName: string,
  args: Record<string, unknown>,
  key: string
): void {
  if (args[key] !== undefined && !isRecord(args[key])) {
    throw new Error(
      `\`${key}\` must be an object when calling \`${toolName}\`.`
    );
  }
}

export function validateOptionalArrayArg(
  toolName: string,
  args: Record<string, unknown>,
  key: string
): void {
  if (args[key] !== undefined && !Array.isArray(args[key])) {
    throw new Error(
      `\`${key}\` must be an array when calling \`${toolName}\`.`
    );
  }
}

export function buildCreateCompanyBody(
  args: Record<string, unknown>
): Record<string, unknown> {
  for (const key of ["domain", "name", "description", "websiteType"] as const) {
    if (args[key] !== undefined && typeof args[key] !== "string")
      throw new Error(`${key} must be a string.`);
  }
  for (const key of ["noWebsite", "withWelcomeSequence"] as const) {
    if (args[key] !== undefined && typeof args[key] !== "boolean")
      throw new Error(`${key} must be a boolean.`);
  }
  const domain = (args.domain as string | undefined)?.trim();
  const name = (args.name as string | undefined)?.trim();
  // Any domain string keeps the original request shape, blank included; only
  // noWebsite without a domain starts without a website.
  const startsWithoutWebsite = args.noWebsite === true && !domain;
  if (!startsWithoutWebsite && domain === undefined)
    throw new Error("domain is required unless noWebsite is true");
  if (startsWithoutWebsite && !name)
    throw new Error("name is required when creating without a website");
  return {
    // With a website, forward domain and name exactly as the tool always
    // did, so existing calls store the same values.
    ...(startsWithoutWebsite
      ? { name, noWebsite: true }
      : {
          domain: args.domain,
          ...(args.name !== undefined ? { name: args.name } : {}),
        }),
    ...(args.description !== undefined
      ? { description: args.description }
      : {}),
    ...(args.withWelcomeSequence === true ? { withWelcomeSequence: true } : {}),
    ...(args.websiteType !== undefined
      ? { websiteType: args.websiteType }
      : {}),
  };
}

export function buildUpdateCompanyBody(
  args: Record<string, unknown>
): Record<string, unknown> {
  if (
    args.renameMatchingFooters !== undefined &&
    typeof args.renameMatchingFooters !== "boolean"
  )
    throw new Error("renameMatchingFooters must be a boolean.");
  if (
    args.previousCompanyName !== undefined &&
    typeof args.previousCompanyName !== "string"
  )
    throw new Error("previousCompanyName must be a string.");
  if (
    args.renameMatchingFooters &&
    (typeof args.name !== "string" ||
      !args.name.trim() ||
      typeof args.previousCompanyName !== "string")
  )
    throw new Error(
      "Renaming matching footers requires name and previousCompanyName."
    );
  const allowedKeys = new Set([
    "companyId",
    ...COMPANY_UPDATE_FIELDS,
    ...COMPANY_PHOTO_UPLOAD_FIELDS,
  ]);
  const unsupportedKeys = Object.keys(args).filter(
    (key) => !allowedKeys.has(key)
  );

  if (unsupportedKeys.length > 0) {
    throw new Error(
      `\`update_company\` accepts only editable company settings. Unsupported field${unsupportedKeys.length === 1 ? "" : "s"}: ${unsupportedKeys.map((key) => `\`${key}\``).join(", ")}.`
    );
  }

  const body: Record<string, unknown> = {};
  for (const key of COMPANY_UPDATE_FIELDS) {
    if (args[key] !== undefined) {
      body[key] = args[key];
    }
  }

  const photoUploadFields = COMPANY_PHOTO_UPLOAD_FIELDS.filter(
    (key) => args[key] !== undefined
  );
  for (const key of photoUploadFields) {
    if (typeof args[key] !== "string" || !args[key].trim()) {
      throw new Error(
        `\`${key}\` must be a non-empty string when calling \`update_company\`.`
      );
    }
  }
  if (photoUploadFields.length > 1) {
    throw new Error(
      "Provide either `founderPhotoFilePath` or `founderPhotoBase64`, not both, when calling `update_company`."
    );
  }
  if (photoUploadFields.length > 0 && args["founderPhotoUrl"] !== undefined) {
    throw new Error(
      "Provide either `founderPhotoUrl` or an uploaded founder photo, not both, when calling `update_company`."
    );
  }

  // An uploaded photo goes to its own endpoint, so it may be the only field.
  if (Object.keys(body).length === 0 && photoUploadFields.length === 0) {
    throw new Error(
      `Provide at least one of ${[...COMPANY_UPDATE_FIELDS, ...COMPANY_PHOTO_UPLOAD_FIELDS].map((key) => `\`${key}\``).join(", ")} when calling \`update_company\`.`
    );
  }

  if (
    args["darkModeLogoUrl"] !== undefined &&
    args["darkModeLogoUrl"] !== null &&
    typeof args["darkModeLogoUrl"] !== "string"
  ) {
    throw new Error(
      "`darkModeLogoUrl` must be a URL string, or null to use the automatic dark-mode logo, when calling `update_company`."
    );
  }

  if (
    args["founderPhotoUrl"] !== undefined &&
    args["founderPhotoUrl"] !== null &&
    typeof args["founderPhotoUrl"] !== "string"
  ) {
    throw new Error(
      "`founderPhotoUrl` must be a URL string, or null to remove the photo, when calling `update_company`."
    );
  }

  for (const key of [
    "name",
    "description",
    "logoUrl",
    "founderName",
    "primaryColor",
    "toneVoice",
    "companyContext",
    "emailDesignPrompt",
    "emailLengthPreference",
    "emailPreset",
    "footerStyle",
    "footerMode",
    "privacyPolicyUrl",
    "termsUrl",
    "address",
    "language",
    "fontFamily",
    "emailDirection",
    "senderProfileId",
    "fromEmail",
    "fromName",
    "replyProfileId",
    "replyTo",
    "replyToName",
    "replyTrackingDomainMode",
  ]) {
    if (args[key] !== undefined && typeof args[key] !== "string") {
      throw new Error(
        `\`${key}\` must be a string when calling \`update_company\`.`
      );
    }
  }

  // null clears the category, so it is not a plain string arg. The API
  // validates the value itself.
  if (
    args.websiteType !== undefined &&
    args.websiteType !== null &&
    typeof args.websiteType !== "string"
  ) {
    throw new Error(
      "`websiteType` must be saas, content, ecommerce, offline, mobile_app, other, or null when calling `update_company`."
    );
  }

  // null clears the AI email style choice, so it is not a plain string arg.
  if (
    args.emailStylePreference !== undefined &&
    args.emailStylePreference !== null &&
    typeof args.emailStylePreference !== "string"
  ) {
    throw new Error(
      "`emailStylePreference` must be visual, plain, or null when calling `update_company`."
    );
  }

  validateOptionalObjectArg("update_company", args, "brandColors");
  validateOptionalObjectArg("update_company", args, "socialLinks");
  validateOptionalObjectArg("update_company", args, "pricing");

  // emailTheme is nullable: null resets the company to the platform default
  // theme, so it cannot use validateOptionalObjectArg.
  if (
    args.emailTheme !== undefined &&
    args.emailTheme !== null &&
    !isRecord(args.emailTheme)
  ) {
    throw new Error(
      "`emailTheme` must be an object or null when calling `update_company`."
    );
  }
  // footerTheme is nullable too: null resets the auto-added footer theme.
  if (
    args.footerTheme !== undefined &&
    args.footerTheme !== null &&
    !isRecord(args.footerTheme)
  ) {
    throw new Error(
      "`footerTheme` must be an object or null when calling `update_company`."
    );
  }
  validateOptionalArrayArg("update_company", args, "valueProps");
  validateOptionalArrayArg("update_company", args, "testimonials");

  // defaultSubscriberListIds is nullable and the three states are distinct:
  // null = every list, [] = no list, populated = exactly those lists. It
  // therefore cannot use validateOptionalArrayArg, which would reject null.
  if (
    args.defaultSubscriberListIds !== undefined &&
    args.defaultSubscriberListIds !== null
  ) {
    if (!Array.isArray(args.defaultSubscriberListIds)) {
      throw new Error(
        "`defaultSubscriberListIds` must be an array of list IDs, null for every list, or [] for no list when calling `update_company`."
      );
    }
    if (
      args.defaultSubscriberListIds.some(
        (listId) => typeof listId !== "string" || listId.trim() === ""
      )
    ) {
      throw new Error(
        "`defaultSubscriberListIds` must contain non-empty list IDs when calling `update_company`."
      );
    }
  }

  for (const key of [
    "replyTrackingEnabled",
    "forwardReplies",
    "transactionalReplyTrackingEnabled",
  ] as const) {
    if (args[key] !== undefined && typeof args[key] !== "boolean") {
      throw new Error(
        `\`${key}\` must be a boolean when calling \`update_company\`.`
      );
    }
  }

  if (
    args.replyTrackingDomainMode !== undefined &&
    args.replyTrackingDomainMode !== "sequenzy" &&
    args.replyTrackingDomainMode !== "custom"
  ) {
    throw new Error(
      "`replyTrackingDomainMode` must be `sequenzy` or `custom` when calling `update_company`."
    );
  }

  if (
    typeof args.primaryColor === "string" &&
    !/^#[0-9a-f]{6}$/i.test(args.primaryColor.trim())
  ) {
    throw new Error(
      "`primaryColor` must be a 6-digit hex color such as #f97316 when calling `update_company`."
    );
  }

  for (const key of ["fromEmail", "replyTo"] as const) {
    const value = args[key];
    if (typeof value === "string" && !isValidBareHeaderEmail(value)) {
      throw new Error(
        `\`${key}\` must be a valid email address when calling \`update_company\`.`
      );
    }
  }
  for (const key of ["fromName", "replyToName"] as const) {
    const value = args[key];
    if (typeof value === "string" && hasControlCharacters(value)) {
      throw new Error(
        `\`${key}\` contains control characters when calling \`update_company\`.`
      );
    }
  }
  // `fromName`/`replyToName` are valid on their own: without an address or a
  // profile ID they rename the company's existing default profile. The server
  // rejects the case where no such profile exists yet, and the case where an
  // address carries several display names and the target is ambiguous.

  return body;
}

export const TRACKING_SETTINGS_UPDATE_FIELDS = [
  "openTrackingEnabled",
  "clickTrackingEnabled",
  "transactionalOpenTrackingEnabled",
  "transactionalClickTrackingEnabled",
  "transactionalReplyTrackingEnabled",
  "strictBotFilteringEnabled",
  "unsubscribeTrackingEnabled",
  "emailContentStorageEnabled",
  "defaultAttributionWindowHours",
  "doubleOptInEnabled",
  "doubleOptInOneClick",
  "blockedSignupDomains",
  "blockedSignupCountries",
  "doubleOptInRedirectUrl",
  "autoUtmEnabled",
  "autoUtmSettings",
] as const;

const AUTO_UTM_FIELDS = [
  "source",
  "medium",
  "campaign",
  "content",
  "term",
] as const;

export function buildUpdateTrackingSettingsBody(
  args: Record<string, unknown>
): Record<string, unknown> {
  const allowedKeys = new Set([
    "companyId",
    ...TRACKING_SETTINGS_UPDATE_FIELDS,
  ]);
  const unsupportedKeys = Object.keys(args).filter(
    (key) => !allowedKeys.has(key)
  );

  if (unsupportedKeys.length > 0) {
    throw new Error(
      `\`update_tracking_settings\` accepts only tracking settings. Unsupported field${unsupportedKeys.length === 1 ? "" : "s"}: ${unsupportedKeys.map((key) => `\`${key}\``).join(", ")}. Reply tracking is set with \`update_company\`.`
    );
  }

  const body: Record<string, unknown> = {};
  for (const key of TRACKING_SETTINGS_UPDATE_FIELDS) {
    if (args[key] !== undefined) {
      body[key] = args[key];
    }
  }

  if (Object.keys(body).length === 0) {
    throw new Error(
      `Provide at least one of ${TRACKING_SETTINGS_UPDATE_FIELDS.map((key) => `\`${key}\``).join(", ")} when calling \`update_tracking_settings\`.`
    );
  }

  for (const key of [
    "openTrackingEnabled",
    "clickTrackingEnabled",
    "transactionalOpenTrackingEnabled",
    "transactionalClickTrackingEnabled",
    "strictBotFilteringEnabled",
    "unsubscribeTrackingEnabled",
    "emailContentStorageEnabled",
    "doubleOptInEnabled",
    "doubleOptInOneClick",
    "autoUtmEnabled",
  ] as const) {
    if (args[key] !== undefined && typeof args[key] !== "boolean") {
      throw new Error(
        `\`${key}\` must be a boolean when calling \`update_tracking_settings\`.`
      );
    }
  }

  if (
    args.defaultAttributionWindowHours !== undefined &&
    (typeof args.defaultAttributionWindowHours !== "number" ||
      !Number.isInteger(args.defaultAttributionWindowHours) ||
      args.defaultAttributionWindowHours < 1 ||
      args.defaultAttributionWindowHours > 720)
  ) {
    throw new Error(
      "`defaultAttributionWindowHours` must be a whole number of hours between 1 and 720 when calling `update_tracking_settings`."
    );
  }

  for (const key of [
    "blockedSignupDomains",
    "blockedSignupCountries",
  ] as const) {
    const value = args[key];
    if (
      value !== undefined &&
      (!Array.isArray(value) ||
        value.some((entry) => typeof entry !== "string" || !entry.trim()))
    ) {
      throw new Error(
        `${key} must be an array of nonempty strings. Pass [] to clear it.`
      );
    }
  }

  // doubleOptInRedirectUrl is nullable: null clears the redirect, keeping
  // subscribers on the branded confirmation page.
  if (
    args.doubleOptInRedirectUrl !== undefined &&
    args.doubleOptInRedirectUrl !== null &&
    typeof args.doubleOptInRedirectUrl !== "string"
  ) {
    throw new Error(
      "`doubleOptInRedirectUrl` must be a URL string or null when calling `update_tracking_settings`."
    );
  }

  // autoUtmSettings is nullable: null resets every UTM parameter to the
  // platform defaults, so it cannot use validateOptionalObjectArg.
  if (
    args.autoUtmSettings !== undefined &&
    args.autoUtmSettings !== null &&
    !isRecord(args.autoUtmSettings)
  ) {
    throw new Error(
      "`autoUtmSettings` must be an object or null when calling `update_tracking_settings`."
    );
  }

  if (isRecord(args.autoUtmSettings)) {
    const settings = args.autoUtmSettings;
    const unsupportedUtmKeys = Object.keys(settings).filter(
      (key) => !(AUTO_UTM_FIELDS as readonly string[]).includes(key)
    );
    if (unsupportedUtmKeys.length > 0) {
      throw new Error(
        `\`autoUtmSettings\` accepts only ${AUTO_UTM_FIELDS.map((key) => `\`${key}\``).join(", ")}. Unsupported: ${unsupportedUtmKeys.map((key) => `\`${key}\``).join(", ")}.`
      );
    }
    for (const key of AUTO_UTM_FIELDS) {
      const value = settings[key];
      if (value !== undefined && value !== null && typeof value !== "string") {
        throw new Error(
          `\`autoUtmSettings.${key}\` must be a string or null when calling \`update_tracking_settings\`.`
        );
      }
    }
  }

  return body;
}

type SendingIdentityPair = {
  profileKey: string;
  emailKey: string;
  nameKey: string;
  addressLabel: string;
};

const SENDER_IDENTITY_PAIR: SendingIdentityPair = {
  profileKey: "senderProfileId",
  emailKey: "fromEmail",
  nameKey: "fromName",
  addressLabel: "From",
};

const REPLY_IDENTITY_PAIR: SendingIdentityPair = {
  profileKey: "replyProfileId",
  emailKey: "replyTo",
  nameKey: "replyToName",
  addressLabel: "Reply-To",
};

/**
 * The remedy the caller wanted. Rejecting a name that sits beside a profile is
 * only half an answer: the caller asked for a display name, and telling them to
 * drop `senderProfileId` trades away an already-resolved, send-ready profile to
 * get one. A sequence keeps a display-name override on every email step, so
 * there the name moves down a level and the profile stays. Campaigns and
 * account defaults have no such slot, so they keep the address-swap remedy.
 */
function getSendingIdentityRemedy(input: {
  pair: SendingIdentityPair;
  nameHasStepOverride?: boolean | undefined;
}): string {
  const { profileKey, emailKey, nameKey } = input.pair;
  if (input.nameHasStepOverride) {
    return `To keep \`${profileKey}\` and still change the display name, send \`${profileKey}\` on its own and set \`${nameKey}\` on each email step, where it applies as a per-step display-name override. To change the address instead, omit \`${profileKey}\` and send \`${emailKey}\` (optionally with \`${nameKey}\`).`;
  }
  return `To use a different address or display name, omit \`${profileKey}\` and send \`${emailKey}\` (optionally with \`${nameKey}\`) instead.`;
}

/**
 * A saved profile carries both the address and the display name, so pairing it
 * with the address/name fields has no meaning. Callers used to learn that one
 * rejection at a time - `senderProfileId` plus `fromName` asked for
 * `fromEmail`, and supplying `fromEmail` then said not to send both - so every
 * rejection here states the whole rule and how to get the intended result.
 */
function validateSendingIdentityPair(input: {
  toolName: string;
  args: Record<string, unknown>;
  pair: SendingIdentityPair;
  location?: string | undefined;
  /** Preserves each call site's established field order in the message. */
  profileFirst?: boolean | undefined;
  /** Sequence steps keep the name as a per-step override, not profile data. */
  nameIsOverride?: boolean | undefined;
  /**
   * Set by sequence-level tools, whose email steps accept `nameKey` as a
   * per-step override. It changes only the suggested remedy, never what is
   * accepted here.
   */
  nameHasStepOverride?: boolean | undefined;
  /** Set by send_email, which accepts a Reply-To address-list or array. */
  allowAddressList?: boolean | undefined;
}): void {
  const { profileKey, emailKey, nameKey, addressLabel } = input.pair;
  const hasProfile = input.args[profileKey] !== undefined;
  const hasEmail = input.args[emailKey] !== undefined;
  const hasName = input.args[nameKey] !== undefined;
  const callSuffix = input.location
    ? `for ${input.location} when calling \`${input.toolName}\``
    : `when calling \`${input.toolName}\``;
  const profileRule = `\`${profileKey}\` already sets both the ${addressLabel} address and the display name, so send it without \`${emailKey}\`${
    input.nameIsOverride ? "" : ` and \`${nameKey}\``
  }.`;
  const remedy = getSendingIdentityRemedy({
    pair: input.pair,
    nameHasStepOverride: input.nameHasStepOverride,
  });
  const stepOverrideHint = `For a per-email display name, set \`${nameKey}\` on the email steps instead.`;

  if (hasProfile && hasEmail) {
    const [first, second] = input.profileFirst
      ? [profileKey, emailKey]
      : [emailKey, profileKey];
    // A caller who also sent the name is one retry away from the name conflict
    // below, so answer both halves now rather than one rejection at a time.
    const nameHint =
      hasName && input.nameHasStepOverride ? ` ${stepOverrideHint}` : "";
    throw new Error(
      `Provide either \`${first}\` or \`${second}\` ${callSuffix}, not both. ${profileRule}${nameHint}`
    );
  }
  if (hasProfile && hasName && !input.nameIsOverride) {
    throw new Error(
      `\`${nameKey}\` cannot be combined with \`${profileKey}\` ${callSuffix}. ${profileRule} ${remedy}`
    );
  }
  if (hasName && !hasEmail && !input.nameIsOverride) {
    throw new Error(
      `\`${nameKey}\` requires \`${emailKey}\` ${callSuffix}. Send \`${nameKey}\` with the \`${emailKey}\` it names, or send \`${profileKey}\` on its own to use an existing profile's address and name.${
        input.nameHasStepOverride ? ` ${stepOverrideHint}` : ""
      }`
    );
  }

  const rawName = input.args[nameKey];
  if (typeof rawName === "string" && hasControlCharacters(rawName)) {
    throw new Error(
      `\`${nameKey}\` contains control characters ${callSuffix}.`
    );
  }

  if (hasEmail && input.pair === REPLY_IDENTITY_PAIR) {
    if (input.allowAddressList) {
      validateReplyToAddressList(input.args[emailKey], {
        toolName: input.toolName,
        callSuffix,
        hasReplyToName: hasName,
      });
    } else {
      const rawEmail = input.args[emailKey];
      if (typeof rawEmail !== "string" || !isValidBareHeaderEmail(rawEmail)) {
        throw new Error(
          `\`${emailKey}\` must be a valid email address ${callSuffix}.`
        );
      }
    }
  }
}

/**
 * Validates the campaign/sequence-level sending identity fields, where the
 * display name belongs to the sender or reply profile rather than the record.
 */
export function validateSendingIdentityArgs(
  toolName: string,
  args: Record<string, unknown>,
  options?: {
    /** `replyFirst` keeps `update_campaign` reporting reply conflicts first. */
    replyFirst?: boolean;
    /**
     * Set by sequence tools so a rejected `fromName` points at the per-step
     * override. Only the sender pair has one; an address carries a single
     * Reply-To name company-wide, so `replyToName` has nowhere to go.
     */
    hasEmailSteps?: boolean;
    /** Set by send_email, which accepts a Reply-To address-list or array. */
    allowReplyToList?: boolean;
  }
): void {
  const pairs = options?.replyFirst
    ? [REPLY_IDENTITY_PAIR, SENDER_IDENTITY_PAIR]
    : [SENDER_IDENTITY_PAIR, REPLY_IDENTITY_PAIR];
  for (const pair of pairs) {
    validateSendingIdentityPair({
      toolName,
      args,
      pair,
      nameHasStepOverride:
        options?.hasEmailSteps === true && pair === SENDER_IDENTITY_PAIR,
      allowAddressList:
        options?.allowReplyToList === true && pair === REPLY_IDENTITY_PAIR,
    });
  }
}

export const sequenceEmailStepIdentityKeys = [
  "senderProfileId",
  "fromEmail",
  "fromName",
  "replyProfileId",
  "replyTo",
  "replyToName",
] as const;

export function hasSequenceEmailStepIdentityArgs(
  step: Record<string, unknown>
): boolean {
  return sequenceEmailStepIdentityKeys.some((key) => step[key] !== undefined);
}

export function isSequenceEmailPathStep(
  step: Record<string, unknown>
): boolean {
  if (typeof step.nodeType === "string") {
    return step.nodeType === "action_email";
  }

  return step.type === undefined || step.type === "email";
}

export function validateSequenceEmailStepIdentityArgs(
  toolName: string,
  location: string,
  step: Record<string, unknown>
): void {
  for (const key of sequenceEmailStepIdentityKeys) {
    const value = step[key];
    if (value !== undefined && typeof value !== "string") {
      throw new Error(
        `\`${key}\` must be a string for ${location} when calling \`${toolName}\`.`
      );
    }
  }
  // A step-level `fromName` is a display-name override the send path applies on
  // top of whichever profile the step resolves to, so it may stand alone or sit
  // beside `senderProfileId`. `replyToName` has no such override.
  validateSendingIdentityPair({
    toolName,
    args: step,
    pair: SENDER_IDENTITY_PAIR,
    location,
    profileFirst: true,
    nameIsOverride: true,
  });
  validateSendingIdentityPair({
    toolName,
    args: step,
    pair: REPLY_IDENTITY_PAIR,
    location,
    profileFirst: true,
  });
}

export function validateSequencePathStepIdentityArgs(
  toolName: string,
  location: string,
  step: Record<string, unknown>
): void {
  if (
    hasSequenceEmailStepIdentityArgs(step) &&
    !isSequenceEmailPathStep(step)
  ) {
    throw new Error(
      `Sender identity fields are only supported for email steps at ${location} when calling \`${toolName}\`.`
    );
  }

  validateSequenceEmailStepIdentityArgs(toolName, location, step);
}

export function validateSequenceEmailStepIdentityArray(
  toolName: string,
  location: string,
  value: unknown
): void {
  if (!Array.isArray(value)) return;
  value.forEach((step, index) => {
    if (isRecord(step)) {
      validateSequenceEmailStepIdentityArgs(
        toolName,
        `${location}[${index}]`,
        step
      );
    }
  });
}

export function validateSequencePathStepIdentityArray(
  toolName: string,
  location: string,
  value: unknown
): void {
  if (!Array.isArray(value)) return;
  value.forEach((step, index) => {
    if (isRecord(step)) {
      validateSequencePathStepIdentityArgs(
        toolName,
        `${location}[${index}]`,
        step
      );
    }
  });
}

export function validateUpdateSequenceStepIdentities(
  args: Record<string, unknown>
): void {
  const toolName = "update_sequence";
  validateSequenceEmailStepIdentityArray(toolName, "emails", args.emails);
  validateSequenceEmailStepIdentityArray(toolName, "steps", args.steps);

  if (isRecord(args.insertSteps)) {
    validateSequencePathStepIdentityArray(
      toolName,
      "insertSteps.steps",
      args.insertSteps.steps
    );
  }

  if (!isRecord(args.branch)) return;
  if (Array.isArray(args.branch.branches)) {
    args.branch.branches.forEach((branch, branchIndex) => {
      if (isRecord(branch)) {
        validateSequencePathStepIdentityArray(
          toolName,
          `branch.branches[${branchIndex}].steps`,
          branch.steps
        );
      }
    });
  }
  validateSequencePathStepIdentityArray(
    toolName,
    "branch.elseSteps",
    args.branch.elseSteps
  );
}

export function buildUpdateSequenceBody(
  args: Record<string, unknown>
): Record<string, unknown> {
  validateLabelsArg("update_sequence", args);
  const triggerFields = [
    "additionalTriggers",
    "listId",
    "listIds",
    "listScope",
    "tagName",
    "tagNames",
    "segmentId",
    "stopOnSegmentExit",
    "fieldName",
    "fieldOperator",
    "fieldValue",
    "fieldValues",
    "fieldFromValue",
    "eventName",
    "propertyFilters",
    "integrationSlug",
    "integrationEventKey",
    "customIntegration",
    "inactiveDays",
    "inactivityBaseline",
    "minCount",
    "timeWindowDays",
  ];
  if (
    args.trigger === undefined &&
    triggerFields.some((field) => args[field] !== undefined)
  ) {
    throw new Error(
      "Provide `trigger` when replacing sequence trigger configuration with `update_sequence`."
    );
  }
  validateSequenceListScopeArgs("update_sequence", args);
  validateSendingIdentityArgs("update_sequence", args, { hasEmailSteps: true });
  if (
    args.clearEnrollmentFieldPath === true &&
    args.enrollmentFieldPath !== undefined
  ) {
    throw new Error(
      "Provide either `enrollmentFieldPath` or `clearEnrollmentFieldPath` when calling `update_sequence`, not both."
    );
  }
  if (args.clearSendingWindow === true && args.sendingWindow !== undefined) {
    throw new Error(
      "Provide either `sendingWindow` or `clearSendingWindow` when calling `update_sequence`, not both."
    );
  }
  if (args.clearBccEmails === true && args.bccEmails !== undefined) {
    throw new Error(
      "Provide either `bccEmails` or `clearBccEmails` when calling `update_sequence`, not both."
    );
  }
  if (args.clearPublicName === true && args.publicName !== undefined) {
    throw new Error(
      "Provide either `publicName` or `clearPublicName` when calling `update_sequence`, not both."
    );
  }
  if (args.clearKeyDates === true && args.keyDates !== undefined) {
    throw new Error(
      "Provide either `keyDates` or `clearKeyDates` when calling `update_sequence`, not both."
    );
  }
  if (
    args.clearAudienceAutoEnroll === true &&
    args.audienceAutoEnroll !== undefined
  ) {
    throw new Error(
      "Provide either `audienceAutoEnroll` or `clearAudienceAutoEnroll` when calling `update_sequence`, not both."
    );
  }
  if (args.branch !== undefined && args.insertSteps !== undefined) {
    throw new Error(
      "Provide either `branch` or `insertSteps` when calling `update_sequence`, not both."
    );
  }
  validateUpdateSequenceStepIdentities(args);

  const body = { ...args };
  // The company travels in the X-Company-Id header and the sequence in the
  // path; the API reports body fields it ignores as warnings.
  delete body.companyId;
  delete body.sequenceId;
  delete body.clearEnrollmentFieldPath;
  delete body.clearSendingWindow;
  delete body.clearBccEmails;
  delete body.clearPublicName;
  delete body.clearKeyDates;
  delete body.clearAudienceAutoEnroll;

  if (args.clearEnrollmentFieldPath === true) {
    body.enrollmentFieldPath = null;
  }
  if (args.clearSendingWindow === true) {
    body.sendingWindow = null;
  }
  if (args.clearBccEmails === true) {
    body.bccEmails = null;
  }
  if (args.clearPublicName === true) {
    body.publicName = null;
  }
  if (args.clearKeyDates === true) {
    body.keyDates = null;
  }
  if (args.clearAudienceAutoEnroll === true) {
    body.audienceAutoEnroll = null;
  }

  return body;
}

const SEQUENCE_AUDIENCE_TYPES = new Set([
  "all",
  "lists",
  "segment",
  "filtered",
  "rules",
]);

export function buildSequenceAudienceEnrollmentBody(
  args: Record<string, unknown>
): {
  audience: Record<string, unknown>;
  targetNodeId?: string;
  /** ISO date-time to start the run later (ignored on dry runs). */
  scheduledFor?: string;
  /** Rollout window in whole hours (1-168) to pace enrollment (ignored on dry runs). */
  spreadOverHours?: number;
  /** Run-level data read in emails as {{enrollment.<path>}} (ignored on dry runs). */
  data?: Record<string, unknown>;
  /** Estimate only (default). Only an explicit false starts a run. */
  dryRun: boolean;
} {
  const audience = args.audience;
  if (
    typeof audience !== "object" ||
    audience === null ||
    Array.isArray(audience) ||
    !SEQUENCE_AUDIENCE_TYPES.has(
      String((audience as Record<string, unknown>).type)
    )
  ) {
    throw new Error(
      "Provide `audience` with a `type` of all, lists, segment, filtered, or rules when calling `enroll_sequence_audience`."
    );
  }
  const typed = audience as Record<string, unknown>;
  if (
    typed.type === "lists" &&
    (!Array.isArray(typed.listIds) || typed.listIds.length === 0)
  ) {
    throw new Error(
      "`audience.listIds` must contain at least one list ID when `audience.type` is lists."
    );
  }
  if (typed.type === "segment" && typeof typed.segmentId !== "string") {
    throw new Error(
      "`audience.segmentId` is required when `audience.type` is segment."
    );
  }
  const targetNodeId =
    typeof args.targetNodeId === "string" && args.targetNodeId.trim()
      ? args.targetNodeId.trim()
      : undefined;
  if (
    args.dryRun !== undefined &&
    typeof args.dryRun !== "boolean" &&
    args.dryRun !== "true" &&
    args.dryRun !== "false"
  ) {
    throw new Error(
      "`dryRun` must be a boolean when calling `enroll_sequence_audience`."
    );
  }
  const dryRun = args.dryRun !== false && args.dryRun !== "false";
  const scheduledFor =
    typeof args.scheduledFor === "string" && args.scheduledFor.trim()
      ? args.scheduledFor.trim()
      : undefined;
  if (args.scheduledFor !== undefined && scheduledFor === undefined) {
    throw new Error(
      "`scheduledFor` must be an ISO 8601 date-time when calling `enroll_sequence_audience`."
    );
  }
  if (scheduledFor !== undefined && Number.isNaN(Date.parse(scheduledFor))) {
    throw new Error(
      "`scheduledFor` must be an ISO 8601 date-time when calling `enroll_sequence_audience`."
    );
  }
  let spreadOverHours: number | undefined;
  if (args.spreadOverHours !== undefined && args.spreadOverHours !== null) {
    if (
      typeof args.spreadOverHours !== "number" ||
      !Number.isInteger(args.spreadOverHours) ||
      args.spreadOverHours < 1 ||
      args.spreadOverHours > 168
    ) {
      throw new Error(
        "`spreadOverHours` must be a whole number of hours between 1 and 168 when calling `enroll_sequence_audience`."
      );
    }
    spreadOverHours = args.spreadOverHours;
  }
  // `{}` and null mean "no data", same as the REST API and CLI.
  let data: Record<string, unknown> | undefined;
  if (args.data !== undefined && args.data !== null) {
    if (typeof args.data !== "object" || Array.isArray(args.data)) {
      throw new Error(
        '`data` must be a JSON object (for example {"discount_percent": 20}) when calling `enroll_sequence_audience`.'
      );
    }
    if (Object.keys(args.data).length > 0) {
      data = args.data as Record<string, unknown>;
    }
  }
  return {
    audience: typed,
    ...(targetNodeId ? { targetNodeId } : {}),
    ...(scheduledFor ? { scheduledFor } : {}),
    ...(spreadOverHours !== undefined ? { spreadOverHours } : {}),
    ...(data ? { data } : {}),
    dryRun,
  };
}

function validateGoalTriggerArgs(
  toolName: "create_sequence_goal" | "create_campaign_goal",
  args: Record<string, unknown>
): void {
  const triggerType = args.triggerType ?? "event";
  if (triggerType === "event") {
    if (
      typeof args.triggerEventName !== "string" ||
      args.triggerEventName.trim().length === 0
    ) {
      throw new Error(
        `\`triggerEventName\` is required when calling \`${toolName}\` with an event goal (the default \`triggerType\`).`
      );
    }
    return;
  }

  if (triggerType === "tag_added") {
    if (
      typeof args.triggerTagName !== "string" ||
      args.triggerTagName.trim().length === 0
    ) {
      throw new Error(
        `\`triggerTagName\` is required when calling \`${toolName}\` with \`triggerType: "tag_added"\`.`
      );
    }
    return;
  }

  if (
    typeof args.attributePath !== "string" ||
    args.attributePath.trim().length === 0
  ) {
    throw new Error(
      `\`attributePath\` is required when calling \`${toolName}\` with \`triggerType: "attribute_change"\`.`
    );
  }
  const attributeCondition = args.attributeCondition ?? "changed";
  const hasAttributeValue =
    typeof args.attributeValue === "string" &&
    args.attributeValue.trim().length > 0;
  const hasAttributePreviousValue =
    typeof args.attributePreviousValue === "string" &&
    args.attributePreviousValue.trim().length > 0;
  if (
    (attributeCondition === "changed_to" ||
      attributeCondition === "changed_from_to") &&
    !hasAttributeValue
  ) {
    throw new Error(
      `\`attributeValue\` is required when calling \`${toolName}\` with \`attributeCondition\` \`changed_to\` or \`changed_from_to\`.`
    );
  }
  if (attributeCondition === "changed_from_to" && !hasAttributePreviousValue) {
    throw new Error(
      `\`attributePreviousValue\` is required when calling \`${toolName}\` with \`attributeCondition: "changed_from_to"\`.`
    );
  }
}

export function validateCreateSequenceGoalArgs(
  args: Record<string, unknown>
): void {
  validateGoalTriggerArgs("create_sequence_goal", args);
}

export function validateCreateCampaignGoalArgs(
  args: Record<string, unknown>
): void {
  validateGoalTriggerArgs("create_campaign_goal", args);
}

export function validateUpdateSequenceGoalArgs(
  args: Record<string, unknown>
): void {
  validateUpdateGoalTriggerArgs("update_sequence_goal", args);
}

export function validateUpdateCampaignGoalArgs(
  args: Record<string, unknown>
): void {
  validateUpdateGoalTriggerArgs("update_campaign_goal", args);
}

function validateUpdateGoalTriggerArgs(
  toolName: "update_sequence_goal" | "update_campaign_goal",
  args: Record<string, unknown>
): void {
  // Partial updates are allowed: when the trigger type is unchanged, the API
  // preserves the goal's stored trigger fields, so omitted fields must not be
  // required here. Only explicitly provided empty values are rejected locally.
  if (
    typeof args.triggerEventName === "string" &&
    args.triggerEventName.trim().length === 0
  ) {
    throw new Error(
      `\`triggerEventName\` must be a non-empty string when provided to \`${toolName}\`.`
    );
  }
  if (
    typeof args.attributePath === "string" &&
    args.attributePath.trim().length === 0
  ) {
    throw new Error(
      `\`attributePath\` must be a non-empty string when provided to \`${toolName}\`.`
    );
  }
  if (
    typeof args.triggerTagName === "string" &&
    args.triggerTagName.trim().length === 0
  ) {
    throw new Error(
      `\`triggerTagName\` must be a non-empty string when provided to \`${toolName}\`.`
    );
  }
}

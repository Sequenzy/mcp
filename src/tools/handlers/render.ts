import { apiRequest } from "../../runtime.js";
import { optionalString, requiredString } from "../internal.js";

const INLINE_CONTENT_KEYS = ["blocks", "html"] as const;

const INLINE_ONLY_KEYS = [
  "subject",
  "previewText",
  "emailTheme",
  "fontFamily",
  "emailDirection",
  "isTransactional",
] as const;

/**
 * Resolve the single target the caller asked for. Saved ids and inline
 * blocks/html map to different endpoints, so ambiguity has to fail loudly
 * rather than silently picking one and rendering (or checking) the wrong email.
 */
function resolveEmailTargetPath(
  toolName: "render_email" | "check_email",
  action: "render" | "check",
  args: Record<string, unknown>
): { path: string; isInline: boolean } {
  const campaignId = optionalString(args, "campaignId");
  const sequenceId = optionalString(args, "sequenceId");
  const templateId = optionalString(args, "templateId");
  const hasBlocks = args["blocks"] !== undefined;
  const hasHtml = args["html"] !== undefined;
  const hasInline = hasBlocks || hasHtml;

  if (toolName === "check_email" && hasInline) {
    throw new Error(
      "check_email only checks saved emails and requires one of campaignId, sequenceId plus nodeId, or templateId."
    );
  }

  if (hasBlocks && hasHtml) {
    throw new Error("render_email accepts either blocks or html, not both.");
  }

  const targets = [
    campaignId !== undefined ? "campaignId" : undefined,
    sequenceId !== undefined ? "sequenceId" : undefined,
    templateId !== undefined ? "templateId" : undefined,
    hasInline ? "blocks/html" : undefined,
  ].filter((value) => value !== undefined);

  if (targets.length === 0) {
    throw new Error(
      toolName === "render_email"
        ? "render_email requires one of campaignId, sequenceId plus nodeId, templateId, blocks, or html."
        : `${toolName} requires one of campaignId, sequenceId plus nodeId, or templateId.`
    );
  }

  if (targets.length > 1) {
    throw new Error(
      toolName === "render_email"
        ? "render_email accepts exactly one of campaignId, sequenceId, templateId, or inline blocks/html."
        : `${toolName} accepts exactly one of campaignId, sequenceId, or templateId.`
    );
  }

  if (hasInline) {
    if (args["variantId"] !== undefined || args["variationId"] !== undefined) {
      throw new Error(
        "variantId and variationId only apply to saved campaigns or sequence steps, not inline blocks/html renders."
      );
    }
    return { path: "/api/v1/templates/render", isInline: true };
  }

  if (toolName === "render_email") {
    const inlineOnlyUsed = INLINE_ONLY_KEYS.filter(
      (key) => args[key] !== undefined
    );
    if (inlineOnlyUsed.length > 0) {
      throw new Error(
        `${inlineOnlyUsed.join(", ")} only apply to inline blocks/html renders.`
      );
    }
  }

  if (campaignId !== undefined) {
    return {
      path: `/api/v1/campaigns/${encodeURIComponent(campaignId)}/${action}`,
      isInline: false,
    };
  }

  if (sequenceId !== undefined) {
    const nodeId = requiredString(toolName, args, "nodeId");
    return {
      path: `/api/v1/sequences/${encodeURIComponent(
        sequenceId
      )}/nodes/${encodeURIComponent(nodeId)}/${action}`,
      isInline: false,
    };
  }

  return {
    path: `/api/v1/templates/${encodeURIComponent(
      templateId as string
    )}/${action}`,
    isInline: false,
  };
}

const RENDER_BODY_KEYS = [
  "subscriberId",
  "subscriber",
  "variables",
  "locale",
  "variantId",
  "variationId",
  "tracking",
] as const;

const INLINE_RENDER_BODY_KEYS = [
  ...INLINE_CONTENT_KEYS,
  ...INLINE_ONLY_KEYS,
  "subscriberId",
  "subscriber",
  "variables",
  "locale",
  "tracking",
] as const;

const CHECK_BODY_KEYS = [
  "subscriberId",
  "subscriber",
  "variables",
  "locale",
  "variantId",
  "variationId",
  "links",
] as const;

export async function handleRenderTools(
  name: string,
  args: Record<string, unknown>
): Promise<{ handled: boolean; result: unknown }> {
  if (name !== "render_email" && name !== "check_email") {
    return { handled: false, result: undefined };
  }

  const isCheck = name === "check_email";
  const { path, isInline } = resolveEmailTargetPath(
    name,
    isCheck ? "check" : "render",
    args
  );
  const body: Record<string, unknown> = {};
  const keys = isCheck
    ? CHECK_BODY_KEYS
    : isInline
      ? INLINE_RENDER_BODY_KEYS
      : RENDER_BODY_KEYS;
  for (const key of keys) {
    if (args[key] !== undefined) {
      body[key] = args[key];
    }
  }

  const result = await apiRequest(
    "POST",
    path,
    body,
    optionalString(args, "companyId")
  );

  return { handled: true, result };
}

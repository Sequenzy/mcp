import {
  formatDefaultedCompanyNote,
  withCompanyDefaultCollector,
} from "../company-default-notice.js";
import { buildMcpErrorResult, formatMcpError } from "../error-output.js";
import type { Tool } from "../mcp-types.js";

import { toolDefinitions } from "./definitions/index.js";
import { toolHandlers } from "./handlers/index.js";
import {
  addAppUrlsToToolResult,
  extractResultError,
  toStructuredContent,
  withRequiredToolHints,
  withToolOutputSchema,
} from "./internal.js";
import {
  assertOpenAiInputPolicy,
  getOpenAiToolTarget,
  projectOpenAiToolResult,
  withOpenAiDefaultArguments,
} from "./openai-profile.js";
import type { SequenzyToolCallResult } from "./output-schemas.js";
import {
  getProfileToolByName,
  getToolsForProfile,
  type SequenzyMcpProfile,
} from "./profiles.js";
import { addRawHtmlWarning } from "./raw-html-warning.js";
import {
  NICHE_TOOLSETS,
  resolveToolsetVisibility,
  type ToolsetVisibilityOptions,
} from "./toolsets.js";
import { assertKnownToolArguments } from "./unknown-arguments.js";
import { emailLinkForBlockedCall } from "./verification-link.js";

export const tools: Tool[] = toolDefinitions
  .map(withToolOutputSchema)
  .map(withRequiredToolHints);

interface HandleToolCallOptions extends ToolsetVisibilityOptions {
  profile?: SequenzyMcpProfile;
  remoteOnly?: boolean | undefined;
}

function isRecoverablePartialResult(name: string, result: unknown): boolean {
  if (
    name !== "import_subscriber_events" ||
    result === null ||
    typeof result !== "object"
  ) {
    return false;
  }

  const record = result as Record<string, unknown>;
  return (
    record.success === false &&
    typeof record.total === "number" &&
    typeof record.recorded === "number" &&
    typeof record.duplicates === "number" &&
    typeof record.failed === "number" &&
    typeof record.subscribers === "number" &&
    ((record.failed > 0 && Array.isArray(record.failures)) ||
      (typeof record.sideEffectFailed === "number" &&
        record.sideEffectFailed > 0 &&
        Array.isArray(record.sideEffectFailures)))
  );
}

export async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
  options: HandleToolCallOptions = {}
): Promise<SequenzyToolCallResult> {
  const profile = options.profile ?? "standard";
  // Renamed and split OpenAI-surface tools share the handler of their source.
  const target =
    profile === "openai" ? getOpenAiToolTarget(name) : { handlerName: name };
  const handlerName = target.handlerName;
  try {
    const tool = getProfileToolByName(tools, profile, name, {
      remoteOnly: options.remoteOnly,
    });
    if (!tool) {
      throw new Error(`Tool is not available on this MCP surface: ${name}`);
    }
    assertKnownToolArguments(name, args, tool.inputSchema);
    let handlerArgs = target.action ? { ...args, action: target.action } : args;
    if (profile === "openai") {
      assertOpenAiInputPolicy(handlerName, handlerArgs);
      handlerArgs = withOpenAiDefaultArguments(handlerName, handlerArgs);
    }

    let result: unknown;
    let handled = false;

    if (handlerName === "call_toolset_tool") {
      const targetName =
        typeof handlerArgs.name === "string" ? handlerArgs.name.trim() : "";
      if (!targetName) {
        throw new Error(
          "call_toolset_tool requires a non-empty `name` string."
        );
      }
      if (targetName === "call_toolset_tool") {
        throw new Error("call_toolset_tool cannot call itself recursively.");
      }
      const rawTargetArgs = handlerArgs.arguments;
      if (
        rawTargetArgs !== undefined &&
        (rawTargetArgs === null ||
          typeof rawTargetArgs !== "object" ||
          Array.isArray(rawTargetArgs))
      ) {
        throw new Error(
          "call_toolset_tool `arguments` must be a JSON object when provided."
        );
      }
      return handleToolCall(
        targetName,
        (rawTargetArgs as Record<string, unknown> | undefined) ?? {},
        options
      );
    }

    if (handlerName === "list_toolsets") {
      const requestedToolset =
        typeof handlerArgs.toolset === "string"
          ? handlerArgs.toolset.trim().toLowerCase()
          : undefined;
      const includeSchemas = handlerArgs.includeSchemas === true;
      const visibility = resolveToolsetVisibility(options);
      const standardByName = includeSchemas
        ? new Map(
            getToolsForProfile(tools, "standard", {
              remoteOnly: options.remoteOnly,
            }).map((t) => [t.name, t])
          )
        : null;
      const matched = requestedToolset
        ? NICHE_TOOLSETS.filter((ts) => ts.id === requestedToolset)
        : NICHE_TOOLSETS;
      if (requestedToolset && matched.length === 0) {
        throw new Error(
          `Unknown toolset "${requestedToolset}". Available toolsets: ${NICHE_TOOLSETS.map((ts) => ts.id).join(", ")}.`
        );
      }
      result = {
        success: true,
        showAll: visibility.showAll,
        howToUse:
          "Call any listed tool with call_toolset_tool({ name, arguments }) or directly by name. To advertise a toolset in tools/list, connect with ?toolsets=<id> (or ?toolsets=all) or set SEQUENZY_MCP_TOOLSETS in stdio.",
        toolsets: matched.map((ts) => ({
          id: ts.id,
          title: ts.title,
          description: ts.description,
          enabled: visibility.showAll || visibility.enabled.has(ts.id),
          toolCount: ts.toolNames.length,
          toolNames: [...ts.toolNames],
          ...(standardByName
            ? {
                tools: ts.toolNames.flatMap((toolName) => {
                  const found = standardByName.get(toolName);
                  return found
                    ? [
                        {
                          name: found.name,
                          description: found.description,
                          inputSchema: found.inputSchema,
                        },
                      ]
                    : [];
                }),
              }
            : {}),
        })),
      };
      handled = true;
    }

    const { defaultedCompanyId } = handled
      ? { defaultedCompanyId: null }
      : await withCompanyDefaultCollector(async () => {
          for (const handler of toolHandlers) {
            const response = await handler(handlerName, handlerArgs);
            if (response.handled) {
              result = response.result;
              handled = true;
              break;
            }
          }
        });

    if (!handled) {
      throw new Error(`Unknown tool: ${name}`);
    }

    // Event imports intentionally use HTTP 200 for row-level partial failure
    // so callers retain the counts and indices needed for a safe retry. Keep
    // that narrowly shaped response structured; request-level failures still
    // flow through the normal MCP error path.
    const resultError = isRecoverablePartialResult(handlerName, result)
      ? null
      : extractResultError(result);
    if (resultError) {
      throw resultError;
    }

    result = addRawHtmlWarning(handlerName, handlerArgs, result);
    result = await addAppUrlsToToolResult(
      handlerName,
      handlerArgs,
      result,
      defaultedCompanyId
    );
    if (profile === "openai") {
      result = projectOpenAiToolResult(handlerName, result);
    }

    const profileHasRenderEmail = Boolean(
      getProfileToolByName(tools, profile, "render_email", {
        remoteOnly: options.remoteOnly,
      })
    );
    const draftNextStepNote =
      handlerName === "create_campaign" &&
      typeof result === "object" &&
      result !== null &&
      typeof (result as { campaign?: unknown }).campaign === "object" &&
      (result as { campaign?: { status?: unknown } }).campaign?.status ===
        "draft"
        ? `Next step: offer to ${profileHasRenderEmail ? "preview this draft with render_email or " : ""}send a test email to the user's own address with send_test_email (confirm the recipient first; a ready shared sender works before custom domain setup, and if EMAIL_VERIFICATION_REQUIRED is returned, guide the owner to verify their account email first).`
        : null;

    return {
      structuredContent: toStructuredContent(result),
      content: [
        {
          type: "text",
          text: JSON.stringify(result),
        },
        // Separate text blocks so structuredContent and the JSON above
        // keep exactly the fields they always had.
        ...(defaultedCompanyId
          ? [
              {
                type: "text" as const,
                text: formatDefaultedCompanyNote(defaultedCompanyId),
              },
            ]
          : []),
        ...(draftNextStepNote
          ? [
              {
                type: "text" as const,
                text: draftNextStepNote,
              },
            ]
          : []),
      ],
    };
  } catch (error) {
    // Handler and policy messages use the original name; show the caller the
    // name it called.
    if (handlerName !== name && error instanceof Error) {
      error.message = error.message.replaceAll(handlerName, name);
    }
    if (profile === "muse") {
      await emailLinkForBlockedCall(error);
    }
    return {
      isError: true,
      structuredContent: buildMcpErrorResult(error, {
        includeDetails: profile !== "openai",
        reviewedSurface: profile === "openai",
        feedbackAvailable: profile === "standard",
      }),
      content: [
        {
          type: "text",
          text: formatMcpError(error, {
            includeDetails: profile !== "openai",
            reviewedSurface: profile === "openai",
            feedbackAvailable: profile === "standard",
          }),
        },
      ],
    };
  }
}

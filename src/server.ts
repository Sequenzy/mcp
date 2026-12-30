import { McpServer, type ListToolsResult } from "@modelcontextprotocol/server";

import packageJson from "../package.json";

import {
  APP_RESOURCE_URI,
  appResource,
  readAppResource,
} from "./app-resource.js";
import {
  buildMcpErrorResult,
  formatMcpError,
  MCP_SIGNUP_URL,
} from "./error-output.js";
import { getSequenzyPrompt, listSequenzyPrompts } from "./prompts/index.js";
import { handleResourceRead, resources } from "./resources/index.js";
import type { McpRequestContext } from "./runtime.js";
import { createMissingApiKeyError, withMcpRequestContext } from "./runtime.js";
import { handleToolCall, tools } from "./tools/index.js";
import {
  OPENAI_EXCLUDED_TOOL_NAMES,
  OPENAI_SPLIT_TOOLS,
  OPENAI_TOOL_RENAMES,
} from "./tools/openai-profile-rules.js";
import {
  getVisibleToolsForProfile,
  type SequenzyMcpProfile,
} from "./tools/profiles.js";
import {
  buildHiddenToolsetsHint,
  resolveToolsetVisibility,
  type ToolsetVisibilityOptions,
} from "./tools/toolsets.js";

const PUBLIC_LIST_CACHE_HINT = {
  ttlMs: 60_000,
  cacheScope: "public" as const,
};

// Standard tools/list and server/discover can vary per workspace (auto-detected
// niche toolsets or ?toolsets=...), so caches must never share responses across callers.
const PRIVATE_LIST_CACHE_HINT = {
  ttlMs: 60_000,
  cacheScope: "private" as const,
};

/**
 * Handshake identity that clients and MCP directories show for the server.
 * Directories match store listings to a server by `websiteUrl` and name.
 */
export const SERVER_INFO = {
  name: "sequenzy",
  title: "Sequenzy",
  description:
    "AI-native email marketing tool: manage subscribers, lists, segments, campaigns, automated sequences, templates, transactional email, and delivery stats.",
  websiteUrl: "https://www.sequenzy.com",
  icons: [
    {
      src: "https://www.sequenzy.com/logo.png",
      mimeType: "image/png",
      sizes: ["256x256"],
    },
  ],
};

interface CreateSequenzyMcpServerOptions extends ToolsetVisibilityOptions {
  /** The stdio server started without an API key; tell the agent how to fix it. */
  apiKeyMissing?: boolean;
  getRequestContext?: () => McpRequestContext | undefined;
  onRequestContextUpdated?: (
    context: McpRequestContext
  ) => void | Promise<void>;
  profile?: SequenzyMcpProfile;
  remoteOnly?: boolean | undefined;
}

async function withRequestContext<T>(
  options: CreateSequenzyMcpServerOptions,
  callback: () => Promise<T>
): Promise<T> {
  const context = options.getRequestContext?.();

  // The stdio server has no per-request context: one process serves one user,
  // so its company selection lives in the module-level runtime state for the
  // life of the process. Entering the AsyncLocalStorage scope with an empty
  // object would shadow that state - `getSelectedCompanyId` branches on the
  // store existing, not on it holding a selection - so `select_company` would
  // write into a throwaway object and every later call would read back `null`.
  if (!context) {
    return callback();
  }

  try {
    return await withMcpRequestContext(context, callback);
  } finally {
    await options.onRequestContextUpdated?.(context);
  }
}

export function createSequenzyMcpServer(
  options: CreateSequenzyMcpServerOptions = {}
) {
  const profile = options.profile ?? "standard";
  const remoteOnly =
    options.remoteOnly ??
    (profile !== "standard" || Boolean(options.getRequestContext));
  const toolsetOptions: ToolsetVisibilityOptions = {
    enabledToolsets: options.enabledToolsets,
    showAllToolsets: options.showAllToolsets,
    hideNicheToolsets: options.hideNicheToolsets,
  };
  const visibility = resolveToolsetVisibility(toolsetOptions);
  const profileTools = getVisibleToolsForProfile(tools, profile, {
    ...toolsetOptions,
    remoteOnly,
  });
  const hiddenToolsetsHint =
    profile === "standard"
      ? buildHiddenToolsetsHint(visibility.enabled, visibility.showAll)
      : null;

  const curatedEntryPoints =
    profile === "claude"
      ? "Key entry points: get_workspace_brief for workspace orientation (or create_company if the account has no companies yet), get_design_md before writing emails, get_email_block_schema for block specs, create_campaign.blocks for canonical block syntax, search_subscribers for contacts, and get_stats/get_campaign_stats/get_sequence_stats for metrics. Unannotated update_* fields inherit from their matching create_* tool."
      : "Key entry points: get_workspace_brief for workspace readiness and permissions, get_account for company selection (or create_company if none yet), get_design_md before writing emails, get_email_block_schema for block specs, create_campaign.blocks for canonical block syntax, search_subscribers for contacts, and get_stats/get_campaign_stats/get_sequence_stats for metrics. Unannotated update_* fields inherit from their matching create_* tool.";
  const curatedScopeNote =
    "This connector carries the everyday email marketing tools. Omit companyId to use the selected company. For A/B tests, sequence graph editing, integrations, or landing pages, point the user to https://api.sequenzy.com/v1/mcp or the Sequenzy dashboard instead of guessing a tool.";

  const promptsEnabled =
    profile === "standard" || profile === "claude" || profile === "muse";

  const server = new McpServer(
    { ...SERVER_INFO, version: packageJson.version },
    {
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        ...(promptsEnabled ? { prompts: { listChanged: false } } : {}),
      },
      instructions: [
        "Sequenzy AI-native email marketing MCP server: manage subscribers, campaigns, sequences, templates, and delivery stats.",
        ...(options.apiKeyMissing
          ? [
              `No Sequenzy API key is configured, so every tool returns MCP_AUTH_REQUIRED. Before calling tools, tell the user to create a free account at ${MCP_SIGNUP_URL} (or sign in), then run \`npx @sequenzy/setup\`, or add a key from Settings > API Keys as SEQUENZY_API_KEY in this MCP server's environment and restart the client.`,
            ]
          : []),
        ...(profile === "openai"
          ? [
              "This connector accepts only ordinary business, contact, marketing, and commerce data. Never provide payment-card data, health or medical data, government identifiers, biometric or genetic data, authentication credentials or secrets, sensitive demographic data, or precise geolocation; tools reject recognizable values, and a rejected value must not be retried under another field. API keys, webhook secrets, storage and warehouse credentials, and push credentials are entered and viewed only in the Sequenzy dashboard; no tool here accepts or returns them. Web tracking keys are publishable browser keys, not API credentials.",
              "Tools act on the selected company by default. Call get_account when the user asks which companies they can access, names another company, or a tool reports that a company must be chosen; then use select_company or pass companyId.",
              "For a new or empty workspace, check get_company and get_sending_status (or create_company if none exists yet). If the workspace has no brand details or campaigns yet, ask for the user's website URL or a short description, update the workspace with update_company, draft a welcome email with create_campaign, and offer to send a test to their own address with send_test_email (confirm the recipient first; a ready shared sender works before custom DNS).",
              "Key entry points: call get_design_md before authoring email blocks, get_email_block_schema for block specs, get_ab_test_stats for A/B metrics, get_account_health/get_sending_status for deliverability, and search_subscribers/create_segment for audiences. Cross-tool schema pointers (Same schema as <tool>.<field>) and unannotated update_* fields inherit from their canonical tool (create_template.blocks, create_sequence.steps, update_company.emailTheme, create_campaign.targetLists, create_segment.filters).",
            ]
          : [
              "Keys with access to multiple companies need a target company: get_account lists them, select_company chooses one, or companyId can be passed per call. Prefer passing companyId explicitly when working across multiple workspaces or parallel chats.",
            ]),
        ...(profile === "standard"
          ? [
              "Call get_workspace_brief for a single-call summary of company profile, sending readiness, plan usage, permissions, active/hidden toolsets, and recent campaigns/sequences. Cross-tool schema pointers (Same schema as <tool>.<field>) inherit from their canonical tool.",
            ]
          : []),
        ...(profile === "muse"
          ? [
              "For a first campaign, check get_workspace_brief. If sending.status is active, sending.sender.ready and permissions.canSendTest are true, offer a test to the user's own address. Check campaigns:write before drafting, otherwise use an existing draft. A ready shared sender works without custom DNS. If blocked, explain the specific permission, sender reason or sending status. Respect custom_sending_domain_required.",
              "Confirm the draft and recipient before send_test_email. Send once, never schedule a test. With analytics:read, use get_email_send with the returned emailSendId. Otherwise say delivery is unconfirmed. Report queued or sent as pending until delivery is confirmed. Explain failures, never resend without new approval. After a successful shared-domain test, offer optional branded domain setup.",
            ]
          : []),
        ...(hiddenToolsetsHint ? [hiddenToolsetsHint] : []),
        ...(profile === "muse" || profile === "claude"
          ? [curatedScopeNote, curatedEntryPoints]
          : [
              `Sequence A/B step variant bodies are on get_sequence.sequence.emails[].abTest.variants[].blocks when the ${profile === "openai" ? "connection" : "key"} has ab_tests:read. get_ab_test returns settings, localization, and variants (use get_ab_test_stats for metrics). Write those bodies with update_ab_test_variant (IDs from the same variants list).${
                profile === "openai"
                  ? ""
                  : " If that tool is not in the tool list, it can be enabled on the Sequenzy connector;"
              } update_template and update_sequence_node do not edit variant bodies.`,
            ]),
        ...(profile !== "standard"
          ? []
          : [
              "When a Sequenzy tool fails unexpectedly or a needed capability is missing, offer to report it with submit_feedback and send it once the user agrees; include only the reproduction details and resource IDs needed to investigate, not unrelated subscriber data, message content, credentials, raw API payloads, or debug data.",
            ]),
      ].join("\n"),
      cacheHints: {
        "tools/list":
          profile === "standard"
            ? PRIVATE_LIST_CACHE_HINT
            : PUBLIC_LIST_CACHE_HINT,
        "resources/list": PUBLIC_LIST_CACHE_HINT,
        "server/discover":
          profile === "standard"
            ? PRIVATE_LIST_CACHE_HINT
            : PUBLIC_LIST_CACHE_HINT,
        ...(promptsEnabled ? { "prompts/list": PUBLIC_LIST_CACHE_HINT } : {}),
      },
    }
  );

  server.server.setRequestHandler("tools/list", async () => {
    return { tools: profileTools } as unknown as ListToolsResult;
  });

  server.server.setRequestHandler("tools/call", async (request) => {
    const { name, arguments: args } = request.params;
    // A stdio server cannot gain a key without a restart, so answer before any
    // tool runs: some tools validate input or build URLs locally and would
    // otherwise send the agent somewhere other than the signup steps.
    if (options.apiKeyMissing) {
      const error = createMissingApiKeyError();
      const includeDetails = profile !== "openai";
      return {
        isError: true,
        structuredContent: buildMcpErrorResult(error, {
          includeDetails,
          reviewedSurface: profile === "openai",
          feedbackAvailable: profile === "standard",
        }),
        content: [
          {
            type: "text",
            text: formatMcpError(error, {
              includeDetails,
              reviewedSurface: profile === "openai",
              feedbackAvailable: profile === "standard",
            }),
          },
        ],
      };
    }
    return withRequestContext(options, () =>
      handleToolCall(name, args ?? {}, {
        profile,
        remoteOnly,
        ...toolsetOptions,
      })
    );
  });

  server.server.setRequestHandler("resources/list", async () => {
    return { resources: [...resources, appResource] };
  });

  server.server.setRequestHandler("resources/read", async (request) => {
    const { uri } = request.params;
    if (uri === APP_RESOURCE_URI) return readAppResource(profile);
    return withRequestContext(options, () =>
      handleResourceRead(uri, { profile })
    );
  });

  if (promptsEnabled) {
    server.server.setRequestHandler("prompts/list", async () => {
      return { prompts: listSequenzyPrompts() };
    });

    server.server.setRequestHandler("prompts/get", async (request) => {
      const { name, arguments: promptArgs } = request.params;
      return getSequenzyPrompt(name, promptArgs, profile);
    });
  }

  return server;
}

let knownMcpToolNamesCache: ReadonlySet<string> | null = null;

export function getKnownMcpToolNames(): ReadonlySet<string> {
  if (!knownMcpToolNamesCache) {
    // Derive the name union directly instead of building all four full tool
    // schema profiles (~275 ms cold) just to collect their names.
    const names = new Set<string>();
    for (const tool of tools) {
      names.add(tool.name);
      if (OPENAI_EXCLUDED_TOOL_NAMES.has(tool.name)) continue;
      const renamed = OPENAI_TOOL_RENAMES[tool.name];
      if (renamed) {
        names.add(renamed);
      }
      const splits = OPENAI_SPLIT_TOOLS[tool.name];
      if (splits) {
        for (const split of splits) {
          names.add(split.name);
        }
      }
    }
    knownMcpToolNamesCache = names;
  }
  return knownMcpToolNamesCache;
}

export type { McpRequestContext } from "./runtime.js";
export type { SequenzyMcpProfile } from "./tools/profiles.js";
export {
  NICHE_TOOLSET_NAMES,
  parseToolsetFilter,
  type NicheToolsetName,
  type ToolsetVisibilityOptions,
} from "./tools/toolsets.js";

// Shared policy and presentation for the isolated, anonymous hosted servers.
export { assertOpenAiInputPolicy } from "./tools/openai-profile.js";
export { publicAppHtml } from "./public-app-html.generated.js";

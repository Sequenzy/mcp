import type { Tool } from "../mcp-types.js";

import { accountToolDefinitions as b2bAccountToolDefinitions } from "./definitions/accounts.js";
import { audienceSyncToolDefinitions } from "./definitions/audience-syncs.js";
import { dataExportToolDefinitions } from "./definitions/data-exports.js";
import { galleryBrandRequestToolDefinitions } from "./definitions/gallery-brand-requests.js";
import { galleryWatchlistToolDefinitions } from "./definitions/gallery-watchlist.js";
import { scoringToolDefinitions } from "./definitions/lead-scoring.js";
import { geofenceToolDefinitions } from "./definitions/geofences.js";
import { inAppCampaignToolDefinitions } from "./definitions/in-app-campaigns.js";
import { inAppPlacementToolDefinitions } from "./definitions/in-app-placements.js";
import { inAppToolDefinitions } from "./definitions/in-app.js";
import { savedPopupToolDefinitions } from "./definitions/popups.js";
import { pushImportToolDefinitions } from "./definitions/push-imports.js";
import { pushLiveActivityToolDefinitions } from "./definitions/push-live-activities.js";
import { pushToolDefinitions } from "./definitions/push.js";
import { warehouseToolDefinitions } from "./definitions/warehouse.js";

export const NICHE_TOOLSET_NAMES = [
  "push",
  "in_app",
  "b2b_accounts",
  "warehouse",
  "data_exports",
  "geofences",
  "ad_audiences",
  "popups",
  "gallery_watch",
] as const;

export type NicheToolsetName = (typeof NICHE_TOOLSET_NAMES)[number];

export interface NicheToolsetDefinition {
  id: NicheToolsetName;
  title: string;
  description: string;
  toolNames: readonly string[];
}

function namesOf(...groups: ReadonlyArray<readonly Tool[]>): readonly string[] {
  return groups.flatMap((group) => group.map((tool) => tool.name));
}

export const NICHE_TOOLSETS: readonly NicheToolsetDefinition[] = [
  {
    id: "push",
    title: "Mobile Push Notifications",
    description:
      "Push notification settings (APNs/FCM), devices, push campaigns, push imports, and iOS Live Activities.",
    toolNames: namesOf(
      pushToolDefinitions,
      pushImportToolDefinitions,
      pushLiveActivityToolDefinitions
    ),
  },
  {
    id: "in_app",
    title: "In-App Messaging",
    description:
      "In-app messages, campaigns, placements, HTML templates, and copy validation.",
    toolNames: namesOf(
      inAppToolDefinitions,
      inAppCampaignToolDefinitions,
      inAppPlacementToolDefinitions
    ),
  },
  {
    id: "b2b_accounts",
    title: "B2B Customer Accounts",
    description:
      "Company/account entities for B2B subscribers, memberships, account events, org-ID grouping, and lead scoring.",
    toolNames: namesOf([
      ...b2bAccountToolDefinitions,
      ...scoringToolDefinitions,
    ]),
  },
  {
    id: "warehouse",
    title: "Data Warehouse Syncs",
    description:
      "Reverse-ETL connections (Postgres, BigQuery, Snowflake, etc.), query previews, and sync schedules.",
    toolNames: namesOf(warehouseToolDefinitions),
  },
  {
    id: "data_exports",
    title: "Data Exports",
    description:
      "Scheduled S3/R2/GCS data export destinations, connection tests, and export runs.",
    toolNames: namesOf(dataExportToolDefinitions),
  },
  {
    id: "geofences",
    title: "Geofences",
    description: "Location-based geofence regions and bulk geofence imports.",
    toolNames: namesOf(geofenceToolDefinitions),
  },
  {
    id: "ad_audiences",
    title: "Ad Audience Syncs",
    description:
      "Meta/Google ad account discovery and automated audience syncs.",
    toolNames: namesOf(audienceSyncToolDefinitions),
  },
  {
    id: "popups",
    title: "Website Popups",
    description: "Website popup modals, embed snippets, and popup settings.",
    toolNames: namesOf(savedPopupToolDefinitions),
  },
  {
    id: "gallery_watch",
    title: "Email Gallery Watchlist",
    description:
      "Brand email watchlists, watched-brand digests, and gallery brand requests.",
    toolNames: namesOf(
      galleryWatchlistToolDefinitions,
      galleryBrandRequestToolDefinitions
    ),
  },
];

const NICHE_TOOLSET_NAME_SET = new Set<string>(NICHE_TOOLSET_NAMES);

const toolsetByToolName = new Map<string, NicheToolsetName>();
for (const toolset of NICHE_TOOLSETS) {
  for (const toolName of toolset.toolNames) {
    toolsetByToolName.set(toolName, toolset.id);
  }
}

export function getToolsetForTool(toolName: string): NicheToolsetName | null {
  return toolsetByToolName.get(toolName) ?? null;
}

export function isNicheToolsetTool(toolName: string): boolean {
  return toolsetByToolName.has(toolName);
}

export function isNicheToolsetHidingEnabled(): boolean {
  return process.env.MCP_HIDE_NICHE_TOOLSETS !== "0";
}

export function parseToolsetFilter(raw: string | null | undefined): {
  all: boolean;
  enabled: NicheToolsetName[];
} {
  if (!raw) {
    return { all: false, enabled: [] };
  }
  const tokens = raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.includes("all") || tokens.includes("*")) {
    return { all: true, enabled: [...NICHE_TOOLSET_NAMES] };
  }
  const enabled: NicheToolsetName[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (NICHE_TOOLSET_NAME_SET.has(token) && !seen.has(token)) {
      seen.add(token);
      enabled.push(token as NicheToolsetName);
    }
  }
  return { all: false, enabled };
}

export interface ToolsetVisibilityOptions {
  enabledToolsets?: readonly string[] | undefined;
  showAllToolsets?: boolean | undefined;
  hideNicheToolsets?: boolean | undefined;
}

export function resolveToolsetVisibility(
  options: ToolsetVisibilityOptions = {}
): {
  showAll: boolean;
  enabled: Set<NicheToolsetName>;
} {
  const hideEnabled =
    options.hideNicheToolsets ?? isNicheToolsetHidingEnabled();
  if (!hideEnabled || options.showAllToolsets) {
    return { showAll: true, enabled: new Set(NICHE_TOOLSET_NAMES) };
  }

  const envParsed = parseToolsetFilter(process.env.SEQUENZY_MCP_TOOLSETS);
  if (envParsed.all) {
    return { showAll: true, enabled: new Set(NICHE_TOOLSET_NAMES) };
  }

  const enabled = new Set<NicheToolsetName>(envParsed.enabled);
  for (const raw of options.enabledToolsets ?? []) {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "all" || normalized === "*") {
      return { showAll: true, enabled: new Set(NICHE_TOOLSET_NAMES) };
    }
    if (NICHE_TOOLSET_NAME_SET.has(normalized)) {
      enabled.add(normalized as NicheToolsetName);
    }
  }

  return { showAll: false, enabled };
}

export function buildHiddenToolsetsHint(
  enabled: ReadonlySet<NicheToolsetName>,
  showAll: boolean
): string | null {
  if (showAll) {
    return null;
  }
  const hidden = NICHE_TOOLSET_NAMES.filter((name) => !enabled.has(name));
  if (hidden.length === 0) {
    return null;
  }
  return `Optional niche toolsets currently hidden from tools/list to keep tool definitions concise: ${hidden.join(", ")}. Call list_toolsets to inspect them and call_toolset_tool (or call any tool directly by name) to run them without reconnecting; or append ?toolsets=${hidden[0]} (or ?toolsets=all) to the MCP URL (or set SEQUENZY_MCP_TOOLSETS in stdio) to advertise them in tools/list.`;
}

export const toolsetDiscoveryToolDefinitions: Tool[] = [
  {
    name: "list_toolsets",
    description:
      "List optional Sequenzy niche toolsets (push, in_app, b2b_accounts, warehouse, data_exports, geofences, ad_audiences, popups, gallery_watch) with which ones are enabled in tools/list and their tool names. Pass toolset and includeSchemas: true to inspect input schemas before calling call_toolset_tool.",
    inputSchema: {
      type: "object",
      properties: {
        toolset: {
          type: "string",
          enum: [...NICHE_TOOLSET_NAMES],
          description:
            "Filter to one niche toolset ID. Omit to list all optional niche toolsets.",
        },
        includeSchemas: {
          type: "boolean",
          description:
            "Include each tool's inputSchema. Pass toolset alongside this to avoid large responses.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "call_toolset_tool",
    description:
      "Invoke any Sequenzy MCP tool by exact name, including tools in hidden niche toolsets (push, in_app, b2b_accounts, warehouse, data_exports, geofences, ad_audiences, popups, gallery_watch). Use list_toolsets with includeSchemas: true first to verify the target tool name and arguments.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "Exact target tool name (for example, list_push_campaigns or list_accounts).",
        },
        arguments: {
          type: "object",
          description: "Arguments object to pass to the target tool.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
];

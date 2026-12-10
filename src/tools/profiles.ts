import type { Tool } from "../mcp-types.js";

import { getClaudeTools } from "./claude-profile.js";
import { getMuseTools } from "./muse-profile.js";
import { getOpenAiTools } from "./openai-profile.js";
import {
  collapseRepeatedSchemas,
  collapseRepeatedSchemasAcrossTools,
} from "./schema-collapse.js";
import {
  getToolsetForTool,
  resolveToolsetVisibility,
  type ToolsetVisibilityOptions,
} from "./toolsets.js";

export type SequenzyMcpProfile = "standard" | "openai" | "muse" | "claude";

// Remote MCP builds a server per request and handleToolCall looks up the
// profiled tool on every call; caching by input array avoids re-running the
// regex and schema-collapse passes across ~450 tools on every request.
const profileToolsCache = new WeakMap<
  readonly Tool[],
  Map<SequenzyMcpProfile, Tool[]>
>();

const visibleStandardToolsCache = new WeakMap<
  readonly Tool[],
  Map<string, Tool[]>
>();

const MAX_VISIBLE_TOOLSET_CACHE_ENTRIES = 64;

function collapseStandardToolList(tools: readonly Tool[]): Tool[] {
  const intraCollapsed = tools.map((tool) => ({
    ...tool,
    inputSchema: collapseRepeatedSchemas(
      tool.inputSchema
    ) as Tool["inputSchema"],
  }));
  return collapseRepeatedSchemasAcrossTools(intraCollapsed, 180, {
    includeOutputSchemas: true,
  });
}

function buildToolsForProfile(
  tools: readonly Tool[],
  profile: SequenzyMcpProfile
): Tool[] {
  if (profile === "standard") {
    return collapseStandardToolList(tools);
  }

  if (profile === "muse") {
    return getMuseTools(tools);
  }

  if (profile === "claude") {
    return getClaudeTools(tools);
  }

  return getOpenAiTools(tools);
}

const toolsByNameCache = new WeakMap<readonly Tool[], Map<string, Tool>>();

export function getProfileToolByName(
  tools: readonly Tool[],
  profile: SequenzyMcpProfile,
  name: string
): Tool | undefined {
  const profileTools = getToolsForProfile(tools, profile);
  let byName = toolsByNameCache.get(profileTools);
  if (!byName) {
    byName = new Map();
    for (const tool of profileTools) {
      if (!byName.has(tool.name)) {
        byName.set(tool.name, tool);
      }
    }
    toolsByNameCache.set(profileTools, byName);
  }
  return byName.get(name);
}

/**
 * The standard profile is the full public MCP contract. The OpenAI profile is
 * derived from the same definitions so fixes do not fork, then removes or
 * narrows only the fields and operations that are unsuitable for app review.
 * The Muse and Claude profiles are curated subsets of the standard surface
 * (see muse-profile.ts).
 */
export function getToolsForProfile(
  tools: readonly Tool[],
  profile: SequenzyMcpProfile
): Tool[] {
  let byProfile = profileToolsCache.get(tools);
  if (!byProfile) {
    byProfile = new Map();
    profileToolsCache.set(tools, byProfile);
  }
  const cached = byProfile.get(profile);
  if (cached) return cached;

  const built = buildToolsForProfile(tools, profile);
  byProfile.set(profile, built);
  return built;
}

/**
 * Returns the tool list advertised by `tools/list`. On `standard`, optional
 * niche toolsets are hidden by default unless enabled by workspace usage,
 * `?toolsets=...`, or `SEQUENZY_MCP_TOOLSETS`. Hidden tools remain directly
 * callable via `getProfileToolByName` and `call_toolset_tool`.
 */
export function getVisibleToolsForProfile(
  tools: readonly Tool[],
  profile: SequenzyMcpProfile,
  options: ToolsetVisibilityOptions = {}
): Tool[] {
  if (profile !== "standard") {
    return getToolsForProfile(tools, profile);
  }

  const visibility = resolveToolsetVisibility(options);
  if (visibility.showAll) {
    return getToolsForProfile(tools, "standard");
  }

  const cacheKey = [...visibility.enabled].sort().join(",");
  let byKey = visibleStandardToolsCache.get(tools);
  if (!byKey) {
    byKey = new Map();
    visibleStandardToolsCache.set(tools, byKey);
  }
  const cached = byKey.get(cacheKey);
  if (cached) return cached;

  const filtered = tools.filter((tool) => {
    const toolset = getToolsetForTool(tool.name);
    return !toolset || visibility.enabled.has(toolset);
  });
  // Run cross-tool collapse over the visible subset so no visible tool points
  // at a schema inside a hidden niche tool.
  const built = collapseStandardToolList(filtered);
  if (byKey.size >= MAX_VISIBLE_TOOLSET_CACHE_ENTRIES) {
    const oldestKey = byKey.keys().next().value;
    if (oldestKey !== undefined) {
      byKey.delete(oldestKey);
    }
  }
  byKey.set(cacheKey, built);
  return built;
}

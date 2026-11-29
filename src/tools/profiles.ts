import type { Tool } from "../mcp-types.js";

import { getClaudeTools, getMuseTools } from "./muse-profile.js";
import { getOpenAiTools } from "./openai-profile.js";
import { collapseRepeatedSchemas } from "./schema-collapse.js";

export type SequenzyMcpProfile = "standard" | "openai" | "muse" | "claude";

// Remote MCP builds a server per request and handleToolCall looks up the
// profiled tool on every call; caching by input array avoids re-running the
// regex and schema-collapse passes across ~420 tools on every request.
const profileToolsCache = new WeakMap<
  readonly Tool[],
  Map<SequenzyMcpProfile, Tool[]>
>();

function buildToolsForProfile(
  tools: readonly Tool[],
  profile: SequenzyMcpProfile
): Tool[] {
  if (profile === "standard") {
    // Sequence tools repeat large nested step schemas; later copies point at
    // the first. Accepted inputs are unchanged: collapsed copies only loosen.
    return tools.map((tool) => ({
      ...tool,
      inputSchema: collapseRepeatedSchemas(
        tool.inputSchema
      ) as Tool["inputSchema"],
    }));
  }

  if (profile === "muse") {
    return getMuseTools(tools);
  }

  if (profile === "claude") {
    return getClaudeTools(tools);
  }

  return getOpenAiTools(tools);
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

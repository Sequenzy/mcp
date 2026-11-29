import { describe, expect, it } from "bun:test";

import {
  CLAUDE_TOOL_NAMES,
  MUSE_TOOL_NAMES,
  outlineOutputSchema,
} from "./muse-profile.js";
import { getToolsForProfile } from "./profiles.js";

import { handleToolCall, tools } from "./index.js";

// Muse rejected the ~1.6 MB standard listing; keep its compacted surface lean.
const CURATED_LIST_BYTE_BUDGET = 130_000;

describe("Muse MCP profile", () => {
  const museTools = getToolsForProfile(tools, "muse");

  it("lists every named tool from the standard surface, once", () => {
    const standardNames = new Set(tools.map((tool) => tool.name));
    expect(MUSE_TOOL_NAMES.filter((name) => !standardNames.has(name))).toEqual(
      []
    );
    expect(new Set(MUSE_TOOL_NAMES).size).toBe(MUSE_TOOL_NAMES.length);
    expect(museTools.map((tool) => tool.name).sort()).toEqual(
      [...MUSE_TOOL_NAMES].sort()
    );
  });

  it("keeps tools/list under the byte budget", () => {
    expect(
      new TextEncoder().encode(JSON.stringify({ tools: museTools })).length
    ).toBeLessThan(CURATED_LIST_BYTE_BUDGET);
  });

  it("outlines output schemas and keeps input schemas and annotations", () => {
    for (const tool of museTools) {
      expect(tool.outputSchema?.type).toBe("object");
      expect(JSON.stringify(tool.outputSchema)).not.toContain('"description"');
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.annotations).toBeDefined();
    }
    const standardCampaign = tools.find(
      (tool) => tool.name === "create_campaign"
    );
    const museCampaign = museTools.find(
      (tool) => tool.name === "create_campaign"
    );
    expect(museCampaign?.description).toStartWith(
      "Create a draft email campaign"
    );
    expect(museCampaign?.description?.length ?? 0).toBeLessThan(
      standardCampaign?.description?.length ?? 0
    );
    expect(Object.keys(museCampaign?.outputSchema?.properties ?? {})).toEqual(
      Object.keys(standardCampaign?.outputSchema?.properties ?? {})
    );
  });

  it("only loosens output schemas, so standard results still validate", () => {
    const schema = {
      type: "object",
      description: "Result.",
      required: ["campaign"],
      additionalProperties: false,
      properties: {
        campaign: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string" },
            stats: {
              type: "object",
              properties: { sent: { type: "number", minimum: 0 } },
            },
          },
        },
        tags: { type: "array", items: { type: "string", enum: ["a"] } },
      },
    };
    expect(outlineOutputSchema(schema)).toEqual({
      type: "object",
      required: ["campaign"],
      properties: {
        campaign: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string" },
            stats: { type: "object", properties: { sent: {} } },
          },
        },
        tags: { type: "array", items: { type: "string", enum: ["a"] } },
      },
    });
  });

  it("leaves the standard surface unchanged", () => {
    const standard = getToolsForProfile(tools, "standard");
    expect(standard.length).toBe(tools.length);
    expect(
      standard.find((tool) => tool.name === "create_campaign")?.outputSchema
    ).toBeDefined();
  });

  it("refuses tools that are not on the Muse surface", async () => {
    const result = await handleToolCall(
      "update_sequence",
      { sequenceId: "seq_1" },
      { profile: "muse" }
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      "Tool is not available on this MCP surface: update_sequence"
    );
  });
});

const CLAUDE_LIST_BYTE_BUDGET = 145_000;

describe("Claude MCP profile", () => {
  const claudeTools = getToolsForProfile(tools, "claude");

  it("lists every named tool from the standard surface, once", () => {
    const standardNames = new Set(tools.map((tool) => tool.name));
    expect(
      CLAUDE_TOOL_NAMES.filter((name) => !standardNames.has(name))
    ).toEqual([]);
    expect(new Set(CLAUDE_TOOL_NAMES).size).toBe(CLAUDE_TOOL_NAMES.length);
    expect(claudeTools.map((tool) => tool.name).sort()).toEqual(
      [...CLAUDE_TOOL_NAMES].sort()
    );
  });

  it("keeps tools/list under the byte budget", () => {
    expect(
      new TextEncoder().encode(JSON.stringify({ tools: claudeTools })).length
    ).toBeLessThan(CLAUDE_LIST_BYTE_BUDGET);
  });

  it("marks every non-read-only write tool destructive per Anthropic's checklist", () => {
    for (const tool of claudeTools) {
      expect(tool.outputSchema?.type).toBe("object");
      expect(JSON.stringify(tool.outputSchema)).not.toContain('"description"');
      if (tool.annotations?.readOnlyHint !== true) {
        expect(tool.annotations?.destructiveHint).toBe(true);
      }
    }
    const createCampaign = claudeTools.find(
      (tool) => tool.name === "create_campaign"
    );
    expect(createCampaign?.annotations?.destructiveHint).toBe(true);
    const getStats = claudeTools.find((tool) => tool.name === "get_stats");
    expect(getStats?.annotations?.readOnlyHint).toBe(true);
    expect(getStats?.annotations?.destructiveHint).toBe(false);
  });

  it("refuses tools that are not on the Claude surface", async () => {
    const result = await handleToolCall(
      "create_api_key",
      { name: "claude" },
      { profile: "claude" }
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      "Tool is not available on this MCP surface: create_api_key"
    );
  });
});

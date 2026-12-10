import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";

const mockApiRequest = mock<() => Promise<Record<string, unknown>>>(
  async () => ({ success: true })
);

const actualRuntime = { ...(await import("../runtime.js")) };
beforeEach(() => {
  mockApiRequest.mockClear();
});
afterAll(async () => {
  await mock.module("../runtime.js", () => actualRuntime);
});

await mock.module("../runtime.js", () => ({
  ...actualRuntime,
  apiRequest: mockApiRequest,
}));

const { buildMcpErrorResult } = await import("../error-output.js");
const { getSequenzyPrompt, listSequenzyPrompts } =
  await import("../prompts/index.js");
const { handleToolCall, tools } = await import("./index.js");
const { getProfileToolByName, getToolsForProfile, getVisibleToolsForProfile } =
  await import("./profiles.js");
const { getRequiredToolHints } = await import("./tool-hints.js");
const {
  buildHiddenToolsetsHint,
  NICHE_TOOLSET_NAMES,
  NICHE_TOOLSETS,
  parseToolsetFilter,
} = await import("./toolsets.js");

describe("niche toolset hiding, schema collapse, feedback revival, and prompts", () => {
  it("maps every niche toolset entry to an existing unique tool definition", () => {
    const allDefined = new Set(tools.map((t) => t.name));
    const seen = new Set<string>();
    for (const toolset of NICHE_TOOLSETS) {
      expect(toolset.toolNames.length).toBeGreaterThan(0);
      for (const name of toolset.toolNames) {
        expect(allDefined.has(name)).toBe(true);
        expect(seen.has(name)).toBe(false);
        seen.add(name);
      }
    }
    expect(seen.size).toBeGreaterThanOrEqual(115);
  });

  it("hides niche toolsets by default on standard while keeping them callable by name and preserving outputSchema", () => {
    const visible = getVisibleToolsForProfile(tools, "standard");
    const visibleNames = new Set(visible.map((t) => t.name));
    expect(visibleNames.has("list_toolsets")).toBe(true);
    expect(visibleNames.has("call_toolset_tool")).toBe(true);
    expect(visibleNames.has("get_workspace_brief")).toBe(true);
    expect(visibleNames.has("list_push_campaigns")).toBe(false);
    expect(visibleNames.has("list_geofences")).toBe(false);

    // Every visible tool retains its outputSchema (never stripped).
    for (const tool of visible) {
      expect(tool.outputSchema).toBeDefined();
    }

    // Hidden tools remain directly callable through getProfileToolByName.
    expect(
      getProfileToolByName(tools, "standard", "list_push_campaigns")
    ).toBeDefined();

    // Byte-size regression pin: cross-tool collapse + niche hiding trims >25%
    // of the raw tools payload while keeping every outputSchema intact.
    const rawBytes = JSON.stringify(tools).length;
    const visibleBytes = JSON.stringify(visible).length;
    expect(visibleBytes).toBeLessThan(Math.floor(rawBytes * 0.75));

    // Enabling a specific toolset reveals only that toolset.
    const withPush = getVisibleToolsForProfile(tools, "standard", {
      enabledToolsets: ["push"],
    });
    const withPushNames = new Set(withPush.map((t) => t.name));
    expect(withPushNames.has("list_push_campaigns")).toBe(true);
    expect(withPushNames.has("list_geofences")).toBe(false);

    const hint = buildHiddenToolsetsHint(new Set(["push"]), false);
    expect(hint).toContain("list_toolsets");
    expect(hint).toContain("call_toolset_tool");
    expect(hint).not.toContain("push,");
  });

  it("parses toolset filter strings including all and deduplicates unknown names", () => {
    expect(parseToolsetFilter("push,in_app,bogus,push")).toEqual({
      all: false,
      enabled: ["push", "in_app"],
    });
    expect(parseToolsetFilter("all")).toEqual({
      all: true,
      enabled: [...NICHE_TOOLSET_NAMES],
    });
  });

  it("handles list_toolsets and call_toolset_tool gateway safely", async () => {
    const listed = await handleToolCall(
      "list_toolsets",
      { toolset: "geofences", includeSchemas: true },
      { profile: "standard" }
    );
    expect(listed.isError).not.toBe(true);
    const structured = listed.structuredContent as {
      toolsets: Array<{ id: string; enabled: boolean; tools?: unknown[] }>;
    };
    expect(structured.toolsets).toHaveLength(1);
    expect(structured.toolsets[0]?.id).toBe("geofences");
    expect(structured.toolsets[0]?.enabled).toBe(false);
    expect(structured.toolsets[0]?.tools?.length).toBeGreaterThan(0);

    const recursive = await handleToolCall(
      "call_toolset_tool",
      { name: "call_toolset_tool", arguments: {} },
      { profile: "standard" }
    );
    expect(recursive.isError).toBe(true);

    const badArgs = await handleToolCall(
      "call_toolset_tool",
      { name: "list_geofences", arguments: ["invalid"] },
      { profile: "standard" }
    );
    expect(badArgs.isError).toBe(true);

    // Invokes a hidden niche tool cleanly through handleToolCall.
    mockApiRequest.mockResolvedValueOnce({ success: true, geofences: [] });
    const called = await handleToolCall(
      "call_toolset_tool",
      { name: "list_geofences", arguments: {} },
      { profile: "standard" }
    );
    expect(called.isError).not.toBe(true);
    expect(mockApiRequest).toHaveBeenCalledWith(
      "GET",
      "/api/v1/geofences",
      undefined,
      undefined
    );
  });

  it("revives submit_feedback annotations on standard while keeping it off reviewed surfaces", () => {
    expect(getRequiredToolHints("submit_feedback")).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });

    for (const profile of ["openai", "claude", "muse"] as const) {
      const names = new Set(
        getToolsForProfile(tools, profile).map((t) => t.name)
      );
      expect(names.has("submit_feedback")).toBe(false);
      expect(names.has("list_toolsets")).toBe(false);
      expect(names.has("call_toolset_tool")).toBe(false);
      expect(names.has("get_workspace_brief")).toBe(profile === "claude");
    }

    const stdError = buildMcpErrorResult(new Error("boom"), {
      feedbackAvailable: true,
    });
    expect(stdError.error).toHaveProperty("feedbackAvailable", true);

    const openaiError = buildMcpErrorResult(new Error("boom"), {
      reviewedSurface: true,
      feedbackAvailable: true,
    });
    expect(openaiError.error).not.toHaveProperty("feedbackAvailable");
  });

  it("lists and renders curated prompts with string arguments", () => {
    const prompts = listSequenzyPrompts();
    expect(prompts.length).toBe(6);
    expect(prompts.map((p) => p.name)).toContain("workspace-audit");

    const rendered = getSequenzyPrompt("launch-campaign", {
      goal: "Black Friday sale",
      companyId: "cmp_123",
    });
    expect(rendered.messages[0]?.content.text).toContain("Black Friday sale");
    expect(rendered.messages[0]?.content.text).toContain("cmp_123");

    expect(() => getSequenzyPrompt("launch-campaign", {})).toThrow(
      'requires argument "goal"'
    );
    expect(() => getSequenzyPrompt("does-not-exist", {})).toThrow(
      "Unknown prompt"
    );
  });
});

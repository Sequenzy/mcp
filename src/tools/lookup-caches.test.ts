import { describe, expect, it } from "bun:test";

import type { Tool } from "../mcp-types";

import { tools } from "./index";
import { getProfileToolByName, getToolsForProfile } from "./profiles";
import { assertKnownToolArguments } from "./unknown-arguments";

describe("getProfileToolByName", () => {
  it("returns the same tool the profile list holds, for every profile", () => {
    for (const profile of ["standard", "openai", "muse", "claude"] as const) {
      const profileTools = getToolsForProfile(tools, profile);
      for (const tool of profileTools) {
        expect(getProfileToolByName(tools, profile, tool.name)).toBe(tool);
      }
    }
  });

  it("returns undefined for a tool the profile does not carry", () => {
    expect(getProfileToolByName(tools, "standard", "no_such_tool")).toBe(
      undefined
    );

    const museNames = new Set(
      getToolsForProfile(tools, "muse").map((tool) => tool.name)
    );
    const excluded = tools.find((tool) => !museNames.has(tool.name));
    expect(excluded).toBeDefined();
    expect(getProfileToolByName(tools, "muse", excluded?.name ?? "")).toBe(
      undefined
    );
  });

  it("keeps the first tool when a name repeats, like Array.find", () => {
    const first = {
      name: "dup",
      description: "first",
      inputSchema: { type: "object", properties: {} },
    } as Tool;
    const second = { ...first, description: "second" } as Tool;

    expect(
      getProfileToolByName([first, second], "standard", "dup")?.description
    ).toBe("first");
  });
});

describe("assertKnownToolArguments", () => {
  const schema = {
    type: "object" as const,
    properties: { email: { type: "string" }, tags: { type: "array" } },
  };

  it("accepts declared arguments and rejects others against the same schema object", () => {
    expect(() =>
      assertKnownToolArguments("t", { email: "a@b.c", tags: [] }, schema)
    ).not.toThrow();
    expect(() =>
      assertKnownToolArguments("t", { email: "a@b.c", filters: {} }, schema)
    ).toThrow("Unsupported field: `filters`");
    expect(() =>
      assertKnownToolArguments("t", { tags: [] }, schema)
    ).not.toThrow();
  });

  it("does not reuse a cached key set for a different schema", () => {
    const other = {
      type: "object" as const,
      properties: { phone: { type: "string" } },
    };

    expect(() =>
      assertKnownToolArguments("t", { phone: "1" }, other)
    ).not.toThrow();
    expect(() => assertKnownToolArguments("t", { phone: "1" }, schema)).toThrow(
      "Unsupported field: `phone`"
    );
  });

  it("lists supported arguments from the schema", () => {
    expect(() => assertKnownToolArguments("t", { nope: true }, schema)).toThrow(
      "Supported arguments: `email`, `tags`."
    );
  });
});

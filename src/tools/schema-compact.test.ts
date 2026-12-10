import { describe, expect, it } from "bun:test";

import type { JsonSchemaObject, Tool } from "../mcp-types.js";

import { OPENAI_RESTRICTED_DATA_NOTICE } from "./openai-profile.js";
import { getToolsForProfile } from "./profiles.js";
import { collapseRepeatedSchemasAcrossTools } from "./schema-collapse.js";
import {
  compactToolDescription,
  compactToolSchema,
  deduplicateSiblingParamDescriptions,
  splitSentences,
} from "./schema-compact.js";

import { tools } from "./index.js";

function resolveSchemaPath(
  schema: JsonSchemaObject,
  relativePath: string
): JsonSchemaObject | undefined {
  let current: unknown = schema;
  for (const segment of relativePath.split(".")) {
    const isArray = segment.endsWith("[]");
    const key = isArray ? segment.slice(0, -2) : segment;
    if (
      !current ||
      typeof current !== "object" ||
      Array.isArray(current) ||
      !(current as JsonSchemaObject).properties
    ) {
      return undefined;
    }
    current = (current as JsonSchemaObject).properties?.[key];
    if (!current || typeof current !== "object" || Array.isArray(current)) {
      return undefined;
    }
    if (isArray) {
      current = (current as JsonSchemaObject).items;
      if (!current || typeof current !== "object" || Array.isArray(current)) {
        return undefined;
      }
    }
  }
  return current as JsonSchemaObject;
}

describe("schema-compact helpers", () => {
  it("splits sentences across newlines without breaking abbreviations or braces", () => {
    const sentences = splitSentences(
      'First sentence (e.g. "foo. Bar") with `a. B` and { a: "1. 2" }.\n\nSecond sentence! Third sentence?'
    );
    expect(sentences).toEqual([
      'First sentence (e.g. "foo. Bar") with `a. B` and { a: "1. 2" }.',
      "Second sentence!",
      "Third sentence?",
    ]);
  });

  it("preserves effects and compliance sentences while dropping response narration", () => {
    const effects = "Sends an email to the recipient.";
    const desc = `Send a test email. Returns messageId and queued status. Each successful call queues another test email. ${effects}`;
    const compacted = compactToolDescription(desc, { maxChars: 60, effects });
    expect(compacted).toContain("Send a test email.");
    expect(compacted).toContain(
      "Each successful call queues another test email."
    );
    expect(compacted).not.toContain("Returns messageId");
    expect(compacted.endsWith(effects)).toBe(true);

    // Search-optimized flagship overrides preserve discovery terms and effects.
    const health = compactToolDescription(`Long raw essay. ${effects}`, {
      maxChars: 145,
      effects,
      toolName: "get_account_health",
    });
    expect(health).toContain("deliverability");
    expect(health).toContain("DMARC");
    expect(health).toContain("sunsetting");
    expect(health.endsWith(effects)).toBe(true);
  });

  it("preserves retry and idempotency guidance on compacted send/retry tools", () => {
    for (const profile of ["openai", "claude", "muse"] as const) {
      const byName = new Map(
        getToolsForProfile(tools, profile).map((tool) => [tool.name, tool])
      );
      expect(byName.get("send_email")?.description).toContain("idempotencyKey");
      expect(byName.get("edit_sequence_emails")?.description).toContain(
        "before retrying"
      );
      expect(byName.get("trigger_subscriber_events")?.description).toContain(
        "retry with the same"
      );
      expect(byName.get("schedule_campaign")?.description).toContain(
        "waiting_approval"
      );
      expect(byName.get("schedule_campaign")?.description).toContain(
        "instead of scheduling again"
      );
      expect(byName.get("enable_sequence")?.description).toContain(
        "Relay any response `warnings`"
      );
    }
  });

  it("preserves approved properties, object additionalProperties, required companyId, and named notice dedup", () => {
    const schema: JsonSchemaObject = {
      type: "object",
      required: ["requiredId"],
      additionalProperties: false,
      properties: {
        companyId: {
          type: "string",
          description: "Company ID. Defaults to the selected company.",
        },
        requiredId: { type: "string", description: "Required ID." },
        approvedField: {
          type: "string",
          description: "Exact approved wording. Must not change.",
        },
        headers: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional request headers.",
        },
        firstProtected: {
          type: "object",
          additionalProperties: true,
          description: `First map. ${OPENAI_RESTRICTED_DATA_NOTICE}`,
        },
        secondProtected: {
          type: "object",
          description: `Second map. ${OPENAI_RESTRICTED_DATA_NOTICE} Extra rule.`,
        },
        status: {
          type: "string",
          enum: ["draft", "sent"],
          description: "Status: draft or sent.",
        },
      },
    };

    const compacted = compactToolSchema("test_tool", schema, {
      approvedProperties: new Set(["approvedField"]),
      deduplicateNotices: true,
    });

    expect(compacted.additionalProperties).toBeUndefined();
    expect(compacted.properties?.companyId).toEqual({ type: "string" });
    expect(compacted.properties?.approvedField).toEqual(
      schema.properties?.approvedField
    );
    expect(
      (compacted.properties?.headers as JsonSchemaObject).additionalProperties
    ).toEqual({ type: "string" });
    expect(
      (compacted.properties?.firstProtected as JsonSchemaObject)
        .additionalProperties
    ).toBeUndefined();
    expect(
      (compacted.properties?.firstProtected as JsonSchemaObject).description
    ).toContain(OPENAI_RESTRICTED_DATA_NOTICE);
    expect(
      (compacted.properties?.secondProtected as JsonSchemaObject).description
    ).toBe(
      "Second map. Same data restrictions as `firstProtected`. Extra rule."
    );
    expect(compacted.properties?.status).toEqual({
      type: "string",
      enum: ["draft", "sent"],
    });
  });

  it("collapses identical container subtrees across tools without collapsing scalar enums", () => {
    const sharedObject: JsonSchemaObject = {
      type: "object",
      properties: {
        alphaField: { type: "string" },
        betaField: { type: "number" },
        gammaField: { type: "boolean" },
        deltaField: { type: "string", enum: ["a", "b", "c", "d", "e"] },
      },
    };
    const bigEnum: JsonSchemaObject = {
      type: "string",
      enum: Array.from({ length: 25 }, (_, i) => `enum_value_${i}`),
      description: "Pick one.",
    };
    const sampleTools: Tool[] = [
      {
        name: "update_thing",
        description: "Update.",
        inputSchema: {
          type: "object",
          properties: {
            config: { ...sharedObject, description: "Update config." },
            kind: { ...bigEnum },
          },
        },
      },
      {
        name: "create_campaign",
        description: "Create.",
        inputSchema: {
          type: "object",
          properties: {
            config: { ...sharedObject, description: "Create config." },
            kind: { ...bigEnum },
          },
        },
      },
    ];

    const collapsed = collapseRepeatedSchemasAcrossTools(sampleTools, 120);
    // create_campaign ranks ahead of update_thing so it owns the canonical copy.
    expect(
      (collapsed[1]?.inputSchema.properties?.config as JsonSchemaObject)
        .properties
    ).toBeDefined();
    expect(collapsed[0]?.inputSchema.properties?.config).toEqual({
      type: "object",
      description: "Update config. Same schema as `create_campaign.config`.",
    });
    // Scalar enums are never collapsed.
    expect(
      (collapsed[0]?.inputSchema.properties?.kind as JsonSchemaObject).enum
    ).toEqual(bigEnum.enum);
  });

  it("does not truncate pre-pointer descriptions mid-abbreviation like e.g.", () => {
    const sharedObject: JsonSchemaObject = {
      type: "object",
      properties: {
        alphaField: { type: "string" },
        betaField: { type: "number" },
        gammaField: { type: "boolean" },
        deltaField: { type: "string", enum: ["a", "b", "c", "d", "e"] },
      },
    };
    const sampleTools: Tool[] = [
      {
        name: "create_campaign",
        description: "Create.",
        inputSchema: {
          type: "object",
          properties: {
            config: { ...sharedObject, description: "Create config." },
          },
        },
      },
      {
        name: "update_thing",
        description: "Update.",
        inputSchema: {
          type: "object",
          properties: {
            config: {
              ...sharedObject,
              description:
                "Replace the draft's saved config using the same shapes as create_campaign, e.g. { alphaField: 'x' }. Extra sentence.",
            },
          },
        },
      },
    ];

    const collapsed = collapseRepeatedSchemasAcrossTools(sampleTools, 120);
    const desc = (
      collapsed[1]?.inputSchema.properties?.config as JsonSchemaObject
    ).description;
    expect(desc).toContain("e.g. { alphaField: 'x' }.");
    expect(desc).not.toMatch(/\be\.\s+Same schema as/);
  });

  it("omits only byte-identical sibling descriptions while keeping update-specific rules", () => {
    const pair: Tool[] = [
      {
        name: "create_widget",
        description: "Create.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Widget title." },
            color: { type: "string", description: "Hex color." },
            data: {
              type: "object",
              description: `Widget data. ${OPENAI_RESTRICTED_DATA_NOTICE}`,
            },
          },
        },
      },
      {
        name: "update_widget",
        description: "Update.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Widget title." },
            color: {
              type: "string",
              description: "Hex color. Null clears it.",
            },
            data: {
              type: "object",
              description: `Widget data. Same data restrictions as \`title\`.`,
            },
          },
        },
      },
    ];

    const deduped = deduplicateSiblingParamDescriptions(pair);
    expect(deduped[1]?.inputSchema.properties?.title).toEqual({
      type: "string",
    });
    expect(deduped[1]?.inputSchema.properties?.color).toEqual({
      type: "string",
      description: "Hex color. Null clears it.",
    });
    expect(deduped[1]?.inputSchema.properties?.data).toEqual({
      type: "object",
      description: "Same data restrictions as `title`.",
    });
  });
});

describe("compacted catalog referential integrity", () => {
  for (const profile of ["openai", "claude", "muse"] as const) {
    it(`resolves every schema and notice pointer on the ${profile} surface`, () => {
      const listed = getToolsForProfile(tools, profile);
      const byName = new Map(listed.map((tool) => [tool.name, tool]));
      const broken: string[] = [];

      for (const tool of listed) {
        const walk = (node: unknown, path: string): void => {
          if (Array.isArray(node)) {
            for (const item of node) walk(item, path);
            return;
          }
          if (!node || typeof node !== "object") return;
          const record = node as JsonSchemaObject;
          if (typeof record.description === "string") {
            for (const match of record.description.matchAll(
              /Same schema as `([^`]+)`( in this tool)?/g
            )) {
              const target = match[1] ?? "";
              const inThisTool = Boolean(match[2]);
              const [refToolName, ...rest] = target.split(".");
              const targetTool = inThisTool
                ? tool
                : refToolName
                  ? byName.get(refToolName)
                  : undefined;
              const relPath = inThisTool ? target : rest.join(".");
              if (
                !targetTool ||
                !resolveSchemaPath(targetTool.inputSchema, relPath)
              ) {
                broken.push(`${path} -> ${target}`);
              }
            }
            for (const match of record.description.matchAll(
              /Same data restrictions as `([^`]+)`/g
            )) {
              const field = match[1] ?? "";
              const prop = tool.inputSchema.properties?.[field] as
                JsonSchemaObject | undefined;
              if (
                !prop ||
                !(prop.description ?? "").includes(
                  OPENAI_RESTRICTED_DATA_NOTICE
                )
              ) {
                broken.push(`${path} -> missing notice on ${field}`);
              }
            }
          }
          if (record.properties) {
            for (const [key, child] of Object.entries(record.properties)) {
              walk(child, `${path}.${key}`);
            }
          }
          if (record.items) walk(record.items, `${path}[]`);
        };
        walk(tool.inputSchema, tool.name);
      }

      expect(broken).toEqual([]);
    });
  }
});

import { describe, expect, it } from "bun:test";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { createSequenzyMcpServer } from "../server.js";

import { CLAUDE_TOOL_NAMES } from "./claude-profile.js";
import { MUSE_TOOL_NAMES, outlineOutputSchema } from "./muse-profile.js";
import { getToolsForProfile } from "./profiles.js";
import { REMOTE_OMITTED_LOCAL_FILE_PARAMS } from "./remote-file-uploads.js";

import { handleToolCall, tools } from "./index.js";

function jsonDepth(value: unknown): number {
  if (value === null || typeof value !== "object") return 0;
  if (Array.isArray(value)) {
    return value.length === 0 ? 1 : 1 + Math.max(...value.map(jsonDepth));
  }
  const values = Object.values(value);
  return values.length === 0 ? 1 : 1 + Math.max(...values.map(jsonDepth));
}

// Muse rejected the ~1.6 MB standard listing; keep its compacted surface lean.
const CURATED_LIST_BYTE_BUDGET = 135_000;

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

  it("guides a first test through approval, permissions and delivery checks", async () => {
    const server = createSequenzyMcpServer({ profile: "muse" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "muse-test", version: "1" });
    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const instructions = client.getInstructions();
      for (const required of [
        "Confirm the draft and recipient",
        "analytics:read",
        "campaigns:write",
        "never resend",
        "get_email_send",
      ])
        expect(instructions).toContain(required);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("retains readiness and delivery guidance after compaction", () => {
    const brief = museTools.find((tool) => tool.name === "get_workspace_brief");
    expect(brief?.annotations?.readOnlyHint).toBe(true);
    expect(brief?.description).toContain("canSendTransactional");
    const test = museTools.find((tool) => tool.name === "send_test_email");
    expect(test?.description).toContain("approval");
    expect(test?.description).toContain("another copy");
    expect(test?.description).toContain("get_email_send");
    expect(test?.description).toContain("emailSendId");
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

  it("includes create_company, get_workspace_brief, get_design_md, and sending-domain tools with no dangling tool references", () => {
    const standardNames = new Set(tools.map((tool) => tool.name));
    const museNames = new Set(museTools.map((tool) => tool.name));
    for (const requiredTool of [
      "create_company",
      "get_workspace_brief",
      "get_design_md",
      "list_websites",
      "add_sending_domain",
      "check_website",
      "verify_sending_domain",
    ]) {
      expect(museNames.has(requiredTool)).toBe(true);
    }

    const dangling: Array<{ tool: string; missing: string[] }> = [];
    for (const tool of museTools) {
      const text = JSON.stringify({
        description: tool.description,
        inputSchema: tool.inputSchema,
      });
      const matches = new Set(
        [...text.matchAll(/\b([a-z]+_[a-z0-9_]+)\b/g)]
          .map((match) => match[1])
          .filter((name): name is string => Boolean(name))
      );
      const missing = [...matches].filter(
        (name) => standardNames.has(name) && !museNames.has(name)
      );
      if (missing.length > 0) {
        dangling.push({ tool: tool.name, missing });
      }
    }
    expect(dangling).toEqual([]);
  });

  it("strips local-only filePath from upload_image_asset and requires imageBase64 + filename on Muse", async () => {
    const upload = museTools.find((tool) => tool.name === "upload_image_asset");
    expect(upload?.inputSchema.properties).not.toHaveProperty("filePath");
    expect(upload?.inputSchema.required).toContain("imageBase64");
    expect(upload?.inputSchema.required).toContain("filename");
    expect(upload?.description).not.toContain("filePath");
    expect(JSON.stringify(upload?.inputSchema)).not.toContain("filePath");

    const filePathAttempt = await handleToolCall(
      "upload_image_asset",
      { filePath: "/tmp/logo.png" },
      { profile: "muse" }
    );
    expect(filePathAttempt.isError).toBe(true);
    expect(filePathAttempt.content[0]?.text).toContain("imageBase64");
    expect(filePathAttempt.content[0]?.text).toContain("filename");

    const urlAttempt = await handleToolCall(
      "upload_image_asset",
      { url: "https://example.com/logo.png" },
      { profile: "muse" }
    );
    expect(urlAttempt.isError).toBe(true);
    expect(urlAttempt.content[0]?.text).toContain("imageBase64");
    expect(urlAttempt.content[0]?.text).toContain("crop_image_asset");
  });

  it("strips local-only file-path params from hosted remote standard profile while keeping local stdio intact", () => {
    const localStandard = getToolsForProfile(tools, "standard");
    const remoteStandard = getToolsForProfile(tools, "standard", {
      remoteOnly: true,
    });

    for (const [toolName, omittedKeys] of Object.entries(
      REMOTE_OMITTED_LOCAL_FILE_PARAMS
    )) {
      const localTool = localStandard.find((t) => t.name === toolName);
      const remoteTool = remoteStandard.find((t) => t.name === toolName);
      expect(localTool).toBeDefined();
      expect(remoteTool).toBeDefined();
      for (const key of omittedKeys) {
        expect(localTool?.inputSchema.properties).toHaveProperty(key);
        expect(remoteTool?.inputSchema.properties).not.toHaveProperty(key);
      }
    }

    const remoteUpload = remoteStandard.find(
      (t) => t.name === "upload_image_asset"
    );
    expect(remoteUpload?.inputSchema.required).toContain("imageBase64");
    expect(remoteUpload?.inputSchema.required).toContain("filename");
    const remoteAttach = remoteStandard.find(
      (t) => t.name === "attach_product_file"
    );
    expect(remoteAttach?.inputSchema.required).toContain("productId");
    expect(remoteAttach?.inputSchema.required).toContain("url");
  });

  it("exposes curated prompts on the Muse server referencing only Muse tools", async () => {
    const server = createSequenzyMcpServer({ profile: "muse" });
    const client = new Client({ name: "muse-test", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const listed = await client.listPrompts();
      expect(listed.prompts.length).toBeGreaterThanOrEqual(6);

      const standardNames = new Set(tools.map((tool) => tool.name));
      const museNames = new Set(museTools.map((tool) => tool.name));
      for (const prompt of listed.prompts) {
        const requiredArgs = Object.fromEntries(
          (prompt.arguments ?? [])
            .filter((arg) => arg.required)
            .map((arg) => [arg.name, "test value"])
        );
        const rendered = await client.getPrompt({
          name: prompt.name,
          arguments: requiredArgs,
        });
        const text = rendered.messages
          .map((m) => (m.content.type === "text" ? m.content.text : ""))
          .join("\n");
        const refs = [...text.matchAll(/\b([a-z]+_[a-z0-9_]+)\b/g)]
          .map((m) => m[1])
          .filter((name): name is string => Boolean(name));
        const missing = refs.filter(
          (name) => standardNames.has(name) && !museNames.has(name)
        );
        expect(missing).toEqual([]);
      }
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});

const CLAUDE_LIST_BYTE_BUDGET = 65_000;
const CLAUDE_MAX_TOOL_BYTES = 3_000;
const CLAUDE_MAX_SCHEMA_JSON_DEPTH = 4;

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

  it("keeps tools/list slim, shallow, and well under Anthropic's directory limits", () => {
    const encoder = new TextEncoder();
    const totalBytes = encoder.encode(
      JSON.stringify({ tools: claudeTools })
    ).length;
    expect(totalBytes).toBeLessThan(CLAUDE_LIST_BYTE_BUDGET);

    for (const tool of claudeTools) {
      expect(encoder.encode(JSON.stringify(tool)).length).toBeLessThan(
        CLAUDE_MAX_TOOL_BYTES
      );
      expect(jsonDepth(tool.inputSchema)).toBeLessThanOrEqual(
        CLAUDE_MAX_SCHEMA_JSON_DEPTH
      );
      expect(tool.outputSchema).toBeUndefined();
    }
  });

  it("preserves every non-local top-level input property from standard so valid calls still pass validation", () => {
    const standardByName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const tool of claudeTools) {
      const standard = standardByName.get(tool.name);
      const omitted = new Set(
        REMOTE_OMITTED_LOCAL_FILE_PARAMS[tool.name] ?? []
      );
      const expectedKeys = Object.keys(
        standard?.inputSchema.properties ?? {}
      ).filter((key) => !omitted.has(key));
      expect(Object.keys(tool.inputSchema.properties ?? {}).sort()).toEqual(
        expectedKeys.sort()
      );
    }
    const upload = claudeTools.find(
      (tool) => tool.name === "upload_image_asset"
    );
    expect(upload?.description).not.toContain("filePath");
    expect(upload?.inputSchema.properties).not.toHaveProperty("filePath");
    expect(upload?.inputSchema.required).toContain("imageBase64");
    expect(upload?.inputSchema.required).toContain("filename");
  });

  it("marks every non-read-only write tool destructive per Anthropic's checklist", () => {
    for (const tool of claudeTools) {
      expect(tool.annotations).toBeDefined();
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
    const createTemplate = claudeTools.find(
      (tool) => tool.name === "create_template"
    );
    expect(createTemplate?.annotations?.destructiveHint).toBe(true);
    for (const readToolName of [
      "get_workspace_brief",
      "get_design_md",
      "list_recipient_suppressions",
    ]) {
      const readTool = claudeTools.find((tool) => tool.name === readToolName);
      expect(readTool?.annotations?.readOnlyHint).toBe(true);
      expect(readTool?.annotations?.destructiveHint).toBe(false);
    }
    const createCompany = claudeTools.find(
      (tool) => tool.name === "create_company"
    );
    expect(createCompany?.annotations?.destructiveHint).toBe(true);
  });

  it("does not reference tools absent from the Claude surface in descriptions", () => {
    const standardNames = new Set(tools.map((tool) => tool.name));
    const claudeNames = new Set(claudeTools.map((tool) => tool.name));
    const dangling: string[] = [];

    const checkText = (where: string, text?: string): void => {
      if (!text) return;
      for (const match of text.matchAll(/\b([a-z]+_[a-z0-9_]+)\b/g)) {
        const mentioned = match[1];
        if (
          mentioned &&
          standardNames.has(mentioned) &&
          !claudeNames.has(mentioned)
        ) {
          dangling.push(`${where} -> ${mentioned}`);
        }
      }
    };

    for (const tool of claudeTools) {
      checkText(tool.name, tool.description);
      for (const [key, prop] of Object.entries(
        tool.inputSchema.properties ?? {}
      )) {
        if (prop && typeof prop === "object" && !Array.isArray(prop)) {
          checkText(
            `${tool.name}.${key}`,
            (prop as { description?: string }).description
          );
        }
      }
    }

    expect(dangling).toEqual([]);
  });

  it("retains format and allowed-value guidance on non-update tools and enum-less params", () => {
    const byName = new Map(claudeTools.map((tool) => [tool.name, tool]));
    const propDesc = (toolName: string, param: string) =>
      (
        byName.get(toolName)?.inputSchema.properties?.[param] as
          { description?: string } | undefined
      )?.description;

    expect(propDesc("get_stats_breakdown", "source")).toContain(
      "sequence_step:"
    );
    expect(propDesc("get_stats_breakdown", "by")).toContain("mailbox_provider");
    expect(propDesc("create_subscriber_import", "optInMode")).toContain(
      "verified consent"
    );
    expect(propDesc("schedule_campaign", "maxRecipients")).toContain(
      "null to clear"
    );
    expect(propDesc("list_email_sends", "sortField")).toContain("createdAt");
    expect(propDesc("list_email_sends", "sortOrder")).toContain("asc");
    expect(propDesc("add_subscribers_to_list", "optInMode")).toContain(
      "double_opt_in"
    );
    expect(propDesc("add_subscribers_to_list", "duplicateStrategy")).toContain(
      "overwrite"
    );
    expect(propDesc("list_transactional_emails", "sort")).toContain("ctr");

    const defaultOnlyWithoutEnum: string[] = [];
    for (const tool of claudeTools) {
      for (const [key, prop] of Object.entries(
        tool.inputSchema.properties ?? {}
      )) {
        if (!prop || typeof prop !== "object" || Array.isArray(prop)) continue;
        const record = prop as { description?: string; enum?: unknown[] };
        if (
          typeof record.description === "string" &&
          /^Default:/i.test(record.description) &&
          !Array.isArray(record.enum)
        ) {
          defaultOnlyWithoutEnum.push(`${tool.name}.${key}`);
        }
      }
    }
    expect(defaultOnlyWithoutEnum).toEqual([]);
  });

  it("says how a new inbox gets its address, and leaves deletion out", () => {
    const createInbox = claudeTools.find(
      (tool) => tool.name === "create_inbox"
    );
    expect(createInbox?.description).toContain("random ending");
    expect(JSON.stringify(createInbox?.inputSchema)).toContain(
      "oldest verified receiving domain"
    );
    expect(createInbox?.inputSchema.required).toEqual(["name"]);
    expect(claudeTools.map((tool) => tool.name)).not.toContain("delete_inbox");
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

  it("serves tools/list and executes flattened-schema tools/call end-to-end without outputSchema", async () => {
    let forwardedBody: unknown;
    const server = createSequenzyMcpServer({
      profile: "claude",
      getRequestContext: () => ({
        apiKey: "sq_test_key",
        apiUrl: "https://api.sequenzy.test",
        selectedCompanyId: "company_1",
        dispatch: async (request) => {
          forwardedBody = await request.json();
          return new Response(
            JSON.stringify({
              success: true,
              segment: { id: "seg_1", name: "Pro buyers" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        },
      }),
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "claude-test", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const listed = await client.listTools();
      expect(listed.tools.length).toBe(CLAUDE_TOOL_NAMES.length);
      expect(
        listed.tools.every((tool) => tool.outputSchema === undefined)
      ).toBe(true);
      const result = await client.callTool({
        name: "create_segment",
        arguments: {
          name: "Pro buyers",
          filters: [
            {
              field: "event",
              operator: "is",
              value: "saas.purchase:30d",
              propertyFilters: [
                { path: "plan", operator: "equals", value: "pro" },
              ],
            },
          ],
        },
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({
        success: true,
        segment: { id: "seg_1", name: "Pro buyers" },
      });
      expect(forwardedBody).toMatchObject({
        name: "Pro buyers",
        filters: [
          {
            field: "event",
            operator: "is",
            value: "saas.purchase:30d",
            propertyFilters: [
              { path: "plan", operator: "equals", value: "pro" },
            ],
          },
        ],
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("exposes curated MCP prompts on the Claude profile and only references Claude tools", async () => {
    const standardNames = new Set(tools.map((tool) => tool.name));
    const claudeNames = new Set(claudeTools.map((tool) => tool.name));
    const server = createSequenzyMcpServer({ profile: "claude" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: "claude-prompts-test",
      version: "1.0.0",
    });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const { prompts } = await client.listPrompts();
      expect(prompts.length).toBeGreaterThanOrEqual(6);
      expect(prompts.map((p) => p.name)).toContain("workspace-audit");

      const dangling: string[] = [];
      for (const prompt of prompts) {
        const requiredArgs = Object.fromEntries(
          (prompt.arguments ?? [])
            .filter((arg) => arg.required)
            .map((arg) => [arg.name, "test-value"])
        );
        const rendered = await client.getPrompt({
          name: prompt.name,
          arguments: requiredArgs,
        });
        const text = rendered.messages
          .map((m) => (m.content.type === "text" ? m.content.text : ""))
          .join("\n");
        for (const match of text.matchAll(/\b([a-z]+_[a-z0-9_]+)\b/g)) {
          const mentioned = match[1];
          if (
            mentioned &&
            standardNames.has(mentioned) &&
            !claudeNames.has(mentioned)
          ) {
            dangling.push(`${prompt.name} -> ${mentioned}`);
          }
        }
      }
      expect(dangling).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

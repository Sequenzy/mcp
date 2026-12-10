import type { JsonSchemaObject, Tool } from "../mcp-types.js";

import { OPENAI_RESTRICTED_DATA_NOTICE } from "./openai-profile-schemas.js";
import { splitSentences } from "./schema-compact.js";

/** Repeated subtrees at or above this size are collapsed after their first use. */
const MIN_COLLAPSED_SCHEMA_LENGTH = 4000;

function isSchemaObject(value: unknown): value is JsonSchemaObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stripDescriptions(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripDescriptions);
  if (!isSchemaObject(node)) return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => key !== "description")
      .map(([key, value]) => [key, stripDescriptions(value)])
  );
}

function isContainerSchema(node: JsonSchemaObject): boolean {
  if (node.type === "object" || node.type === "array") return true;
  return (
    Array.isArray(node.type) &&
    (node.type.includes("object") || node.type.includes("array"))
  );
}

function trimPrePointerDescription(description: unknown): string | undefined {
  if (typeof description !== "string" || !description.trim()) return undefined;
  let body = description.trim();
  let notice = "";
  const fullIdx = body.indexOf(OPENAI_RESTRICTED_DATA_NOTICE);
  if (fullIdx !== -1) {
    notice = body.slice(fullIdx).trim();
    body = body.slice(0, fullIdx).trim();
  } else {
    const refIdx = body.indexOf("Same data restrictions as ");
    if (refIdx !== -1) {
      notice = body.slice(refIdx).trim();
      body = body.slice(0, refIdx).trim();
    }
  }
  if (body.length > 95) {
    const firstSentence = splitSentences(body)[0];
    if (firstSentence && firstSentence.length <= 110) {
      body = firstSentence;
    }
  }
  return [body, notice].filter(Boolean).join(" ") || undefined;
}

function collapsedContainer(
  node: JsonSchemaObject,
  reference: string
): JsonSchemaObject {
  return {
    ...(node.type !== undefined ? { type: node.type } : {}),
    description: [trimPrePointerDescription(node.description), reference]
      .filter(Boolean)
      .join(" "),
  };
}

/**
 * Sequence tools embed the same large step and email-block schemas in several
 * branch and path fields. Keep the first copy in each tool and point later
 * copies at it, so tools/list stays small. A collapsed copy keeps its type and
 * description and only drops constraints, so every input accepted before is
 * still accepted; the server validates nested steps itself.
 */
export function collapseRepeatedSchemas(
  schema: JsonSchemaObject,
  minLength = MIN_COLLAPSED_SCHEMA_LENGTH
): JsonSchemaObject {
  const firstPathByShape = new Map<string, string>();

  const visit = (node: unknown, path: string): unknown => {
    if (Array.isArray(node)) return node.map((item) => visit(item, path));
    if (!isSchemaObject(node)) return node;

    // Copies differ only in the field's own description, which is kept.
    const { description: _description, ...body } = node;
    const shape = JSON.stringify(body);
    if (path && shape.length >= minLength) {
      const firstPath = firstPathByShape.get(shape);
      if (firstPath) {
        return collapsedContainer(
          node,
          `Same schema as \`${firstPath}\` in this tool.`
        );
      }
      firstPathByShape.set(shape, path);
    }

    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => {
        if (key === "properties" && isSchemaObject(value)) {
          return [
            key,
            Object.fromEntries(
              Object.entries(value).map(([name, child]) => [
                name,
                visit(child, path ? `${path}.${name}` : name),
              ])
            ),
          ];
        }
        return [key, visit(value, key === "items" ? `${path}[]` : path)];
      })
    );
  };

  return visit(schema, "") as JsonSchemaObject;
}

const CANONICAL_TOOL_ORDER = [
  "update_company",
  "create_template",
  "create_campaign",
  "create_sequence",
  "update_sequence",
  "create_segment",
  "create_popup",
  "update_sequence_node",
  "create_push_campaign",
  "render_email",
  "create_warehouse_sync",
] as const;

function canonicalRank(name: string): number {
  const index = CANONICAL_TOOL_ORDER.indexOf(
    name as (typeof CANONICAL_TOOL_ORDER)[number]
  );
  return index === -1 ? CANONICAL_TOOL_ORDER.length : index;
}

function prepareSupersetCollapses(tools: readonly Tool[]): Tool[] {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const hasCreateSequence = byName.has("create_sequence");
  const hasCreateCampaign = byName.has("create_campaign");
  const updateSeqBranch =
    byName.get("update_sequence")?.inputSchema.properties?.branch;
  const updateSeqBranches =
    isSchemaObject(updateSeqBranch) &&
    isSchemaObject(updateSeqBranch.properties) &&
    isSchemaObject(updateSeqBranch.properties.branches)
      ? updateSeqBranch.properties.branches
      : undefined;
  const updateSeqBranchesStruct = updateSeqBranches
    ? JSON.stringify(stripDescriptions(updateSeqBranches))
    : undefined;

  return tools.map((tool) => {
    const props = tool.inputSchema.properties;
    if (!props) return tool;

    if (
      tool.name === "update_campaign" &&
      hasCreateCampaign &&
      isSchemaObject(props.targetLists)
    ) {
      return {
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: {
            ...props,
            targetLists: collapsedContainer(
              props.targetLists,
              "Same schema as `create_campaign.targetLists` (or null to clear)."
            ),
          },
        },
      };
    }

    if (
      tool.name === "insert_sequence_step" &&
      updateSeqBranchesStruct &&
      isSchemaObject(props.branches) &&
      JSON.stringify(stripDescriptions(props.branches)) ===
        updateSeqBranchesStruct
    ) {
      const elseSteps = isSchemaObject(props.elseSteps)
        ? props.elseSteps
        : undefined;
      return {
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: {
            ...props,
            branches: collapsedContainer(
              props.branches,
              "Same schema as `update_sequence.branch.branches`."
            ),
            ...(elseSteps && hasCreateSequence
              ? {
                  elseSteps: collapsedContainer(
                    elseSteps,
                    "Same schema as `create_sequence.steps` (without `localizations`)."
                  ),
                }
              : {}),
          },
        },
      };
    }

    if (
      tool.name === "update_sequence" &&
      hasCreateSequence &&
      isSchemaObject(props.branch)
    ) {
      const branch = props.branch;
      const branchProps = isSchemaObject(branch.properties)
        ? branch.properties
        : undefined;
      const branches =
        branchProps && isSchemaObject(branchProps.branches)
          ? branchProps.branches
          : undefined;
      const branchItem =
        branches && isSchemaObject(branches.items) ? branches.items : undefined;
      const branchItemProps =
        branchItem && isSchemaObject(branchItem.properties)
          ? branchItem.properties
          : undefined;
      const steps =
        branchItemProps && isSchemaObject(branchItemProps.steps)
          ? branchItemProps.steps
          : undefined;
      if (
        !branchProps ||
        !branches ||
        !branchItem ||
        !branchItemProps ||
        !steps
      ) {
        return tool;
      }
      const elseSteps = isSchemaObject(branchProps.elseSteps)
        ? branchProps.elseSteps
        : undefined;
      const insertSteps = isSchemaObject(props.insertSteps)
        ? props.insertSteps
        : undefined;
      const insertStepsProps =
        insertSteps && isSchemaObject(insertSteps.properties)
          ? insertSteps.properties
          : undefined;
      const insertStepsSteps =
        insertStepsProps && isSchemaObject(insertStepsProps.steps)
          ? insertStepsProps.steps
          : undefined;
      return {
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: {
            ...props,
            branch: {
              ...branch,
              properties: {
                ...branchProps,
                branches: {
                  ...branches,
                  items: {
                    ...branchItem,
                    properties: {
                      ...branchItemProps,
                      steps: collapsedContainer(
                        steps,
                        "Same schema as `create_sequence.steps` (without `localizations`)."
                      ),
                    },
                  },
                },
                ...(elseSteps
                  ? {
                      elseSteps: collapsedContainer(
                        elseSteps,
                        "Same schema as `branch.branches[].steps` in this tool."
                      ),
                    }
                  : {}),
              },
            },
            ...(insertSteps && insertStepsProps && insertStepsSteps
              ? {
                  insertSteps: {
                    ...insertSteps,
                    properties: {
                      ...insertStepsProps,
                      steps: collapsedContainer(
                        insertStepsSteps,
                        "Same schema as `create_sequence.steps` (without `localizations`)."
                      ),
                    },
                  },
                }
              : {}),
          },
        },
      };
    }

    return tool;
  });
}

/**
 * Collapses repeated object/array subtrees across a tool list by structural
 * shape (ignoring nested descriptions so identical shapes with slightly
 * different copy still deduplicate). Scalar enums are never collapsed.
 */
export function collapseRepeatedSchemasAcrossTools(
  tools: readonly Tool[],
  minStructuralLength = 180,
  options?: { includeOutputSchemas?: boolean }
): Tool[] {
  // Collapse explicit superset/nullable schemas first so later tools cannot
  // record references pointing inside subtrees about to be replaced.
  const prepared = prepareSupersetCollapses(tools);
  const order = prepared
    .map((tool, index) => ({ index, rank: canonicalRank(tool.name) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index);

  const firstPathByShape = new Map<string, string>();
  const firstOutputPathByShape = new Map<string, string>();
  const collapsed = new Array<Tool>(prepared.length);

  for (const { index } of order) {
    const tool = prepared[index];
    if (!tool) continue;
    const collapseTree = (
      schema: JsonSchemaObject,
      seenShapes: Map<string, string>,
      rootLabel: string
    ): JsonSchemaObject => {
      const visit = (node: unknown, path: string): unknown => {
        if (Array.isArray(node)) return node.map((item) => visit(item, path));
        if (!isSchemaObject(node)) return node;

        if (path !== rootLabel && isContainerSchema(node)) {
          const structure = JSON.stringify(stripDescriptions(node));
          if (structure.length >= minStructuralLength) {
            const first = seenShapes.get(structure);
            if (first) {
              const reference = first.startsWith(`${rootLabel}.`)
                ? `Same schema as \`${first.slice(rootLabel.length + 1)}\` in this tool.`
                : `Same schema as \`${first}\`.`;
              return collapsedContainer(node, reference);
            }
            seenShapes.set(structure, path);
          }
        }

        return Object.fromEntries(
          Object.entries(node).map(([key, value]) => {
            if (key === "properties" && isSchemaObject(value)) {
              return [
                key,
                Object.fromEntries(
                  Object.entries(value).map(([propName, child]) => [
                    propName,
                    visit(child, `${path}.${propName}`),
                  ])
                ),
              ];
            }
            return [key, visit(value, key === "items" ? `${path}[]` : path)];
          })
        );
      };

      return visit(schema, rootLabel) as JsonSchemaObject;
    };

    const nextInputSchema = collapseTree(
      tool.inputSchema,
      firstPathByShape,
      tool.name
    ) as Tool["inputSchema"];
    const nextOutputSchema =
      options?.includeOutputSchemas && tool.outputSchema
        ? (collapseTree(
            tool.outputSchema,
            firstOutputPathByShape,
            `${tool.name}.output`
          ) as Tool["outputSchema"])
        : tool.outputSchema;

    collapsed[index] = {
      ...tool,
      inputSchema: nextInputSchema,
      ...(nextOutputSchema ? { outputSchema: nextOutputSchema } : {}),
    };
  }

  return collapsed;
}

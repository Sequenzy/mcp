import type { Tool } from "../../mcp-types.js";

const companyIdProperty = {
  type: "string" as const,
  description: "Company ID. Omit for selected company.",
};

const sequenceIdProperty = {
  type: "string" as const,
  description: "Sequence ID.",
};

const formatProperty = {
  type: "string" as const,
  enum: ["readable", "raw"],
  description: "Returned definition format (default: readable).",
};

export const sequenceRevisionToolDefinitions: Tool[] = [
  {
    name: "create_sequence_draft",
    description:
      "Create a reviewable proposed-changes draft on a dashboard sequence without mutating live or affecting contacts. Returns reviewUrl (sequences/<id>?draft=<draftId>) so the user can visually compare flow, emails, and settings before applying. Prefer this over live edits on active sequences or when review is wanted. Pass a definition (preserving step `id`s) or `fromLive: true` to seed from live.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: companyIdProperty,
        sequenceId: sequenceIdProperty,
        definition: {
          type: "object",
          description:
            "Proposed definition (readable or raw, with step `id`s). Omit with fromLive: true.",
          additionalProperties: true,
        },
        fromLive: {
          type: "boolean",
          description:
            "Seed from current live sequence and return editable definition.",
        },
        title: {
          type: "string",
          description: "Short proposal title.",
        },
        summary: {
          type: "string",
          description: "Optional note on why these changes were proposed.",
        },
        format: formatProperty,
      },
      required: ["sequenceId"],
      additionalProperties: false,
    },
  },
  {
    name: "update_sequence_draft",
    description:
      "Update an open sequence draft in place (same reviewUrl) based on feedback. Pass expectedDraftVersion for optimistic locking, and rebase: true if live changed underneath.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: companyIdProperty,
        sequenceId: sequenceIdProperty,
        draftId: {
          type: "string",
          description: "Open draft ID.",
        },
        definition: {
          type: "object",
          description:
            "Updated definition (readable or raw, keeping step `id`s).",
          additionalProperties: true,
        },
        title: {
          type: ["string", "null"],
          description: "Updated title, or null to clear.",
        },
        summary: {
          type: ["string", "null"],
          description: "Updated summary, or null to clear.",
        },
        expectedDraftVersion: {
          type: "number",
          description: "Expected current draftVersion.",
        },
        rebase: {
          type: "boolean",
          description: "Rebase onto latest live version (3-way merge).",
        },
        format: formatProperty,
      },
      required: ["sequenceId", "draftId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_sequence_draft",
    description:
      "Fetch one sequence draft with its reviewUrl, definition (with step IDs), diff vs. live, and stale/conflict status.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: companyIdProperty,
        sequenceId: sequenceIdProperty,
        draftId: {
          type: "string",
          description: "Draft ID.",
        },
        format: formatProperty,
      },
      required: ["sequenceId", "draftId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_sequence_drafts",
    description:
      "List proposed-changes drafts on a sequence (open by default) with author, summary, stale status, and reviewUrl.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: companyIdProperty,
        sequenceId: sequenceIdProperty,
        status: {
          type: "string",
          enum: ["open", "applied", "discarded"],
          description: "Filter by status.",
        },
        includeDiscarded: {
          type: "boolean",
          description: "Include discarded drafts when status is omitted.",
        },
        limit: {
          type: "number",
          description: "Max drafts (1-100, default 50).",
        },
      },
      required: ["sequenceId"],
      additionalProperties: false,
    },
  },
  {
    name: "apply_sequence_draft",
    description:
      "Apply an open draft to the live sequence and record a new version. Only apply without dryRun when explicitly asked; otherwise share reviewUrl. Use dryRun: true to preview impact and conflicts. Active sequences require confirmLiveChange: true; conflicts require overwriteConflicts: true.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: companyIdProperty,
        sequenceId: sequenceIdProperty,
        draftId: {
          type: "string",
          description: "Open draft ID.",
        },
        dryRun: {
          type: "boolean",
          description: "Preview impact and conflicts without mutating live.",
        },
        confirmLiveChange: {
          type: "boolean",
          description: "Required on active sequences.",
        },
        overwriteConflicts: {
          type: "boolean",
          description: "Overwrite conflicting live edits.",
        },
      },
      required: ["sequenceId", "draftId"],
      additionalProperties: false,
    },
  },
  {
    name: "discard_sequence_draft",
    description:
      "Discard an open draft (leaves live untouched; recoverable from Versions).",
    inputSchema: {
      type: "object",
      properties: {
        companyId: companyIdProperty,
        sequenceId: sequenceIdProperty,
        draftId: {
          type: "string",
          description: "Open draft ID.",
        },
      },
      required: ["sequenceId", "draftId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_sequence_versions",
    description:
      "List version history for a sequence with version numbers, authors, sources, timestamps, and change summaries.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: companyIdProperty,
        sequenceId: sequenceIdProperty,
        limit: {
          type: "number",
          description: "Max versions (1-100, default 50).",
        },
      },
      required: ["sequenceId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_sequence_version",
    description:
      "Inspect a historical version with its definition, versionUrl, diff vs. parent, and diff vs. live.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: companyIdProperty,
        sequenceId: sequenceIdProperty,
        versionId: {
          type: "string",
          description: "Version ID.",
        },
        format: formatProperty,
      },
      required: ["sequenceId", "versionId"],
      additionalProperties: false,
    },
  },
  {
    name: "restore_sequence_version",
    description:
      "Restore a sequence to a previous version. Defaults to asDraft: true (opens a reviewable proposal with reviewUrl). Pass asDraft: false (plus confirmLiveChange: true if active) only when explicitly asked to restore immediately.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: companyIdProperty,
        sequenceId: sequenceIdProperty,
        versionId: {
          type: "string",
          description: "Version ID to restore.",
        },
        asDraft: {
          type: "boolean",
          description:
            "Create a reviewable draft (default true) instead of applying now.",
        },
        confirmLiveChange: {
          type: "boolean",
          description:
            "Required when restoring immediately on an active sequence.",
        },
      },
      required: ["sequenceId", "versionId"],
      additionalProperties: false,
    },
  },
];

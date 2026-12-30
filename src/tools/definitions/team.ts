import type { Tool } from "../../mcp-types.js";

export const teamToolDefinitions: Tool[] = [
  {
    name: "get_workspace_sso",
    description:
      "Read workspace single sign-on (SSO) status, pending rotation, revision and setup, test and sign-in URLs with an admin personal key. Have the administrator enter or rotate provider credentials at settingsUrl and complete testUrl in their own browser. Never collect client secrets or assertions in chat.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: { type: "string", description: "Explicit workspace ID." },
      },
      required: ["companyId"],
      additionalProperties: false,
    },
  },
  {
    name: "update_workspace_sso",
    description:
      "As owner, require a tested provider, make it optional, remove an optional provider, promote a tested replacement credential or cancel a rotation. Confirm the workspace and action first. Enforcing blocks member personal keys. Removing clears the linked identities. Use get_workspace_sso for the revision and browser setup link.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: { type: "string", description: "Explicit workspace ID." },
        revision: {
          type: "string",
          description: "Current provider revision from get_workspace_sso.",
        },
        action: {
          type: "string",
          enum: ["enforce", "disable", "remove", "promote", "cancelRotation"],
          description: "Owner-confirmed policy change.",
        },
      },
      required: ["companyId", "action", "revision"],
      additionalProperties: false,
    },
  },
  {
    name: "list_team_members",
    description:
      "List team members for the company, including the owner, members with their roles, and pending or expired invitations.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
      },
    },
  },
  {
    name: "invite_team_member",
    description:
      "Invite a team member by email with role admin, marketer, viewer, or restricted. Existing Sequenzy users with a confirmed email are added to the team immediately; others receive an email invitation. Billing access (canManageBilling) can only be granted by the company owner and is not available for marketer or restricted members. Calling it again for an address whose invitation expired or was cancelled reissues it with a new link and emails it again; a still-valid pending invitation returns 409.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        email: {
          type: "string",
          description: "Email address of the person to invite.",
        },
        role: {
          type: "string",
          enum: ["admin", "marketer", "viewer", "restricted"],
          description:
            "Team role. Admins can manage the workspace; marketers create, edit, and send campaigns and sequences and manage subscribers but cannot access transactional emails, settings, billing, or the team; viewers have read-only access; restricted members can open direct campaign links only.",
        },
        canManageBilling: {
          type: "boolean",
          description:
            "Whether the member can manage billing. Only the company owner can grant billing access. Defaults to false.",
        },
      },
      required: ["email", "role"],
    },
  },
  {
    name: "cancel_team_invitation",
    description:
      "Cancel a pending team invitation. Invitations that have already been accepted cannot be cancelled.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        invitationId: {
          type: "string",
          description:
            "Invitation ID to cancel. Use list_team_members to find pending invitations.",
        },
      },
      required: ["invitationId"],
    },
  },
];

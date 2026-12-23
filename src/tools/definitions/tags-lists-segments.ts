import type { Tool } from "../../mcp-types.js";
import {
  AVAILABLE_TAG_COLORS,
  segmentFilterItemSchema,
  segmentFilterGroupSchema,
} from "../internal.js";

export const tagListSegmentToolDefinitions: Tool[] = [
  {
    name: "list_tags",
    description:
      "List every tag defined in the company, with each tag's ID, normalized name and color. Use it to reuse existing tag names before tagging contacts, or to find a tagId.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID to list tags for. If not provided, uses the currently selected company.",
        },
      },
    },
  },
  {
    name: "create_tag",
    description:
      "Create a new tag definition. The name is normalized to lowercase with hyphens (e.g. 'VIP Customer' becomes 'vip-customer'). Color defaults to gray. Returns the created tag with its ID, normalized name and color. Creating a tag does not apply it to any contact.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company to create the tag in, from get_account's companies list. Omit to use the selected company.",
        },
        name: {
          type: "string",
          description:
            "Tag name as you would label contacts, such as VIP Customer. Stored lowercase with hyphens.",
        },
        color: {
          type: "string",
          enum: [...AVAILABLE_TAG_COLORS],
          description:
            "Badge color shown for the tag in the dashboard. Defaults to gray.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "update_tag",
    description:
      "Rename a tag, change its color, or both. Pass name, color or both. A rename changes the tag on every contact that carries it, starts no sequences, and returns contactsUpdated. A tag on more than 20,000 contacts returns status processing instead: the name is saved and the contacts follow within minutes, during which other renames, merges and deletes are refused (409 tag_in_progress; list_tags shows changeInProgress). It is refused (409, with a usage list) while a sequence, segment, campaign, email, sync rule, goal or integration still uses the tag, and when another tag already has the name: use merge_tags for that. System tags cannot be updated.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        tagId: {
          type: "string",
          description: "Tag ID. Use list_tags to find tag IDs.",
        },
        name: {
          type: "string",
          description:
            "New tag name. Stored lowercase with hyphens. Required unless color is given.",
        },
        color: {
          type: "string",
          enum: [...AVAILABLE_TAG_COLORS],
          description: "New tag color. Required unless name is given.",
        },
      },
      required: ["tagId"],
    },
  },
  {
    name: "merge_tags",
    description:
      "Merge one tag into another: every contact carrying tagId gets targetTagId instead, then tagId is deleted. This cannot be undone. No sequences start. Returns the kept tag and contactsUpdated. A merged tag on more than 20,000 contacts returns status processing instead: the contacts move within minutes and the merged tag is deleted last, during which other renames, merges and deletes are refused (409 tag_in_progress; list_tags shows changeInProgress). Refused (409, with a usage list) while a sequence, segment, campaign, email, sync rule, goal, integration, form, popup or landing page still uses the merged tag. System tags cannot be merged. The API key needs tags:write and tags:delete.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        tagId: {
          type: "string",
          description:
            "ID of the tag to merge away and delete. Use list_tags to find tag IDs.",
        },
        targetTagId: {
          type: "string",
          description: "ID of the tag to keep.",
        },
      },
      required: ["tagId", "targetTagId"],
    },
  },
  {
    name: "delete_tag",
    description:
      "Permanently delete a tag and remove it from all subscribers. This cannot be undone. System tags and tags used by sequences cannot be deleted.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        tagId: {
          type: "string",
          description: "Tag ID. Use list_tags to find tag IDs.",
        },
      },
      required: ["tagId"],
    },
  },
  {
    name: "list_lists",
    description:
      "List all subscriber lists. Each list includes subscriberCount (current members of any status) and activeSubscriberCount (current members with status=active). Members who unsubscribed from the list are not counted. Use these fields for list audience size instead of paging search_subscribers. When counting is slow or fails, the last known counts are returned with approximate: true and countedAt, or the counts are null with countUnavailable: true: that means unknown, not empty.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID to list lists for. If not provided, uses the currently selected company.",
        },
      },
    },
  },
  {
    name: "create_list",
    description:
      "Create a new subscriber list. Lists are public by default: public lists appear to subscribers in the email preference center, where they can join or leave them. Set isPrivate to keep the list internal.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID to create the list in. If not provided, uses the currently selected company.",
        },
        allowMemberUnsubscribe: {
          type: "boolean",
          description:
            "Allow existing private-list members to unsubscribe in email preferences. Defaults false on creation; omission preserves on update, false disables. No effect on public lists. Does not allow joining or rejoining private lists.",
        },
        unsubscribeListOnly: {
          type: "boolean",
          description:
            "When true, unsubscribe links and one-click headers in emails sent solely to this list (or lists that all enable this flag) remove contacts only from those lists instead of unsubscribing globally. Defaults false on creation; omission preserves on update, false disables. Subscribers see the list name on the unsubscribe page.",
        },
        name: {
          type: "string",
          description:
            "List name shown in the dashboard and, for public lists, to subscribers in the email preference center.",
        },
        description: {
          type: "string",
          description:
            "Short explanation of what the list is for. Public lists show it to subscribers in the preference center.",
        },
        isPrivate: {
          type: "boolean",
          description: "Whether the list is private. Defaults false.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "update_list",
    description:
      "Update a subscriber list's name, description, or privacy. Only the provided fields are changed. A public list's name is shown to subscribers in the email preference center, and making a list public lets subscribers join it there.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        listId: {
          type: "string",
          description: "Subscriber list ID to update.",
        },
        allowMemberUnsubscribe: {
          type: "boolean",
          description:
            "Allow existing private-list members to unsubscribe in email preferences. Defaults false on creation; omission preserves on update, false disables. No effect on public lists. Does not allow joining or rejoining private lists.",
        },
        unsubscribeListOnly: {
          type: "boolean",
          description:
            "When true, unsubscribe links and one-click headers in emails sent solely to this list (or lists that all enable this flag) remove contacts only from those lists instead of unsubscribing globally. Defaults false on creation; omission preserves on update, false disables. Subscribers see the list name on the unsubscribe page.",
        },
        name: {
          type: "string",
          description: "New list name.",
        },
        description: {
          type: ["string", "null"],
          description: "New list description. Pass null to clear it.",
        },
        isPrivate: {
          type: "boolean",
          description: "Whether the list is private.",
        },
      },
      required: ["listId"],
    },
  },
  {
    name: "delete_list",
    description:
      "Permanently delete a subscriber list and remove all of its memberships. Subscribers themselves are kept. This cannot be undone.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        listId: {
          type: "string",
          description: "Subscriber list ID to delete.",
        },
      },
      required: ["listId"],
    },
  },
  {
    name: "add_subscribers_to_list",
    description:
      "Bulk add subscribers to a subscriber list from an email array. Existing subscribers are added to the list without a per-subscriber update call; addresses not yet in the account are created as new subscribers, using optInMode for their consent. Returns the list plus added and skipped counts. Get listId from list_lists or create_list.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        listId: {
          type: "string",
          description: "Subscriber list ID to add subscribers to.",
        },
        emails: {
          type: "array",
          items: { type: "string" },
          description:
            "Email addresses to add to the list. Maximum 500 per call.",
        },
        duplicateStrategy: {
          type: "string",
          description:
            "Duplicate strategy for existing subscribers: skip, merge, or overwrite. Defaults to skip.",
        },
        enrollInSequences: {
          type: "boolean",
          description:
            "Whether newly created subscribers should enroll in matching sequences. Defaults to false.",
        },
        optInMode: {
          type: "string",
          description:
            "Consent mode for newly created subscribers: default, confirmed, or double_opt_in. Defaults to default.",
        },
      },
      required: ["listId", "emails"],
    },
  },
  {
    name: "remove_subscribers_from_list",
    description:
      "Remove subscribers from a list by email address. Maximum 500 emails per call. Subscribers stay in the account; only the list membership is removed. Returns the removed count plus a notFound array of emails that did not match a subscriber.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        listId: {
          type: "string",
          description: "Subscriber list ID to remove subscribers from.",
        },
        emails: {
          type: "array",
          items: { type: "string" },
          description:
            "Email addresses of the contacts to take off the list. Addresses with no matching subscriber are returned in notFound.",
        },
      },
      required: ["listId", "emails"],
    },
  },
  {
    name: "list_segments",
    description:
      "List every saved segment in the company with its ID, name, and filter rules. By default, subscriber counts are served from cache when available (marked approximate with countedAt) or returned as null with countUnavailable: true. Pass includeCounts: true for best-effort live counts on a per-segment time budget, or call get_segment_count for an exact single-segment count. Use the IDs with get_segment_count, search_subscribers segmentId, or campaign targeting.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID to list segments for. If not provided, uses the currently selected company.",
        },
        includeCounts: {
          type: "boolean",
          description:
            "When true, computes live subscriber counts per segment on a best-effort time budget (slow or failing segments return null with countUnavailable: true instead of failing the request). Defaults to false.",
        },
      },
    },
  },
  {
    name: "create_segment",
    description:
      'Create a new segment from explicit filter rules. Use `filters` plus `filterJoinOperator` for flat legacy rules, or `root` for nested AND/OR groups such as `{ "kind": "group", "joinOperator": "and", "children": [{ "kind": "filter", "field": "attribute", "operator": "gte", "value": "mrr:50" }, { "kind": "group", "joinOperator": "or", "children": [{ "kind": "filter", "field": "tag", "operator": "contains", "value": "vip" }, { "kind": "filter", "field": "event", "operator": "is_not", "value": "saas.purchase:30d" }] }] }`. AND of two or more positive attribute filters on the same array path (e.g. `history_events[].eventvenue_id` and `history_events[].showing_date`) requires one array element to satisfy every condition — a 2010 visit at that venue plus an unrelated recent booking elsewhere does not match. Negative filters (`is_not`, `not_contains`, `is_empty`) are exempt: they assert no element matches and combine independently. Supports `event` and `segment` fields, Stripe product purchase/current/trial/date filters, and campaign- or delivery-policy-scoped engagement filters such as `emailOpened is marketing:all`.',
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID to create the segment in. If not provided, uses the currently selected company.",
        },
        name: {
          type: "string",
          description: "Segment name",
        },
        filterJoinOperator: {
          type: "string",
          enum: ["and", "or"],
          description:
            'How top-level filters combine. Use `"and"` to require every filter or `"or"` to match any filter.',
        },
        filters: {
          type: "array",
          items: segmentFilterItemSchema,
          minItems: 1,
          description:
            'Array of segment filters. Example custom attribute empty check: [{"id":"filter-1","field":"attribute","operator":"is_empty","value":"last_logged_in:"}]. Example Stripe purchase filter: [{"id":"filter-1","field":"stripeProduct","operator":"is","value":"prod_123"}]. Example threshold filter: [{"id":"filter-1","field":"stripeProduct","operator":"at_least","value":"prod_123:3"}]. Example commerce product purchase filter (value is provider:productId since product ids are provider-scoped): [{"id":"filter-1","field":"commerceProduct","operator":"is","value":"api:prod-starter-kit"}]. Example repeat-buyer filter: [{"id":"filter-1","field":"commerceProduct","operator":"at_least","value":"shopify:42:2"}]. Example commerce collection filter (anyone who bought any product in the collection; value is a collection id or handle): [{"id":"filter-1","field":"commerceCollection","operator":"is","value":"skincare"}]. Example trial cancellation filter: [{"id":"filter-1","field":"stripeTrialProduct","operator":"is","value":"prod_123:is_canceled"}]. Example trial end filter: [{"id":"filter-1","field":"stripeTrialProduct","operator":"is","value":"prod_123:end_at:2026-05-26"}]. Example marketing-open filter: [{"id":"filter-1","field":"emailOpened","operator":"is","value":"marketing:all"}]. Example campaign-specific engagement combo: [{"id":"filter-1","field":"emailBounced","operator":"is","value":"campaign:cmp_abc"},{"id":"filter-2","field":"emailBounced","operator":"is_not","value":"campaign:cmp_xyz"}]. Combine them with `filterJoinOperator: "or"` to match any filter.',
        },
        root: {
          ...segmentFilterGroupSchema,
          description:
            "Nested filter root. Mutually exclusive with `filters` and `filterJoinOperator`.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "update_segment",
    description:
      "Update a segment's name and/or filter rules. Use the same `filters` plus `filterJoinOperator` or nested `root` shapes as create_segment; providing `filters` or `root` replaces the segment's existing rules.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        segmentId: {
          type: "string",
          description: "Segment ID to update.",
        },
        name: {
          type: "string",
          description: "New segment name.",
        },
        filterJoinOperator: {
          type: "string",
          enum: ["and", "or"],
          description:
            'How top-level filters combine. Use `"and"` to require every filter or `"or"` to match any filter.',
        },
        filters: {
          type: "array",
          items: segmentFilterItemSchema,
          minItems: 1,
          description:
            "Replacement segment filters. Same shape and validation rules as create_segment. Mutually exclusive with `root`.",
        },
        root: {
          ...segmentFilterGroupSchema,
          description:
            "Replacement nested filter root. Mutually exclusive with `filters` and `filterJoinOperator`.",
        },
      },
      required: ["segmentId"],
    },
  },
  {
    name: "delete_segment",
    description:
      "Permanently delete a segment. This cannot be undone. Subscribers are not affected. Deleting is never blocked when the segment is in use: the result lists `affectedSequences` (with how each uses it), `affectedCampaigns`, `affectedSegments` and `affectedAudienceSyncs`, which from then on treat every contact as not in the segment. Requires the segments:delete scope; segments:write is not enough.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        segmentId: {
          type: "string",
          description: "Segment ID to delete.",
        },
      },
      required: ["segmentId"],
    },
  },
  {
    name: "get_segment_count",
    description:
      "Count the subscribers who currently match a saved segment's rules. Returns count and the segmentId that was counted; it does not list the subscribers (use search_subscribers with segmentId for that).",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        segmentId: {
          type: "string",
          description: "Saved segment to count, from list_segments.",
        },
      },
      required: ["segmentId"],
    },
  },
];

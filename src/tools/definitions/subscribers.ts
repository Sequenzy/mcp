import type { Tool } from "../../mcp-types.js";
import { SUBSCRIBER_ATTRIBUTE_FILTER_OPERATORS } from "../descriptions.js";
import { includeMachineEngagementToolProperty } from "../internal.js";

const subscriberImportRecordSchema = {
  type: "object" as const,
  properties: {
    email: {
      type: "string" as const,
      description:
        "Subscriber email address. Optional when the record has a phone - such rows import as phone-only (SMS) contacts.",
    },
    externalId: {
      type: "string" as const,
      description: "Customer-owned subscriber ID",
    },
    firstName: {
      type: "string" as const,
      description: "First name, stored as a native profile field.",
    },
    lastName: {
      type: "string" as const,
      description: "Last name, stored as a native profile field.",
    },
    timezone: {
      type: "string" as const,
      description:
        "IANA timezone identifier (e.g. America/New_York) used for recipient-local campaign delivery. Rows with an invalid value import without it.",
    },
    phone: {
      type: "string" as const,
      description:
        "Phone number. National-format values use the batch defaultPhoneCountry.",
    },
    status: {
      type: "string" as const,
      enum: ["active", "not_subscribed", "unsubscribed", "bounced"],
      description:
        "Email status from the source platform; defaults to active. Unsubscribed and bounced records never enroll in sequences or receive a double opt-in email. An active record never resubscribes an unsubscribed or bounced contact. With merge or overwrite, unsubscribed or bounced applies to an existing active contact. Send active for records the source marks not confirmed or pending (as the dashboard and CLI do), and bounced for cleaned addresses. not_subscribed marks a new contact who never opted in to marketing email; it never changes an existing contact and never enrolls in sequences.",
    },
    tags: {
      type: "array" as const,
      items: { type: "string" as const },
      description:
        "Tag names to apply to this contact. See list_tags for existing names.",
    },
    customAttributes: {
      type: "object" as const,
      description:
        "CRM fields and other custom attributes. Values may be strings, numbers, booleans, arrays of those scalar values, or null.",
      additionalProperties: true,
    },
    createdAt: {
      type: "string" as const,
      description:
        "Original signup date (ISO 8601) from the source platform. Set this when migrating so date-relative segments are correct immediately rather than treating every imported contact as having joined today. An existing contact's date only ever moves earlier.",
    },
  },
  required: [],
  additionalProperties: false,
};

export const subscriberToolDefinitions: Tool[] = [
  {
    name: "add_subscriber",
    description:
      "Add one subscriber. Status is only applied when creating a new contact; use update_subscriber to change an existing contact's status. The subscribers:write scope covers listIds in this call. Matching sequences enroll by default (REST enrollInSequences), including tag_added when tags are set in this call, without requiring a list; pass enrollInSequences false to skip, and automations:trigger is required for enrollment. Without automations:trigger the call succeeds but starts no sequence (sequenceTriggersRan false, reason missing_scope). For multiple contacts or CRM records, use create_subscriber_import instead of looping this tool. For an email-only batch going into one list, add_subscribers_to_list is also available.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID to add subscriber to. If not provided, uses the currently selected company.",
        },
        email: {
          type: "string",
          description:
            "Subscriber email address. Optional when phone is provided - a contact created with only a phone becomes a phone-only (SMS) contact.",
        },
        externalId: {
          type: "string",
          description:
            "Customer-owned subscriber ID. Provide this with email when creating, or instead of email for an existing subscriber.",
        },
        phone: {
          type: "string",
          description:
            "Phone number in E.164 or national format, stored as a native profile field. With no email, creates or matches a phone-only (SMS) contact.",
        },
        phoneCountry: {
          type: "string",
          description:
            "ISO 3166-1 alpha-2 country used to read a national-format phone number, such as IT or US. Defaults to US. Only send it together with phone; the stored country always comes from the parsed number.",
        },
        smsConsent: {
          type: "boolean",
          description:
            "Set true only when express written SMS marketing consent was verified for this phone number. Never inferred from phone presence.",
        },
        firstName: {
          type: "string",
          description:
            "Subscriber first name, stored as a native profile field.",
        },
        lastName: {
          type: "string",
          description:
            "Subscriber last name, stored as a native profile field.",
        },
        timezone: {
          type: "string",
          description:
            "IANA timezone identifier (e.g. America/New_York), stored as a native profile field. Enables recipient-local campaign delivery for this contact.",
        },
        attributes: {
          type: "object",
          description:
            "Custom attributes (plan, company, etc.). Same field as REST customAttributes; provide one or the other. Use firstName/lastName for names instead of attributes. Values keep their JSON types, so send zip codes and IDs with leading zeros as strings; call list_subscriber_attributes to reuse existing names and types.",
          additionalProperties: true,
        },
        customAttributes: {
          type: "object",
          description:
            "REST name for attributes. Same custom-attribute map; provide attributes or customAttributes, not both.",
          additionalProperties: true,
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Tags to apply to the subscriber",
        },
        listIds: {
          type: "array",
          items: { type: "string" },
          description:
            "List IDs to add subscriber to, covered by subscribers:write. Omit to let a contact this call creates follow the workspace default lists; an existing contact then keeps the memberships they already have. Pass [] to join no list.",
        },
        status: {
          type: "string",
          enum: ["active", "not_subscribed", "unsubscribed", "bounced"],
          description:
            "Initial subscriber status: active, not_subscribed, unsubscribed, or bounced. not_subscribed is a contact who never opted in to marketing email: campaigns skip them and a sequence emails them only when its sendToNotSubscribed setting is on. Defaults to active and does not change an existing contact; use update_subscriber for existing contacts.",
        },
        optInMode: {
          type: "string",
          enum: ["default", "confirmed", "double_opt_in"],
          description:
            "Consent mode: confirmed creates active immediately when consent is verified, double_opt_in sends a confirmation email before activation, and default obeys company double opt-in settings.",
        },
        enrollInSequences: {
          type: "boolean",
          description:
            "Whether matching sequences may enroll this contact, including tag_added flows when tags are set in the same call. Same field as REST POST /api/v1/subscribers enrollInSequences. Defaults to true unless createdAt is supplied. Requires automations:trigger. Pass false to create and tag without enrollment. List membership is not required.",
        },
        enrollSequenceIds: {
          type: "array",
          items: { type: "string" },
          maxItems: 100,
          description:
            "Optional allowlist of sequence IDs that may enroll this contact (max 100). Non-empty arrays require automations:trigger and cannot be combined with enrollInSequences: false. Pass [] to skip all sequences (cannot be combined with enrollInSequences: true). Call preview_subscriber_sequences first to see which sequences match the chosen lists and tags.",
        },
        createdAt: {
          type: "string",
          description:
            "Original signup date (ISO 8601) when importing a contact from another platform. Preserves their real history so date-relative segments like 'added in the last 30 days' are correct immediately instead of treating every imported contact as brand new. An existing contact's date only ever moves earlier. Supplying this defaults sequence enrollment to false. New-subscriber account notifications remain eligible when the signup date is at most one hour old; older dates do not notify on creation. Double opt-in confirmation can notify even for imported contacts. Your notification preferences, double opt-in and the daily cap still apply.",
        },
      },
      required: [],
    },
  },
  {
    name: "create_subscriber_import",
    description:
      "Queue one CRM-grade subscriber import with up to 5,000 full contact records. Supports names, external IDs, phones, statuses, tags, lists, and custom attributes. Prefer this over repeated add_subscriber calls. Returns an import ID for get_subscriber_import. Use optInMode='confirmed' only when the contacts already gave verified email consent. Rows are imported only after a list check, usually under a minute. When the list has too many addresses that don't exist or look risky (temporary inboxes, or mostly shared addresses like info@), nothing is imported and the finished import has listQuality (status 'needs_cleaning', with issues): relay listQuality.message and suggest cleaning the list (listQuality.cleaningUrl) and importing the cleaned list.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        subscribers: {
          type: "array",
          minItems: 1,
          maxItems: 5000,
          items: subscriberImportRecordSchema,
          description: "Full subscriber records to import in one batch.",
        },
        duplicateStrategy: {
          type: "string",
          enum: ["skip", "merge", "overwrite"],
          description:
            "How existing contacts are handled. Defaults to skip. Merge fills missing fields; overwrite replaces public fields without reactivating unsubscribed contacts.",
        },
        fileName: {
          type: "string",
          description:
            "Optional source label shown in import history, such as copper-export.csv.",
        },
        listIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Lists to add every successfully imported active subscriber to. A nonempty array requires lists:write.",
        },
        enrollInSequences: {
          type: "boolean",
          description:
            "Whether matching sequences may enroll imported contacts. Defaults to false and requires automations:trigger.",
        },
        enrollSequenceIds: {
          type: "array",
          items: { type: "string" },
          maxItems: 100,
          description:
            "Optional allowlist of sequence IDs that may enroll imported contacts (max 100). Non-empty arrays require automations:trigger and cannot be combined with enrollInSequences: false. Pass [] to skip all sequences (cannot be combined with enrollInSequences: true). Included in idempotencyKey content fingerprinting.",
        },
        defaultPhoneCountry: {
          type: "string",
          description:
            "ISO 3166-1 alpha-2 country used for national-format phone numbers, such as SG or US.",
        },
        smsConsent: {
          type: "boolean",
          description:
            "Set true only when express written SMS marketing consent was verified for every imported phone number.",
        },
        optInMode: {
          type: "string",
          enum: ["default", "confirmed", "double_opt_in"],
          description:
            "How new active contacts confirm email consent. default follows the workspace settings and needs automations:trigger when any record is active or omits status. confirmed makes them active immediately; use it only for verified consent. double_opt_in asks them to confirm by email first and always needs automations:trigger.",
        },
        idempotencyKey: {
          type: "string",
          minLength: 1,
          maxLength: 255,
          description:
            "Your own key, not blank, that makes retrying this request safe. The key is scoped to the request content: resending the same request returns the already-queued import (deduplicated: true), while different content under the same key queues a new import. Use it whenever a timeout or retry loop could resend the same import. If two identical requests overlap, a transient 503 means to retry the same call shortly.",
        },
      },
      required: ["subscribers"],
    },
  },
  {
    name: "get_subscriber_import",
    description:
      "Get progress, counts, skipped reasons, and failure summaries for a queued subscriber import. Every excluded row is explained: skippedReasons sums to skippedCount and failedReasons sums to failedCount, so a finished import can be reconciled without inspecting individual contacts. If the reason counts fall short of the totals, report it with the import ID rather than guessing what the missing rows were. listQuality is null unless the list needs cleaning; then nothing was imported (rows skipped as list_needs_cleaning) and you should relay its message and cleaningUrl. An import stays running until its list check finishes.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        importId: {
          type: "string",
          description:
            "Import ID or batch ID returned by create_subscriber_import.",
        },
      },
      required: ["importId"],
    },
  },
  {
    name: "preview_subscriber_sequences",
    description:
      "Preview which active sequences would start when adding a new contact with the given lists and tags, without creating or modifying any data. Requires sequences:read. Omit listIds to evaluate workspace default lists, or pass [] to evaluate adding with no lists. Use returned sequence IDs with add_subscriber or create_subscriber_import enrollSequenceIds to enroll only a subset.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        listIds: {
          type: "array",
          items: { type: "string" },
          maxItems: 500,
          description:
            "List IDs to preview (max 500). Omit to evaluate workspace default lists, or pass [] for no lists.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          maxItems: 100,
          description: "Tag names to include in the preview (max 100).",
        },
      },
      required: [],
    },
  },
  {
    name: "update_subscriber",
    description:
      "Update an existing subscriber's email address, profile, phone, status, attributes, or tags. Names and phones are native profile fields - set them here rather than as custom attributes. Setting status to unsubscribed suppresses the contact from all marketing, deactivates list memberships, and cancels active sequence enrollments while preserving the record and suppression history. Without automations:trigger, added tags start no sequence (sequenceTriggersRan false).",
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
          description:
            "Subscriber email address. Provide email or externalId to identify the subscriber.",
        },
        newEmail: {
          type: "string",
          description:
            "New delivery email address for the subscriber. Normalized to lowercase; fails with 409 if another subscriber in the workspace already uses it, or 400 if invalid or suppressed.",
        },
        externalId: {
          type: "string",
          description:
            "Customer-owned subscriber ID. Provide email or externalId to identify the subscriber.",
        },
        firstName: {
          type: "string",
          description:
            "New first name, stored as a native profile field. Pass an empty string to clear it.",
        },
        lastName: {
          type: "string",
          description:
            "New last name, stored as a native profile field. Pass an empty string to clear it.",
        },
        timezone: {
          type: "string",
          description:
            "New IANA timezone identifier (e.g. America/New_York), stored as a native profile field. Pass an empty string to clear it. Enables recipient-local campaign delivery for this contact.",
        },
        phone: {
          type: "string",
          description:
            "New phone number in E.164 or national format, stored as a native profile field. Pass an empty string to clear it, which is rejected for a phone-only (SMS) contact that has no email. Changing the number resets SMS consent unless smsConsent is sent in the same call.",
        },
        phoneCountry: {
          type: "string",
          description:
            "ISO 3166-1 alpha-2 country used to read a national-format phone number, such as IT or US. Defaults to US. Only send it together with phone; the stored country always comes from the parsed number.",
        },
        smsConsent: {
          type: "boolean",
          description:
            "Set true only when express written SMS marketing consent was verified for this phone number; false unsubscribes them from SMS. Omitting this leaves consent unchanged unless phone changes, which resets consent because it belonged to the old number. Consent is never inferred from phone presence.",
        },
        status: {
          type: "string",
          enum: [
            "active",
            "not_subscribed",
            "unsubscribed",
            "bounced",
            "complained",
          ],
          description:
            "New global subscriber status. Use unsubscribed for compliance-grade suppression without deleting the record. Use not_subscribed for a contact who never opted in to marketing email: campaigns skip them and a sequence emails them only when its sendToNotSubscribed setting is on. not_subscribed is rejected for a contact who is unsubscribed or bounced. Use bounced for an undeliverable address. Use complained when the contact reported spam: it records a company spam-complaint suppression, unsubscribes them and cancels their sequence enrollments, and the contact then reads as unsubscribed (the suppression shows in get_recipient_suppression). Use active only when the contact has valid consent to be resubscribed.",
        },
        attributes: {
          type: "object",
          description:
            "Custom attributes to merge into the existing map. This is the legacy MCP spelling; provide attributes or customAttributes, not both. Use firstName/lastName for names instead of attributes. Values keep their JSON types; call list_subscriber_attributes to match existing names and types.",
          additionalProperties: true,
        },
        customAttributes: {
          type: "object",
          description:
            "REST spelling for custom attributes. Replaces the existing public custom-attribute map, matching REST PATCH semantics; provide attributes instead when you want to retain unspecified keys. Provide attributes or customAttributes, not both.",
          additionalProperties: true,
        },
        addTags: {
          type: "array",
          items: { type: "string" },
          description:
            "Tag names to add to this contact, normalized like create_tag and merged with its current tags. Added tags can start tag_added sequences (needs automations:trigger).",
        },
        removeTags: {
          type: "array",
          items: { type: "string" },
          description:
            "Tag names to take off this contact, normalized like create_tag. Tags the contact does not carry are ignored.",
        },
      },
      required: [],
    },
  },
  {
    name: "remove_subscriber",
    description:
      "Unsubscribe a subscriber while preserving the record and suppression history: the contact is suppressed from all marketing, list memberships are deactivated and active sequence enrollments are cancelled. With hardDelete true the contact is permanently deleted and its history erased, which cannot be undone. Identify the contact by email or externalId.",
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
          description:
            "Subscriber email address. Provide email or externalId to identify the subscriber.",
        },
        externalId: {
          type: "string",
          description:
            "Customer-owned subscriber ID. Provide email or externalId to identify the subscriber.",
        },
        hardDelete: {
          type: "boolean",
          description:
            "If true, permanently deletes the subscriber; usually within an hour their activity history and Sent emails records are erased and their delivery and engagement events anonymized, while bounce and spam-complaint suppressions keep the address. Defaults to false, which globally unsubscribes the contact, deactivates list memberships, and cancels active sequence enrollments.",
        },
      },
      required: [],
    },
  },
  {
    name: "get_subscriber",
    description:
      "Get the full subscriber profile, including tags, notes, list memberships, sequence enrollments, email stats, and recent activity. For commerce customers, customAttributes include nightly predictive analytics: predictedLtv (next-12-month spend), churnRisk (percent), expectedNextOrderAt, avgDaysBetweenOrders, and predictionConfidence. When `analyticsUnavailable` is true, email stats and activity could not be read: treat them as unknown, not as no activity, and retry later.",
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
          description:
            "Subscriber email address. Provide email or externalId to identify the subscriber.",
        },
        externalId: {
          type: "string",
          description:
            "Customer-owned subscriber ID. Provide email or externalId to identify the subscriber.",
        },
        includeMachineEngagement: includeMachineEngagementToolProperty,
      },
      required: [],
    },
  },
  {
    name: "list_subscriber_notes",
    description:
      "List internal notes for a subscriber. Provide email or externalId to identify the subscriber.",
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
          description:
            "Subscriber email address. Provide email or externalId to identify the subscriber.",
        },
        externalId: {
          type: "string",
          description:
            "Customer-owned subscriber ID. Provide email or externalId to identify the subscriber.",
        },
      },
      required: [],
    },
  },
  {
    name: "list_subscriber_attributes",
    description:
      'List the custom attribute names in use across the account, each with its value type (string, number, or boolean), whether it holds a list (isArray), an example value, and how many of the sampled recent contacts carry it. Call this before add_subscriber or update_subscriber to reuse existing names and match their types, e.g. send a zip code as the string "02134" rather than a number. Names only older contacts carry are included with sampledContacts 0. mixedTypes is true when contacts hold different types for a key; valueType is then string. Always send values with leading zeros as strings, whatever valueType says.',
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        includeNested: {
          type: "boolean",
          description:
            "Also list nested paths such as profile.tier. Defaults to false.",
        },
      },
      required: [],
    },
  },
  {
    name: "add_subscriber_note",
    description:
      "Add an internal note to a subscriber. Provide email or externalId to identify the subscriber.",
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
          description:
            "Subscriber email address. Provide email or externalId to identify the subscriber.",
        },
        externalId: {
          type: "string",
          description:
            "Customer-owned subscriber ID. Provide email or externalId to identify the subscriber.",
        },
        body: {
          type: "string",
          description: "Internal note body, up to 5000 characters.",
        },
      },
      required: ["body"],
    },
  },
  {
    name: "delete_subscriber_note",
    description: "Delete one internal subscriber note by note ID.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        noteId: {
          type: "string",
          description: "Subscriber note ID to delete.",
        },
      },
      required: ["noteId"],
    },
  },
  {
    name: "trigger_subscriber_event",
    description:
      "Emit a custom event for one subscriber, exactly as an integration or the public API would. This is the supported way to exercise event triggers, matching-field idempotency, branch conditions, and stop conditions end to end without waiting for real traffic. The event is recorded, sync rules apply, and matching event_received sequences enroll. Without automations:trigger the call succeeds but starts no sequence (sequenceTriggersRan false, reason missing_scope). Creates the subscriber if they do not exist. Use trigger_subscriber_events for several events on the same contact.",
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
          description:
            "Subscriber email address. Provide email or externalId to identify the subscriber.",
        },
        externalId: {
          type: "string",
          description:
            "Customer-owned subscriber ID. Provide email or externalId to identify the subscriber.",
        },
        event: {
          type: "string",
          description:
            "Event name, such as saas.purchase or invoice.paid. The event definition is created if it does not exist.",
        },
        account: {
          type: ["string", "object"],
          description:
            "Organization (account) external ID or a reference object. Organizations are your customers' companies, not the Sequenzy account from get_account. Once the workspace has Organizations on, this creates the organization if missing, attaches this contact before the event, and supplies event.organization.* (and event.account.*) properties. Otherwise it is ignored and the result includes accountIgnored; create an account with upsert_account first. An object must contain externalId; role, name, domain and attributes are optional. Omit role to preserve existing membership roles.",
          properties: {
            externalId: {
              type: "string",
              description:
                "Customer-owned organization ID. Required for an object reference.",
            },
            role: {
              type: "string",
              description:
                "This contact's role in the organization: owner, admin or member. Omit to keep any existing role.",
            },
            name: {
              type: ["string", "null"],
              description: "Organization display name, such as Acme Inc.",
            },
            domain: {
              type: ["string", "null"],
              description: "Organization website domain, such as acme.com.",
            },
            attributes: {
              type: "object",
              description:
                "Custom attributes saved on the organization, such as plan or seats.",
              additionalProperties: true,
            },
          },
        },
        properties: {
          type: "object",
          description:
            "Event properties. Include the sequence's matching field (for example order.id or invoice.id) when testing idempotency or cancellation by field value.",
          additionalProperties: true,
        },
        firstName: {
          type: "string",
          description: "First name applied to the subscriber profile.",
        },
        lastName: {
          type: "string",
          description: "Last name applied to the subscriber profile.",
        },
        attributes: {
          type: "object",
          description: "Custom attributes to set on the subscriber.",
          additionalProperties: true,
        },
        occurredAt: {
          type: "string",
          description:
            "When the event actually happened (ISO 8601). Omit for live events. If this is more than an hour in the past the event is recorded as history: it is stored with its real timestamp and counts for segments and the timeline, but no sequences enroll, no sync rules apply, no waiting steps resume, and no webhooks fire. A historical event also moves the contact's signup date back to when it occurred (never later), so imported contacts do not read as added today. Use this when backfilling from another platform - never to fake a live event, since the side effects you are testing will not run.",
        },
        eventId: {
          type: "string",
          description:
            "Your own id for this event, used as an idempotency key on both paths. For a live event, re-sending an id this contact already has for this event name writes nothing, runs no side effects, and returns the existing event with duplicate: true. For a historical event, the response remains historical: true and reports the skipped row in duplicates instead. Live deduplication is best-effort for calls sent within about a second of each other, so a producer that needs a strict guarantee should also keep its own ledger.",
        },
      },
      required: ["event"],
    },
  },
  {
    name: "trigger_subscriber_events",
    description:
      "Emit several custom events for one subscriber in order, exactly as an integration would: each event is recorded, sync rules apply, and matching event_received sequences enroll. Creates the subscriber if they do not exist. Events are processed independently and sequentially, so a partial failure can still leave earlier events recorded; retry with the same eventIds. Returns the subscriber and the recorded events. Without automations:trigger the call succeeds but starts no sequence (sequenceTriggersRan false, reason missing_scope).",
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
          description:
            "Subscriber email address. Provide email or externalId to identify the subscriber.",
        },
        externalId: {
          type: "string",
          description:
            "Customer-owned subscriber ID. Provide email or externalId to identify the subscriber.",
        },
        events: {
          type: "array",
          minItems: 1,
          maxItems: 500,
          items: {
            type: "object",
            properties: {
              name: {
                type: "string",
                description:
                  "Event name, such as saas.purchase or invoice.paid; it is what event_received sequence triggers match. A new name creates the event definition.",
              },
              properties: {
                type: "object",
                description:
                  "Data about this occurrence, such as order.id or plan, that sequence branch and stop conditions can read. Include a sequence's matching field to test idempotency.",
                additionalProperties: true,
              },
              occurredAt: {
                type: "string",
                description:
                  "When the event actually happened (ISO 8601). When every event in the batch is more than an hour old the batch is imported as history in one idempotent write, with no sequences, sync rules, waiting steps or webhooks; the contact's signup date also moves back to the earliest event in the batch (never later).",
              },
              eventId: {
                type: "string",
                description:
                  "Your own id for this event, making a re-run idempotent on both the live and historical paths.",
              },
            },
            required: ["name"],
            additionalProperties: false,
          },
          description: "Events to trigger, in order, for this subscriber.",
        },
        firstName: {
          type: "string",
          description: "First name applied to the subscriber profile.",
        },
        lastName: {
          type: "string",
          description: "Last name applied to the subscriber profile.",
        },
        attributes: {
          type: "object",
          description:
            "Custom attributes merged into the subscriber's profile before the events run, such as plan or company. Use list_subscriber_attributes to match existing names and types.",
          additionalProperties: true,
        },
      },
      required: ["events"],
    },
  },
  {
    name: "import_subscriber_events",
    description:
      "Record a bounded batch of events for many subscribers in one call, built for data pipeline and warehouse syncs. Each event carries its own email or externalId and a required source-owned eventId; externalId-only rows must identify an existing contact because email is required for creation. Contacts whose events are all more than an hour old are imported silently as history (including no double-opt-in email); any recent event makes that contact's whole group live. Retries keep one receipt and re-attempt any downstream recovery that has not finished. Accepts at most 25 events. Without automations:trigger the call succeeds but starts no sequence for live rows (sequenceTriggersRan false, reason missing_scope).",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        events: {
          type: "array",
          minItems: 1,
          maxItems: 25,
          items: {
            type: "object",
            properties: {
              email: {
                type: ["string", "null"],
                description:
                  "Subscriber email address. Required when the event may create a new contact; null is treated as absent.",
              },
              externalId: {
                type: ["string", "null"],
                description:
                  "Customer-owned subscriber ID. It can be used alone only when it resolves to an existing contact; null is treated as absent.",
              },
              name: { type: "string", description: "Event name" },
              properties: {
                type: "object",
                description: "Event properties",
                additionalProperties: true,
              },
              occurredAt: {
                type: ["string", "null"],
                description:
                  "When the event happened (ISO 8601; null is absent). Classification is per contact: only when every row for that contact is more than an hour old is the group historical; any recent row makes the whole group live.",
              },
              eventId: {
                type: "string",
                minLength: 1,
                description:
                  "Required source-owned id for this event, making a re-run idempotent on both the live and historical paths.",
              },
            },
            required: ["name", "eventId"],
            additionalProperties: false,
          },
          description:
            "Events to record. Each event identifies its own subscriber.",
        },
      },
      required: ["events"],
    },
  },
  {
    name: "bulk_add_subscriber_tags",
    description:
      "Many contacts, one or more tags: add tags to up to 500 existing subscribers in one call, identified by emails, externalIds, or subscriberIds. Never creates contacts. Built for reconciling historical or derived tags: subscribers that do not exist are reported in notFound instead of being created, and tag automations do NOT run unless triggerAutomations is true. Returns the normalized tags and counts of requested, matched, updated, unchanged and failed subscribers, with notFound identifiers and up to 50 failures. Needs the subscribers:tag scope; a tag name that does not exist yet also needs tags:write. The agent_safe key preset includes both. Use add_subscriber or update_subscriber for single-contact changes.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        tags: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
          description:
            "Tag names to add to every matched subscriber. Names are normalized like create_tag; a name that does not exist yet is created (needs tags:write).",
        },
        emails: {
          type: "array",
          items: { type: "string" },
          description:
            "Subscriber emails to tag. Combine with externalIds/subscriberIds as needed; at least one identifier list is required.",
        },
        externalIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Your own IDs for contacts (the externalId set on add_subscriber or by an integration) to tag.",
        },
        subscriberIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Sequenzy subscriber IDs (the id field from search_subscribers or get_subscriber) to tag.",
        },
        triggerAutomations: {
          type: "boolean",
          description:
            "Whether tag_added sequences may enroll these contacts. Defaults to false, which is what backfills want. Requires the automations:trigger scope.",
        },
      },
      required: ["tags"],
    },
  },
  {
    name: "bulk_remove_subscriber_tags",
    description:
      "Many contacts, one or more tags: remove tags from up to 500 existing subscribers in one call, identified by emails, externalIds, or subscriberIds. Never creates contacts: subscribers that do not exist are reported in notFound. Needs the subscribers:tag scope; the broader subscribers:write scope also satisfies it. Use this to roll back or reconcile a derived-tag backfill. Returns the normalized tags and counts of requested, matched, updated, unchanged and failed subscribers, with notFound identifiers and up to 50 failures.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        tags: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
          description:
            "Tag names to remove from every matched subscriber, as listed by list_tags. Subscribers without them count as unchanged.",
        },
        emails: {
          type: "array",
          items: { type: "string" },
          description: "Subscriber emails to untag.",
        },
        externalIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Your own IDs for contacts (the externalId set on add_subscriber or by an integration) to untag.",
        },
        subscriberIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Sequenzy subscriber IDs (the id field from search_subscribers or get_subscriber) to untag.",
        },
      },
      required: ["tags"],
    },
  },
  {
    name: "search_subscribers",
    description:
      "Search subscribers by free-text query, tags, list, segment, custom attribute, or opt-out date. Each subscriber carries unsubscribedAt, the date the contact opted out - use it rather than updatedAt, which any later tag or attribute write overwrites. If you omit limit, the tool fetches all pages and returns every match in one call - that is the fastest way to enumerate an audience. To walk a large audience in chunks instead, pass limit and then follow pagination.nextCursor (or pagination.nextOffset) until pagination.hasMore is false. Default searches are newest first; searches with attribute use stable subscriber-ID ascending order. Returns the matching subscriber records, the count returned, and pagination with total, hasMore, nextCursor and nextOffset.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        query: {
          type: "string",
          description:
            "Search query. A whole email address is matched exactly against the contact's email or external ID; anything shorter is a substring search across email, external ID, name, and tags. Prefer a whole address when you know it - it is an indexed lookup, while a partial term has to examine the entire audience.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description:
            "Only contacts carrying these tag names (see list_tags).",
        },
        list: {
          type: "string",
          description:
            "Filter by subscriber list ID or exact list name. Prefer listId when known.",
        },
        listId: {
          type: "string",
          description: "Filter by subscriber list ID.",
        },
        listName: {
          type: "string",
          description:
            "Filter by exact subscriber list name when the list ID is not known.",
        },
        segmentId: {
          type: "string",
          description:
            "Only contacts currently in this saved segment; IDs come from list_segments.",
        },
        status: {
          type: "string",
          description:
            "Filter by subscriber status: active, not_subscribed, unsubscribed, or bounced.",
        },
        unsubscribedAfter: {
          type: "string",
          description:
            "Only return contacts whose opt-out is on or after this ISO 8601 date/datetime. Bare dates use UTC midnight; datetimes must include Z or an explicit offset. Contacts with no opt-out date are excluded: active contacts, and contacts imported as already unsubscribed.",
        },
        unsubscribedBefore: {
          type: "string",
          description:
            "Only return contacts whose recorded opt-out is on or before this ISO 8601 date/datetime. Bare dates use UTC midnight; datetimes must include Z or an explicit offset. Combine with unsubscribedAfter to audit a window of opt-outs.",
        },
        attribute: {
          type: "string",
          description:
            'Filter by custom attribute name, e.g. "plan". Pair with attributeValue and attributeOperator. The wire form "name:value" is also accepted. Cannot be combined with segmentId - use a saved segment for compound attribute filters.',
        },
        attributeValue: {
          type: "string",
          description:
            "Value the custom attribute is compared against. Omit only when attributeOperator is is_not_empty.",
        },
        attributeOperator: {
          type: "string",
          enum: [...SUBSCRIBER_ATTRIBUTE_FILTER_OPERATORS],
          description:
            "How to compare the custom attribute. Defaults to is. Use is_not_empty to match every subscriber that has the attribute set to any value. For is_not, not_contains, or is_empty, create a segment and pass segmentId instead.",
        },
        limit: {
          type: "number",
          minimum: 1,
          description:
            "Maximum results to return. If omitted, the tool returns all matches across pages.",
        },
        offset: {
          type: "number",
          minimum: 0,
          maximum: 999_999,
          description:
            "Number of matches to skip before returning results. Use with limit to page through a large audience; follow pagination.nextOffset from the previous response, then switch to nextCursor for deeper pagination.",
        },
        page: {
          type: "number",
          description:
            "1-based page number, an alternative to offset. Requires limit, which defines the page size. Cannot be combined with offset.",
        },
        cursor: {
          type: "string",
          description:
            "pagination.nextCursor from the previous response. The cheapest way to walk a large audience in chunks, because the server does not re-scan the rows already returned. Cannot be combined with offset or page.",
        },
      },
    },
  },
];

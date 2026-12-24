import type { Tool } from "../../mcp-types.js";
import {
  emailBlocksDescription,
  rawHtmlContentDescription,
  replacementEmailBlocksDescription,
} from "../internal.js";

export const transactionalToolDefinitions: Tool[] = [
  {
    name: "list_transactional_emails",
    description:
      "List transactional email templates with subjects, delivery metrics, API slugs, and dashboard URLs. Each item also carries `emailPreset`, the per-email Style > Format (branded or minimal, null for a standalone raw HTML email), so a chrome drift check across templates does not need one get_transactional_email call each. `managedBy` is `code` for emails created by `send_email` with `trackAs`: their content is a snapshot of recent sends and they cannot be sent by `templateId`. Search by name, slug, or email title; filter active state; and sort by sends, opens, open rate, clicks, or CTR. When an item has `statsUnavailable: true`, its zero stats are unknown, not real, and the list is sorted by date; retry later.",
    inputSchema: {
      type: "object",
      properties: {
        labels: {
          type: "array",
          items: { type: "string" },
          description:
            "Only transactional emails carrying at least one of these dashboard label names.",
        },
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        search: {
          type: "string",
          description:
            "Case-insensitive search across template name, API slug, and linked email subject/title.",
        },
        status: {
          type: "string",
          description: "Template status: all, active, or disabled.",
        },
        sort: {
          type: "string",
          description:
            "Sort field: date, sends, opens, open-rate, clicks, or ctr. Defaults to date.",
        },
        order: {
          type: "string",
          description: "Sort order: asc or desc. Defaults to desc.",
        },
        includeMachineEngagement: {
          type: "boolean",
          description:
            "Include bot, scanner, and privacy-proxy engagement in open and click metrics. Defaults to false.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_transactional_email",
    description:
      "Get a transactional email by ID or slug, including subject, preview text, blocks, variables, and linked dashboard URLs. `emailPreset` reports the per-email Style > Format the same way get_sequence does per step (branded or minimal; null when the whole email is standalone raw HTML), so it can be compared against sequence steps and campaigns without rendering them - minimal suppresses the company logo at render time.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        idOrSlug: {
          type: "string",
          description:
            "Transactional email ID or API slug, for example `welcome-email`.",
        },
      },
      required: ["idOrSlug"],
    },
  },
  {
    name: "create_transactional_email",
    description:
      "Create a saved transactional email template with an API slug. `prompt` generates net-new content from natural language. `blocks` are finished caller-supplied Sequenzy content and `html` is preserved/imported markup.",
    inputSchema: {
      type: "object",
      properties: {
        labels: {
          type: "array",
          items: { type: "string" },
          description:
            "Label names to assign (created if missing). Replaces all assignments; [] clears them. Omit to leave unchanged.",
        },
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        name: {
          type: "string",
          description: "Transactional email name.",
        },
        slug: {
          type: "string",
          description:
            "Optional API slug used when sending by slug, for example `password-reset`. If omitted, Sequenzy generates one from the name.",
        },
        subject: {
          type: "string",
          description:
            "Email subject line. Optional when `prompt` is provided because the generated subject will be used.",
        },
        previewText: {
          type: ["string", "null"],
          description: "Email preview text.",
        },
        html: {
          type: "string",
          description: `Email HTML content. Mutually exclusive with \`blocks\`. ${rawHtmlContentDescription}`,
        },
        blocks: {
          type: "array",
          description: `${emailBlocksDescription} Mutually exclusive with \`html\`.`,
          items: {
            type: "object",
          },
        },
        prompt: {
          type: "string",
          description:
            "Generate transactional email blocks from a prompt. Generated blocks include the company's branding (logo and a footer without an unsubscribe link). Mutually exclusive with `html` and `blocks`.",
        },
        style: {
          type: "string",
          description:
            "Prompt generation style. Only used with `prompt`. Pass 'designed' or 'plain' to force the designed or plain-text email style; other values (minimal, branded, promotional) are freeform prompt guidance. Defaults to the company's email style preference.",
        },
        tone: {
          type: "string",
          description:
            "Prompt generation tone: professional, casual, friendly. Only used with `prompt`.",
        },
        enabled: {
          type: "boolean",
          description:
            "Whether this transactional email can be sent immediately. Prompt-created templates default to false; explicit HTML/blocks retain the compatibility default of true.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "update_transactional_email",
    description:
      "Update a transactional email by ID or slug. At least one of `name`, `enabled`, `subject`, `previewText`, `html`, or `blocks` is required. Use `html` or `blocks` to replace the linked email body. Code-managed emails (`managedBy: code`) accept only `name`, `enabled`, and `labels`; disabling one makes `send_email` reject its `trackAs` sends.",
    inputSchema: {
      type: "object",
      properties: {
        labels: {
          type: "array",
          items: { type: "string" },
          description:
            "Label names to assign (created if missing). Replaces all assignments; [] clears them. Omit to leave unchanged.",
        },
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        idOrSlug: {
          type: "string",
          description:
            "Transactional email ID or API slug, for example `welcome-email`.",
        },
        name: {
          type: "string",
          description: "Transactional email name.",
        },
        enabled: {
          type: "boolean",
          description: "Whether this transactional email can be sent.",
        },
        subject: {
          type: "string",
          description: "Email subject line.",
        },
        previewText: {
          type: ["string", "null"],
          description: "Email preview text.",
        },
        html: {
          type: "string",
          description: `Email HTML content. Mutually exclusive with \`blocks\`. ${rawHtmlContentDescription}`,
        },
        blocks: {
          type: "array",
          description: `${replacementEmailBlocksDescription} Mutually exclusive with \`html\`.`,
          items: {
            type: "object",
          },
        },
      },
      required: ["idOrSlug"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_transactional_email",
    description:
      "Permanently delete a saved transactional email template by ID or slug. Use this to retire an obsolete template: the slug stops sending and becomes free to reuse. Already-sent deliveries and their stats are kept, so history and analytics survive the delete. The linked email content stays as a reusable template and comes back as `deleted.emailId`; pass that to `delete_template` to remove the content too. Code-managed emails (`managedBy: code`) are the exception: their content snapshot is deleted with them and `deleted.emailDeleted` is true. To stop sends without losing the template, call `update_transactional_email` with `enabled` set to false instead.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        idOrSlug: {
          type: "string",
          description:
            "Transactional email ID or API slug, for example `welcome-email`.",
        },
      },
      required: ["idOrSlug"],
      additionalProperties: false,
    },
  },
  {
    name: "send_email",
    description:
      "Queue one email using either a saved transactional email API slug (`templateId`) or direct `subject` and `html` content. Always provide a stable `idempotencyKey` when an agent or workflow may retry, and reuse it for the same logical email; Sequenzy returns the original send for 14 days and rejects different content under the same key. Add `trackAs` to a direct send to track it under one code-managed transactional email for per-email stats. The default delivery policy is transactional: one shared email to up to 50 `to` addresses plus `cc`/`bcc`, so everyone sees the same recipient list instead of a separate copy (an address repeated across fields is kept only in the higher one: to, then cc, then bcc). Set `emailType` to `marketing` to add subscriber suppression, a marketing footer, and RFC 8058 one-click unsubscribe; marketing sends take exactly one `to` recipient and no `cc` or `bcc`. When the recipient matches a subscriber, saved first and last names fill omitted name variables; explicit variables take precedence. Without identity overrides, a template send keeps its saved From and Reply-To and a direct send uses the company defaults. To send as another verified brand, pass `fromEmail` (plus `fromName` if the address has several identities) and optional `replyTo`/`replyToName`, or `senderProfileId`/`replyProfileId` from `list_sender_profiles`; these look up existing identities and never create profiles. `{{viewInBrowserUrl}}` becomes a hosted copy URL. `trackingSettings` can turn click, open, or reply tracking off for this send only, and `headers` adds extra email headers such as your own one-click `List-Unsubscribe` on a transactional send. Returns a durable emailSendId, the accepted emailType, the deduplicated recipient lists, and `ignoredHeaders` when some headers were not applied; pass the ID to get_email_send for delivery status and failure details.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: {
          type: "string",
          description:
            "Company ID. If not provided, uses the currently selected company.",
        },
        to: {
          type: ["string", "array"],
          items: { type: "string" },
          minItems: 1,
          maxItems: 50,
          description:
            "Primary recipient email address, or an array of addresses that share one email and see each other in the To header. Marketing sends accept exactly one address.",
        },
        cc: {
          type: ["string", "array"],
          items: { type: "string" },
          maxItems: 50,
          description:
            "Carbon-copy address or addresses, visible to every recipient. Transactional sends only. Addresses already in `to` are dropped.",
        },
        bcc: {
          type: ["string", "array"],
          items: { type: "string" },
          maxItems: 50,
          description:
            "Blind-carbon-copy address or addresses, hidden from the other recipients. Transactional sends only. Addresses already in `to` or `cc` are dropped.",
        },
        idempotencyKey: {
          type: "string",
          description:
            "Your own retry key for this logical email, such as order-1234-receipt (at most 255 characters). Reuse the same key with the same arguments to get the original emailSendId for 14 days. Never reuse a key for different content.",
        },
        subject: {
          type: "string",
          description:
            "Email subject line. Required with `html` when `templateId` is omitted.",
        },
        html: {
          type: "string",
          description:
            "Direct-send HTML body. Required with `subject` when `templateId` is omitted; the MCP server maps this to the transactional API `body` field. Use `{{viewInBrowserUrl}}` for a hosted copy link generated at send time.",
        },
        templateId: {
          type: "string",
          description:
            "Saved transactional email API slug, for example `welcome-email`. The field name is retained for MCP compatibility and is mapped to the transactional API `slug` field.",
        },
        trackAs: {
          type: "string",
          maxLength: 255,
          description:
            "Direct `subject`/`html` sends only. Names the email type, for example `weekly-report` (ASCII letters, digits, spaces and `. _ - : /`), so every send with the same value is tracked under one code-managed transactional email with its own stats. The first send creates it (`managedBy: code` in list_transactional_emails); later sends link to it. Use a stable name, never per-recipient values: a workspace can have at most 100. Fails if the value matches a dashboard template's slug or the code-managed email is disabled. Code-managed emails cannot be sent with `templateId`.",
        },
        variables: {
          type: "object",
          description:
            "Variables for template personalization. Nested objects and arrays are supported for repeat blocks, for example { items: [...] }. When the recipient matches a subscriber, saved first and last names fill omitted name variables; explicit values, including blanks, take precedence. Variables are HTML-escaped; a template can prefix a tag with 'html.' ({{html.prerenderedHtml}}) to insert a trusted, sanitized HTML value unescaped.",
        },
        subscriberExternalId: {
          type: "string",
          description:
            "Your own ID for the recipient contact (the externalId set on add_subscriber or by an integration), up to 255 characters. On single-recipient sends it links the email to that subscriber for analytics, localization, and saved-name personalization.",
        },
        emailType: {
          type: "string",
          description:
            "Delivery policy: `transactional` (default) or `marketing`. Marketing mode supports exactly one `to` recipient, rejects `cc` and `bcc`, and automatically applies subscriber suppression, the standard unsubscribe footer, and RFC 8058 headers. Both modes use the Send API and require the `transactional:send` scope; a personal key held by a `marketer` cannot use this tool in either mode (see `roleRestrictedScopes` on get_account) and should send through campaigns or sequences instead.",
        },
        replyTo: {
          type: ["string", "array"],
          items: { type: "string" },
          maxItems: 5,
          description:
            'Optional Reply-To address, comma-separated list, or array of up to 5 addresses (255 characters total) formatted as `email@example.com` or `"Name" <email@example.com>`. Pair a single bare address with `replyToName` instead of embedding the name. Mutually exclusive with `replyProfileId`. When omitted, the saved template or company default is used.',
        },
        replyToName: {
          type: "string",
          description:
            "Display name for `replyTo`. Requires a bare `replyTo` address. Mutually exclusive with `replyProfileId`. Does not create a reply profile.",
        },
        senderProfileId: {
          type: "string",
          description:
            "Existing sender profile ID (see list_sender_profiles). It already supplies both the From address and display name, so send it on its own and omit fromEmail and fromName. Mutually exclusive with fromEmail. When omitted, a template send keeps its saved sender and a direct send uses the company default.",
        },
        fromEmail: {
          type: "string",
          description:
            "From address of an existing verified sender profile (see list_sender_profiles). Mutually exclusive with senderProfileId. If the address has several identities, pass fromName to choose one. Does not create a new sender profile.",
        },
        fromName: {
          type: "string",
          description:
            "Display name of an existing verified sender identity on fromEmail, e.g. StudyBoost vs StudyBoost News. Requires fromEmail. Mutually exclusive with senderProfileId. Does not create a new sender profile.",
        },
        replyProfileId: {
          type: "string",
          description:
            "Existing reply profile ID (see list_sender_profiles). It already supplies both the Reply-To address and display name, so send it on its own and omit replyTo and replyToName. Mutually exclusive with replyTo.",
        },
        attachments: {
          type: "array",
          maxItems: 10,
          description:
            "Files to attach (15MB total). Each item needs `filename` and exactly one of Base64 `content` or public HTTP(S) `path`. Set `contentId` to embed it as a CID image referenced from HTML, and optionally set `contentType` to override MIME detection.",
          items: {
            type: "object",
            properties: {
              filename: {
                type: "string",
                description:
                  "File name recipients see, such as invoice.pdf. Its extension sets the file type when contentType is omitted.",
              },
              content: {
                type: "string",
                description:
                  "Base64-encoded file bytes. Provide content or path, not both.",
              },
              path: {
                type: "string",
                description:
                  "Public HTTP(S) URL Sequenzy downloads the file from. Provide content or path, not both.",
              },
              contentId: {
                type: "string",
                description:
                  'Content-ID for an inline image, such as logo; reference it in the HTML as <img src="cid:logo">. Omit for a regular attachment.',
              },
              contentType: {
                type: "string",
                description:
                  "MIME type such as application/pdf, overriding detection from the filename.",
              },
            },
            required: ["filename"],
            additionalProperties: false,
          },
        },
        trackingSettings: {
          type: "object",
          description:
            "Per-send tracking opt-outs. Each field defaults to `true`, meaning the account tracking settings apply; set a field to `false` to disable that tracking for this send only. These fields cannot enable tracking the account has disabled.",
          properties: {
            clickTracking: {
              type: "boolean",
              description:
                "Set to `false` to skip click-link rewriting for this send only, which helps when tracking redirects break universal or deep links.",
            },
            openTracking: {
              type: "boolean",
              description:
                "Set to `false` to skip the open-tracking pixel for this send only.",
            },
            replyTracking: {
              type: "boolean",
              description:
                "Set to `false` to skip Reply-To rewriting for this send only, so replies go directly to the original Reply-To address instead of Sequenzy Inbox.",
            },
          },
          additionalProperties: false,
        },
        deliver: {
          type: "boolean",
          description:
            "Defaults to `true`. Set to `false` to capture the rendered email (with untracked links, history, and events/webhooks) without handing it to SES or KumoMTA. Any email sent solely to `*@sink.sequenzy.com` is captured automatically.",
        },
        headers: {
          type: "object",
          description:
            'Extra email headers as `{ "Header-Name": "value" }`, up to 50. Names use letters, digits, and hyphens; values are one line of printable ASCII. A transactional send can carry the caller\'s own `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. Marketing sends always use Sequenzy\'s signed unsubscribe headers, so those two plus `Precedence` and `Feedback-ID` are not applied. Headers Sequenzy manages (for example From, To, Subject, Reply-To, Message-ID, Content-Type, and `X-Sequenzy-*`) are never applied. Values must be strings. Headers the API does not apply do not fail the send; they are listed in the response `ignoredHeaders` with a reason.',
          additionalProperties: { type: "string" },
        },
      },
      required: ["to"],
      additionalProperties: false,
    },
  },
];

import type { JsonSchemaObject, Tool } from "../mcp-types.js";

import { MUSE_TOOL_NAMES } from "./muse-profile.js";
import { OPENAI_SIZE_TEXT_REWRITES } from "./openai-size-rewrites.js";
import { stripLocalFileUploadParams } from "./remote-file-uploads.js";
import { collapseRepeatedSchemasAcrossTools } from "./schema-collapse.js";
import {
  compactToolDescription,
  compactToolSchema,
  deduplicateSiblingParamDescriptions,
} from "./schema-compact.js";

/**
 * Claude directory profile: the everyday Muse set plus
 * design brief, template creation, suppressions, email/sequence preview,
 * pre-send link/image checks, segment creation, sending-domain health, and
 * inbox creation.
 */
export const CLAUDE_TOOL_NAMES = [
  ...MUSE_TOOL_NAMES,
  "create_template",
  "list_recipient_suppressions",
  "create_segment",
  "render_email",
  "check_email",
  "preview_sequence",
  "get_account_health",
  "list_inboxes",
  "create_inbox",
] as const;

const CLAUDE_TOOL_NAME_SET: ReadonlySet<string> = new Set(CLAUDE_TOOL_NAMES);

const CLAUDE_TOOL_DESC_MAX_CHARS = 85;
const CLAUDE_PARAM_DESC_MAX_CHARS = 55;

/**
 * Concise tool descriptions for `/v1/mcp/claude`. Keeps every retry,
 * idempotency, safety, and warning invariant while dropping verbose prose and
 * references to tools absent from the Claude surface.
 */
const CLAUDE_TOOL_DESCRIPTION_OVERRIDES: Readonly<Record<string, string>> = {
  create_company:
    "Create a company with a website domain (or noWebsite + name). Requires a personal account key; polls brand setup.",
  get_workspace_brief:
    "Single-call workspace overview: company profile, sending readiness, usage, counts, recent campaigns, and sequences.",
  get_design_md:
    "Read the company's design.md brief (exact brand colors, fonts, layout tokens, voice, and design direction) before writing emails.",
  create_template:
    "Create an email template from prompt, blocks, or html (call get_design_md before authoring blocks; no footer added). For campaign copies use create_campaign with templateId.",
  list_recipient_suppressions:
    "List suppressed addresses this company cannot email (hard bounces, soft-bounce escalations, complaints, invalid addresses).",
  preview_sequence: "Interactive sequence preview (MCP Apps). Read-only.",
  get_account:
    "Get your Sequenzy account, companies, and API scopes (not customer B2B accounts).",
  select_company: "Select active company (see get_account).",
  get_app_urls:
    "Build Sequenzy dashboard URLs for resource IDs or settings tabs.",
  get_company:
    "Read company profile, brand colors, AI context, emailTheme, emailPreset, footer, and tracking.",
  list_websites:
    "List sending domains with DNS verification, readiness, and SPF/DKIM/MAIL FROM.",
  add_sending_domain:
    "Add a custom sending domain (confirm target company first; cannot move via MCP). Publish returned DNS records before verify_sending_domain.",
  check_website: "Read a sending domain's DNS verification and readiness.",
  verify_sending_domain:
    "Run a fresh DNS check for a sending domain; check readiness.reason if not ready.",
  list_sender_profiles:
    "List sender (From) and reply-to profiles, defaults, and verified status.",
  update_sender_profile: "Rename a sender or reply-to profile in place.",
  get_sending_status:
    "Check whether company sending is active, paused, or suspended, and how to restore it.",
  get_account_health:
    "Read deliverability health: DNS/DMARC, bounce/complaint rates, sunsetting, frequency cap, and fixes. Confirm before changing frequency cap.",
  create_template_from_example:
    "Remix a gallery email into a new template. First AI generation saves inferred email design direction; each call creates a template.",
  create_sequence_from_example:
    "Clone a gallery sequence into a draft (up to 12 emails) with its trigger family and timing.",
  add_subscriber:
    "Add one subscriber (status applies on creation only; use update_subscriber for existing).",
  create_subscriber_import:
    "Queue bulk import of up to 5,000 subscribers with profile, tags, lists, and attributes.",
  get_subscriber_import:
    "Get status, counts, and failures for a subscriber import.",
  preview_subscriber_sequences:
    "Preview active sequences that would enroll a contact with given lists/tags.",
  update_subscriber:
    "Update subscriber email, profile, phone, status, attributes, or tags.",
  remove_subscriber:
    "Unsubscribe a subscriber (keeps record/suppression). hardDelete true permanently deletes contact and history (cannot be undone).",
  get_subscriber:
    "Get subscriber profile, tags, notes, lists, enrollments, stats, and recent activity. analyticsUnavailable true means stats and activity are unknown, not empty.",
  list_subscriber_attributes:
    "List custom attribute names in use with type, array flag, sample, and usage count.",
  trigger_subscriber_event:
    "Emit one custom event for a subscriber (runs sync rules and matching sequences).",
  trigger_subscriber_events:
    "Emit ordered custom events for one subscriber. Partial failures can leave earlier events recorded; retry with the same eventIds.",
  bulk_add_subscriber_tags: "Add tags to up to 500 existing subscribers.",
  bulk_remove_subscriber_tags:
    "Remove tags from up to 500 existing subscribers.",
  search_subscribers:
    "Search subscribers by query, tags, list, segment, status, attribute, or opt-out date.",
  list_lists: "List subscriber lists with member counts.",
  create_list: "Create a subscriber list.",
  add_subscribers_to_list: "Add up to 500 subscribers to a list.",
  remove_subscribers_from_list: "Remove subscribers from a list.",
  list_tags: "List subscriber tags with counts.",
  create_tag: "Create a subscriber tag.",
  list_segments: "List saved segments.",
  create_segment:
    "Create a dynamic segment from flat filters (filters + filterJoinOperator) or nested groups (root).",
  get_segment_count: "Count subscribers matching a saved segment.",
  list_templates:
    "List email templates newest first with localization and emailPreset.",
  get_template: "Get a saved template's subject, preview text, and blocks.",
  update_template:
    "Update a template in place (supplied fields replace saved values).",
  get_email_block_schema:
    "Get required/optional fields, enums, and condition operators for email blocks.",
  list_campaigns:
    "List campaigns with status, emailPreset, and pacing (max 100).",
  get_campaign:
    "Get campaign details, audience, email content, and delivery settings.",
  get_campaign_audience:
    "Preview campaign recipient count and audience breakdown.",
  list_email_sends:
    "List email deliveries by recipient, source, status, type, or date.",
  get_email_send:
    "Get one email delivery by emailSendId (status, failure reason, and rendered content).",
  create_campaign:
    "Create a draft campaign (prompt, blocks, html, templateId, or empty; logo/footer apply to blocks).",
  update_campaign:
    "Update a draft campaign (unschedule first with unschedule_campaign). For sending campaigns, pause_campaign, edit content only, then resume_campaign without duplicates.",
  schedule_campaign:
    "Schedule a campaign once or via recurringInterval. Wait for waiting_approval review instead of scheduling again; cannot send the campaign twice.",
  send_test_email:
    "Send a campaign test email to one address (not scheduled or sent). Each call queues an email.",
  unschedule_campaign: "Return a scheduled campaign to draft.",
  cancel_campaign: "Cancel a scheduled or sending campaign. Cannot be undone.",
  pause_campaign: "Pause an in-progress campaign send.",
  resume_campaign: "Resume a paused campaign send.",
  duplicate_campaign:
    "Duplicate a campaign as a draft (campaign, ab_test, or variant).",
  render_email:
    "Render/preview a campaign, sequence step, template, or inline blocks/html (one target).",
  check_email:
    "Pre-send check on a campaign, sequence step, or template (rules + live link/image check).",
  upload_image_asset:
    "Upload image via imageBase64 and filename to media library; returns hosted URL and imageBlock.",
  crop_image_asset:
    "Crop a media library or Pexels/Unsplash image into a new hosted asset and imageBlock.",
  list_sequences:
    "List sequences with ID, name, status, effectiveStatus, and emailCount.",
  get_sequence: "Get sequence details, step content, and graph topology.",
  simulate_sequence:
    "Dry-run a sequence without sending or enrolling. Call before enable_sequence.",
  edit_sequence_emails:
    "Edit sequence emails with AI. After timeout, read get_sequence before retrying: changes may already be saved.",
  enable_sequence:
    "Activate a sequence. Relay any response `warnings` to the user.",
  disable_sequence:
    "Disable a sequence (blocks new enrollments and holds current recipients).",
  enroll_subscribers_in_sequence: "Enroll up to 500 subscribers in a sequence.",
  list_transactional_emails:
    "List transactional templates with subjects, slugs, and metrics. statsUnavailable true means the zero stats are unknown.",
  get_transactional_email: "Get a transactional template by ID or slug.",
  send_email:
    "Queue a transactional email by templateId slug or subject+html. Pass stable idempotencyKey when retrying (deduped 14d).",
  get_stats: "Get overview delivery and engagement stats for a period.",
  get_stats_breakdown:
    "Get funnel stats by email, sequence, email_type, mailbox_provider, or recipient_domain.",
  get_campaign_stats:
    "Get campaign opens, clicks, bounces, replies, conversions, revenue, goals, links, and polls.",
  get_sequence_stats: "Get per-step sequence stats.",
  get_sequence_path_stats:
    "Get sequence branch splits and cohort conversion rates.",
  get_conditional_block_stats:
    "Get per-condition stats for conditional blocks in an email or sequence.",
  get_subscriber_activity:
    "Get a subscriber's activity events, email stats, and sequence enrollments. analyticsUnavailable true means they are unknown, not empty.",
  get_inbox_address: "Get this company's inbound Sequenzy inbox email address.",
  list_inboxes:
    "List inboxes created to receive email, and `domains` a new one can use. Filter list_conversations by address as `recipient`.",
  create_inbox:
    "Create an email address that receives mail right away. Use the returned inbox.address, never guess it. On inbound.sequenzy.com it gets a random ending and every call makes a new address: check list_inboxes before retrying.",
  list_conversations: "List inbox conversations (replies and inbound emails).",
  get_conversation:
    "Get conversation history, subscriber, and signed attachment URLs.",
  reply_to_conversation:
    "Send outbound email reply or add team note. Each outbound call sends an email; check get_conversation before retrying after timeout.",
  generate_email:
    "Generate email blocks from a prompt without saving. First generation saves inferred email design direction.",
  generate_sequence:
    "Generate and save a disabled AI sequence draft from a goal.",
  generate_subject_lines:
    "Generate subject lines from a prompt without saving. First generation saves inferred email design direction.",
};

/**
 * Hand-tuned parameter descriptions for flattened nested structures and the
 * longest authoring parameters on `/v1/mcp/claude`. Every nested schema is
 * flattened to depth 1 (JSON depth <= 4) so Anthropic's directory validator
 * never rejects deep nesting.
 */
const CLAUDE_PARAM_OVERRIDES: Readonly<Record<string, string>> = {
  "create_company.websiteType":
    "Company category (omit to detect from website).",
  "create_campaign.blocks":
    "Email blocks (not with html). Types: heading/text, list/steps (never <ul>/<ol> in text), button (text, url, buttonColor/buttonTextColor), image (upload_image_asset), repeat, conditional-group, poll. Raw HTML tags: `html.` prefix. Call get_email_block_schema for full specs.",
  "create_template.blocks": "Same schema as `create_campaign.blocks`.",
  "create_template.html": "Raw HTML without logo/theme (not with blocks).",
  "create_template.prompt": "Generate branded blocks (not with html/blocks).",
  "create_template.subject": "Optional with prompt.",
  "create_template.style": "designed, plain, or guidance (with prompt).",
  "create_template.isTemplate": "Save as reusable master template.",
  "list_recipient_suppressions.sort":
    "status lists removable first (default: suppressedAt).",
  "list_recipient_suppressions.order": "Default: desc (asc for email).",
  "update_campaign.blocks": "Same schema as `create_campaign.blocks`.",
  "update_template.blocks": "Same schema as `create_campaign.blocks`.",
  "render_email.blocks":
    "Inline blocks (same schema as `create_campaign.blocks`; not with saved IDs/html).",
  "create_segment.filters":
    "[{id?,field,operator,value,propertyFilters?}]. Fields: leadScore (integer string), status, email, phone, phoneCountry, smsStatus, tag, firstName, lastName, list, emailProvider, added, emailSent/Delivered/Opened/Clicked/Bounced/Complained, pushDevice/Sent/Delivered/Clicked, attribute (k:v), event (e:30d|all), pollResponse, segment, stripeProduct/CurrentProduct/TrialProduct, commerceProduct, commerceCollection, geofence. Ops: is/is_not, is_empty/is_not_empty, contains/not_contains, starts_with/not_starts_with, less_than/more_than, at_least/less_than_count, gte/lte/gt/lt, is_temporary_bounce/is_permanent_bounce. Event propertyFilters (max 10): [{path,operator(exists|not_exists|equals|not_equals|one_of|contains|greater_than|less_than),value?}].",
  "create_segment.root":
    "{kind:'group',id?,joinOperator:'and'|'or',children:[filter|group]}. Not with filters/filterJoinOperator.",
  "create_subscriber_import.subscribers":
    "[{email?,externalId?,firstName?,lastName?,timezone?,phone?,status?(active|not_subscribed|unsubscribed|bounced),tags?,customAttributes?,createdAt?(ISO)}].",
  "create_subscriber_import.optInMode":
    "default (workspace), confirmed (verified consent), or double_opt_in.",
  "add_subscriber.optInMode":
    "default (workspace), confirmed (verified consent), or double_opt_in.",
  "add_subscribers_to_list.optInMode":
    "default (workspace), confirmed (verified consent), or double_opt_in.",
  "add_subscribers_to_list.duplicateStrategy":
    "skip, merge, or overwrite (default: skip).",
  "create_subscriber_import.duplicateStrategy": "Default: skip.",
  "add_subscriber.status":
    "Creation only. not_subscribed skips campaigns (sequences need sendToNotSubscribed).",
  "add_subscriber.enrollInSequences":
    "Enroll in matching sequences (default true unless createdAt set).",
  "add_subscriber.enrollSequenceIds":
    "Allowed sequence IDs to enroll (max 100).",
  "create_subscriber_import.enrollSequenceIds":
    "Allowed sequence IDs to enroll (max 100).",
  "add_subscriber.createdAt": "Original signup ISO 8601.",
  "remove_subscriber.hardDelete":
    "True permanently deletes contact/history (cannot be undone); keeps suppressions.",
  "create_list.unsubscribeListOnly":
    "True unsubscribes contacts only from this list when emailed solely via it.",
  "create_list.allowMemberUnsubscribe":
    "Let private-list members unsubscribe in preferences.",
  "create_campaign.targetLists":
    "{type:'all'|'lists'|'segment'|'filtered'|'rules',listIds?,segmentId?,filters?,filterJoinOperator?,include?,exclude?,includedSubscriberIds?,excludedSubscriberIds?}. Not with segmentId/listIds.",
  // Left empty so prepareSupersetCollapses emits one clean pointer without duplication.
  "update_campaign.targetLists": "",
  "schedule_campaign.targetLists":
    "Same schema as `create_campaign.targetLists` (omit for saved targeting or all active).",
  "create_campaign.attachments":
    "Max 10 (5MB): [{filename,content?(Base64)|path?(URL),contentType?}].",
  "update_campaign.attachments":
    "Same schema as `create_campaign.attachments` (or null to clear).",
  "send_email.attachments":
    "Max 10 (15MB): [{filename,content?(Base64)|path?(URL),contentId?(cid:),contentType?}].",
  "reply_to_conversation.attachments":
    "Max 10 (15MB): [{filename,content(Base64),contentType?}].",
  "send_email.trackingSettings":
    "Opt-outs: {clickTracking?:false,openTracking?:false,replyTracking?:false}.",
  "trigger_subscriber_event.account":
    "Org externalId or {externalId,role?(owner|admin|member),name?,domain?,attributes?}.",
  "trigger_subscriber_event.eventId": "Idempotency key.",
  "trigger_subscriber_events.events":
    "[{name,properties?,occurredAt?(ISO),eventId?(idempotency key)}].",
  "render_email.subscriber":
    "Ad-hoc contact (not with subscriberId): {email,firstName?,lastName?,customAttributes?,tags?}.",
  "check_email.subscriber": "Same schema as `render_email.subscriber`.",
  "crop_image_asset.crop":
    "0-1 fractions {x,y,width,height}. Not with aspectRatio.",
  "crop_image_asset.sourceUrl":
    "Media library, upload_image_asset, or Pexels/Unsplash URL.",
  "create_campaign.emailPreset": "Block format (not with html).",
  "update_campaign.emailPreset": "Block format (not with html).",
  "create_campaign.prompt": "AI prompt (not with html/blocks/templateId).",
  "create_campaign.campaignData":
    "JSON data for repeat blocks/personalization.",
  "update_campaign.campaignData":
    "JSON data for repeat blocks/personalization.",
  "create_campaign.computedLists":
    "Lists derived from campaignData at send time.",
  "update_campaign.computedLists":
    "Lists derived from campaignData at send time.",
  "create_campaign.sentAt": "ISO 8601 (only when status='sent').",
  "update_campaign.ccEmails": "CC emails (max 10).",
  "update_campaign.bccEmails": "BCC emails (max 10).",
  "update_campaign.maxRecipients":
    "Cap recipients (1-10,000,000, or null to clear).",
  "schedule_campaign.maxRecipients":
    "Cap recipients (1-10,000,000, or null to clear).",
  "schedule_campaign.spreadOverHours":
    "Hours to pace delivery over from scheduledAt.",
  "resume_campaign.spreadOverHours":
    "Hours to pace remaining delivery from now.",
  "schedule_campaign.scheduledAt": "Future ISO 8601 send time.",
  "schedule_campaign.scheduledTimezone": "IANA timezone for scheduledAt.",
  "schedule_campaign.recurringInterval": "Repeat cadence from scheduledAt.",
  "schedule_campaign.sendInRecipientTimezone":
    "Deliver at scheduledAt in recipient timezone.",
  "schedule_campaign.sendTimeOptimization":
    "Send at predicted best open hour within sendTimeWindowHours (default 12h).",
  "update_campaign.sendTimeOptimization":
    "Send at predicted best open hour within sendTimeWindowHours (default 12h).",
  "get_stats_breakdown.by":
    "email (default), sequence, email_type, mailbox_provider, or recipient_domain.",
  "get_stats_breakdown.source":
    "campaign:<id>, sequence:<id>, sequence_step:<nodeId>, or transactional:<id>.",
  "get_stats.source":
    "campaign:<id>, sequence:<id>, sequence_step:<nodeId>, or transactional:<id>.",
  "get_stats.outcome": "Filter by bounce/block/complaint outcome.",
  "get_stats_breakdown.outcome": "Filter by bounce/block/complaint outcome.",
  "check_email.links":
    "Live-check links/images (default true; false for rules-only).",
  "check_email.subscriberId": "Stored subscriber ID (not with subscriber).",
  "check_email.variantId":
    "A/B variant ID (required for action_ab_test steps).",
  "render_email.variantId": "A/B variant ID.",
  "render_email.variationId": "Design variation ID (not with variantId).",
  "check_email.variationId": "Design variation ID (not with variantId).",
  "render_email.html": "Inline HTML (not with saved IDs/blocks).",
  "render_email.fontFamily": "Inline font override.",
  "render_email.isTransactional": "Omit unsubscribe footer (default false).",
  "render_email.tracking": "Apply auto-UTM links (default false).",
  "render_email.emailTheme": "Inline theme override (default: company theme).",
  "search_subscribers.unsubscribedAfter": "Opt-out >= ISO date/datetime.",
  "search_subscribers.unsubscribedBefore": "Opt-out <= ISO date/datetime.",
  "search_subscribers.status":
    "active, not_subscribed, unsubscribed, or bounced.",
  "search_subscribers.listName": "Exact list name.",
  "search_subscribers.attribute": "Attribute name filter.",
  "get_conditional_block_stats.sourceId":
    "Campaign ID, sequence ID, step nodeId, or transactional ID/slug.",
  "get_conditional_block_stats.sourceType":
    "sequence gives all-steps overview.",
  "get_conditional_block_stats.sequenceId":
    "Required when sourceType='sequence_step'.",
  "get_conditional_block_stats.abTestVariantId": "Filter by A/B variant ID.",
  "get_sequence_path_stats.goalId":
    "Goal ID or 'default-revenue' (not with eventName).",
  "get_sequence_path_stats.eventName":
    "Event name for conversion (not with goalId).",
  "get_sequence_path_stats.conversionWindowDays":
    "Conversion window days (1-90, default 7).",
  "list_sequences.status": "Stored status (active includes enrollment_paused).",
  "list_email_sends.mailboxProvider":
    "Provider (e.g. gmail, microsoft, yahoo, icloud).",
  "list_email_sends.automationNodeId": "Sequence step nodeId.",
  "list_email_sends.sortField":
    "recipientEmail, subject, status, eventAt, sentAt, or createdAt (default).",
  "list_email_sends.sortOrder": "asc or desc (default: desc).",
  "list_email_sends.days": "Days back (max/default 14).",
  "list_email_sends.captured":
    "Filter captured (non-delivered sink/test) sends.",
  "list_email_sends.status":
    "pending, sent, delivered, opened, clicked, bounced, complained, failed, or suppressed.",
  "list_email_sends.bounceType": "Permanent, Transient, Soft, or Blocked.",
  "list_campaigns.status":
    "draft, scheduled, sent, sending, cancelled, paused, waiting_approval, waiting_reply, or rejected.",
  "create_inbox.name": "Name before the @, e.g. hotel.",
  "create_inbox.domain":
    "Omit for the oldest verified receiving domain, else inbound.sequenzy.com (no DNS).",
  "list_conversations.status": "",
  "list_conversations.recipient": "Filter by inbox address.",
  "update_subscriber.status": "",
  "update_subscriber.phoneCountry":
    "ISO alpha-2 country for national phones (default: US).",
  "add_subscriber.phoneCountry":
    "ISO alpha-2 country for national phones (default: US).",
  "create_subscriber_import.smsConsent":
    "True only with verified SMS consent for every imported phone.",
  "update_subscriber.smsConsent":
    "True only with verified SMS consent; false unsubscribes SMS.",
  "add_subscriber.smsConsent": "True only with verified SMS consent.",
  "duplicate_campaign.mode": "campaign, ab_test (with variants), or variant.",
  "duplicate_campaign.variantId":
    "A/B variant ID (required when mode='variant').",
  "create_template_from_example.brief": "Remix direction (max 1000 chars).",
  "create_sequence_from_example.brief": "Remix direction (max 1000 chars).",
  "create_template_from_example.brand": "Gallery brand slug.",
  "create_sequence_from_example.brand": "Gallery brand slug.",
  "create_template_from_example.email": "Gallery email slug.",
  "create_sequence_from_example.sequence": "Gallery sequence slug.",
  "create_sequence_from_example.stepNumbers":
    "1-based gallery email positions (max 12).",
  "create_sequence_from_example.emailStyle": "Default: company preference.",
  "send_email.to": "Recipient email or array of To addresses.",
  "send_email.subject": "Required with html when templateId omitted.",
  "send_email.templateId": "Transactional API slug.",
  "send_email.subscriberExternalId": "Contact externalId (max 255 chars).",
  "send_email.idempotencyKey": "Retry key (max 255 chars).",
  "send_email.html": "Direct HTML body (not with templateId).",
  "send_email.headers": "Extra string headers (max 50).",
  "send_email.deliver":
    "False captures the rendered email without sending (default true).",
  "edit_sequence_emails.prompt": "Plain-language edit instruction.",
  "edit_sequence_emails.sectionIds": "Restrict to these block IDs.",
  "edit_sequence_emails.emailIds":
    "Restrict to these emailIds from get_sequence.",
  "edit_sequence_emails.dryRun": "Preview without saving (default false).",
  "update_template.isTemplate": "True marks as reusable template.",
  "list_templates.isTemplate": "Filter reusable templates.",
  "get_email_block_schema.creatableOnly": "Hide structural blocks.",
  "get_email_block_schema.blockType": "Block type; omit to list all.",
  "get_email_block_schema.conditionFields":
    "True returns condition fields/operators.",
  "reply_to_conversation.type":
    "outbound emails subscriber; note is team-only (default: outbound).",
  "reply_to_conversation.bodyText":
    "Plain-text body (outbound needs bodyText or bodyHtml).",
  "get_app_urls.status":
    "List filter (draft, scheduled, sent, active, paused, archived).",
  "get_app_urls.emailId": "Saved email/template/step emailId.",
  "get_app_urls.settingsTab":
    "Tab slug (integrations, domain, tracking, api-keys, team).",
  "bulk_add_subscriber_tags.triggerAutomations":
    "Run tag_added sequences (default false).",
  "generate_sequence.durationDays": "Span in days (default 14).",
  "generate_sequence.emailCount": "Email count (max 10, default 5).",
  "generate_email.applyBranding": "Add logo/footer (default true).",
  "list_transactional_emails.status": "all, active, or disabled.",
  "list_transactional_emails.order": "asc or desc (default: desc).",
  "list_transactional_emails.sort":
    "date (default), sends, opens, open-rate, clicks, or ctr.",
  "list_transactional_emails.labels": "",
  "create_subscriber_import.enrollInSequences":
    "Enroll imported contacts in sequences (default false).",
  "create_subscriber_import.defaultPhoneCountry":
    "ISO alpha-2 country for national phones.",
  "create_subscriber_import.idempotencyKey": "Non-blank retry key.",
  "add_subscribers_to_list.enrollInSequences":
    "Enroll new contacts in sequences (default false).",
  "enroll_subscribers_in_sequence.targetNodeId":
    "Start nodeId (default: first step).",
  "get_transactional_email.idOrSlug": "ID or API slug.",
  "create_tag.color": "Default: gray.",
  "list_subscriber_attributes.includeNested":
    "Include nested paths (default false).",
  "update_subscriber.addTags": "Tags to add (merged).",
  "upload_image_asset.filename":
    "Filename with extension (required with imageBase64).",
  "upload_image_asset.objectFit": "Fit for cropHeight (default: cover).",
  "crop_image_asset.aspectRatio":
    'Ratio like "16:9", "1:1", "4:5" (not with crop).',
  "crop_image_asset.focusX": "Center X 0-1 (with aspectRatio; default 0.5).",
  "crop_image_asset.focusY": "Center Y 0-1 (with aspectRatio; default 0.5).",
};

const CLAUDE_PHRASE_TIGHTENERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bMutually exclusive with\b/gi, "Not with"],
  [/, stored as a native profile field/gi, ""],
  [/ \(see list_sender_profiles\)/gi, ""],
  [/ \(e\.g\. America\/New_York\)/gi, ""],
  [/, for example America\/New_York/gi, ""],
  [
    /Include bot(?:, scanner, and privacy-proxy engagement in open and click metrics| opens\/clicks)\.?\s*\(?Default:\s*false\)?\.?/gi,
    "Include bots (default false).",
  ],
  [
    /Include bot opens\/clicks \(default false\)\./gi,
    "Include bots (default false).",
  ],
  [
    /Start of a custom window as an ISO 8601(?:, used instead of period)?; send end too\.(?: The window can span up to 90 days\.)?/gi,
    "ISO start (with end; max 90d).",
  ],
  [
    /End of a custom window as an ISO 8601; send start too\.(?: The window can span up to 90 days\.)?/gi,
    "ISO end (with start; max 90d).",
  ],
  [
    /ISO 8601 range (start|end); needs (end|start)\.(?: Max 90 days\.)?/gi,
    "ISO $1 (with $2; max 90d).",
  ],
  [
    /ISO 8601 (start|end) of send window; send (end|start) too\./gi,
    "ISO $1 (with $2).",
  ],
  [/Rolling window ending now that the (?:stats|rows) cover:\s*/gi, "Window: "],
  [
    /Rolling window ending now selecting cohorts by arrival time:\s*/gi,
    "Cohort window: ",
  ],
  [
    /Responsive image width as a percentage of the email content area\. Default: 100\./gi,
    "Width % of email (default 100).",
  ],
  [/\bShorthand for (?:targeting|sending to) /gi, "Target "],
  [/\bNew IANA timezone identifier\b/gi, "IANA timezone"],
  [/\bIANA timezone identifier\b/gi, "IANA timezone"],
  [
    /\bNew phone number in E\.164 or national format\b/gi,
    "Phone (E.164/national)",
  ],
  [/\bPhone number in E\.164 or national format\b/gi, "Phone (E.164/national)"],
  [
    /\bDefault: the company's email style preference\./gi,
    "Default: company preference.",
  ],
  [/\b(?:at most|up to) (\d+) characters\b/gi, "max $1 chars"],
  [/\bExisting (sender|reply) profile ID\b/gi, "$1 profile ID"],
  [
    /\bSTO delivery window in hours from scheduledAt \(integer 1-24, default 12\)\./gi,
    "STO window hours (1-24, default 12).",
  ],
  [/(?:,\s*)?\bfrom list_[a-z_]+(?: or [a-z_]+)?\b/gi, ""],
  [/\s{2,}/g, " "],
];

/**
 * Common parameter names whose meaning is self-evident from name + JSON type/enum.
 * Their descriptions are omitted on Claude unless they carry a special constraint.
 */
const SELF_EVIDENT_PARAM_NAMES: ReadonlySet<string> = new Set([
  "name",
  "description",
  "email",
  "firstName",
  "lastName",
  "phone",
  "subject",
  "previewText",
  "query",
  "search",
  "limit",
  "offset",
  "cursor",
  "page",
  "tags",
  "removeTags",
  "label",
  "labels",
  "listId",
  "listIds",
  "segmentId",
  "campaignId",
  "sequenceId",
  "templateId",
  "subscriberId",
  "subscriberIds",
  "conversationId",
  "websiteId",
  "domainId",
  "domain",
  "landingPageId",
  "transactionalId",
  "transactionalEmailId",
  "profileId",
  "emailSendId",
  "importId",
  "senderProfileId",
  "replyProfileId",
  "fromEmail",
  "fromName",
  "replyTo",
  "replyToName",
  "locale",
  "tone",
  "style",
  "variables",
  "properties",
  "bodyHtml",
  "cc",
  "bcc",
  "includeMachineEngagement",
  "align",
  "altText",
  "contentType",
  "fileName",
  "filename",
  "imageBase64",
  "sourceWidth",
  "sourceHeight",
  "cropHeight",
  "goalId",
  "externalId",
  "externalIds",
  "emails",
  "unread",
  "spam",
  "isPrivate",
  "filterJoinOperator",
  "recipient",
  "recipientDomain",
  "nodeId",
  "nodeIds",
  "occurredAt",
  "event",
  "topic",
  "goal",
  "count",
  "trackingCode",
  "prompt",
  "to",
]);

const KEEP_SELF_EVIDENT_RULE =
  /Not with|Mutually exclusive|Same schema as|Required with|Required when|null clears|null removes|idempotency|consent|permanently|only valid|at least one|empty array|slug|captured|get_email_block_schema/i;

/**
 * Validation-only numeric/length keywords omitted on `/v1/mcp/claude` to slim
 * schemas further; the API validates all bounds server-side.
 */
const STRIPPED_CONSTRAINT_KEYS = [
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
] as const;

function isSchemaObject(value: unknown): value is JsonSchemaObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function applyCompactSizeRewrites(text: string): string {
  return OPENAI_SIZE_TEXT_REWRITES.reduce(
    (current, [pattern, replacement]) => current.replace(pattern, replacement),
    text
  );
}

function tightenClaudeParamDesc(text: string): string {
  let out = text;
  for (const [pattern, replacement] of CLAUDE_PHRASE_TIGHTENERS) {
    out = out.replace(pattern, replacement);
  }
  out = out
    .replace(/,\s*\./g, ".")
    .replace(/\s+\./g, ".")
    .replace(/\s+,/g, ",")
    .trim();
  if (out.length > 0 && /^[a-z]/.test(out)) {
    out = out.charAt(0).toUpperCase() + out.slice(1);
  }
  return out;
}

function rewriteSchemaStrings(value: unknown): unknown {
  if (typeof value === "string") return applyCompactSizeRewrites(value);
  if (Array.isArray(value)) return value.map(rewriteSchemaStrings);
  if (!isSchemaObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, rewriteSchemaStrings(v)])
  );
}

function buildFlattenedDescription(
  override: string | undefined,
  current: unknown,
  fallbackSuffix: string
): string | undefined {
  if (override === "") return undefined;
  if (override !== undefined) return override;
  const base =
    typeof current === "string" ? tightenClaudeParamDesc(current) : undefined;
  return [base, fallbackSuffix].filter(Boolean).join(" ");
}

function applyFlatPropertyDescription(
  prop: JsonSchemaObject,
  key: string,
  override: string | undefined
): void {
  if (override === "") {
    delete prop.description;
    return;
  }
  if (override !== undefined) {
    prop.description = override;
    return;
  }
  if (typeof prop.description !== "string") return;

  const tightened = tightenClaudeParamDesc(prop.description);
  const omit =
    !tightened ||
    (SELF_EVIDENT_PARAM_NAMES.has(key) &&
      !KEEP_SELF_EVIDENT_RULE.test(tightened));
  if (omit) delete prop.description;
  else prop.description = tightened;
}

function capContainerLeafDepth(prop: JsonSchemaObject): void {
  for (const key of STRIPPED_CONSTRAINT_KEYS) {
    delete prop[key];
  }
  if (isSchemaObject(prop.items) && isSchemaObject(prop.items.items)) {
    prop.items = { type: "array" };
  }
  if (
    isSchemaObject(prop.additionalProperties) &&
    (isSchemaObject(prop.additionalProperties.properties) ||
      isSchemaObject(prop.additionalProperties.items))
  ) {
    prop.additionalProperties = {
      type: prop.additionalProperties.type ?? "object",
    };
  }
}

function flattenClaudeProperty(
  toolName: string,
  key: string,
  rawProp: unknown
): unknown {
  if (!isSchemaObject(rawProp)) return rawProp;

  const prop: JsonSchemaObject = { ...rawProp };
  const override = CLAUDE_PARAM_OVERRIDES[`${toolName}.${key}`];

  // Server instructions cover workspace selection; omit companyId prose everywhere.
  if (key === "companyId") {
    delete prop.description;
  }

  if (isSchemaObject(prop.properties)) {
    const childKeys = Object.keys(prop.properties);
    delete prop.properties;
    delete prop.required;
    const desc = buildFlattenedDescription(
      override,
      prop.description,
      `Fields: ${childKeys.join(", ")}.`
    );
    if (desc) prop.description = desc;
    else delete prop.description;
  } else if (
    isSchemaObject(prop.items) &&
    isSchemaObject(prop.items.properties)
  ) {
    const childKeys = Object.keys(prop.items.properties);
    prop.items = { type: prop.items.type ?? "object" };
    const desc = buildFlattenedDescription(
      override,
      prop.description,
      `Item fields: ${childKeys.join(", ")}.`
    );
    if (desc) prop.description = desc;
    else delete prop.description;
  } else {
    applyFlatPropertyDescription(prop, key, override);
  }

  capContainerLeafDepth(prop);
  return prop;
}

/**
 * Ensures every top-level property on a Claude tool schema is flat (no nested
 * `properties` inside objects or array items), capping JSON nesting depth at 4.
 * Top-level property names are always preserved so `assertKnownToolArguments`
 * and every existing caller remain compatible.
 */
function flattenClaudeInputSchema(
  toolName: string,
  schema: JsonSchemaObject
): Tool["inputSchema"] {
  const rawProps = isSchemaObject(schema.properties) ? schema.properties : {};
  const nextProps: Record<string, unknown> = {};
  for (const [key, rawProp] of Object.entries(rawProps)) {
    nextProps[key] = flattenClaudeProperty(toolName, key, rawProp);
  }

  const out: JsonSchemaObject = {
    type: "object",
    properties: nextProps,
  };
  if (Array.isArray(schema.required) && schema.required.length > 0) {
    out.required = schema.required;
  }
  return out as Tool["inputSchema"];
}

/**
 * Slim directory profile for the Claude Connectors Directory (`/v1/mcp/claude`):
 * omits optional `outputSchema` (results still return `structuredContent`),
 * flattens all nested input schemas to JSON depth <= 4, compacts descriptions
 * while keeping retry/idempotency/safety rules, and marks every non-read-only
 * tool with `destructiveHint: true` per Anthropic's connector checklist.
 */
export function getClaudeTools(tools: readonly Tool[]): Tool[] {
  const compacted = tools
    .filter((tool) => CLAUDE_TOOL_NAME_SET.has(tool.name))
    .map(stripLocalFileUploadParams)
    .map(({ outputSchema: _outputSchema, ...tool }) => {
      const overrideDesc = CLAUDE_TOOL_DESCRIPTION_OVERRIDES[tool.name];
      const description =
        overrideDesc ??
        (tool.description
          ? compactToolDescription(tool.description, {
              maxChars: CLAUDE_TOOL_DESC_MAX_CHARS,
              toolName: tool.name,
            })
          : undefined);
      const compactedSchema = compactToolSchema(
        tool.name,
        rewriteSchemaStrings(tool.inputSchema) as JsonSchemaObject,
        {
          maxParamChars: CLAUDE_PARAM_DESC_MAX_CHARS,
          maxNestedParamChars: 45,
          canonicalBlocksTool: "create_campaign",
        }
      );

      return {
        ...tool,
        ...(description ? { description } : {}),
        ...(tool.annotations && tool.annotations.readOnlyHint !== true
          ? {
              annotations: {
                ...tool.annotations,
                destructiveHint: true,
              },
            }
          : {}),
        inputSchema: flattenClaudeInputSchema(tool.name, compactedSchema),
      };
    });

  return collapseRepeatedSchemasAcrossTools(
    deduplicateSiblingParamDescriptions(compacted),
    180
  );
}

import {
  blockConditionsHint,
  blockFieldWarningsHint,
  buttonColorHint,
  imageBlockHint,
  pollBlockHint,
  rawHtmlMergeTagHint,
  repeatProductSourceHint,
  videoBlockHint,
} from "./descriptions.js";

/**
 * OpenAI rejects a tools/list over 1 MB, and every `blocks` parameter repeats
 * the same block guidance (about 20 copies). This surface lists shorter
 * versions that keep the shapes and rules an agent needs to write a valid
 * block and point to `get_email_block_schema` for the rest: per-field
 * condition operators and poll styling. Standard MCP keeps the full text.
 * Accepted inputs are unchanged; only descriptions shrink.
 */
export const openAiBlockConditionsHint =
  ' Any block accepts `conditions` (and `conditionsMatch:"any"`): `{"id":"c1","field":"variable"|"attribute","operator":"is","value":"plan:pro"}` or segment fields (`tag`,`segment`,`list`,`event`,engagement); call `get_email_block_schema` with conditionFields: true for operators. If/else: `{"type":"conditional-group","conditions":[...],"ifBranch":{"children":[...]},"elseBranch":{"children":[...]}}`.';

export const openAiPollBlockHint =
  ' Polls/NPS: `{"type":"poll","variant":"options","question":"...","options":[{"label":"Loved it","value":"loved"}],"attributeKey":"email_feedback"}` (add `allowMultiple: true` for multi-select; `"variant":"nps","options":[]` for NPS). Call `get_email_block_schema` with blockType "poll" for styling.';

export const openAiVideoBlockHint =
  " YouTube video takes `videoUrl` and optional `thumbnailUrl` (omitting `thumbnailUrl` restores YouTube's thumbnail).";

const openAiButtonColorHint =
  " `styles` styles the block container; on buttons set top-level `buttonColor`/`buttonTextColor` instead.";

const openAiImageBlockHint =
  ' For new images, call `upload_image_asset` and insert its `imageBlock`; responsive crop uses `width:100,widthType:"percent",height:320,objectFit:"cover"`.';

const openAiRepeatProductSourceHint =
  " Repeat children are one item layout; filter with `productSource` (`excludePurchased:true` works with `specific`).";

const openAiBlockFieldWarningsHint =
  " Unsupported fields are dropped and listed in `warnings`.";

const openAiRawHtmlMergeTagHint =
  " Merge tags are HTML-escaped; prefix `html.` (e.g. `{{html.subscriber.body_html}}`) for sanitized raw HTML in text position only.";

function literal(text: string): RegExp {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
}

export const OPENAI_SIZE_TEXT_REWRITES: ReadonlyArray<
  readonly [pattern: RegExp, replacement: string]
> = [
  [literal(blockConditionsHint), openAiBlockConditionsHint],
  [literal(pollBlockHint), openAiPollBlockHint],
  [literal(videoBlockHint), openAiVideoBlockHint],
  [literal(buttonColorHint), openAiButtonColorHint],
  [literal(imageBlockHint), openAiImageBlockHint],
  [literal(repeatProductSourceHint), openAiRepeatProductSourceHint],
  [literal(blockFieldWarningsHint), openAiBlockFieldWarningsHint],
  [literal(rawHtmlMergeTagHint), openAiRawHtmlMergeTagHint],
  [
    literal(
      'Heading and text use `content`; button uses `text` but also accepts `content` as an alias and defaults `variant` to `primary`. Image `widthType` accepts `percent` or `px`. Lists are their own block type, never a text variant: `text` accepts only variant paragraph, lead, or html and never accepts `items`, so a numbered list is {"type":"list","variant":"numbered","items":[{"content":"First"}]} and a visual numbered walkthrough is {"type":"steps","variant":"numbered","items":[{"title":"Step one","description":"What happens"},{"title":"Step two","description":"What happens next"}]}. List items carry `content`; steps items carry `title` plus an optional `description`. A list item nests under the item above it with `indent` 1 or 2. Never put <ul>/<ol> in a text block.'
    ),
    'Heading/text use `content`; button uses `text` (alias `content`, default `variant:"primary"`); image `widthType` is `percent`|`px`. Use `type:"list"` (`bullet`|`numbered`, items `{content, indent?:1|2}`) and `type:"steps"` (items `{title, description?}`), never `<ul>`/`<ol>` in `text` (`paragraph`|`lead`|`html`).',
  ],
  // About 320 tools carry this companyId description.
  [
    /^Company ID\. If not provided, uses the currently selected company\.$/,
    "Company ID. Defaults to the selected company.",
  ],
  // Repeated across analytics read tools.
  [
    /^If true, include machine-classified bot\/scanner opens and clicks\. Defaults to false, so metrics and activity are human-only\.$/,
    "Include machine-classified bot opens/clicks (default false).",
  ],
  // Repeated on every sequence step schema (4 copies).
  [
    literal(
      "Wait until a date from the trigger event or a contact attribute before this step. Use this for renewal reminders, appointment follow-ups, trial-expiry nudges, due-date or anniversary timelines, and other subscriber-specific dates. The field value must be an ISO date string or Unix timestamp. For a per-contact timeline that contacts can join late (e.g. emails at 20, 12 and 4 weeks before a dueDate attribute), use source attribute with pastAction skip on every wait so late joiners only get the steps still ahead, and pastAction continue on a final wait that everyone should reach."
    ),
    "Wait until an ISO date/Unix timestamp from a trigger event property or contact attribute before this step (use source 'attribute' + pastAction 'skip' for late-joiner timelines).",
  ],
  [
    literal(
      "Wait until the next occurrence of a weekday inside a local-time window before this step, e.g. { day: 'sunday', startTime: '09:00', endTime: '12:00', timezone: 'America/Los_Angeles' }. timezoneSource: 'subscriber' uses each contact's own timezone. Continues immediately when the step is reached inside the window, so a Sunday-morning enrollment is not pushed a full week. Add minimumWait: { days: 6 } to wait at least that long first and then release at the next window: one step instead of a fixed delay followed by a separate weekday wait. Place it immediately before the email when the send day matters - it controls when the flow resumes, so any step between it and the email shifts the send off the window (a sequence-level sendingWindow only holds emails at send time; it does not reschedule the graph)."
    ),
    "Wait until a weekday local-time window before this step, e.g. { day: 'sunday', startTime: '09:00', endTime: '12:00', timezone: 'America/Los_Angeles' }; supports timezoneSource: 'subscriber' and minimumWait. Place directly before the email.",
  ],
  [
    literal(
      "Fixed delay before this step. For a dynamic wait-until-date delay, either set mode:'until_date' plus untilDateField here, or use waitUntil. For a wait-until-weekday-window delay, either set mode:'until_weekday' plus untilDays/untilStartTime/untilTimezone here, or use waitUntilWeekday (use waitUntilWeekday.minimumWait to wait a few days first; days/hours/minutes here are ignored in that mode)."
    ),
    "Fixed delay before this step (or mode:'until_date' / mode:'until_weekday'; prefer waitUntil / waitUntilWeekday).",
  ],
  [
    literal(
      "Where field is read from. event (default) reads the trigger event properties and needs an event trigger. attribute reads the contact's custom attributes when the step is reached, so it works with any trigger. If the date moves later while a contact is waiting, the contact waits for the new date; moving it earlier does not release them sooner, and a date removed while waiting follows missingAction."
    ),
    "Date source: 'event' (default, trigger event properties) or 'attribute' (contact custom attributes; works with any trigger).",
  ],
  [
    literal(
      "Wait relative to one of the sequence's key dates before this step, e.g. { key: 'black_friday_starts', days: 7, direction: 'before' } or { key: 'black_friday_ends', hours: 1 }. The key must exist in the sequence's keyDates. pastAction decides what a late enrollee does when the moment already passed: skip (default) skips the following steps until the next wait, continue sends immediately, exit ends the enrollment. Use with a manual trigger for one-time countdown campaigns."
    ),
    "Wait relative to a sequence keyDates entry before this step, e.g. { key: 'black_friday_starts', days: 7, direction: 'before' }. pastAction: skip (default), continue, or exit.",
  ],
  // Repeated on render_email and check_email (2 copies each).
  [
    literal(
      "Tags this ad-hoc contact carries, used to evaluate `tag` block conditions. Nothing is stored. Without it a tag condition has no tags to read and renders as false, so only the else branch of a tag split can be previewed. Every other stored-state condition (segment, list, event, engagement, purchases) still needs subscriberId."
    ),
    "Tags for this ad-hoc contact to evaluate `tag` block conditions (nothing is stored).",
  ],
  [
    literal(
      "Extra merge variables layered over the contact's attributes. Values are HTML-escaped; content can prefix a tag with 'html.' ({{html.subscriber.body_html}}) to render a trusted, sanitized HTML value unescaped, and this tool previews that exactly as a send would."
    ),
    "Extra merge variables layered over contact attributes (HTML-escaped unless prefixed with 'html.').",
  ],
  [
    literal(
      "Render a design variation of the campaign's email or of the sequence step's email instead of the email (from list_campaign_variations or list_sequence_email_variations). Not with variantId. A variation still generating, or one that failed, can't be rendered."
    ),
    "Design variation ID from list_campaign_variations or list_sequence_email_variations (not with variantId).",
  ],
  [
    literal(
      "Render a specific A/B test variant of the campaign or sequence step. On a sequence step whose nodeType is action_ab_test, omit it to render control variant A (needs ab_tests:read, otherwise pass it); copy lives on get_sequence.sequence.emails[].abTest.variants. Passing a sequence variant also needs the ab_tests:read scope, the same scope get_sequence uses to return competing variant copy."
    ),
    "A/B test variant ID for a campaign or sequence step (requires ab_tests:read for sequence steps).",
  ],
  [
    literal(
      "Check a specific A/B test variant of the campaign or sequence step. Required for sequence steps whose nodeType is action_ab_test: those steps have no emailId of their own, and copy lives on get_sequence.sequence.emails[].abTest.variants. Checking a sequence variant also needs the ab_tests:read scope, the same scope get_sequence uses to return competing variant copy."
    ),
    "A/B test variant ID for a campaign or sequence step (required for action_ab_test steps; needs ab_tests:read).",
  ],
  [
    literal(
      'Array of segment filters. Example custom attribute empty check: [{"id":"filter-1","field":"attribute","operator":"is_empty","value":"last_logged_in:"}]. Example Stripe purchase filter: [{"id":"filter-1","field":"stripeProduct","operator":"is","value":"prod_123"}]. Example threshold filter: [{"id":"filter-1","field":"stripeProduct","operator":"at_least","value":"prod_123:3"}]. Example commerce product purchase filter (value is provider:productId since product ids are provider-scoped): [{"id":"filter-1","field":"commerceProduct","operator":"is","value":"api:prod-starter-kit"}]. Example repeat-buyer filter: [{"id":"filter-1","field":"commerceProduct","operator":"at_least","value":"shopify:42:2"}]. Example commerce collection filter (anyone who bought any product in the collection; value is a collection id or handle): [{"id":"filter-1","field":"commerceCollection","operator":"is","value":"skincare"}]. Example trial cancellation filter: [{"id":"filter-1","field":"stripeTrialProduct","operator":"is","value":"prod_123:is_canceled"}]. Example trial end filter: [{"id":"filter-1","field":"stripeTrialProduct","operator":"is","value":"prod_123:end_at:2026-05-26"}]. Example marketing-open filter: [{"id":"filter-1","field":"emailOpened","operator":"is","value":"marketing:all"}]. Example campaign-specific engagement combo: [{"id":"filter-1","field":"emailBounced","operator":"is","value":"campaign:cmp_abc"},{"id":"filter-2","field":"emailBounced","operator":"is_not","value":"campaign:cmp_xyz"}]. Combine them with `filterJoinOperator: "or"` to match any filter.'
    ),
    'Array of segment filters, e.g. [{"id":"f1","field":"attribute","operator":"is_empty","value":"last_logged_in:"}], [{"id":"f2","field":"commerceProduct","operator":"at_least","value":"shopify:42:2"}], or [{"id":"f3","field":"emailOpened","operator":"is","value":"marketing:all"}]. Use `filterJoinOperator: "or"` to match any filter.',
  ],
  [
    literal(
      'Filter field. Use `email` with is/is_not for exact, case-insensitive address matching (allowlists and exclusions) and with contains/not_contains for domain or substring matching. Use `phone` with is_not_empty/is_empty to check whether a subscriber has a phone number, or with starts_with/not_starts_with/contains/not_contains and a digit fragment matched against the stored E.164 number (`+44` for UK numbers, `+1415` for a US area code; spaces and dashes are ignored, and negative operators only match contacts that have a phone). Use `phoneCountry` with is/is_not and ISO 3166-1 alpha-2 codes, comma-separated for several (`GB`, `US,CA`), to match the country derived from the phone number (contacts without a phone never match). Use `smsStatus` (is/is_not one of `subscribed`, `unsubscribed`, `not_subscribed`) for SMS marketing consent. Use `event` for custom subscriber events, `segment` for saved segment membership, `stripeProduct`/`stripeCurrentProduct`/`stripeTrialProduct` for Stripe product-based segments, and `commerceProduct` for products purchased through commerce orders - the value is `provider:productId` (provider one of `shopify`, `woocommerce`, `api`; product ids are provider-scoped), optionally with an order-count threshold (`provider:productId:count`) for at_least/less_than_count; a bare product id matches the id on any provider. Use `commerceCollection` to segment on anyone who bought ANY product in a store collection - the value is the collection id or handle (e.g. `skincare`), optionally provider-prefixed and/or with an order-count threshold (`shopify:skincare:2`); collection membership is resolved from the synced catalog as it stands now, and only Shopify collections and WooCommerce categories are synced. Engagement fields (`emailSent`, `emailDelivered`, `emailOpened`, `emailClicked`, `emailBounced`, `emailComplained`) accept a time range as the value, a specific campaign via `campaign:<campaign_id>`, an email-type scope via `marketing:<timeRange>` (marketing-policy campaign, automation, and Send API traffic) or `transactional:<timeRange>` (transactional-policy sends), or `count:timeRange` (e.g. `10:30d`, `10:all`) with at_least/less_than_count to segment by number of opens/clicks. Use `attribute` with `name:value` for custom attributes; in a workspace with Organizations, names such as `organization.plan`, `organization.role` (owner, admin, member) or `organization.externalId` filter on the contact\'s organization. Push fields: `pushDevice` (is = has, is_not = has no) takes `any`, `web`, `ios`, or `android` and matches active push devices; `pushSent`, `pushDelivered` (displayed on a device), and `pushClicked` take is/is_not with a time range (`30d`, `all`) and ignore test sends. Use `geofence` for visits to places your mobile app watches: value `transition:target:timeRange` (count operators `transition:target:count:timeRange`), where transition is entered, exited or dwelled, target is any, group=<group> or id=<geofenceId>[,<geofenceId>...], and timeRange is <N>d or all, e.g. entered:group=stores:30d or dwelled:id=geo_1:2:90d. For exact historical Poll/NPS respondents, use field `pollResponse`, operator `is`, and a JSON value shaped like {"v":1,"campaignId":"camp_123","blockId":"poll_1","match":{"kind":"answer","value":"loved"}}. For NPS buckets, use match {"kind":"npsBucket","bucket":"promoters"}; bucket may be `promoters`, `passives`, or `detractors`.'
    ),
    'Filter field: `email` (is/is_not exact; contains/not_contains substring), `phone` (E.164 fragment), `phoneCountry` (ISO alpha-2, comma-separated), `smsStatus` (subscribed|unsubscribed|not_subscribed), `event`, `segment`, `stripeProduct`/`stripeCurrentProduct`/`stripeTrialProduct`, `commerceProduct` (`provider:productId[:count]` for shopify|woocommerce|api), `commerceCollection` (`[provider:]handle[:count]`), engagement (`emailSent`/`emailDelivered`/`emailOpened`/`emailClicked`/`emailBounced`/`emailComplained` with timeRange, `campaign:<id>`, `marketing:<timeRange>`, `transactional:<timeRange>`, or `count:timeRange`), `attribute` (`name:value`, including `organization.*`), `pushDevice` (`any|web|ios|android`), `pushSent`/`pushDelivered`/`pushClicked` (`30d|all`), or `pollResponse` (operator `is`, JSON `{"v":1,"campaignId","blockId","match":{"kind":"answer","value"}|{"kind":"npsBucket","bucket":"promoters"|"passives"|"detractors"}}`).',
  ],
  [
    literal(
      "Filter operator. Allowed operators by field: status: is, is_not; phone: is_not_empty, is_empty, starts_with, not_starts_with, contains, not_contains; phoneCountry: is, is_not; smsStatus: is, is_not; tag: contains, not_contains, is_empty, is_not_empty; email: contains, not_contains, is, is_not; emailProvider: is, is_not, is_empty, is_not_empty; added: less_than, more_than; firstName: contains, not_contains, is_empty, is_not_empty; lastName: contains, not_contains, is_empty, is_not_empty; list: is, is_not, is_empty, is_not_empty; emailSent: is, is_not, at_least, less_than_count; emailDelivered: is, is_not, at_least, less_than_count; emailOpened: is, is_not, at_least, less_than_count; emailClicked: is, is_not, at_least, less_than_count; emailBounced: is, is_temporary_bounce, is_permanent_bounce, is_not, at_least, less_than_count; emailComplained: is, is_not, at_least, less_than_count; pushDevice: is, is_not; pushSent: is, is_not; pushDelivered: is, is_not; pushClicked: is, is_not; attribute: is, is_not, is_empty, is_not_empty, gte, lte, gt, lt, contains, not_contains; event: is, is_not, at_least, less_than_count; pollResponse: is; segment: is, is_not; stripeProduct: is, is_not, at_least, less_than_count; stripeCurrentProduct: is, is_not, gte, lte, gt, lt; stripeTrialProduct: is, is_not, gte, lte, gt, lt; commerceProduct: is, is_not, at_least, less_than_count; commerceCollection: is, is_not, at_least, less_than_count; geofence: is, is_not, at_least, less_than_count."
    ),
    "Filter operator by field: status/phoneCountry/smsStatus/segment/push*: is,is_not; email: is,is_not,contains,not_contains; phone: is_empty,is_not_empty,starts_with,not_starts_with,contains,not_contains; tag/firstName/lastName: contains,not_contains,is_empty,is_not_empty; list/emailProvider: is,is_not,is_empty,is_not_empty; added: less_than,more_than; engagement (emailSent/emailDelivered/emailOpened/emailClicked/emailBounced/emailComplained)/event/stripeProduct/commerce*: is,is_not,at_least,less_than_count (emailBounced also is_temporary_bounce,is_permanent_bounce); attribute: is,is_not,is_empty,is_not_empty,gte,lte,gt,lt,contains,not_contains; stripeCurrentProduct/stripeTrialProduct: is,is_not,gte,lte,gt,lt; pollResponse: is.",
  ],
  [
    literal(
      'Filter value. For custom attribute empty checks, use `attributeName:` such as `last_logged_in:`. Array-of-object attributes use wildcard paths such as `history_events[].eventvenue_id:2103`; AND-ing two such positive filters on the same `foo[]` prefix matches one shared element (negative filters like is_not/not_contains/is_empty stay independent). Event examples: `saas.purchase:30d`, `saas.purchase:all`, or `saas.purchase:5:30d` for thresholds. Segment values are segment IDs. Stripe product examples: `prod_123` for bought/didn\'t buy/current/trialing, `prod_123:3` for payment thresholds, `prod_123:is_canceled` for products set to cancel, `prod_123:cancels_at:2026-05-26`, `prod_123:end_at:2026-05-26`, or `prod_123:start_at:7 days ago` for product-scoped dates. Engagement examples: `24h`, `7d`, `30d`, `90d`, `180d`, `all` for rolling time windows (whole hours from `1h` to `8760h` are accepted for windows under a few days), `campaign:<campaign_id>` to scope to a specific sent campaign (use `list_campaigns` to find IDs), `marketing:7d` / `transactional:30d` to scope by email type (marketing includes marketing-policy campaign, automation, and Send API traffic; policy scopes require a send-time policy snapshot, so ambiguous older events remain unscoped; email-type values work with is/is_not and the emailBounced subtype operators, e.g. emailSent is_not `marketing:7d` = no captured marketing email in the last 7 days), or `count:timeRange` like `10:30d` / `2:24h` / `10:all` with at_least/less_than_count operators (e.g. emailClicked at_least `10:all` = clicked 10 or more times ever). For exact historical Poll/NPS respondents, use field `pollResponse`, operator `is`, and a JSON value shaped like {"v":1,"campaignId":"camp_123","blockId":"poll_1","match":{"kind":"answer","value":"loved"}}. For NPS buckets, use match {"kind":"npsBucket","bucket":"promoters"}; bucket may be `promoters`, `passives`, or `detractors`.'
    ),
    "Filter value: attribute empty check `name:`; array wildcard `foo[].bar:val` (AND-ed positive filters on same `foo[]` match one element); events `event:30d|all` or `event:count:30d`; segments use ID; Stripe `prod_123`, `prod_123:count`, `prod_123:is_canceled`, or `prod_123:(start_at|end_at|cancels_at):date`; engagement `1h..8760h`/`7d`/`30d`/`90d`/`180d`/`all`, `campaign:<id>`, `marketing:<window>`, `transactional:<window>`, or `count:window` (e.g. `10:30d`); pollResponse JSON as described on `field`.",
  ],
  [
    literal(
      'Full replacement for the popup\'s content blocks. Fetch the current blocks from get_popup, modify them, and send the complete array - the popup must keep exactly one required email field and one submit button. Blocks render in array order; every block needs a globally unique "id" and a "kind", and "sectionId" ("success" or "error") moves a content block into that screen. Layout groups use { id, kind: "group", label, layout: "stack" | "row" | "grid" | "overlay", columns (1-4), gap (0-64), padding (0-64), overlayColor (hex), overlayPosition ("top" | "center" | "bottom"), overlayShade (0-100), children: [...] }. In Overlay, gap spaces foreground children while the direct image remains the background. Overlay needs exactly one direct image; images inside subgroups only enable Overlay for that subgroup, while zero or multiple direct images fall back to Stack. Groups may nest to three levels; descendants must use the same sectionId as their group, while form-step, success-screen, and error-state remain at the root. Input blocks are kind "form-field": { id, kind: "form-field", fieldType, name, label, placeholder, required, defaultValue, showLabel, width ("full" | "half"), mapsTo, options }. fieldType is one of text, email, phone, number, textarea, select, radio, checkbox, consent, hidden. mapsTo is one of email, firstName, lastName, phone, customAttribute and defaults to customAttribute, which stores the answer under the block\'s "name" as a subscriber custom attribute. select, radio, and checkbox fields require options: [{ value, label, id }] - label and id default to value when omitted. Other kinds and their properties: heading { content, level (1-3), align }, text { content, variant ("paragraph" | "eyebrow" | "caption"), align }, image { src, alt, fit ("cover" | "contain") }, button { text, url, variant, align }, divider {}, spacer { height (8-160) }, custom-html { html, height (40-1200) } - the markup goes in "html", not "content" - feature-grid { features: [{ title, description }], columns }, testimonial { testimonials: [{ quote, name, role }] }, countdown { label, endsAt }, form-step { title, description, blockIds }, submit-button { text, width }, success-screen { heading, message }, error-state { message }. Properties outside a kind\'s list are rejected rather than dropped, so a typo is reported instead of silently saving an empty block. Validation errors name the offending property, for example "blocks[3].children[0].options[0].value".'
    ),
    'Complete replacement popup blocks array (start from get_popup; must keep one required email field and one submit-button). Each block needs unique `id`, `kind`, and optional `sectionId` ("success"|"error"). `group` supports layout "stack"|"row"|"grid"|"overlay" (max 3 nesting levels; overlay needs 1 direct image), `columns`, `gap`, `padding`, `overlayColor`, `overlayPosition`, `overlayShade`, `children`. `form-field` takes `fieldType` (text|email|phone|number|textarea|select|radio|checkbox|consent|hidden), `name`, `label`, `placeholder`, `required`, `defaultValue`, `showLabel`, `width` ("full"|"half"), `mapsTo` (email|firstName|lastName|phone|customAttribute), `options` (`[{value,label,id}]` required for select/radio/checkbox). Other kinds: `heading`, `text`, `image`, `button`, `divider`, `spacer`, `custom-html` (uses `html`), `feature-grid`, `testimonial`, `countdown`, `form-step`, `submit-button`, `success-screen`, `error-state`. Unknown properties are rejected.',
  ],
  [
    literal(
      'Full replacement for the form\'s content blocks. Fetch the current blocks from list_forms, modify them, and send the complete array - the form must keep exactly one required email field and one submit button. Blocks render in array order; every block needs a globally unique "id" and a "kind", and "sectionId" ("success" or "error") moves a content block into that screen. Layout groups use { id, kind: "group", label, layout: "stack" | "row" | "grid" | "overlay", columns (1-4), gap (0-64), padding (0-64), overlayColor (hex), overlayPosition ("top" | "center" | "bottom"), overlayShade (0-100), children: [...] }. In Overlay, gap spaces foreground children while the direct image remains the background. Overlay needs exactly one direct image; images inside subgroups only enable Overlay for that subgroup, while zero or multiple direct images fall back to Stack. Groups may nest to three levels; descendants must use the same sectionId as their group, while form-step, success-screen, and error-state remain at the root. Input blocks are kind "form-field": { id, kind: "form-field", fieldType, name, label, placeholder, required, defaultValue, showLabel, width ("full" | "half"), mapsTo, options }. fieldType is one of text, email, phone, number, textarea, select, radio, checkbox, consent, hidden. mapsTo is one of email, firstName, lastName, phone, customAttribute and defaults to customAttribute, which stores the answer under the block\'s "name" as a subscriber custom attribute (name must start with a letter and may contain letters, digits, "_", ".", "-"). select, radio, and checkbox fields require options: [{ value, label, id }] - label and id default to value when omitted. A hidden field with a defaultValue always stores that server-owned value and ignores whatever the page posts; a hidden field with an empty defaultValue stores the value the page submits. Other kinds and their properties: heading { content, level (1-3), align }, text { content, variant ("paragraph" | "eyebrow" | "caption"), align }, image { src, alt, fit ("cover" | "contain") }, button { text, url, variant, align }, divider {}, spacer { height (8-160) }, custom-html { html, height (40-1200) } - the markup goes in "html", not "content" - feature-grid { features: [{ title, description }], columns }, testimonial { testimonials: [{ quote, name, role }] }, countdown { label, endsAt }, form-step { title, description, blockIds }, submit-button { text, width }, success-screen { heading, message }, error-state { message }. Properties outside a kind\'s list are rejected rather than dropped, so a typo is reported instead of silently saving an empty block. Validation errors name the offending property, for example "blocks[3].children[0].options[0].value".'
    ),
    "Complete replacement form blocks array (start from list_forms; must keep one required email field and one submit-button). Same block kinds, layout `group` (max 3 levels), `sectionId`, and `form-field` schema as popups; hidden fields with non-empty `defaultValue` store that server-owned value, while empty `defaultValue` accepts the posted value. Custom attribute names must start with a letter and use letters, digits, `_`, `.`, or `-`. Unknown properties are rejected.",
  ],
  [
    literal(
      'Scratch-to-reveal reward. When enabled the popup opens on a scratch card: the visitor scratches (or taps "Tap to reveal") to see a public teaser, clicks Claim, enters their email, and only then sees the reward. { "enabled": true, "value": "10% off your first order" (required when enabled, max 120, private), "code": "WELCOME10" (optional, letters/numbers/-/_, max 64, private), "heading": "Try your luck", "subheading": "Scratch below to see what you win", "teaserEyebrow": "You\'ve got a", "teaser": "Mystery discount", "claimText": "Claim", "coverText": "Scratch here", "coverStyle": "gold" | "silver" | "rose-gold" | "holographic" | "accent" | "custom", "coverColor": "#rrggbb" (used by custom), "coverTextColor": "#rrggbb" | null, "coverPattern": "sheen" | "sparkle" | "plain", "coverImageUrl": "https://..." | null (needs CORS headers, otherwise the foil shows), "prizeBackgroundColor": "#rrggbb" | null, "prizeTextColor": "#rrggbb" | null, "cardRadius": 0-32 }. value and code never appear in the embed script; a successful submit returns them and saves them on the subscriber as the `discount` attribute, so welcome emails can use {{discount.value}} and {{discount.code}} (a create-discount step in the same sequence takes precedence). A `discount` attribute the contact already has from another source is never overwritten. Rejected while enabled: an empty value, a redirect after submission (send redirectUrl ""), the floating-bar presentation, and form fields named `discount`. Merged into the current reward.'
    ),
    'Scratch-to-reveal reward (merged into current reward): `{ enabled, value (required when enabled, max 120, private), code (optional, max 64, private), heading, subheading, teaserEyebrow, teaser, claimText, coverText, coverStyle ("gold"|"silver"|"rose-gold"|"holographic"|"accent"|"custom"), coverColor, coverTextColor, coverPattern ("sheen"|"sparkle"|"plain"), coverImageUrl, prizeBackgroundColor, prizeTextColor, cardRadius (0-32) }`. Saved on submit as subscriber `discount` (`{{discount.value}}`, `{{discount.code}}`) without overwriting existing values. Rejected while enabled: empty `value`, non-empty `redirectUrl`, floating-bar presentation, or a form field named `discount`.',
  ],
  [
    literal(
      "Optional explicit auto-stop condition, re-evaluated before every step including the first one. Use { type: 'has_tag', value: 'customer' } to end the sequence when a subscriber gets a tag, { type: 'entered_segment', value: 'segment_123' } when they enter a segment, { type: 'added_to_list', value: 'list_123' } when they join a list, { type: 'field_changed', value: 'plan' } when a subscriber field changes, { type: 'event_received', value: 'onboarding.completed' } when an event is tracked, or { type: 'none', value: null } for no auto-stop. The negative forms are audience guards rather than lifecycle stops: { type: 'does_not_have_tag', value: 'allowlist' } and { type: 'removed_from_list', value: 'list_123' } cancel the run before any step sends unless the subscriber carries that tag or list membership. That is how you restrict a live event or segment trigger to a chosen set of contacts without editing the graph, for example for a first pass on a production trigger or a phased rollout. Guarded-out contacts still enroll and are then cancelled at the trigger node, so they appear as cancellations there rather than in the active or waiting enrollment counts. Clearing the guard does not retry them: nothing re-enrolls them, so they only receive the sequence if the trigger fires for them again, which one-shot triggers never do, and on the one_time enrollment mode a repeated trigger is ignored too because enrollment is blocked by the existence of any earlier run rather than by its outcome. Guard a duplicate sequence and leave the real one ungated, or enroll the missed contacts afterwards with enroll_subscribers_in_sequence, which skips the one_time check."
    ),
    "Optional auto-stop condition, re-evaluated before every step: `{ type: 'has_tag'|'entered_segment'|'added_to_list'|'field_changed'|'event_received'|'goal_met'|'none', value }`. Negative forms (`does_not_have_tag`, `removed_from_list`) act as audience guards that cancel runs at entry for non-matching contacts; clearing a guard does not re-enroll previously cancelled contacts (use `enroll_subscribers_in_sequence` or guard a duplicate sequence).",
  ],
  [
    literal(
      "Update the sequence auto-stop condition, which is re-evaluated before every step including the first one. Example: { type: 'has_tag', value: 'customer' } ends the sequence when the subscriber has that tag. Use { type: 'entered_segment', value: 'segment_123' } to stop when they enter a segment, { type: 'field_changed', value: 'plan' } to stop when a subscriber field changes, { type: 'added_to_list', value: 'list_123' } to stop when they join a list, or { type: 'none', value: null } to clear it. The negative forms are audience guards rather than lifecycle stops: { type: 'does_not_have_tag', value: 'allowlist' } and { type: 'removed_from_list', value: 'list_123' } cancel the run before any step sends unless the subscriber carries that tag or list membership. That is how you restrict a live event or segment trigger to a chosen set of contacts without editing the graph, for example for a first pass on a production trigger or a phased rollout. Guarded-out contacts still enroll and are then cancelled at the trigger node, so they appear as cancellations there rather than in the active or waiting enrollment counts. Clearing the guard does not retry them: nothing re-enrolls them, so they only receive the sequence if the trigger fires for them again, which one-shot triggers never do, and on the one_time enrollment mode a repeated trigger is ignored too because enrollment is blocked by the existence of any earlier run rather than by its outcome. Guard a duplicate sequence and leave the real one ungated, or enroll the missed contacts afterwards with enroll_subscribers_in_sequence, which skips the one_time check."
    ),
    "Update the sequence auto-stop condition, re-evaluated before every step: `{ type: 'has_tag'|'entered_segment'|'added_to_list'|'field_changed'|'event_received'|'goal_met'|'none', value }`. Negative forms (`does_not_have_tag`, `removed_from_list`) act as entry audience guards; clearing a guard does not re-enroll cancelled contacts (use `enroll_subscribers_in_sequence` or guard a duplicate sequence).",
  ],
  [
    literal(
      "Stop condition type. has_tag, added_to_list and entered_segment read the subscriber's current state before every step: the run stops at the next step whenever they have the tag, are in the list or match the segment, including when that was already true at entry. field_changed stops once the field differs from its value at entry. event_received only counts events received after enrollment - the enrolling event and earlier history never satisfy the stop. does_not_have_tag and removed_from_list stop the run whenever the subscriber lacks that tag or list membership, so they act as a required-tag or required-list allowlist for everyone the trigger enrolls."
    ),
    "Stop condition type: has_tag/added_to_list/entered_segment check current state before each step; field_changed stops when value differs from entry; event_received matches only post-enrollment events; goal_met checks credit to this run for any, default-revenue or a sequence goal ID on update; does_not_have_tag/removed_from_list act as required-membership entry guards.",
  ],
  [
    literal(
      "Trigger type: contact_added, tag_added, segment_entered, segment_exited, field_changed, event_received, inbound_webhook, inactivity, frequency, or manual. segment_exited enrolls active contacts who stop matching the segment (unsubscribing or bouncing does not count), from activation onward. field_changed enrolls contacts whenever a custom attribute actually changes (writing the same value again does not re-trigger); supports any_change (default), equals, not_equals, one_of (multiple target values), contains, not_contains, greater_than, less_than, plus optional fieldFromValue. manual never enrolls anyone automatically: use it with keyDates and waitUntilKeyDate steps for one-time countdown campaigns (Black Friday, launches) and enroll the audience with enroll_sequence_audience once the sequence is enabled. Defaults to contact_added for a blank dashboard-compatible draft. For customer lifecycle state (customer, trial, past-due, cancelled, churned, refunded, visited-payment-page) prefer tag_added on the tag over the matching saas.* event: the tag is the contact's current state, also covers contacts imported or tagged by hand, and removing it ends the run (the default stop). These tags start sequences only when the company's sync rules add them, so check get_sync_rules first and ask the user before turning the preset on. Keep event_received when an email needs that occurrence's data (e.g. {{event.hostedInvoiceUrl}}) or must run once per occurrence."
    ),
    "Trigger type (default contact_added): contact_added, tag_added, segment_entered, segment_exited, field_changed (custom attribute change with any_change|equals|not_equals|one_of|contains|not_contains|greater_than|less_than + optional fieldFromValue), event_received, inbound_webhook, inactivity, frequency, or manual (use with keyDates/waitUntilKeyDate + enroll_sequence_audience). For lifecycle states (customer, trial, past-due, cancelled, churned, refunded, visited-payment-page) prefer tag_added (check get_sync_rules first); keep event_received when emails need occurrence data like {{event.hostedInvoiceUrl}}.",
  ],
  [
    literal(
      "Optional send window for every email step in the sequence. This is not Send Time Optimization: it is a shared allowed-hours gate, not per-subscriber predicted send times. STO is campaign-only (list_campaigns, get_campaign, update_campaign, schedule_campaign). When set, email actions that become due outside the window wait until the next allowed local time. Omit days to allow every day. Changing the window does not move contacts already waiting on a delay step - they keep their existing wait time, and narrowing the window can defer them to the next allowed day. Call realign_sequence_enrollments after the change to pull those waits back to the new opening."
    ),
    "Optional allowed-hours gate for sequence emails (not campaign Send Time Optimization). Due emails outside the window wait for the next allowed local time; omit days for all days. Call realign_sequence_enrollments after changing to adjust waiting contacts.",
  ],
  [
    literal(
      "How subscribers are routed. 'condition' (default) evaluates each branch's conditionType in order. 'random' assigns each subscriber a path by percentage when they reach the node, which is how you build a concurrent A/B split inside a sequence - for example testing two abandoned-cart offers against each other at the same time instead of running them one after another. Random splits require randomPercentages, omit conditionType and condition-specific fields on every branch, and must not define an else path. To A/B test the content of a single existing email step instead of branching the flow, use create_ab_test with automationNodeId, which tracks variants and picks a winner for you."
    ),
    "Routing mode: 'condition' (default, evaluates branch conditionType in order) or 'random' (concurrent percentage split requiring randomPercentages, no condition fields, no else path). For single-email content A/B tests, use create_ab_test with automationNodeId.",
  ],
  [
    literal(
      "Config for advanced nodeType steps. Required fields depend on nodeType: action_add_tag and action_remove_tag need tagId or tagName; action_add_to_list and action_remove_from_list need listId; action_update_attributes uses the Update Subscriber fields (firstName, lastName, status, customAttributeUpdates) and may use trigger-event merge tags; logic_wait_for_event needs eventName plus optional timeoutDays and timeoutAction; logic_wait_until needs conditions, optional conditionLogic/timeout/timeoutAction; logic_condition needs conditionType plus that condition's resource field; action_webhook needs an HTTPS url plus optional method, headers, body, resultKey, and onError; action_ai generates short per-contact fragments (a sentence or two each) that later email steps insert with {{ai.KEY.field}} merge tags, not whole emails, and needs prompt, resultKey, and outputFields plus optional includeTags, includeEventProperties, includeRecentEvents, recentEventLimit, includeAttributes, and onError; logic_delay uses delayDays/delayHours/delayMinutes. Fields that do not apply to the node type are dropped."
    ),
    "Config by nodeType: action_add_tag/action_remove_tag (tagId|tagName); action_add_to_list/action_remove_from_list (listId); action_update_attributes (firstName,lastName,status,customAttributeUpdates); logic_wait_for_event (eventName, timeoutDays?, timeoutAction?); logic_wait_until (conditions, conditionLogic?, timeout?, timeoutAction?); logic_condition (conditionType + resource); action_webhook (https url, method?, headers?, body?, resultKey?, onError?); action_ai (prompt, resultKey, outputFields -> {{ai.KEY.field}}); logic_delay (delayDays/Hours/Minutes). Unrelated fields are dropped.",
  ],
  [
    literal(
      'Discount configuration for create_discount steps. Same shape as create_sequence steps. The code is minted per subscriber at run time and reaches every later email in the same sequence as {{discount.code}}. Also available: {{discount.value}} (pre-formatted, e.g. "20% off" or "$10 off"), {{discount.percentOff}}, {{discount.amountOff}}, {{discount.currency}}, and {{date.discount.expiresAt}} (locale-formatted expiry). Present the code with a { "type": "discount-code", "code": "{{discount.code}}", "label": "Your discount code" } block, or inline {{discount.code}} in any text block. These tags resolve only in emails downstream of the discount step; render_email substitutes a clearly fake sample code so the email can be previewed before anyone is enrolled, and lists anything it could not resolve under unresolvedMergeTags.'
    ),
    "Discount config for create_discount steps (same shape as create_sequence). Mints a per-subscriber code exposed downstream as {{discount.code}}, {{discount.value}}, {{discount.percentOff}}, {{discount.amountOff}}, {{discount.currency}}, and {{date.discount.expiresAt}}; render with a discount-code block or inline merge tags.",
  ],
  [
    literal(
      "Type-aware patch for the existing node. Start from get_sequence.sequence.nodes[].config. For logic_delay, set exactly one of delay ({ days, hours, minutes }), delayMs, waitUntil, or waitUntilWeekday ({ day, startTime, endTime, timezone, timezoneSource, minimumWait } - hold until the next weekday window; timezoneSource 'subscriber' uses each contact's timezone; minimumWait { days, hours, minutes } waits at least that long first; waitUntilWeekday replaces the whole wait, so resend timezoneSource and minimumWait); optional label is also accepted. For action_email, use name/label, subject, previewText, html/htmlContent or blocks, emailPreset, emailTheme (per-email colors/typography/layout override - patch { colors: { background: '#ffffff' } } to repaint one step without touching the company default, or null to inherit it again), isTransactional, attachments ([{ filename, path }] URL-backed files fetched at send time; path may use {{event.*}} from the enrollment event; [] removes them), and sender/reply identity fields. For action_sms, use text, blocks, imageUrls, label, or ineligibleAction. For action_push, use title, body, url, imageUrl, iconUrl, platforms, label, ineligibleAction, or localizations (the step's versions in the workspace's other languages; the whole list is replaced, so start from the stored one; translate_push_content writes them with AI). For action_in_app, use the in-app step fields (format, title, body, buttons, style...); a custom HTML message takes format:'html' with html (the document, Braze Liquid converted) and showCloseButton. A placement item takes kind:'placement' with placement (the placement key), priority (high, medium or low) and layout (card, banner or hero). Other node types accept their editable config keys. For an existing random logic_branch, randomPercentages may be updated with one non-negative value per branch summing to 100. splitMode cannot be converted in place because condition and random splits have different graph topology; build a new random split with insert_sequence_step. Managed IDs, nodeType conversion, and branch path IDs/count are not editable here; use edit_sequence_graph for topology. Webhook header patches are merged, and redacted values from get_sequence must be omitted or replaced with a real new value. For action_email: Replacing a step's blocks keeps that step's existing Style > Format rather than the company default: a step that already had a logo or footer gets them back even if you omit them, and every block added that way is listed in the response `warnings`. Pass `emailPreset` to change the format. A step whose stored content is a single raw HTML block has no format, so replacing it with another single raw HTML block is stored exactly as sent; replacing it with native blocks converts the step and does add a footer."
    ),
    "Type-aware node patch (start from get_sequence.sequence.nodes[].config). logic_delay: one of delay, delayMs, waitUntil, or waitUntilWeekday (resend timezoneSource/minimumWait on update), plus optional label. action_email: name/label, subject, previewText, html/htmlContent or blocks (keeps step's existing Style > Format unless emailPreset is passed), emailPreset, emailTheme (partial override or null), isTransactional, attachments ([{filename,path}] or []), sender/reply fields. action_sms: text, blocks, imageUrls, label, ineligibleAction. action_push: title, body, url, imageUrl, iconUrl, platforms, label, ineligibleAction, localizations. action_in_app: format, title, body, buttons, style, html/showCloseButton, or kind:'placement' fields. Random logic_branch: randomPercentages summing to 100 (splitMode cannot change in place; use insert_sequence_step). Topology changes use move_sequence_step, duplicate_sequence_step, delete_sequence_step, or replace_sequence_paths. Webhook headers merge; omit or replace redacted values.",
  ],
  [
    literal(
      "Visual theme override for this step's linked email only; the company-wide default is left untouched, as is every other email. Partial update: the patch merges into this email's current theme, so `{ colors: { background: '#f3f4f6' } }` repaints the outer canvas and keeps its fonts, spacing, and other colors; use colors.content for the inner card and colors.surface for nested cards. A step with no override merges into the company theme rather than the platform preset. Pass null to drop the override so the step follows the company theme again. Numeric values are clamped to supported ranges. Use update_company to change the account-wide default instead."
    ),
    "Per-email visual theme override (partial merge into this step's or company's theme; pass null to inherit company theme). Use colors.background for outer canvas, colors.content for inner card, colors.surface for nested cards. Use update_company for workspace defaults.",
  ],
  [
    literal(
      '"fixed" (default) keeps the content in a column of contentWidth; "fluid" runs it the full width of the reader\'s window, like an email written in Gmail or Apple Mail, with no fixed-width Outlook table. A fluid email sits on the left (buttons, the logo and footers too), and image blocks keep the size contentWidth gives them instead of stretching (an image with no align of its own sits on the left). Phones show the email full width either way.'
    ),
    '"fixed" (default) centers content in contentWidth; "fluid" runs full window width left-aligned with no fixed-width Outlook table (phones are full width either way).',
  ],
  [
    literal(
      "Email HTML content. Mutually exclusive with `blocks`. Use this for imported provider campaigns. Raw HTML is stored as one opaque block. Sequenzy preserves that markup but does not add a company logo, branded native sections, or theme-driven block design. Use blocks for editor-native design, or a drafting prompt when you want Sequenzy to compose a new branded email. Merge tags resolve in this content but are always HTML-escaped; prefix a tag with 'html.' - e.g. {{html.subscriber.body_html}} - to insert a trusted subscriber attribute or variable holding prebuilt HTML unescaped. Injected HTML is sanitized (scripts, event handlers, and dangerous URLs stripped), must be final HTML, and renders raw only in HTML text position, never inside attributes."
    ),
    "Raw email HTML (mutually exclusive with `blocks`; stored as one opaque block without added logo/theme chrome; prefer `blocks` or a drafting prompt for native branded emails). Merge tags are HTML-escaped unless prefixed `html.` (sanitized, text-position only).",
  ],
  [
    literal(
      "Email HTML content. Mutually exclusive with `blocks`. Use this for imported provider templates. Raw HTML is stored as one opaque block. Sequenzy preserves that markup but does not add a company logo, branded native sections, or theme-driven block design. Use blocks for editor-native design, or a drafting prompt when you want Sequenzy to compose a new branded email. Merge tags resolve in this content but are always HTML-escaped; prefix a tag with 'html.' - e.g. {{html.subscriber.body_html}} - to insert a trusted subscriber attribute or variable holding prebuilt HTML unescaped. Injected HTML is sanitized (scripts, event handlers, and dangerous URLs stripped), must be final HTML, and renders raw only in HTML text position, never inside attributes."
    ),
    "Raw template HTML (mutually exclusive with `blocks`; stored as one opaque block without added logo/theme chrome; prefer `blocks` or a drafting prompt for native branded emails). Merge tags are HTML-escaped unless prefixed `html.` (sanitized, text-position only).",
  ],
  [
    literal(
      "Email HTML content. Mutually exclusive with `blocks`. Raw HTML is stored as one opaque block. Sequenzy preserves that markup but does not add a company logo, branded native sections, or theme-driven block design. Use blocks for editor-native design, or a drafting prompt when you want Sequenzy to compose a new branded email. Merge tags resolve in this content but are always HTML-escaped; prefix a tag with 'html.' - e.g. {{html.subscriber.body_html}} - to insert a trusted subscriber attribute or variable holding prebuilt HTML unescaped. Injected HTML is sanitized (scripts, event handlers, and dangerous URLs stripped), must be final HTML, and renders raw only in HTML text position, never inside attributes."
    ),
    "Raw email HTML (mutually exclusive with `blocks`; stored as one opaque block without added logo/theme chrome; prefer `blocks` or a drafting prompt for native branded emails). Merge tags are HTML-escaped unless prefixed `html.` (sanitized, text-position only).",
  ],
  [
    literal(
      "Per-email Style > Format for native Sequenzy blocks, including emails with supported custom HTML blocks. Use minimal for a direct text-forward note without the company logo and with the simple footer, or branded for branded chrome. This does not change the company-wide default and is not `style`, which is a prompt-generation hint valid only with `prompt`. Not a lossless toggle: minimal deletes standalone logo blocks, so switching back to branded generates a new logo block with a new id and the company name as alt text - send the authored logo block in `blocks` alongside the branded update to keep it. A standalone raw HTML email does not support this field, and emailPreset must not be combined with html."
    ),
    "Per-email native-block format (`minimal` for text-forward without logo, `branded` for branded chrome; mutually exclusive with `html`, distinct from prompt `style`). Switching to `minimal` deletes standalone logo blocks; resend the logo block if switching back.",
  ],
  [
    literal(
      "For an action_email node with native Sequenzy blocks, set the linked email's per-email Style > Format. Native block emails may include supported custom HTML blocks. Use minimal for a direct text-forward note without the company logo and with the simple footer, or branded to restore branded chrome. This does not change the company-wide default. Not a lossless toggle: minimal deletes standalone logo blocks, so switching back to branded generates a new logo block with a new id and the company name as alt text - send the authored logo block in `blocks` alongside the branded update to keep it. A standalone raw HTML email does not support this field, and emailPreset must not be combined with html/htmlContent."
    ),
    "Per-email native-block format (`minimal` without logo, `branded` with chrome; mutually exclusive with `html`/`htmlContent`). Switching to `minimal` deletes standalone logo blocks; resend the logo block if switching back.",
  ],
  [
    literal(
      "Complete Sequenzy landing page content JSON. Use this when replacing the page structure. The content must be the editor-compatible landing page schema with version, template, seo, theme, and blocks. Landing pages must include exactly one footer block and at most one form block. Each block carries a `slot`, and slots render in order: `top` (full-width band above the hero, for announcement bars or banner images), `hero`, `form` (the card beside the hero), `body`, `footer`. A `video` block embeds a pasted YouTube URL with `url`, `title`, and an optional `aspectRatio` of 16:9, 4:3, 1:1, or 9:16 - other providers and direct video files are not supported. Button and pricing CTA URLs accept an external https URL or an in-page anchor: `#form` scrolls to the page's form block, `#section-<sectionId>` and `#block-<blockId>` scroll to any section or block, and `#top` returns to the top. Anchor CTAs stay in the same tab, so one form plus repeated CTAs is the way to build a single opt-in page. Scroll reveal is set on `theme`: `sectionAnimation` is one of none, fade, slide-up, zoom-in (default none) and `sectionAnimationSpeed` is one of slow, normal, fast (default normal). The reveal plays on the published page and is skipped for visitors who prefer reduced motion."
    ),
    "Complete landing page JSON (`version`, `template`, `seo`, `theme`, `blocks`; exactly 1 footer, at most 1 form). Blocks use ordered slots: `top`, `hero`, `form`, `body`, `footer`. `video` supports YouTube `url`, `title`, and `aspectRatio` (16:9|4:3|1:1|9:16). CTA URLs accept https URLs or `#form`, `#section-<id>`, `#block-<id>`, `#top`. `theme` supports `sectionAnimation` (none|fade|slide-up|zoom-in) and `sectionAnimationSpeed` (slow|normal|fast).",
  ],
  [
    literal(
      "Use `styles` for per-block background, background opacity, text color, padding, border radius, border width, and border color. Recolor body copy with `styles.textColor` (or the top-level `textColor` alias), not with an inline `style` on `<p>` or `<span>`. Top-level style aliases such as `backgroundColor`, `backgroundOpacity`, `textColor`, `textAlign`, `borderColor`, `borderWidth`, and `borderRadius` are also accepted and saved under `styles`."
    ),
    "Use `styles` (or top-level aliases `backgroundColor`, `backgroundOpacity`, `textColor`, `textAlign`, `borderColor`, `borderWidth`, `borderRadius`) for per-block styling instead of inline `<p>`/`<span>` styles.",
  ],
  [
    literal(
      "Raw HTML is stored as one opaque block. Sequenzy preserves that markup but does not add a company logo, branded native sections, or theme-driven block design. Use blocks for editor-native design, or a drafting prompt when you want Sequenzy to compose a new branded email. Merge tags resolve in this content but are always HTML-escaped; prefix a tag with 'html.' - e.g. {{html.subscriber.body_html}} - to insert a trusted subscriber attribute or variable holding prebuilt HTML unescaped. Injected HTML is sanitized (scripts, event handlers, and dangerous URLs stripped), must be final HTML, and renders raw only in HTML text position, never inside attributes."
    ),
    "Stored as one raw HTML block without added logo/theme chrome; prefer `blocks` or a drafting prompt for native branded emails. Merge tags are HTML-escaped unless prefixed `html.` (sanitized, text-position only).",
  ],
  [
    literal(
      "Per-email Style > Format for native Sequenzy blocks, including emails that contain supported custom HTML blocks. Minimal removes the company logo and uses the simple footer; branded restores the branded chrome. Does not change the company default. Not a lossless toggle: minimal deletes standalone logo blocks, so switching back to branded generates a new logo block with a new id and the company name as alt text - send the authored logo block in `blocks` alongside the branded update to keep it. Not supported when the entire email is standalone raw HTML and must not be combined with html/htmlContent."
    ),
    "Per-email native-block format (`minimal` removes logo, `branded` restores chrome; mutually exclusive with `html`/`htmlContent`). Switching to `minimal` deletes standalone logo blocks; resend the logo block if switching back.",
  ],
  [
    literal(
      "Replacing a step's blocks keeps that step's existing Style > Format rather than the company default: a step that already had a logo or footer gets them back even if you omit them, and every block added that way is listed in the response `warnings`. Pass `emailPreset` to change the format. A step whose stored content is a single raw HTML block has no format, so replacing it with another single raw HTML block is stored exactly as sent; replacing it with native blocks converts the step and does add a footer."
    ),
    "Replacing blocks preserves the step's current Style > Format (added blocks appear in `warnings`; pass `emailPreset` to change it). Raw HTML steps keep raw HTML when replaced with raw HTML.",
  ],
  [
    literal(
      "Display name for the Reply-To address. Requires replyTo; omit it when using replyProfileId, which already carries its own display name. An address carries one Reply-To name company-wide: if replyTo already has a saved profile under a different name, that saved name is kept and the response `warnings` array says so. Rename it with update_sender_profile (type 'reply') to change it everywhere."
    ),
    "Reply-To display name (requires `replyTo`; omit with `replyProfileId`). One saved name per address company-wide; rename via `update_sender_profile`.",
  ],
  [
    literal(
      "Sequence re-entry mode. The default 'unlimited' allows another run after the previous run ends. Triggers during a run are ignored, and frequency triggers enroll each contact once. For a tag_added drip, choose 'one_time' to prevent a repeated tag from restarting the series, even if the earlier run ended early. Use 'matching_field' to limit active runs to one per event field value. It requires every trigger to be event_received or inbound_webhook. A single ecommerce.back_in_stock or ecommerce.replenishment_due event defaults to 'matching_field' so each product is notified separately. Multiple triggers default to 'unlimited'. Change this later with update_sequence."
    ),
    "'unlimited' allows re-entry after a run ends (default for multiple triggers). 'one_time' enrolls once ever, useful for tag_added drips. 'matching_field' limits active runs per field value and requires every trigger to be event_received or inbound_webhook. It is the default only for a lone ecommerce.back_in_stock or ecommerce.replenishment_due event.",
  ],
  [
    literal(
      "Campaign audience, saved on the draft. Omit to leave targeting unset and set it later with `update_campaign` or `schedule_campaign`. Examples: {type:'all'}, {type:'lists', listIds:['list_123']}, {type:'segment', segmentId:'seg_123'}, {type:'filtered', filters:[...], filterJoinOperator:'and'}, or {type:'rules', include:[{type:'lists', listIds:['list_123']}], exclude:[{type:'segments', segmentIds:['seg_123']}]}. Use this to send straight to a list without creating a segment first. Mutually exclusive with `segmentId` and `listIds`."
    ),
    "Campaign audience (`all`, `lists`, `segment`, `filtered`, or `rules` with `include`/`exclude`). Mutually exclusive with `segmentId` and `listIds`.",
  ],
  [
    literal(
      "Audience shape. all = every active subscriber; lists = subscribers on any of listIds; segment = one saved segment; filtered = ad-hoc subscriber filters; rules = combined include/exclude rules."
    ),
    "Audience shape: all, lists, segment, filtered, or rules (include/exclude).",
  ],
  [
    literal(
      "Include rules. Required when type is 'rules'; an include rule or explicit includedSubscriberIds are needed to schedule. Each rule is {type:'all'} | {type:'lists', listIds:[...]} | {type:'segments', segmentIds:[...]} | {type:'filtered', filters:[...]}."
    ),
    "Include rules for type 'rules': {type:'all'|'lists'|'segments'|'filtered', ...}.",
  ],
  [
    literal(
      "Individual contacts to exclude from the audience. Explicit includedSubscriberIds override exclusions; remove a contact from that array to exclude it from a frozen group."
    ),
    "Subscriber IDs to exclude (overridden by includedSubscriberIds).",
  ],
  [
    literal(
      "Files attached to every recipient's email, including CC/BCC copies and test sends: up to 10 files and 5MB in total. Each item has a filename plus Base64 `content` or a public `path` URL. Inline images (contentId) are not supported on campaigns. If a file cannot be fetched or is too large when sending starts, nothing is sent and the campaign returns to draft."
    ),
    "Up to 10 attachments (5MB total; filename + Base64 `content` or public `path` URL; no inline contentId). Fetch/size failures return the campaign to draft.",
  ],
];

/**
 * Tools whose `blocks` point at create_template's `blocks` guidance instead of
 * repeating it; create_template carries the single canonical copy on OpenAI.
 */
export const OPENAI_SHARED_BLOCK_GUIDANCE_TOOLS: ReadonlySet<string> = new Set([
  "add_ab_test_variant",
  "create_ab_test",
  "create_campaign",
  "create_campaign_variation",
  "create_email_component",
  "create_sequence",
  "create_transactional_email",
  "insert_sequence_step",
  "preview_default_email_component",
  "set_default_email_component",
  "set_template_localization",
  "update_ab_test_variant",
  "update_campaign",
  "update_campaign_variation",
  "update_email_component",
  "update_sequence",
  "update_template",
  "update_transactional_email",
]);

const SHARED_GUIDANCE_POINTER =
  " The rest of the block guidance (merge tags, conditions, button colors, polls, images, video, and core examples) is the same as for the `blocks` field of create_template; call `get_email_block_schema` for any block type's fields.";

const REPEATED_GUIDANCE_POINTER =
  " The rest of the block guidance (merge tags, conditions, button colors, polls, images, video, and core examples) is the same as for the first `blocks` field in this tool; call `get_email_block_schema` for any block type's fields.";

/**
 * Lists `guidance` (the OpenAI text of emailBlockGuidanceHint) once: in full
 * on the first `blocks` field of a main authoring tool, as a pointer
 * everywhere else. Only description text changes.
 */
export function shareOpenAiBlockGuidance<T>(
  toolName: string,
  schema: T,
  guidance: string
): T {
  let seen = OPENAI_SHARED_BLOCK_GUIDANCE_TOOLS.has(toolName);
  const pointer = seen ? SHARED_GUIDANCE_POINTER : REPEATED_GUIDANCE_POINTER;

  const visit = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (!value.includes(guidance)) return value;
      if (!seen) {
        seen = true;
        return value;
      }
      return value.replace(guidance, () => pointer);
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, visit(nested)])
    );
  };

  return visit(schema) as T;
}

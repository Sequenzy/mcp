import { buildSequenzyAppUrls } from "../../app-urls.js";
import {
  apiRequest,
  getSelectedCompanyId,
  setSelectedCompanyId,
} from "../../runtime.js";
import { sendUpdateCompany } from "../company-update.js";
import {
  buildCreateCompanyBody,
  buildUpdateTrackingSettingsBody,
  isRecord,
  optionalString,
  requiredString,
  resolveCompanyIdForAppUrls,
  resolveRequiredCompanyId,
} from "../internal.js";

/**
 * Company IDs from an account payload, or `null` when the payload does not
 * carry a company list at all. The distinction matters: an empty list means
 * the key can reach no companies, while a missing list means the response
 * shape is unexpected and no selection should be discarded because of it.
 */
function readCompanyIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  return value.flatMap((entry) =>
    isRecord(entry) && typeof entry.id === "string" ? [entry.id] : []
  );
}

const NOTIFICATION_MODES_BY_EVENT = {
  new_subscriber: ["off", "instant", "daily"],
  form_submitted: ["off", "instant"],
  campaign_completed: ["off", "instant"],
  weekly_report: ["off", "weekly"],
  account_health: ["off", "instant"],
} as const;

function validateNotificationPreferences(value: unknown): void {
  if (!Array.isArray(value)) {
    return;
  }

  for (const preference of value) {
    if (!isRecord(preference)) {
      continue;
    }
    const event = preference.event;
    const mode = preference.mode;
    if (
      typeof event !== "string" ||
      typeof mode !== "string" ||
      !Object.prototype.hasOwnProperty.call(NOTIFICATION_MODES_BY_EVENT, event)
    ) {
      continue;
    }

    const supportedModes = NOTIFICATION_MODES_BY_EVENT[
      event as keyof typeof NOTIFICATION_MODES_BY_EVENT
    ] as readonly string[];
    if (!supportedModes.includes(mode)) {
      throw new Error(
        `Invalid mode "${mode}" for ${event}. Use one of: ${supportedModes.join(", ")}.`
      );
    }
  }
}

export async function handleAccountTools(
  name: string,
  args: Record<string, unknown>
): Promise<{ handled: boolean; result: unknown }> {
  let result: unknown;

  switch (name) {
    case "discover_marketo_migration": {
      const credential = requiredString(name, args, "credential");
      result = await apiRequest(
        "POST",
        "/api/v1/migrations/marketo",
        { credential },
        args.companyId as string | undefined
      );
      break;
    }
    case "get_migration_run":
    case "approve_migration_plan":
    case "start_migration":
    case "cancel_migration": {
      const runId = requiredString(name, args, "runId");
      if (!/^[a-zA-Z0-9_-]+$/.test(runId))
        throw new Error("Invalid migration run ID");
      const read = name === "get_migration_run";
      if (!read && args.confirm !== true)
        throw new Error("Explicit confirmation is required");
      const path = {
        get_migration_run: "",
        approve_migration_plan: "/approve-plan",
        start_migration: "/start",
        cancel_migration: "/cancel",
      }[name];
      const { resourceIds, resourceOptions } = args;
      const reviewedAt =
        name === "approve_migration_plan" || name === "start_migration"
          ? requiredString(name, args, "reviewedAt")
          : undefined;
      if (
        name === "approve_migration_plan" &&
        (!Array.isArray(resourceIds) ||
          !resourceIds.length ||
          !resourceIds.every((id) => typeof id === "string" && id.trim()))
      )
        throw new Error("Select at least one resource");
      let body;
      if (name === "approve_migration_plan")
        body = {
          reviewedAt,
          resourceIds,
          ...(resourceOptions !== undefined ? { resourceOptions } : {}),
        };
      if (name === "start_migration") body = { reviewedAt };
      result = await apiRequest(
        read ? "GET" : "POST",
        `/api/v1/migrations/${runId}${path}`,
        body,
        args.companyId as string | undefined
      );
      break;
    }
    case "get_account_usage": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        "/api/v1/account/usage",
        undefined,
        companyId
      );
      break;
    }

    case "get_workspace_brief": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        "/api/v1/workspace/brief",
        undefined,
        companyId
      );
      break;
    }

    case "get_account": {
      // Sent without a company header: this lookup must succeed even when the
      // current selection points at a company that no longer exists.
      const accountData = await apiRequest<Record<string, unknown>>(
        "GET",
        "/api/v1/account",
        undefined,
        null
      );
      const locallySelectedCompanyId = getSelectedCompanyId();
      // A company can be deleted, or access to it revoked, while a selection
      // still points at it. Left in place, every later parameterless call
      // sends a dead `x-company-id` and fails - including `get_account`
      // itself, which is the documented recovery path. Drop the selection
      // here so the account listing stays usable and the next call falls back
      // to a company the key can still reach.
      const accessibleCompanyIds = readCompanyIds(accountData.companies);
      const staleSelection =
        locallySelectedCompanyId !== null &&
        accessibleCompanyIds !== null &&
        !accessibleCompanyIds.includes(locallySelectedCompanyId);
      if (staleSelection) {
        setSelectedCompanyId(null);
      }
      const effectiveSelectedCompanyId = staleSelection
        ? null
        : locallySelectedCompanyId;
      result = {
        ...accountData,
        selectedCompanyId:
          effectiveSelectedCompanyId ?? accountData.currentCompanyId,
        ...(staleSelection && {
          note: `The previously selected company (${locallySelectedCompanyId}) is no longer available to this API key and has been cleared. Call select_company with one of the companies listed above, or pass companyId explicitly.`,
        }),
      };
      break;
    }

    case "send_verification_email": {
      result = await apiRequest(
        "POST",
        "/api/v1/account/send-verification-email",
        {},
        null
      );
      break;
    }

    case "select_company": {
      const companyId = args.companyId as string;
      // Verify the company exists by fetching account info first
      // Switching away from a deleted company has to work, so this
      // verification lookup ignores the current selection too.
      const accountInfo = await apiRequest<{
        success: boolean;
        companies?: Array<{ id: string; name: string }>;
      }>("GET", "/api/v1/account", undefined, null);

      const company = accountInfo.companies?.find((c) => c.id === companyId);
      if (!company) {
        throw new Error(
          `Company not found. Available companies: ${accountInfo.companies?.map((c) => `${c.name} (${c.id})`).join(", ") ?? "none"}`
        );
      }

      setSelectedCompanyId(companyId);
      result = {
        success: true,
        message: `Switched to company: ${company.name}`,
        companyId: company.id,
        companyName: company.name,
      };
      break;
    }

    case "get_app_urls": {
      const companyId = await resolveCompanyIdForAppUrls(args);
      const appUrls = buildSequenzyAppUrls({
        companyId,
        campaignId: optionalString(args, "campaignId"),
        landingPageId: optionalString(args, "landingPageId"),
        sequenceId: optionalString(args, "sequenceId"),
        emailId:
          optionalString(args, "emailId") ?? optionalString(args, "templateId"),
        transactionalId: optionalString(args, "transactionalId"),
        emailSendId: optionalString(args, "emailSendId"),
        domainId: optionalString(args, "domainId"),
        status: optionalString(args, "status"),
        settingsTab: optionalString(args, "settingsTab"),
      });

      result = {
        ...appUrls,
        ...(companyId === undefined && {
          note: "No company ID is selected. Call get_account, select_company, or pass companyId to get concrete dashboard URLs.",
        }),
      };
      break;
    }

    case "create_company": {
      const createResult = await apiRequest<{
        success: boolean;
        company: { id: string; name: string; status: string };
        welcomeAutomationId?: string | null;
        welcomeEnrichmentJobId?: string | null;
        message?: string;
      }>("POST", "/api/v1/companies", buildCreateCompanyBody(args));

      if (!createResult.success) {
        throw new Error("Failed to create company");
      }

      const newCompanyId = createResult.company.id;
      const maxPolls = 6; // 6 polls * 20 seconds = 2 minutes max
      let pollCount = 0;
      let finalStatus = createResult.company.status;

      // Poll until processed or max polls reached
      while (finalStatus === "processing" && pollCount < maxPolls) {
        // Wait 20 seconds before polling
        await new Promise((resolve) => setTimeout(resolve, 20000));
        pollCount++;

        const statusResult = await apiRequest<{
          success: boolean;
          company: {
            id: string;
            name: string;
            status: string;
            logoUrl?: string;
          };
        }>("GET", `/api/v1/companies/${newCompanyId}`);

        if (statusResult.success) {
          finalStatus = statusResult.company.status;
        }
      }

      setSelectedCompanyId(newCompanyId);

      const finalResult = await apiRequest<{
        success: boolean;
        company: {
          id: string;
          name: string;
          status: string;
          websiteUrl?: string;
          logoUrl?: string;
        };
      }>("GET", `/api/v1/companies/${newCompanyId}`);

      result = {
        success: true,
        company: finalResult.company,
        welcomeAutomationId: createResult.welcomeAutomationId ?? null,
        welcomeEnrichmentJobId: createResult.welcomeEnrichmentJobId ?? null,
        message:
          finalStatus === "processing"
            ? "Company created but still processing. You can continue using it while processing completes."
            : `Company '${finalResult.company.name}' created and ready to use.`,
        autoSelected: true,
      };
      break;
    }

    case "get_company": {
      const companyId = args.companyId as string;
      result = await apiRequest("GET", `/api/v1/companies/${companyId}`);
      break;
    }

    case "update_company": {
      const companyId = await resolveRequiredCompanyId("update_company", args);
      result = await sendUpdateCompany(companyId, args);
      break;
    }

    case "get_sync_rules": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        "/api/v1/sync-rules",
        undefined,
        companyId
      );
      break;
    }

    case "update_sync_rules": {
      const companyId = args.companyId as string | undefined;
      if (args.syncRules !== null && !Array.isArray(args.syncRules)) {
        throw new Error(
          "`syncRules` must be an array of rules or null when calling `update_sync_rules`."
        );
      }
      result = await apiRequest(
        "PUT",
        "/api/v1/sync-rules",
        { syncRules: args.syncRules },
        companyId
      );
      break;
    }

    case "get_email_design_system": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        "/api/v1/email-design-system",
        undefined,
        companyId
      );
      break;
    }

    case "update_email_design_system": {
      const companyId = args.companyId as string | undefined;
      const body: Record<string, unknown> = {};
      if (args.designCode !== undefined) body["designCode"] = args.designCode;
      if (args.compositionSpine !== undefined) {
        body["compositionSpine"] = args.compositionSpine;
      }
      if (args.reset !== undefined) body["reset"] = args.reset;
      if (Object.keys(body).length === 0) {
        throw new Error(
          "Pass at least one of `designCode`, `compositionSpine`, or `reset: true` when calling `update_email_design_system`."
        );
      }
      result = await apiRequest(
        "PATCH",
        "/api/v1/email-design-system",
        body,
        companyId
      );
      break;
    }

    case "get_design_md": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        "/api/v1/design-md",
        undefined,
        companyId
      );
      break;
    }

    case "update_design_md": {
      const companyId = args.companyId as string | undefined;
      if (typeof args.markdown !== "string") {
        throw new Error(
          "Pass the full design.md document as `markdown` when calling `update_design_md`; get it first with `get_design_md`."
        );
      }
      const body: Record<string, unknown> = { markdown: args.markdown };
      if (args.expectedVersion !== undefined) {
        if (typeof args.expectedVersion !== "string" || !args.expectedVersion) {
          throw new Error(
            "`expectedVersion` must be the version string returned by `get_design_md`."
          );
        }
        body["expectedVersion"] = args.expectedVersion;
      }
      if (args.dryRun !== undefined) {
        if (typeof args.dryRun !== "boolean") {
          throw new Error("`dryRun` must be true or false.");
        }
        body["dryRun"] = args.dryRun;
      }
      result = await apiRequest("PUT", "/api/v1/design-md", body, companyId);
      break;
    }

    case "get_shopify_automation_settings": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        "/api/v1/shopify/automation-settings",
        undefined,
        companyId
      );
      break;
    }

    case "update_shopify_automation_settings": {
      const companyId = args.companyId as string | undefined;
      const payload: Record<string, unknown> = {};
      if (args.browseAbandonment !== undefined) {
        payload["browseAbandonment"] = args.browseAbandonment;
      }
      if (args.cartAbandonment !== undefined) {
        payload["cartAbandonment"] = args.cartAbandonment;
      }
      if (args.priceDrop !== undefined) {
        payload["priceDrop"] = args.priceDrop;
      }
      if (Object.keys(payload).length === 0) {
        throw new Error(
          "Provide `browseAbandonment`, `cartAbandonment`, and/or `priceDrop` when calling `update_shopify_automation_settings`."
        );
      }
      result = await apiRequest(
        "PUT",
        "/api/v1/shopify/automation-settings",
        payload,
        companyId
      );
      break;
    }

    case "create_api_key": {
      const companyId = args.companyId as string;
      const body: Record<string, unknown> = {};
      if (typeof args.name === "string") {
        body.name = args.name;
      }
      if (typeof args.preset === "string") {
        body.preset = args.preset;
      }
      if (Array.isArray(args.scopes)) {
        body.scopes = args.scopes;
      }
      result = await apiRequest("POST", "/api/v1/api-keys", body, companyId);
      break;
    }

    case "request_api_key_handoff": {
      const companyId = await resolveRequiredCompanyId(name, args);
      const body: Record<string, unknown> = {};
      if (typeof args.name === "string") {
        body.name = args.name;
      }
      if (typeof args.preset === "string") {
        body.preset = args.preset;
      }
      if (Array.isArray(args.scopes)) {
        body.scopes = args.scopes;
      }
      if (typeof args.replaceApiKeyId === "string") {
        body.replaceApiKeyId = args.replaceApiKeyId;
      }
      result = await apiRequest(
        "POST",
        "/api/v1/api-key-handoff",
        body,
        companyId
      );
      break;
    }

    case "list_api_keys": {
      const companyId = await resolveRequiredCompanyId(name, args);
      result = await apiRequest(
        "GET",
        "/api/v1/api-keys",
        undefined,
        companyId
      );
      break;
    }

    case "update_api_key": {
      const companyId = await resolveRequiredCompanyId(name, args);
      const body: Record<string, unknown> = {};
      if (typeof args.name === "string") {
        body.name = args.name;
      }
      if (typeof args.preset === "string") {
        body.preset = args.preset;
      }
      if (Array.isArray(args.scopes)) {
        body.scopes = args.scopes;
      }
      if (Object.keys(body).length === 0) {
        throw new Error(
          "Provide at least one of `name`, `preset`, or `scopes` when calling `update_api_key`."
        );
      }
      result = await apiRequest(
        "PATCH",
        `/api/v1/api-keys/${encodeURIComponent(String(args.apiKeyId))}`,
        body,
        companyId
      );
      break;
    }

    case "revoke_api_key":
    case "delete_api_key": {
      const companyId = await resolveRequiredCompanyId(name, args);
      result = await apiRequest(
        "DELETE",
        `/api/v1/api-keys/${encodeURIComponent(String(args.apiKeyId))}`,
        undefined,
        companyId
      );
      break;
    }

    case "list_websites": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        "/api/v1/websites",
        undefined,
        companyId
      );
      break;
    }

    case "add_sending_domain":
    case "add_website": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "POST",
        "/api/v1/websites",
        {
          domain: args.domain,
          ...(args.mailFromPrefix !== undefined && {
            mailFromPrefix: args.mailFromPrefix,
          }),
          ...(args.trackingPrefix !== undefined && {
            trackingPrefix: args.trackingPrefix,
          }),
          ...(args.separateTracking !== undefined && {
            separateTracking: args.separateTracking,
          }),
          ...(args.fromName !== undefined && { fromName: args.fromName }),
          ...(args.fromLocalPart !== undefined && {
            fromLocalPart: args.fromLocalPart,
          }),
          ...(args.replyTo !== undefined && { replyTo: args.replyTo }),
          ...(args.replyToName !== undefined && {
            replyToName: args.replyToName,
          }),
        },
        companyId
      );
      break;
    }

    case "configure_sending_domain": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "PATCH",
        `/api/v1/websites/${encodeURIComponent(String(args.domain))}`,
        {
          ...(args.trackingPrefix !== undefined && {
            trackingPrefix: args.trackingPrefix,
          }),
          ...(args.replyTo !== undefined && { replyTo: args.replyTo }),
          ...(args.replyToName !== undefined && {
            replyToName: args.replyToName,
          }),
        },
        companyId
      );
      break;
    }

    case "get_tracking_domain": {
      const companyId = args.companyId as string | undefined;
      const sendingDomain = (args.sendingDomain as string | undefined)?.trim();
      const path = sendingDomain
        ? `/api/v1/tracking-domain?sendingDomain=${encodeURIComponent(sendingDomain)}`
        : "/api/v1/tracking-domain";
      result = await apiRequest("GET", path, undefined, companyId);
      break;
    }

    case "set_tracking_domain": {
      const companyId = args.companyId as string | undefined;
      const body: Record<string, unknown> = {};
      if (args.domain !== undefined) body.domain = args.domain;
      if (args.sendingDomain !== undefined) {
        body.sendingDomain = args.sendingDomain;
      }
      if (args.useShared !== undefined) body.useShared = args.useShared;
      result = await apiRequest(
        "PUT",
        "/api/v1/tracking-domain",
        body,
        companyId
      );
      break;
    }

    case "verify_tracking_domain": {
      const companyId = args.companyId as string | undefined;
      const body: Record<string, unknown> = {};
      if (args.sendingDomain !== undefined) {
        body.sendingDomain = args.sendingDomain;
      }
      if (args.domain !== undefined) body.domain = args.domain;
      result = await apiRequest(
        "POST",
        "/api/v1/tracking-domain/verify",
        Object.keys(body).length > 0 ? body : undefined,
        companyId
      );
      break;
    }

    case "remove_tracking_domain": {
      const companyId = args.companyId as string | undefined;
      const params = new URLSearchParams();
      if (typeof args.sendingDomain === "string" && args.sendingDomain.trim()) {
        params.set("sendingDomain", args.sendingDomain.trim());
      }
      if (typeof args.domain === "string" && args.domain.trim()) {
        params.set("domain", args.domain.trim());
      }
      const query = params.toString();
      result = await apiRequest(
        "DELETE",
        query ? `/api/v1/tracking-domain?${query}` : "/api/v1/tracking-domain",
        undefined,
        companyId
      );
      break;
    }

    case "check_website": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        `/api/v1/websites/${encodeURIComponent(String(args.domain))}`,
        undefined,
        companyId
      );
      break;
    }

    case "verify_sending_domain": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "POST",
        `/api/v1/websites/${encodeURIComponent(String(args.domain))}/verify`,
        undefined,
        companyId
      );
      break;
    }

    case "remove_sending_domain": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "DELETE",
        `/api/v1/websites/${encodeURIComponent(String(args.domain))}`,
        undefined,
        companyId
      );
      break;
    }

    case "upgrade_sending_domain_dns": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "POST",
        `/api/v1/websites/${encodeURIComponent(String(args.domain))}/dns-upgrade`,
        args.mailFromPrefix !== undefined
          ? { mailFromPrefix: args.mailFromPrefix }
          : undefined,
        companyId
      );
      break;
    }

    case "list_integrations": {
      const companyId = args.companyId as string | undefined;
      const params = new URLSearchParams();
      if (args.includeInactive === true) {
        params.set("includeInactive", "true");
      }
      const queryString = params.toString();
      result = await apiRequest(
        "GET",
        `/api/v1/integrations${queryString ? `?${queryString}` : ""}`,
        undefined,
        companyId
      );
      break;
    }

    case "list_sender_profiles": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        "/api/v1/sender-profiles",
        undefined,
        companyId
      );
      break;
    }

    case "update_sender_profile": {
      const companyId = args.companyId as string | undefined;
      const profileId = args.profileId as string;
      // The two profile kinds live in separate tables with independent IDs, so
      // the caller says which list the ID came from rather than us guessing
      // from an ID prefix - profile IDs are plain cuids by default.
      const path =
        args.type === "reply"
          ? `/api/v1/reply-profiles/${encodeURIComponent(profileId)}`
          : `/api/v1/sender-profiles/${encodeURIComponent(profileId)}`;
      result = await apiRequest(
        "PATCH",
        path,
        { name: args.name as string },
        companyId
      );
      break;
    }

    case "delete_sender_profile": {
      const companyId = args.companyId as string | undefined;
      const profileId = requiredString(
        "delete_sender_profile",
        args,
        "profileId"
      );
      result = await apiRequest(
        "DELETE",
        `/api/v1/sender-profiles/${encodeURIComponent(profileId)}`,
        undefined,
        companyId
      );
      break;
    }

    case "get_sending_status": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        "/api/v1/sending-status",
        undefined,
        companyId
      );
      break;
    }

    case "resume_sending": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "POST",
        "/api/v1/sending-status/resume",
        {
          listSanitizationConfirmed: args.listSanitizationConfirmed === true,
        },
        companyId
      );
      break;
    }

    case "get_frequency_cap": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        "/api/v1/frequency-cap",
        undefined,
        companyId
      );
      break;
    }

    case "set_frequency_cap": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "PUT",
        "/api/v1/frequency-cap",
        { maxEmails: args.maxEmails, windowHours: args.windowHours },
        companyId
      );
      break;
    }

    case "clear_frequency_cap": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "DELETE",
        "/api/v1/frequency-cap",
        undefined,
        companyId
      );
      break;
    }

    case "get_public_archive": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        "/api/v1/public-archive",
        undefined,
        companyId
      );
      break;
    }

    case "update_public_archive": {
      const companyId = args.companyId as string | undefined;
      if (typeof args.enabled !== "boolean") {
        throw new Error(
          "`enabled` must be true or false when calling `update_public_archive`."
        );
      }
      result = await apiRequest(
        "PATCH",
        "/api/v1/public-archive",
        { enabled: args.enabled },
        companyId
      );
      break;
    }

    case "get_tracking_settings": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        "/api/v1/tracking-settings",
        undefined,
        companyId
      );
      break;
    }

    case "update_tracking_settings": {
      const companyId = args.companyId as string | undefined;
      const body = buildUpdateTrackingSettingsBody(args);
      result = await apiRequest(
        "PATCH",
        "/api/v1/tracking-settings",
        body,
        companyId
      );
      break;
    }

    case "get_notification_preferences": {
      const companyId = args.companyId as string | undefined;
      result = await apiRequest(
        "GET",
        "/api/v1/notification-preferences",
        undefined,
        companyId
      );
      break;
    }

    case "update_notification_preferences": {
      const companyId = args.companyId as string | undefined;
      validateNotificationPreferences(args.notificationPreferences);
      result = await apiRequest(
        "PATCH",
        "/api/v1/notification-preferences",
        { notificationPreferences: args.notificationPreferences },
        companyId
      );
      break;
    }

    case "get_integration_guide":
      result = await apiRequest("POST", "/api/v1/integration-guide", args);
      break;

    // Subscribers
    default:
      return { handled: false, result: undefined };
  }

  return { handled: true, result };
}

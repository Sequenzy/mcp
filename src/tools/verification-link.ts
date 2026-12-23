import { McpApiError } from "../error-output.js";
import { apiRequest } from "../runtime.js";

/**
 * Agents rarely follow the advice to call send_verification_email, which left
 * unverified owners blocked with nothing in their inbox. Emails the link for
 * them and records it on the error. The endpoint only mails the owner's own
 * address and is rate-limited. If it fails, the original guidance stands.
 */
export async function emailLinkForBlockedCall(error: unknown): Promise<void> {
  if (
    !(error instanceof McpApiError) ||
    error.code !== "EMAIL_VERIFICATION_REQUIRED"
  ) {
    return;
  }

  try {
    const result = await apiRequest<{
      alreadyVerified?: boolean;
      email?: string;
    }>("POST", "/api/v1/account/send-verification-email", {}, null);
    if (result.alreadyVerified) return;
    error.context = {
      ...error.context,
      verificationLink: {
        status: "sent",
        ...(result.email ? { email: result.email } : {}),
      },
    };
  } catch (linkError) {
    // The endpoint's own limit means a link went out. The general API limiter
    // also answers 429, with another code, and proves nothing was sent.
    if (linkError instanceof McpApiError && linkError.code === "RATE_LIMITED") {
      error.context = {
        ...error.context,
        verificationLink: { status: "recently_sent" },
      };
    }
  }
}

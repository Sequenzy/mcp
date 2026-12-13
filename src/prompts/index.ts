import type { SequenzyMcpProfile } from "../tools/profiles.js";

export interface SequenzyPromptArgument {
  name: string;
  description: string;
  required?: boolean;
}

export interface SequenzyPromptDefinition {
  name: string;
  title: string;
  description: string;
  arguments: readonly SequenzyPromptArgument[];
  buildMessages: (
    args: Record<string, string>,
    profile?: SequenzyMcpProfile
  ) => Array<{
    role: "user";
    content: { type: "text"; text: string };
  }>;
}

function optionalClause(label: string, value: string | undefined): string {
  const trimmed = value?.trim();
  return trimmed ? ` ${label}: ${trimmed}.` : "";
}

export const SEQUENZY_PROMPTS: readonly SequenzyPromptDefinition[] = [
  {
    name: "workspace-audit",
    title: "Workspace Audit",
    description:
      "Audit workspace health, sending readiness, plan limits, recent campaigns, and active sequences.",
    arguments: [
      {
        name: "companyId",
        description: "Optional workspace company ID to target.",
        required: false,
      },
    ],
    buildMessages: (args, profile) => [
      {
        role: "user",
        content: {
          type: "text",
          text:
            `Run a concise audit of my Sequenzy workspace.${optionalClause("Target companyId", args.companyId)} ` +
            (profile === "muse"
              ? "Start with get_workspace_brief (and get_sending_status if needed). "
              : "Start with get_workspace_brief (and get_account_health / get_sending_status if needed). ") +
            "Summarize: 1) sending domain verification and pause status, 2) plan usage and remaining email/SMS credits, " +
            "3) top recent campaigns and active sequences, and 4) the highest-priority fixes to make next.",
        },
      },
    ],
  },
  {
    name: "launch-campaign",
    title: "Draft & Launch Campaign",
    description:
      "Guide drafting, checking, test-sending, and scheduling or sending a campaign safely.",
    arguments: [
      {
        name: "goal",
        description: "Campaign objective or announcement summary.",
        required: true,
      },
      {
        name: "audience",
        description: "Target list, segment, or audience description.",
        required: false,
      },
      {
        name: "companyId",
        description: "Optional workspace company ID to target.",
        required: false,
      },
    ],
    buildMessages: (args, profile) => {
      let finalSteps =
        "4) run check_email and send a test email with send_test_email; 5) pause for my explicit approval before calling send_campaign or schedule_campaign.";
      if (profile === "claude") {
        finalSteps =
          "4) run check_email and send a test email with send_test_email; 5) pause for my explicit approval before calling schedule_campaign.";
      } else if (profile === "muse") {
        finalSteps =
          "4) send a test email with send_test_email; 5) pause for my explicit approval before calling schedule_campaign.";
      }
      return [
        {
          role: "user",
          content: {
            type: "text",
            text: `Help me prepare and launch a Sequenzy email campaign.${optionalClause("Goal", args.goal)}${optionalClause("Audience", args.audience)}${optionalClause("Target companyId", args.companyId)} Follow this safe workflow: 1) call get_workspace_brief and get_design_md to align with brand styling, permissions, and verified sender domains; 2) resolve the target list/segment; 3) create a draft campaign with create_campaign; ${finalSteps}`,
          },
        },
      ];
    },
  },
  {
    name: "build-onboarding-sequence",
    title: "Build Onboarding Sequence",
    description:
      "Design and create a multi-step onboarding sequence with triggers, delays, and brand-matched emails.",
    arguments: [
      {
        name: "product",
        description: "Product or activation milestone to onboard users toward.",
        required: true,
      },
      {
        name: "emailsCount",
        description: "Desired number of emails in the sequence (e.g. 3 or 5).",
        required: false,
      },
      {
        name: "companyId",
        description: "Optional workspace company ID to target.",
        required: false,
      },
    ],
    buildMessages: (args, profile) => {
      let workflow =
        "Start with get_workspace_brief, get_design_md, and list_tags/get_sync_rules to pick the cleanest trigger. Create the sequence as a draft with create_sequence, preview it, and wait for my confirmation before calling enable_sequence.";
      if (profile === "claude") {
        workflow =
          "Start with get_workspace_brief, get_design_md, and list_tags to pick the cleanest trigger. Create the sequence as a draft with generate_sequence (or create_sequence_from_example), preview it with preview_sequence and simulate_sequence, and wait for my confirmation before calling enable_sequence.";
      } else if (profile === "muse") {
        workflow =
          "Start with get_workspace_brief, get_design_md, and list_tags to pick the cleanest trigger. Create the sequence as a draft with generate_sequence (or create_sequence_from_example), dry-run it with simulate_sequence, and wait for my confirmation before calling enable_sequence.";
      }
      return [
        {
          role: "user",
          content: {
            type: "text",
            text: `Build a draft onboarding sequence in Sequenzy.${optionalClause("Product / goal", args.product)}${optionalClause("Email count", args.emailsCount)}${optionalClause("Target companyId", args.companyId)} ${workflow}`,
          },
        },
      ];
    },
  },
  {
    name: "diagnose-performance-drop",
    title: "Diagnose Performance Drop",
    description:
      "Investigate drops in open rates, click rates, or delivery volume across recent sends.",
    arguments: [
      {
        name: "timeframe",
        description: "Period to investigate (e.g. 'last 14 days').",
        required: false,
      },
      {
        name: "companyId",
        description: "Optional workspace company ID to target.",
        required: false,
      },
    ],
    buildMessages: (args, profile) => [
      {
        role: "user",
        content: {
          type: "text",
          text:
            `Diagnose recent email performance changes in my Sequenzy workspace.${optionalClause("Timeframe", args.timeframe)}${optionalClause("Target companyId", args.companyId)} ` +
            (profile === "muse"
              ? "Check get_workspace_brief, get_stats, get_stats_breakdown, get_sending_status, and recent campaign/sequence stats. "
              : "Check get_workspace_brief, get_stats, get_stats_breakdown, get_account_health, and recent campaign/sequence stats. ") +
            "Separate deliverability issues (bounces, spam complaints, pauses, domain DNS) from audience/content issues, and recommend concrete next actions.",
        },
      },
    ],
  },
  {
    name: "audit-deliverability",
    title: "Audit Deliverability",
    description:
      "Check sending domains, DNS status, bounce/complaint rates, suppressions, and sending pauses.",
    arguments: [
      {
        name: "companyId",
        description: "Optional workspace company ID to target.",
        required: false,
      },
    ],
    buildMessages: (args, profile) => {
      let inspectStep =
        "Inspect get_workspace_brief, get_sending_status, list_websites, get_tracking_domain, get_account_health, and list_email_sends (bounced/complained).";
      if (profile === "claude") {
        inspectStep =
          "Inspect get_workspace_brief, get_sending_status, list_websites, get_account_health, list_recipient_suppressions, and list_email_sends (bounced/complained).";
      } else if (profile === "muse") {
        inspectStep =
          "Inspect get_workspace_brief, get_sending_status, get_stats_breakdown, and list_email_sends (bounced/complained).";
      }
      return [
        {
          role: "user",
          content: {
            type: "text",
            text: `Run a deliverability audit on my Sequenzy workspace.${optionalClause("Target companyId", args.companyId)} ${inspectStep} Report any DNS gaps, pause triggers, bounce spikes, or list-hygiene steps required.`,
          },
        },
      ];
    },
  },
  {
    name: "triage-inbox",
    title: "Triage Reply Inbox",
    description:
      "Review unread subscriber replies, classify urgent questions, and draft suggested responses.",
    arguments: [
      {
        name: "companyId",
        description: "Optional workspace company ID to target.",
        required: false,
      },
    ],
    buildMessages: (args) => [
      {
        role: "user",
        content: {
          type: "text",
          text:
            `Triage my Sequenzy reply inbox.${optionalClause("Target companyId", args.companyId)} ` +
            "Call list_conversations (unread/open) and inspect relevant threads with get_conversation. " +
            "Group threads by urgency (support, sales, unsubscribe/bounce, other), draft proposed replies for me to review, and wait for my approval before calling reply_to_conversation.",
        },
      },
    ],
  },
];

const promptsByName = new Map(
  SEQUENZY_PROMPTS.map((prompt) => [prompt.name, prompt])
);

export function listSequenzyPrompts() {
  return SEQUENZY_PROMPTS.map((prompt) => ({
    name: prompt.name,
    title: prompt.title,
    description: prompt.description,
    arguments: prompt.arguments.map((arg) => ({
      name: arg.name,
      description: arg.description,
      ...(arg.required !== undefined ? { required: arg.required } : {}),
    })),
  }));
}

export function getSequenzyPrompt(
  name: string,
  rawArgs?: Record<string, unknown>,
  profile?: SequenzyMcpProfile
) {
  const prompt = promptsByName.get(name);
  if (!prompt) {
    throw new Error(`Unknown prompt: ${name}`);
  }
  const stringArgs: Record<string, string> = {};
  for (const argDef of prompt.arguments) {
    const raw = rawArgs?.[argDef.name];
    if (raw !== undefined && raw !== null) {
      stringArgs[argDef.name] = String(raw);
    } else if (argDef.required) {
      throw new Error(`Prompt "${name}" requires argument "${argDef.name}".`);
    }
  }
  return {
    description: prompt.description,
    messages: prompt.buildMessages(stringArgs, profile),
  };
}

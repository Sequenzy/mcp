import { apiRequest } from "../../runtime.js";
import { optionalString, requiredString } from "../internal.js";

function readEdit(args: Record<string, unknown>) {
  const { revision, config } = args;
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !config ||
    typeof config !== "object" ||
    Array.isArray(config)
  )
    throw new Error("Provide the current revision and complete config.");
  return { revision, config };
}
function afterCursor(value: unknown) {
  const after = value ?? 0;
  if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0)
    throw new Error("after must be a nonnegative integer.");
  return after;
}
export async function handleLeadScoringTools(
  name: string,
  args: Record<string, unknown>
) {
  let path = "/api/v1/lead-scoring";
  let body: Record<string, unknown> | undefined;
  switch (name) {
    case "get_lead_scoring":
      break;
    case "list_lead_destinations":
      path += "/destinations";
      break;
    case "get_lead_score": {
      const id = requiredString(name, args, "subscriberId");
      if (id === "." || id === "..") throw new Error("Provide a contact ID.");
      path += "/subscribers/" + encodeURIComponent(id);
      break;
    }
    case "list_lead_score_changes": {
      path += "/changes?after=" + afterCursor(args["after"]);
      break;
    }
    case "update_lead_scoring": {
      body = readEdit(args);
      break;
    }
    default:
      return { handled: false, result: undefined };
  }
  return {
    handled: true,
    result: await apiRequest(
      body ? "POST" : "GET",
      path,
      body,
      optionalString(args, "companyId")
    ),
  };
}

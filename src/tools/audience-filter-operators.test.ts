import { existsSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "bun:test";

import {
  audienceFilterOperators,
  sequenceAudienceSchema,
} from "./descriptions.js";

// Loaded at runtime: this package ships standalone, without the shared one,
// and the standalone copy skips the checks.
const SHARED_UTILS = join(import.meta.dir, "../../../shared/src/utils");
const itInMonorepo = it.skipIf(!existsSync(SHARED_UTILS));

// The builder rejects these for audiences, so the tools do not offer them.
const NOT_OFFERED = new Set(["variable", "pollResponse"]);

describe("audience filter operators in tool descriptions", () => {
  itInMonorepo("lists exactly the operators each field supports", async () => {
    const { FILTER_OPERATORS_BY_FIELD } = (await import(
      `${SHARED_UTILS}/subscriber-filter.ts`
    )) as { FILTER_OPERATORS_BY_FIELD: Record<string, readonly string[]> };
    const documented = Object.fromEntries(
      audienceFilterOperators
        .replace(/^Operators per field: /, "")
        .replace(/\.$/, "")
        .split("; ")
        .flatMap((group) => {
          const [fields = "", operators = ""] = group.split(": ");
          return fields
            .split(", ")
            .map((field) => [field, operators.split(", ").sort()]);
        })
    );
    const supported = Object.fromEntries(
      Object.entries(FILTER_OPERATORS_BY_FIELD)
        .filter(([field]) => !NOT_OFFERED.has(field))
        .map(([field, operators]) => [field, [...operators].sort()])
    );
    expect(documented).toEqual(supported);
  });

  itInMonorepo("shows a filter example the API accepts", async () => {
    const { safeParseCampaignTargetLists } = (await import(
      `${SHARED_UTILS}/campaign-target-lists.ts`
    )) as {
      safeParseCampaignTargetLists: (value: unknown) => { success: boolean };
    };
    const example = /\{ id: 'f1'.*?\}/.exec(
      sequenceAudienceSchema.description
    )?.[0];
    const filter: unknown = JSON.parse(
      (example ?? "").replace(/'/g, '"').replace(/(\w+): /g, '"$1": ')
    );
    expect(
      safeParseCampaignTargetLists({ type: "filtered", filters: [filter] })
        .success
    ).toBe(true);
  });
});

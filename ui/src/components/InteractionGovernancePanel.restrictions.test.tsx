import { expect, it } from "vitest";
import { applyGovernanceChange, GOVERNANCE_UNSET } from "./InteractionGovernancePanel";

it("retains agent creation governance after clearing an audience override", () => {
  expect(applyGovernanceChange({
    request_confirmation: {
      defaultPolicy: "human_only",
      agentCreationPolicy: "governed_actions_only",
    },
  }, "request_confirmation", "defaultPolicy", GOVERNANCE_UNSET)).toEqual({
    request_confirmation: { agentCreationPolicy: "governed_actions_only" },
  });
});

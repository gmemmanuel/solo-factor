// Which of a role's two models runs. Plain functions with type-only imports,
// so the page can use them without bundling the schemas.
import type { Role } from "./model.js";

/**
 * The role run on whichever of its two models uses this provider's account,
 * preferring model 1; null when neither does. Moving everyone to one account
 * saves the other's usage, whichever column each role keeps it in.
 */
export function roleOnProvider(role: Role, providerId: string): Role | null {
  if (role.model !== "" && role.providerId === providerId) return { ...role, useModel2: false };
  if (role.fallbackModel !== "" && (role.fallbackProviderId || role.providerId) === providerId) return { ...role, useModel2: true };
  return null;
}

/**
 * The role as it runs: its first model, or, when the founder made the second
 * one active, the second with the first as its backup. Idempotent, so every
 * place that reads a role can apply it.
 */
export function activeRole(role: Role): Role {
  if (!role.useModel2 || role.fallbackModel === "") return role;
  const second = role.fallbackProviderId || role.providerId;
  const sameProvider = second === role.providerId;
  return {
    ...role,
    useModel2: false,
    providerId: second,
    model: role.fallbackModel,
    // A thinking level only carries over inside one provider.
    reasoningLevel: role.fallbackReasoningLevel || (sameProvider ? role.reasoningLevel : ""),
    fallbackProviderId: sameProvider ? "" : role.providerId,
    fallbackModel: role.model,
    fallbackReasoningLevel: role.reasoningLevel,
  };
}

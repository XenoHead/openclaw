/**
 * Memory prompt supplement — injects a brief status line about remote
 * instance sync state into the agent's memory prompt section.
 */

import type { MemoryPromptSectionBuilder } from "openclaw/plugin-sdk";

export interface PromptConfig {
  instanceId: string;
  kindredId: string;
}

export function createKindredPromptSupplement(config: PromptConfig): MemoryPromptSectionBuilder {
  return (_params) => {
    // Keep this minimal — just a status line so the agent knows sync is active.
    // We don't want to bloat the prompt with remote memory content (that's
    // already in the indexed _synced/ files and searchable via memory_search).
    return [`Kindred sync active: instance=${config.instanceId} kindred=${config.kindredId}`];
  };
}

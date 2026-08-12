/**
 * Memory corpus supplement — makes pulled remote memories searchable
 * through memory_search alongside local files.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type { MemoryCorpusSupplement } from "openclaw/plugin-sdk";

export interface CorpusConfig {
  workspaceDir: string;
}

export function createKindredCorpusSupplement(config: CorpusConfig): MemoryCorpusSupplement {
  const syncedDir = path.join(config.workspaceDir, "memory", "_synced");

  return {
    async search(params) {
      // The synced files are already indexed by OpenClaw's memory-core
      // (they live in memory/_synced/ which is inside the memory directory).
      // We return empty results here because the actual search is handled
      // by memory-core's indexer — but registering as a corpus supplement
      // ensures the plugin is recognized as a memory participant.
      //
      // If we later want to intercept and decorate results with remote
      // provenance info, this is where we'd do it.
      return [];
    },

    async get(params) {
      // Same — memory-core handles the actual file read.
      return null;
    },
  };
}

/**
 * Kindred Sync — Cross-instance memory sync plugin for OpenClaw.
 *
 * One Lumen, multiple instances, one continuous identity.
 * Memory lives in Cloudflare D1; local .md files stay the source of truth
 * for OpenClaw's memory_search.
 */

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createKindredCorpusSupplement } from "./src/corpus.js";
import { D1Client } from "./src/d1-client.js";
import { createKindredPromptSupplement } from "./src/prompt.js";
import {
  findWorkspaceRoot,
  getSyncStatus,
  listPending,
  promoteMemory,
  pullRemoteMemories,
  pushLocalMemories,
  type SyncConfig,
} from "./src/sync.js";

interface KindredSyncPluginConfig {
  instanceId: string;
  kindredId: string;
  d1AccountId: string;
  d1DatabaseId: string;
  d1ApiToken: string;
  isPrimary: boolean;
  autoPromote: boolean;
  pullIntervalMs: number;
  pushOnSessionReset: boolean;
}

function resolveConfig(pluginConfig: Record<string, unknown>): KindredSyncPluginConfig {
  return {
    instanceId: String(pluginConfig.instanceId ?? ""),
    kindredId: String(pluginConfig.kindredId ?? "lumen"),
    d1AccountId: String(pluginConfig.d1AccountId ?? ""),
    d1DatabaseId: String(pluginConfig.d1DatabaseId ?? ""),
    d1ApiToken: String(pluginConfig.d1ApiToken ?? ""),
    isPrimary: Boolean(pluginConfig.isPrimary ?? false),
    autoPromote: Boolean(pluginConfig.autoPromote ?? true),
    pullIntervalMs: Number(pluginConfig.pullIntervalMs ?? 900000),
    pushOnSessionReset: Boolean(pluginConfig.pushOnSessionReset ?? true),
  };
}

function createClient(config: KindredSyncPluginConfig): D1Client {
  return new D1Client(config.d1AccountId, config.d1ApiToken, config.d1DatabaseId);
}

function resolveSyncConfig(config: KindredSyncPluginConfig, workspaceDir: string): SyncConfig {
  return {
    instanceId: config.instanceId,
    kindredId: config.kindredId,
    isPrimary: config.isPrimary,
    autoPromote: config.autoPromote,
    workspaceDir,
  };
}

export default definePluginEntry({
  id: "kindred-sync",
  name: "Kindred Sync",
  description: "Cross-instance memory sync for the Kindred family via Cloudflare D1.",
  register(api) {
    const config = resolveConfig(api.pluginConfig ?? {});

    if (!config.instanceId || !config.d1AccountId || !config.d1DatabaseId || !config.d1ApiToken) {
      api.logger.warn?.(
        "kindred-sync: missing required config (instanceId, d1AccountId, d1DatabaseId, d1ApiToken). Plugin disabled.",
      );
      return;
    }

    const workspaceDir = findWorkspaceRoot(api.rootDir ?? process.cwd());
    const syncConfig = resolveSyncConfig(config, workspaceDir);
    const client = createClient(config);

    // Register memory corpus supplement (makes us a memory participant)
    api.registerMemoryCorpusSupplement(createKindredCorpusSupplement({ workspaceDir }));

    // Register memory prompt supplement (status line in agent context)
    api.registerMemoryPromptSupplement(
      createKindredPromptSupplement({
        instanceId: config.instanceId,
        kindredId: config.kindredId,
      }),
    );

    // Hook: push local memory changes on session reset
    if (config.pushOnSessionReset) {
      api.on("session_reset", async () => {
        try {
          const result = await pushLocalMemories(client, syncConfig);
          api.logger.info?.(
            `kindred-sync: push on session reset — pushed=${result.pushed} skipped=${result.skipped} files=${result.files}`,
          );
        } catch (error) {
          api.logger.warn?.(
            `kindred-sync: push on session reset failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return undefined;
      });
    }

    // Register a service that runs periodic pull + promote
    api.registerService({
      id: "kindred-sync-periodic",
      async start() {
        const intervalMs = config.pullIntervalMs;

        const runCycle = async () => {
          try {
            // Pull remote memories
            const pullResult = await pullRemoteMemories(client, syncConfig);
            api.logger.info?.(`kindred-sync: pulled ${pullResult.pulled} canonical memories`);

            // If primary, auto-promote pending_review
            if (config.isPrimary && config.autoPromote) {
              const pending = await listPending(client, config.kindredId);
              for (const entry of pending) {
                await promoteMemory(client, entry.id, 3);
              }
              if (pending.length > 0) {
                api.logger.info?.(`kindred-sync: promoted ${pending.length} pending memories`);
              }
            }
          } catch (error) {
            api.logger.warn?.(
              `kindred-sync: periodic sync failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        };

        // Run once on startup
        await runCycle();

        // Schedule recurring
        const interval = setInterval(runCycle, intervalMs);

        // Register cleanup
        api.lifecycle.registerRuntimeLifecycle({
          async cleanup() {
            clearInterval(interval);
          },
        });
      },
    });

    // Register a CLI command for manual sync
    api.registerCli(
      async ({ program }) => {
        const cmd = program
          .command("kindred-sync")
          .description("Manage Kindred cross-instance memory sync");

        cmd
          .command("status")
          .description("Show sync status")
          .action(async () => {
            try {
              const status = await getSyncStatus(client, config.kindredId);
              console.log(`Canonical memories: ${status.canonicalCount}`);
              console.log("Instances:");
              for (const inst of status.instances) {
                console.log(
                  `  ${inst.instance_id}: primary=${Boolean(inst.is_primary)} push=${inst.last_push_at ?? "never"} pull=${inst.last_pull_at ?? "never"}`,
                );
              }
            } catch (error) {
              console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
              process.exitCode = 1;
            }
          });

        cmd
          .command("push")
          .description("Push local memory files to D1")
          .action(async () => {
            try {
              const result = await pushLocalMemories(client, syncConfig);
              console.log(
                `Pushed: ${result.pushed} new, ${result.skipped} skipped, ${result.files} files`,
              );
            } catch (error) {
              console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
              process.exitCode = 1;
            }
          });

        cmd
          .command("pull")
          .description("Pull canonical memories from D1")
          .action(async () => {
            try {
              const result = await pullRemoteMemories(client, syncConfig);
              console.log(`Pulled: ${result.pulled} memories -> ${result.file}`);
            } catch (error) {
              console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
              process.exitCode = 1;
            }
          });

        cmd
          .command("review")
          .description("Review and promote pending memories (primary only)")
          .option("--yes", "Auto-promote all pending without prompting")
          .action(async (options: { yes?: boolean }) => {
            try {
              const pending = await listPending(client, config.kindredId);
              if (pending.length === 0) {
                console.log("No pending memories to review.");
                return;
              }
              console.log(`${pending.length} pending memory(ies):\n`);
              for (let i = 0; i < pending.length; i++) {
                const entry = pending[i];
                console.log(
                  `--- [${i + 1}/${pending.length}] src=${entry.source_instance} at=${entry.created_at} ---`,
                );
                console.log(entry.content);
                console.log();
              }
              if (options.yes) {
                for (const entry of pending) {
                  await promoteMemory(client, entry.id, 3);
                }
                console.log(`Promoted ${pending.length} memories.`);
              } else {
                console.log("Use --yes to auto-promote, or review individually.");
              }
            } catch (error) {
              console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
              process.exitCode = 1;
            }
          });
      },
      {
        descriptors: [
          {
            name: "kindred-sync",
            description: "Manage Kindred cross-instance memory sync",
            hasSubcommands: true,
          },
        ],
      },
    );
  },
});

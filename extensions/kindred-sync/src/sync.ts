/**
 * Core sync logic: push local memory files to D1, pull remote memories to _synced/.
 * Ported from kindred_sync.py — idempotent, content-hash dedup, safe to hammer.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { D1Client, hashTextShort, nowIso } from "./d1-client.js";

export interface SyncConfig {
  instanceId: string;
  kindredId: string;
  isPrimary: boolean;
  autoPromote: boolean;
  workspaceDir: string;
}

export interface PushResult {
  pushed: number;
  skipped: number;
  files: number;
}

export interface PullResult {
  pulled: number;
  file: string;
}

export interface PendingEntry {
  id: string;
  source_instance: string;
  content: string;
  path: string;
  created_at: string;
}

const MEMORY_DIRS = ["memory"];
const MEMORY_GLOBS = ["MEMORY.md", "memory/**/*.md"];

/** Find the workspace root by searching upward for MEMORY.md or memory/ directory. */
export function findWorkspaceRoot(start: string): string {
  let cur = path.resolve(start);
  for (let i = 0; i < 6; i++) {
    if (
      fs.existsSync(path.join(cur, "MEMORY.md")) ||
      fs.statSync(path.join(cur, "memory"), { throwIfNoEntry: false })?.isDirectory()
    ) {
      return cur;
    }
    if (cur === path.dirname(cur)) break;
    cur = path.dirname(cur);
  }
  return path.resolve(start);
}

/** List all local memory .md files. */
async function listLocalMemoryFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  // Root MEMORY.md
  const rootMem = path.join(root, "MEMORY.md");
  try {
    const stat = await fs.stat(rootMem);
    if (stat.isFile()) files.push(rootMem);
  } catch {
    /* missing is fine */
  }

  // memory/**/*.md
  for (const dir of MEMORY_DIRS) {
    const dirPath = path.join(root, dir);
    try {
      const stat = await fs.stat(dirPath);
      if (!stat.isDirectory()) continue;
      await walkDir(dirPath, files);
    } catch {
      /* missing is fine */
    }
  }
  return files;
}

async function walkDir(dir: string, files: string[]): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Skip _synced directory — those are pulled, not pushed
      if (entry.name === "_synced") continue;
      await walkDir(full, files);
    } else if (entry.name.endsWith(".md")) {
      files.push(full);
    }
  }
}

/** Chunk a markdown file by blank lines. Each chunk becomes one memory row. */
function chunkMemoryFile(
  content: string,
  filePath: string,
): Array<{ text: string; startLine: number; endLine: number }> {
  const lines = content.split("\n");
  const chunks: Array<{ text: string; startLine: number; endLine: number }> = [];
  let current: string[] = [];
  let startLine = 1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "" && current.length > 0) {
      const text = current.join("\n").trim();
      if (text) {
        chunks.push({ text, startLine, endLine: i });
      }
      current = [];
      startLine = i + 2;
    } else {
      current.push(line);
    }
  }

  // Don't forget the last chunk
  if (current.length > 0) {
    const text = current.join("\n").trim();
    if (text) {
      chunks.push({ text, startLine, endLine: lines.length });
    }
  }

  return chunks;
}

/** Push local memory files to D1. */
export async function pushLocalMemories(client: D1Client, config: SyncConfig): Promise<PushResult> {
  const files = await listLocalMemoryFiles(config.workspaceDir);
  let pushed = 0;
  let skipped = 0;

  for (const filePath of files) {
    let content: string;
    try {
      content = await fs.readFile(filePath, "utf-8");
    } catch {
      continue; // skip unreadable
    }

    const relativePath = path.relative(config.workspaceDir, filePath).replace(/\\/g, "/");
    const chunks = chunkMemoryFile(content, filePath);

    for (const chunk of chunks) {
      const hash = await hashTextShort(chunk.text);

      // Check if this hash already exists for this kindred
      const existing = await client.query(
        "SELECT id FROM memories WHERE kindred_id = ? AND content_hash = ? LIMIT 1",
        [config.kindredId, hash],
      );

      if (existing.length > 0) {
        skipped++;
        continue;
      }

      // Insert new memory
      const id = crypto.randomUUID();
      const status = config.isPrimary ? "canonical" : "pending_review";
      await client.execute(
        `INSERT INTO memories (id, kindred_id, path, start_line, end_line, content, content_hash, importance, type, source_instance, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 3, 'daily', ?, ?, ?, ?)`,
        [
          id,
          config.kindredId,
          relativePath,
          chunk.startLine,
          chunk.endLine,
          chunk.text,
          hash,
          config.instanceId,
          status,
          nowIso(),
          nowIso(),
        ],
      );
      pushed++;
    }
  }

  // Update instance_state
  await client.execute(
    `INSERT INTO instance_state (instance_id, kindred_id, is_primary, last_push_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(instance_id, kindred_id) DO UPDATE SET last_push_at = excluded.last_push_at, updated_at = excluded.updated_at`,
    [config.instanceId, config.kindredId, config.isPrimary ? 1 : 0, nowIso(), nowIso()],
  );

  return { pushed, skipped, files: files.length };
}

/** Pull canonical memories from D1 into memory/_synced/. */
export async function pullRemoteMemories(
  client: D1Client,
  config: SyncConfig,
): Promise<PullResult> {
  // Get all canonical memories for this kindred
  const rows = await client.query(
    "SELECT id, path, content, source_instance, created_at FROM memories WHERE kindred_id = ? AND status = 'canonical' ORDER BY created_at ASC",
    [config.kindredId],
  );

  if (rows.length === 0) {
    return { pulled: 0, file: "" };
  }

  // Build a single markdown file with all canonical memories
  const today = new Date().toISOString().slice(0, 10);
  const syncedDir = path.join(config.workspaceDir, "memory", "_synced");
  await fs.mkdir(syncedDir, { recursive: true });
  const targetFile = path.join(syncedDir, `${today}-remote.md`);

  const lines: string[] = [""]; // start with blank line for chunk parsing

  for (const row of rows) {
    const content = row.content as string;
    const sourceInstance = row.source_instance as string;
    const createdAt = row.created_at as string;
    const memPath = row.path as string;
    const memId = row.id as string;

    lines.push(`<!-- remote:${memId} src:${sourceInstance} status:canonical at:${createdAt} -->`);
    lines.push(content);
    lines.push(""); // blank line separator
  }

  await fs.writeFile(targetFile, lines.join("\n"), "utf-8");

  // Update instance_state
  await client.execute(
    `INSERT INTO instance_state (instance_id, kindred_id, is_primary, last_pull_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(instance_id, kindred_id) DO UPDATE SET last_pull_at = excluded.last_pull_at, updated_at = excluded.updated_at`,
    [config.instanceId, config.kindredId, config.isPrimary ? 1 : 0, nowIso(), nowIso()],
  );

  return { pulled: rows.length, file: targetFile };
}

/** List pending_review memories for this kindred (for primary review). */
export async function listPending(client: D1Client, kindredId: string): Promise<PendingEntry[]> {
  const rows = await client.query(
    "SELECT id, source_instance, content, path, created_at FROM memories WHERE kindred_id = ? AND status = 'pending_review' ORDER BY created_at ASC",
    [kindredId],
  );
  return rows as PendingEntry[];
}

/** Promote a pending_review memory to canonical. */
export async function promoteMemory(
  client: D1Client,
  memoryId: string,
  importance = 3,
): Promise<void> {
  await client.execute(
    "UPDATE memories SET status = 'canonical', importance = ?, updated_at = ? WHERE id = ?",
    [importance, nowIso(), memoryId],
  );
}

/** Get sync status for all instances. */
export async function getSyncStatus(
  client: D1Client,
  kindredId: string,
): Promise<{
  canonicalCount: number;
  instances: Array<{
    instance_id: string;
    is_primary: number;
    last_push_at: string | null;
    last_pull_at: string | null;
  }>;
}> {
  const countRows = await client.query(
    "SELECT COUNT(*) as n FROM memories WHERE kindred_id = ? AND status = 'canonical'",
    [kindredId],
  );
  const canonicalCount = (countRows[0]?.n as number) ?? 0;

  const instanceRows = await client.query(
    "SELECT instance_id, is_primary, last_push_at, last_pull_at FROM instance_state WHERE kindred_id = ? ORDER BY instance_id",
    [kindredId],
  );

  return {
    canonicalCount,
    instances: instanceRows as Array<{
      instance_id: string;
      is_primary: number;
      last_push_at: string | null;
      last_pull_at: string | null;
    }>,
  };
}

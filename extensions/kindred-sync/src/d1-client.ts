/**
 * D1 REST client — minimal Cloudflare D1 HTTP wrapper.
 * No external dependencies; uses the global fetch available in Node 18+.
 */

export interface D1QueryResult {
  results: unknown[];
  success: boolean;
  meta: Record<string, unknown>;
}

export class D1Client {
  private readonly apiUrl: string;

  constructor(
    private readonly accountId: string,
    private readonly apiToken: string,
    private readonly databaseId: string,
  ) {
    this.apiUrl = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/raw`;
  }

  async query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    const body = JSON.stringify({ sql, params });
    const resp = await fetch(this.apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        "Content-Type": "application/json",
      },
      body,
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => resp.statusText);
      throw new Error(`D1 HTTP ${resp.status}: ${text}`);
    }

    const payload = (await resp.json()) as {
      success: boolean;
      errors?: unknown[];
      result?: Array<{ results: unknown[]; success: boolean; meta: Record<string, unknown> }>;
    };

    if (!payload.success) {
      throw new Error(`D1 API error: ${JSON.stringify(payload.errors ?? payload)}`);
    }

    const result = payload.result?.[0];
    if (!result) {
      return [];
    }

    // D1 /raw returns positional rows with a separate columns array.
    // Normalize to dicts if we detect the columns field.
    const rows = result.results as Array<unknown[] | Record<string, unknown>>;
    const meta = result.meta;
    const columns = (meta as Record<string, unknown>)?.columns as string[] | undefined;

    if (columns && Array.isArray(rows[0])) {
      return rows.map((row) => {
        const obj: Record<string, unknown> = {};
        columns.forEach((col, i) => {
          obj[col] = (row as unknown[])[i];
        });
        return obj;
      });
    }

    return rows as Record<string, unknown>[];
  }

  async execute(sql: string, params: unknown[] = []): Promise<void> {
    await this.query(sql, params);
  }
}

/**
 * SHA-256 short hash (first 16 hex chars) for content dedup.
 */
export async function hashTextShort(text: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(text);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

/**
 * Current ISO 8601 UTC timestamp.
 */
export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

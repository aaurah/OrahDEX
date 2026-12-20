/**
 * aiJobStore.ts — DB-persisted AI generation jobs (AI04).
 *
 * Generation jobs and poll-token hashes used to live only in process
 * memory: a backend restart, or a poll routed to another instance,
 * made a (possibly paid) result inaccessible. This store persists job
 * ownership, status, the SHA-256 hash of the poll token (never the raw
 * token), expiry, the spend reservation and the result in shared
 * storage, created lazily like ai_cloud_spend_daily.
 *
 * Execution claim is a single conditional UPDATE (queued -> generating)
 * so two instances recovering the same queued job cannot both run it
 * and double-charge a paid provider. Rows are pruned after expiry;
 * the result image data URI is stored only until then.
 */
import type { AiJobStore, PersistedAiJob } from "./nftAiGenerator.js";

export interface AiJobClient {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

const MICROS = 1_000_000;

function rowToJob(row: any): PersistedAiJob {
  return {
    id: String(row.id),
    owner: String(row.owner),
    prompt: String(row.prompt),
    style: row.style,
    provider: row.provider,
    quality: row.quality,
    size: row.size,
    seed: Number(row.seed),
    status: row.status,
    pollTokenHash: String(row.poll_token_hash),
    estimatedCostUsd: Number(row.estimated_cost_micros) / MICROS,
    reservedCostUsd: Number(row.reserved_cost_micros) / MICROS,
    reservedDay: row.reserved_day
      ? new Date(row.reserved_day).toISOString().slice(0, 10)
      : null,
    ...(row.metadata_source ? { metadataSource: row.metadata_source } : {}),
    ...(row.result_image_data_uri
      ? {
          result: {
            imageDataUri: String(row.result_image_data_uri),
            metadata: typeof row.result_metadata === "string"
              ? JSON.parse(row.result_metadata)
              : row.result_metadata,
          },
        }
      : {}),
    ...(row.error ? { error: String(row.error) } : {}),
    createdAtMs: new Date(row.created_at).getTime(),
    expiresAtMs: new Date(row.expires_at).getTime(),
  };
}

function jobParams(job: PersistedAiJob): unknown[] {
  return [
    job.id,
    job.owner,
    job.prompt,
    job.style,
    job.provider,
    job.quality,
    job.size,
    job.seed,
    job.status,
    job.pollTokenHash,
    Math.round(job.estimatedCostUsd * MICROS),
    Math.round(job.reservedCostUsd * MICROS),
    job.reservedDay,
    job.metadataSource ?? null,
    job.result?.imageDataUri ?? null,
    job.result ? JSON.stringify(job.result.metadata) : null,
    job.error ?? null,
    new Date(job.createdAtMs).toISOString(),
    new Date(job.expiresAtMs).toISOString(),
  ];
}

const COLUMNS = `id, owner, prompt, style, provider, quality, size, seed, status,
  poll_token_hash, estimated_cost_micros, reserved_cost_micros, reserved_day,
  metadata_source, result_image_data_uri, result_metadata, error,
  created_at, expires_at`;

export function createDbAiJobStore(client: AiJobClient): AiJobStore {
  let tableReady: Promise<void> | null = null;

  function ensureTable(): Promise<void> {
    if (!tableReady) {
      tableReady = client
        .query(
          `CREATE TABLE IF NOT EXISTS ai_generation_jobs (
             id TEXT PRIMARY KEY,
             owner TEXT NOT NULL,
             prompt TEXT NOT NULL,
             style TEXT NOT NULL,
             provider TEXT NOT NULL,
             quality TEXT NOT NULL,
             size TEXT NOT NULL,
             seed BIGINT NOT NULL,
             status TEXT NOT NULL,
             poll_token_hash TEXT NOT NULL,
             estimated_cost_micros BIGINT NOT NULL DEFAULT 0,
             reserved_cost_micros BIGINT NOT NULL DEFAULT 0,
             reserved_day DATE,
             metadata_source TEXT,
             result_image_data_uri TEXT,
             result_metadata JSONB,
             error TEXT,
             created_at TIMESTAMPTZ NOT NULL,
             expires_at TIMESTAMPTZ NOT NULL,
             updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
           )`,
        )
        .then(() => client.query(
          `CREATE INDEX IF NOT EXISTS ai_generation_jobs_status_idx
             ON ai_generation_jobs (status, created_at)`,
        ))
        .then(() => undefined)
        .catch((err) => {
          // Do not cache failure: a later request may succeed once the
          // DB is back. This request still fails closed via the throw.
          tableReady = null;
          throw err;
        });
    }
    return tableReady;
  }

  return {
    async create(job: PersistedAiJob): Promise<void> {
      await ensureTable();
      // Never overwrite an existing job (e.g. one already claimed).
      await client.query(
        `INSERT INTO ai_generation_jobs (${COLUMNS})
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::date,$14,$15,$16::jsonb,$17,$18::timestamptz,$19::timestamptz)
         ON CONFLICT (id) DO NOTHING`,
        jobParams(job),
      );
    },

    async update(job: PersistedAiJob): Promise<void> {
      await ensureTable();
      await client.query(
        `INSERT INTO ai_generation_jobs (${COLUMNS})
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::date,$14,$15,$16::jsonb,$17,$18::timestamptz,$19::timestamptz)
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           reserved_cost_micros = EXCLUDED.reserved_cost_micros,
           reserved_day = EXCLUDED.reserved_day,
           metadata_source = EXCLUDED.metadata_source,
           result_image_data_uri = EXCLUDED.result_image_data_uri,
           result_metadata = EXCLUDED.result_metadata,
           error = EXCLUDED.error,
           expires_at = EXCLUDED.expires_at,
           updated_at = now()`,
        jobParams(job),
      );
    },

    async get(jobId: string): Promise<PersistedAiJob | null> {
      await ensureTable();
      const { rows } = await client.query(
        `SELECT ${COLUMNS} FROM ai_generation_jobs WHERE id = $1`,
        [jobId],
      );
      return rows.length === 1 ? rowToJob(rows[0]) : null;
    },

    async claim(jobId: string): Promise<boolean> {
      await ensureTable();
      const { rows } = await client.query(
        `UPDATE ai_generation_jobs
           SET status = 'generating', updated_at = now()
         WHERE id = $1 AND status = 'queued'
         RETURNING id`,
        [jobId],
      );
      return rows.length === 1;
    },

    async listQueued(limit: number): Promise<PersistedAiJob[]> {
      await ensureTable();
      const { rows } = await client.query(
        `SELECT ${COLUMNS} FROM ai_generation_jobs
         WHERE status = 'queued' AND expires_at > now()
         ORDER BY created_at ASC LIMIT $1`,
        [Math.max(1, Math.min(limit, 100))],
      );
      return rows.map(rowToJob);
    },

    async pruneExpired(nowMs: number): Promise<number> {
      await ensureTable();
      const { rowCount } = await client.query(
        `DELETE FROM ai_generation_jobs
         WHERE expires_at <= $1::timestamptz
           AND status IN ('done', 'error')`,
        [new Date(nowMs).toISOString()],
      );
      return rowCount ?? 0;
    },

    async failStale(cutoffMs: number): Promise<number> {
      await ensureTable();
      const { rowCount } = await client.query(
        `UPDATE ai_generation_jobs
           SET status = 'error',
               error = 'Generation was interrupted. Please try again.',
               updated_at = now()
         WHERE expires_at <= $1::timestamptz
           AND status IN ('queued', 'enhancing', 'generating')`,
        [new Date(cutoffMs).toISOString()],
      );
      return rowCount ?? 0;
    },
  };
}

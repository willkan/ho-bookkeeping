import { CONTRACT_VERSION } from '@bookkeeping/contracts';
import type {
  AppSettings,
  ConfirmMode,
  LifecycleStatus,
  ModeTagSnapshot,
  ParseJob,
  RawInput,
} from '../../domain/types';
import { mapParseJob, mapRawInput, type ParseJobRow, type RawInputRow } from './mappers';
import { AiUsageRepository } from './ai-usage-repository';

/** Settings, raw inputs, and parse jobs over the single SQLite fact path. */
export class SettingsJobsRepository extends AiUsageRepository {
  getSettings(): AppSettings {
    const confirm =
      this.db.get<{ value: string }>("SELECT value FROM app_settings WHERE key = 'confirm_mode'")
        ?.value ?? 'auto_post';
    return {
      confirmMode: confirm as ConfirmMode,
    };
  }

  setConfirmMode(mode: ConfirmMode): void {
    this.db.run(
      `INSERT INTO app_settings (key, value) VALUES ('confirm_mode', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [mode],
    );
  }

  /**
   * Atomic: save raw input + unique pending parse job in one transaction.
   */
  submitRawInput(input: {
    id: string;
    rawText: string;
    submittedAt: string;
    timezone: string;
    localDate: string;
    confirmMode: ConfirmMode;
    modeIdSnapshot: string | null;
    modeNameSnapshot: string | null;
    defaultTagsSnapshot: ModeTagSnapshot[];
    includeInModeStats: boolean;
    jobId: string;
    clientRequestId: string;
  }): { rawInput: RawInput; job: ParseJob } {
    return this.db.withTransaction(() => {
      const now = input.submittedAt;
      this.db.run(
        `INSERT INTO raw_inputs (
        id, raw_text, submitted_at, timezone, local_date, lifecycle_status, confirm_mode,
        mode_id_snapshot, mode_name_snapshot, default_tags_snapshot_json, include_in_mode_stats,
        parse_error_category, parse_error_message, candidates_json, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, 'pending_parse', ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL)`,
        [
          input.id,
          input.rawText,
          input.submittedAt,
          input.timezone,
          input.localDate,
          input.confirmMode,
          input.modeIdSnapshot,
          input.modeNameSnapshot,
          JSON.stringify(input.defaultTagsSnapshot),
          input.includeInModeStats ? 1 : 0,
          now,
          now,
        ],
      );
      const idempotencyKey = `parse:${input.id}`;
      this.db.run(
        `INSERT INTO parse_jobs (
        id, raw_input_id, status, attempts, max_attempts, next_eligible_at,
        last_error_category, last_error_message, client_request_id, idempotency_key,
        model_version, provider_host, config_revision, contract_version, created_at, updated_at
      ) VALUES (?, ?, 'pending', 0, 5, ?, NULL, NULL, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
        [
          input.jobId,
          input.id,
          now,
          input.clientRequestId,
          idempotencyKey,
          CONTRACT_VERSION,
          now,
          now,
        ],
      );
      const rawInput = this.getRawInput(input.id);
      const job = this.getParseJob(input.jobId);
      if (!rawInput || !job) {
        throw new Error('failed to load submitted raw input / job');
      }
      return { rawInput, job };
    });
  }

  getRawInput(id: string): RawInput | undefined {
    const row = this.db.get<RawInputRow>('SELECT * FROM raw_inputs WHERE id = ?', [id]);
    return row ? mapRawInput(row) : undefined;
  }

  getParseJob(id: string): ParseJob | undefined {
    const row = this.db.get<ParseJobRow>('SELECT * FROM parse_jobs WHERE id = ?', [id]);
    return row ? mapParseJob(row) : undefined;
  }

  getParseJobByRawInputId(rawInputId: string): ParseJob | undefined {
    const row = this.db.get<ParseJobRow>('SELECT * FROM parse_jobs WHERE raw_input_id = ?', [
      rawInputId,
    ]);
    return row ? mapParseJob(row) : undefined;
  }

  /**
   * Reclaim orphaned running jobs after process death.
   * SQLite job row is truth; startup always resumes work that never finished.
   */
  reclaimStaleRunningJobs(nowIso: string, staleBeforeIso: string): number {
    const result = this.db.run(
      `UPDATE parse_jobs
     SET status = 'pending', next_eligible_at = ?, updated_at = ?
     WHERE status = 'running' AND updated_at <= ?`,
      [nowIso, nowIso, staleBeforeIso],
    );
    return result.changes;
  }

  listEligibleJobs(nowIso: string, limit = 10): ParseJob[] {
    const rows = this.db.all<ParseJobRow>(
      `SELECT jobs.* FROM parse_jobs AS jobs
     JOIN raw_inputs AS raw ON raw.id = jobs.raw_input_id
     WHERE jobs.status IN ('pending', 'failed_retryable')
       AND jobs.next_eligible_at <= ?
       AND raw.deleted_at IS NULL
     ORDER BY jobs.next_eligible_at ASC
     LIMIT ?`,
      [nowIso, limit],
    );
    return rows.map(mapParseJob);
  }

  claimJob(jobId: string, nowIso: string): ParseJob | undefined {
    const result = this.db.run(
      `UPDATE parse_jobs
     SET status = 'running', attempts = attempts + 1, updated_at = ?
     WHERE id = ?
       AND status IN ('pending', 'failed_retryable')
       AND next_eligible_at <= ?
       AND EXISTS (
         SELECT 1 FROM raw_inputs
         WHERE raw_inputs.id = parse_jobs.raw_input_id
           AND raw_inputs.deleted_at IS NULL
       )`,
      [nowIso, jobId, nowIso],
    );
    if (result.changes === 0) return undefined;
    return this.getParseJob(jobId);
  }

  markJobSucceeded(
    jobId: string,
    nowIso: string,
    meta?: {
      modelVersion?: string | null;
      providerHost?: string | null;
      configRevision?: number | null;
    },
  ): void {
    this.db.run(
      `UPDATE parse_jobs
     SET status = 'succeeded',
         model_version = COALESCE(?, model_version),
         provider_host = COALESCE(?, provider_host),
         config_revision = COALESCE(?, config_revision),
         last_error_category = NULL,
         last_error_message = NULL,
         updated_at = ?
     WHERE id = ? AND status = 'running'`,
      [
        meta?.modelVersion ?? null,
        meta?.providerHost ?? null,
        meta?.configRevision ?? null,
        nowIso,
        jobId,
      ],
    );
  }

  reviseFailedInput(rawInputId: string, text: string, requestId: string, now: string): void {
    this.db.withTransaction(() => {
      const revised = this.db.run(
        `UPDATE raw_inputs
         SET revised_text = ?, lifecycle_status = 'pending_parse', candidates_json = NULL,
             parse_error_category = NULL, parse_error_message = NULL, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL AND lifecycle_status = 'parse_failed'
           AND COALESCE(revised_text, raw_text) <> ?`,
        [text, now, rawInputId, text],
      );
      if (revised.changes !== 1) throw new Error('请修改仍待处理的记录后再提交');

      const reset = this.db.run(
        `UPDATE parse_jobs
         SET status = 'pending', attempts = 0, next_eligible_at = ?, client_request_id = ?,
             last_error_category = NULL, last_error_message = NULL, model_version = NULL,
             provider_host = NULL, config_revision = NULL, updated_at = ?
         WHERE raw_input_id = ?`,
        [now, requestId, now, rawInputId],
      );
      if (reset.changes !== 1) throw new Error('找不到这条记录的整理任务');
    });
  }

  protected isCurrentParseClaim(claim: ParseJob): boolean {
    // Acquire the SQLite write lock before accepting a result from this claim.
    return (
      this.db.run(
        `UPDATE parse_jobs SET updated_at = updated_at
       WHERE id = ? AND status = 'running' AND client_request_id = ? AND attempts = ?
         AND EXISTS (
           SELECT 1 FROM raw_inputs
           WHERE id = parse_jobs.raw_input_id AND deleted_at IS NULL
         )`,
        [claim.id, claim.clientRequestId, claim.attempts],
      ).changes === 1
    );
  }

  softDeleteFailedRawInput(rawInputId: string, nowIso: string): void {
    this.db.withTransaction(() => {
      const raw = this.getRawInput(rawInputId);
      if (!raw || raw.deletedAt) return;
      if (raw.lifecycleStatus !== 'parse_failed') {
        throw new Error('only a failed raw input can be deleted');
      }
      this.db.run(
        `UPDATE raw_inputs
         SET deleted_at = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
        [nowIso, nowIso, rawInputId],
      );
      this.db.run(
        `UPDATE parse_jobs
         SET status = 'failed_terminal', last_error_category = 'user_deleted',
             last_error_message = '用户删除了失败原文', next_eligible_at = ?, updated_at = ?
         WHERE raw_input_id = ?`,
        [nowIso, nowIso, rawInputId],
      );
    });
  }

  markJobFailed(
    jobId: string,
    nowIso: string,
    category: string,
    message: string,
    retryable: boolean,
  ): void {
    const job = this.getParseJob(jobId);
    if (!job || job.status !== 'running') return;
    const exhausted = job.attempts >= job.maxAttempts;
    const status = !retryable || exhausted ? 'failed_terminal' : 'failed_retryable';
    const backoffMs = Math.min(60_000, 1000 * 2 ** Math.max(0, job.attempts - 1));
    const next = new Date(Date.parse(nowIso) + backoffMs).toISOString();
    this.db.run(
      `UPDATE parse_jobs
     SET status = ?, last_error_category = ?, last_error_message = ?,
         next_eligible_at = ?, updated_at = ?
     WHERE id = ? AND status = 'running'`,
      [status, category, message, next, nowIso, jobId],
    );
  }

  updateRawInputLifecycle(
    rawInputId: string,
    status: LifecycleStatus,
    nowIso: string,
    extras?: {
      parseErrorCategory?: string | null;
      parseErrorMessage?: string | null;
      candidatesJson?: string | null;
    },
  ): void {
    const current = this.getRawInput(rawInputId);
    if (!current) return;
    const parseErrorCategory =
      extras && 'parseErrorCategory' in extras
        ? (extras.parseErrorCategory ?? null)
        : current.parseErrorCategory;
    const parseErrorMessage =
      extras && 'parseErrorMessage' in extras
        ? (extras.parseErrorMessage ?? null)
        : current.parseErrorMessage;
    const candidatesJson =
      extras && 'candidatesJson' in extras
        ? (extras.candidatesJson ?? null)
        : current.candidatesJson;
    this.db.run(
      `UPDATE raw_inputs
     SET lifecycle_status = ?,
         parse_error_category = ?,
         parse_error_message = ?,
         candidates_json = ?,
         updated_at = ?
     WHERE id = ? AND deleted_at IS NULL`,
      [status, parseErrorCategory, parseErrorMessage, candidatesJson, nowIso, rawInputId],
    );
  }

  listUnresolvedRawInputs(): RawInput[] {
    return this.db
      .all<RawInputRow>(
        `SELECT * FROM raw_inputs
       WHERE lifecycle_status IN ('pending_parse', 'pending_confirm', 'parse_failed')
         AND deleted_at IS NULL
       ORDER BY submitted_at DESC, id DESC`,
      )
      .map(mapRawInput);
  }

  listRecentRawInputs(limit = 100): RawInput[] {
    return this.db
      .all<RawInputRow>(
        `SELECT * FROM raw_inputs
       WHERE deleted_at IS NULL
       ORDER BY submitted_at DESC
       LIMIT ?`,
        [limit],
      )
      .map(mapRawInput);
  }
}

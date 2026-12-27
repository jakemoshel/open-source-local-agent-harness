import { recordAction } from './action-log'
import Database from 'better-sqlite3'
import { existsSync, renameSync } from 'node:fs'
import type { Approval, AuditEntry, Run, RunEvent, RunEventType, RunStatus, RunSummary, RunUsage } from '@shared/types'
import { summarizeRunTimings } from './run-timing'
import { bus } from './bus'
import { paths } from './paths'
import { persistedMeetingEvent } from './meeting-privacy'

let database: Database.Database | null = null
/** Runs that were active when the previous process died (restart, update, crash, power loss). */
let interrupted: Run[] = []
export const INTERRUPTED_ERROR = 'Harness restarted while run was active'
const statements = new Map<string, Database.Statement>()
const RUNS_FTS_CURSOR_KEY = 'runs_fts:cursor'
const DEFAULT_FTS_BACKFILL_BATCH = 500
let runsFtsReady = true

/** Prepared statements are compiled once and reused; every hot path (events, run updates) goes through here. */
function stmt(sql: string): Database.Statement {
  let st = statements.get(sql)
  if (!st) {
    st = getDb().prepare(sql)
    if (statements.size > 200) statements.clear()
    statements.set(sql, st)
  }
  return st
}

/** Set when the database file was unreadable at startup and a fresh one was created (the damaged file is kept aside). */
let dbRecovered: string | null = null

export function openDb(): Database.Database {
  if (database) return database
  try {
    return initDb()
  } catch (err) {
    // A corrupt file must not keep an unattended Jarvis from starting: keep it for recovery and begin a new one.
    const code = (err as { code?: string }).code ?? ''
    if (!/^SQLITE_(CORRUPT|NOTADB)/.test(code)) throw err
    const aside = `${paths.db}.corrupt-${Date.now()}`
    for (const suffix of ['', '-wal', '-shm']) if (existsSync(paths.db + suffix)) renameSync(paths.db + suffix, aside + suffix)
    dbRecovered = `The database was unreadable (${code}); it was moved to ${aside} and a new one was started. Run history before this point is in that file.`
    const db = initDb()
    audit('system', 'system', dbRecovered)
    return db
  }
}

function initDb(): Database.Database {
  const db = new Database(paths.db)
  try {
    return setUp(db)
  } catch (err) {
    db.close()
    throw err
  }
}

function setUp(db: Database.Database): Database.Database {
  db.pragma('journal_mode = WAL')
  // WAL + NORMAL survives power loss without corruption (at worst the last commit is lost) and avoids an fsync per event.
  db.pragma('synchronous = NORMAL')
  db.pragma('busy_timeout = 5000')
  db.pragma('foreign_keys = ON')
  db.pragma('cache_size = -8000')
  db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT,
      status TEXT NOT NULL,
      trigger TEXT NOT NULL,
      trigger_ref TEXT,
      conversation_key TEXT,
      cwd TEXT NOT NULL,
      prompt TEXT NOT NULL,
      session_id TEXT,
      parent_run_id TEXT,
      result TEXT,
      error TEXT,
      usage TEXT,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS runs_created ON runs(created_at DESC);
    CREATE INDEX IF NOT EXISTS runs_conv ON runs(conversation_key, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS runs_trigger_ref ON runs(trigger, trigger_ref) WHERE trigger = 'imported';

    CREATE TABLE IF NOT EXISTS reply_delivery (
      run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      target TEXT NOT NULL,
      state TEXT NOT NULL,
      text_hash TEXT,
      bubble_count INTEGER,
      noted INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS inbound_reply_receipts (
      trigger TEXT NOT NULL,
      message_id TEXT NOT NULL,
      accepted_at INTEGER NOT NULL,
      PRIMARY KEY (trigger, message_id)
    );
    CREATE INDEX IF NOT EXISTS inbound_reply_receipts_age ON inbound_reply_receipts(accepted_at);

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      ts INTEGER NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_run ON events(run_id, seq);

    CREATE VIRTUAL TABLE IF NOT EXISTS transcript_fts USING fts5(run_id UNINDEXED, role UNINDEXED, ts UNINDEXED, text);

    CREATE TABLE IF NOT EXISTS conversations (
      key TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      session_id TEXT,
      cwd TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      input TEXT NOT NULL,
      rule_id TEXT,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      actor TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      before TEXT,
      after TEXT
    );

    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS skill_activity (
      name TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      action TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (name, run_id, action)
    );
    CREATE INDEX IF NOT EXISTS skill_activity_run ON skill_activity(run_id);
    CREATE TABLE IF NOT EXISTS skill_pages (key TEXT PRIMARY KEY, hash TEXT NOT NULL, ts INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS skill_pages_ts ON skill_pages(ts);
    CREATE TABLE IF NOT EXISTS faults (
      fingerprint TEXT PRIMARY KEY, source TEXT NOT NULL, cls TEXT NOT NULL, name TEXT NOT NULL, message TEXT NOT NULL, sample TEXT NOT NULL,
      count INTEGER NOT NULL, window_count INTEGER NOT NULL, window_start INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
      status TEXT NOT NULL, attempts INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL, repair_run_id TEXT, commit_sha TEXT, note TEXT, assessment TEXT
    );
    CREATE TABLE IF NOT EXISTS rsi_metrics (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, commit_sha TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS rsi_metrics_time ON rsi_metrics(ts);
    CREATE TABLE IF NOT EXISTS correction_cases (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      category TEXT NOT NULL, UNIQUE (run_id, category)
    );
    CREATE INDEX IF NOT EXISTS correction_cases_ts ON correction_cases(ts);
    CREATE INDEX IF NOT EXISTS faults_seen ON faults(last_seen DESC);
    CREATE INDEX IF NOT EXISTS faults_due ON faults(next_attempt_at) WHERE status = 'open' AND cls != 'env';
  `)
  migrate(db)
  runsFtsReady = !db.prepare('SELECT 1 FROM kv WHERE key = ?').get(RUNS_FTS_CURSOR_KEY)
  const stale = db.prepare(`UPDATE runs SET status = 'failed', error = ?, finished_at = ? WHERE status IN ('queued','running','awaiting_approval') RETURNING *`).all(INTERRUPTED_ERROR, Date.now()) as RunRow[]
  interrupted = stale.map(toRun)
  db.prepare(`UPDATE approvals SET status = 'expired', resolved_at = ? WHERE status = 'pending'`).run(Date.now())
  database = db
  return db
}


function addColumn(db: Database.Database, table: string, column: string, type: string): void {
  const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
}

/**
 * Schema changes after the base tables, each applied once in order; PRAGMA user_version counts those applied.
 * Append additive steps only (older builds still open the database after a rollback); never edit or reorder a shipped one.
 */
const MIGRATIONS: ((db: Database.Database) => void)[] = [
  // 1. Changes made before versioning, so they tolerate databases that already have them.
  (db) => {
    addColumn(db, 'faults', 'assessment', 'TEXT')
    addColumn(db, 'conversations', 'context', 'TEXT')
    // Page fingerprints used to live in kv with no timestamp, so they could never be pruned.
    db.prepare("DELETE FROM kv WHERE key >= 'skill-page:' AND key < 'skill-page;'").run()
  },
  (db) => {
    db.exec(`ALTER TABLE runs ADD COLUMN request_key TEXT;
      CREATE UNIQUE INDEX runs_request_key ON runs(COALESCE(parent_run_id, ''), request_key)
      WHERE request_key IS NOT NULL`)
  },
  (db) => {
    db.exec(`CREATE TABLE jobs (
      id TEXT PRIMARY KEY, type TEXT NOT NULL, payload TEXT NOT NULL,
      run_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      last_error TEXT, output TEXT, run_id TEXT UNIQUE,
      CHECK (status IN ('pending', 'running', 'done', 'failed')),
      CHECK (status != 'done' OR (output IS NOT NULL AND length(trim(output)) > 0))
    );
    CREATE INDEX jobs_due ON jobs(status, run_at)`)
  },
  (db) => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS runs_status ON runs(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS runs_parent ON runs(parent_run_id, created_at DESC) WHERE parent_run_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS runs_prune_finished ON runs(finished_at) WHERE finished_at IS NOT NULL AND trigger != 'imported';
      CREATE INDEX IF NOT EXISTS approvals_status ON approvals(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS reply_delivery_active ON reply_delivery(state) WHERE state IN ('pending','sending','queued','uncertain') AND (state != 'uncertain' OR noted = 0);
    `)
  },
  (db) => {
    db.exec(`CREATE INDEX IF NOT EXISTS jobs_retryable_due ON jobs(run_at)
      WHERE status IN ('pending', 'failed') AND attempts < 3 AND last_error IS NOT 'cancelled' AND last_error IS NOT 'abandoned'`)
  },
  (db) => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS faults_due_eligible ON faults(next_attempt_at)
        WHERE status = 'open' AND (cls = 'code' OR (cls = 'unknown' AND window_count >= 3));
      CREATE INDEX IF NOT EXISTS events_transcript_ts ON events(ts, id)
        WHERE type IN ('user', 'text');
      CREATE INDEX IF NOT EXISTS skill_activity_stats ON skill_activity(ts, name, action, run_id)
    `)
  },
  // Covers scheduledRunsSince, so its 30-second poll never reads run rows.
  (db) => {
    db.exec(`CREATE INDEX IF NOT EXISTS runs_scheduled ON runs(created_at DESC, id, status, finished_at) WHERE trigger = 'schedule'`)
  },
  // Materialized conversation summaries + content-synced FTS5 trigram index on runs(title, prompt).
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        key TEXT PRIMARY KEY,
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        turns INTEGER NOT NULL,
        title TEXT NOT NULL,
        provider TEXT NOT NULL,
        last_status TEXT NOT NULL,
        source TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS conversation_summaries_updated ON conversation_summaries(updated_at DESC);

      INSERT OR REPLACE INTO conversation_summaries (key, started_at, updated_at, turns, title, provider, last_status, source)
      SELECT r.conversation_key, MIN(r.created_at), MAX(r.created_at), COUNT(*),
        (SELECT title FROM runs f WHERE f.conversation_key = r.conversation_key ORDER BY created_at ASC LIMIT 1),
        (SELECT provider FROM runs l WHERE l.conversation_key = r.conversation_key ORDER BY created_at DESC LIMIT 1),
        (SELECT status FROM runs l WHERE l.conversation_key = r.conversation_key ORDER BY created_at DESC LIMIT 1),
        (SELECT trigger FROM runs f WHERE f.conversation_key = r.conversation_key ORDER BY created_at ASC LIMIT 1)
      FROM runs r WHERE r.conversation_key IS NOT NULL
      GROUP BY r.conversation_key;

      CREATE TRIGGER IF NOT EXISTS runs_ai_conv AFTER INSERT ON runs WHEN NEW.conversation_key IS NOT NULL BEGIN
        INSERT INTO conversation_summaries (key, started_at, updated_at, turns, title, provider, last_status, source)
        VALUES (NEW.conversation_key, NEW.created_at, NEW.created_at, 1, NEW.title, NEW.provider, NEW.status, NEW.trigger)
        ON CONFLICT(key) DO UPDATE SET
          started_at = MIN(conversation_summaries.started_at, excluded.started_at),
          updated_at = MAX(conversation_summaries.updated_at, excluded.updated_at),
          turns = conversation_summaries.turns + 1,
          title = CASE WHEN excluded.started_at < conversation_summaries.started_at THEN excluded.title ELSE conversation_summaries.title END,
          source = CASE WHEN excluded.started_at < conversation_summaries.started_at THEN excluded.source ELSE conversation_summaries.source END,
          provider = CASE WHEN excluded.updated_at >= conversation_summaries.updated_at THEN excluded.provider ELSE conversation_summaries.provider END,
          last_status = CASE WHEN excluded.updated_at >= conversation_summaries.updated_at THEN excluded.last_status ELSE conversation_summaries.last_status END;
      END;

      CREATE TRIGGER IF NOT EXISTS runs_au_conv AFTER UPDATE OF title, provider, status, trigger, created_at, conversation_key ON runs
      WHEN OLD.title IS NOT NEW.title OR OLD.provider IS NOT NEW.provider OR OLD.status IS NOT NEW.status
        OR OLD.trigger IS NOT NEW.trigger OR OLD.created_at IS NOT NEW.created_at OR OLD.conversation_key IS NOT NEW.conversation_key
      BEGIN
        DELETE FROM conversation_summaries WHERE key = OLD.conversation_key AND OLD.conversation_key IS NOT NULL;
        INSERT INTO conversation_summaries (key, started_at, updated_at, turns, title, provider, last_status, source)
        SELECT OLD.conversation_key, MIN(created_at), MAX(created_at), COUNT(*),
          (SELECT title FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at ASC LIMIT 1),
          (SELECT provider FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at DESC LIMIT 1),
          (SELECT status FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at DESC LIMIT 1),
          (SELECT trigger FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at ASC LIMIT 1)
        FROM runs WHERE OLD.conversation_key IS NOT NULL AND conversation_key = OLD.conversation_key
        HAVING COUNT(*) > 0;
        DELETE FROM conversation_summaries WHERE key = NEW.conversation_key AND NEW.conversation_key IS NOT NULL AND NEW.conversation_key IS NOT OLD.conversation_key;
        INSERT INTO conversation_summaries (key, started_at, updated_at, turns, title, provider, last_status, source)
        SELECT NEW.conversation_key, MIN(created_at), MAX(created_at), COUNT(*),
          (SELECT title FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at ASC LIMIT 1),
          (SELECT provider FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at DESC LIMIT 1),
          (SELECT status FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at DESC LIMIT 1),
          (SELECT trigger FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at ASC LIMIT 1)
        FROM runs WHERE NEW.conversation_key IS NOT NULL AND NEW.conversation_key IS NOT OLD.conversation_key AND conversation_key = NEW.conversation_key
        HAVING COUNT(*) > 0;
      END;

      CREATE TRIGGER IF NOT EXISTS runs_ad_conv AFTER DELETE ON runs WHEN OLD.conversation_key IS NOT NULL BEGIN
        DELETE FROM conversation_summaries WHERE key = OLD.conversation_key;
        INSERT INTO conversation_summaries (key, started_at, updated_at, turns, title, provider, last_status, source)
        SELECT OLD.conversation_key, MIN(created_at), MAX(created_at), COUNT(*),
          (SELECT title FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at ASC LIMIT 1),
          (SELECT provider FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at DESC LIMIT 1),
          (SELECT status FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at DESC LIMIT 1),
          (SELECT trigger FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at ASC LIMIT 1)
        FROM runs WHERE conversation_key = OLD.conversation_key
        HAVING COUNT(*) > 0;
      END;

      CREATE VIRTUAL TABLE IF NOT EXISTS runs_fts USING fts5(title, prompt, content='runs', content_rowid='rowid', tokenize='trigram');

      CREATE TRIGGER IF NOT EXISTS runs_ai_fts AFTER INSERT ON runs
      WHEN (SELECT value FROM kv WHERE key = 'runs_fts:cursor') IS NULL
        OR NEW.rowid <= CAST((SELECT value FROM kv WHERE key = 'runs_fts:cursor') AS INTEGER)
      BEGIN
        INSERT INTO runs_fts(rowid, title, prompt) VALUES (NEW.rowid, NEW.title, NEW.prompt);
      END;

      CREATE TRIGGER IF NOT EXISTS runs_ad_fts AFTER DELETE ON runs
      WHEN (SELECT value FROM kv WHERE key = 'runs_fts:cursor') IS NULL
        OR OLD.rowid <= CAST((SELECT value FROM kv WHERE key = 'runs_fts:cursor') AS INTEGER)
      BEGIN
        INSERT INTO runs_fts(runs_fts, rowid, title, prompt) VALUES ('delete', OLD.rowid, OLD.title, OLD.prompt);
      END;

      CREATE TRIGGER IF NOT EXISTS runs_au_fts AFTER UPDATE OF title, prompt ON runs
      WHEN (OLD.title IS NOT NEW.title OR OLD.prompt IS NOT NEW.prompt)
        AND ((SELECT value FROM kv WHERE key = 'runs_fts:cursor') IS NULL
          OR OLD.rowid <= CAST((SELECT value FROM kv WHERE key = 'runs_fts:cursor') AS INTEGER))
      BEGIN
        INSERT INTO runs_fts(runs_fts, rowid, title, prompt) VALUES ('delete', OLD.rowid, OLD.title, OLD.prompt);
        INSERT INTO runs_fts(rowid, title, prompt) VALUES (NEW.rowid, NEW.title, NEW.prompt);
      END;
    `)
    // Existing runs are backfilled in chunks after the window opens; empty DBs are ready immediately.
    if (db.prepare('SELECT 1 FROM runs LIMIT 1').get()) {
      db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(RUNS_FTS_CURSOR_KEY, '0')
    }
  },
  // A status, provider, title or source change cannot move a conversation's bounds or turn count, so it re-reads only
  // the first and last turn. Anything else, or a missing summary, still recounts the whole conversation.
  (db) => {
    db.exec(`
      DROP TRIGGER IF EXISTS runs_au_conv;
      DROP TRIGGER IF EXISTS runs_au_conv_ends;

      CREATE TRIGGER runs_au_conv_ends AFTER UPDATE OF title, provider, status, trigger ON runs
      WHEN NEW.conversation_key IS NOT NULL AND OLD.conversation_key IS NEW.conversation_key AND OLD.created_at IS NEW.created_at
        AND (OLD.title IS NOT NEW.title OR OLD.provider IS NOT NEW.provider OR OLD.status IS NOT NEW.status OR OLD.trigger IS NOT NEW.trigger)
      BEGIN
        UPDATE conversation_summaries SET
          (title, source) = (SELECT title, trigger FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at ASC LIMIT 1),
          (provider, last_status) = (SELECT provider, status FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at DESC LIMIT 1)
        WHERE key = NEW.conversation_key;
      END;

      CREATE TRIGGER runs_au_conv AFTER UPDATE OF title, provider, status, trigger, created_at, conversation_key ON runs
      WHEN OLD.created_at IS NOT NEW.created_at OR OLD.conversation_key IS NOT NEW.conversation_key
        OR ((OLD.title IS NOT NEW.title OR OLD.provider IS NOT NEW.provider OR OLD.status IS NOT NEW.status OR OLD.trigger IS NOT NEW.trigger)
          AND NEW.conversation_key IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conversation_summaries WHERE key = NEW.conversation_key))
      BEGIN
        DELETE FROM conversation_summaries WHERE key = OLD.conversation_key AND OLD.conversation_key IS NOT NULL;
        INSERT INTO conversation_summaries (key, started_at, updated_at, turns, title, provider, last_status, source)
        SELECT OLD.conversation_key, MIN(created_at), MAX(created_at), COUNT(*),
          (SELECT title FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at ASC LIMIT 1),
          (SELECT provider FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at DESC LIMIT 1),
          (SELECT status FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at DESC LIMIT 1),
          (SELECT trigger FROM runs WHERE conversation_key = OLD.conversation_key ORDER BY created_at ASC LIMIT 1)
        FROM runs WHERE OLD.conversation_key IS NOT NULL AND conversation_key = OLD.conversation_key
        HAVING COUNT(*) > 0;
        DELETE FROM conversation_summaries WHERE key = NEW.conversation_key AND NEW.conversation_key IS NOT NULL AND NEW.conversation_key IS NOT OLD.conversation_key;
        INSERT INTO conversation_summaries (key, started_at, updated_at, turns, title, provider, last_status, source)
        SELECT NEW.conversation_key, MIN(created_at), MAX(created_at), COUNT(*),
          (SELECT title FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at ASC LIMIT 1),
          (SELECT provider FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at DESC LIMIT 1),
          (SELECT status FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at DESC LIMIT 1),
          (SELECT trigger FROM runs WHERE conversation_key = NEW.conversation_key ORDER BY created_at ASC LIMIT 1)
        FROM runs WHERE NEW.conversation_key IS NOT NULL AND NEW.conversation_key IS NOT OLD.conversation_key AND conversation_key = NEW.conversation_key
        HAVING COUNT(*) > 0;
      END;
    `)
  },
  // Hourly UTC rollup for runStats(sinceMs), backfilled in chunks after boot with cursor-aware triggers.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS run_hourly_stats (
        hour_utc INTEGER NOT NULL,
        status TEXT NOT NULL,
        is_imported INTEGER NOT NULL,
        cnt INTEGER NOT NULL,
        tokens INTEGER NOT NULL,
        PRIMARY KEY (hour_utc, status, is_imported)
      ) WITHOUT ROWID;

      CREATE TRIGGER IF NOT EXISTS runs_ai_hourly_stats AFTER INSERT ON runs
      WHEN NEW.created_at >= 0
        AND ((SELECT value FROM kv WHERE key = 'run_hourly_stats:cursor') IS NULL
          OR NEW.rowid <= CAST((SELECT value FROM kv WHERE key = 'run_hourly_stats:cursor') AS INTEGER))
      BEGIN
        INSERT INTO run_hourly_stats (hour_utc, status, is_imported, cnt, tokens)
        VALUES (
          NEW.created_at / 3600000,
          NEW.status,
          CASE WHEN NEW.trigger = 'imported' THEN 1 ELSE 0 END,
          1,
          CASE WHEN NEW.trigger != 'imported' AND NEW.usage IS NOT NULL AND json_valid(NEW.usage)
            THEN COALESCE(json_extract(NEW.usage, '$.inputTokens') + json_extract(NEW.usage, '$.outputTokens'), 0)
            ELSE 0 END
        )
        ON CONFLICT(hour_utc, status, is_imported) DO UPDATE SET
          cnt = run_hourly_stats.cnt + 1,
          tokens = run_hourly_stats.tokens + excluded.tokens;
      END;

      CREATE TRIGGER IF NOT EXISTS runs_au_hourly_stats AFTER UPDATE OF status, trigger, usage, created_at ON runs
      WHEN (OLD.status IS NOT NEW.status OR OLD.trigger IS NOT NEW.trigger
            OR OLD.usage IS NOT NEW.usage OR OLD.created_at IS NOT NEW.created_at)
        AND ((SELECT value FROM kv WHERE key = 'run_hourly_stats:cursor') IS NULL
          OR NEW.rowid <= CAST((SELECT value FROM kv WHERE key = 'run_hourly_stats:cursor') AS INTEGER))
      BEGIN
        UPDATE run_hourly_stats
        SET cnt = cnt - 1,
            tokens = tokens - (
              CASE WHEN OLD.trigger != 'imported' AND OLD.usage IS NOT NULL AND json_valid(OLD.usage)
                THEN COALESCE(json_extract(OLD.usage, '$.inputTokens') + json_extract(OLD.usage, '$.outputTokens'), 0)
                ELSE 0 END
            )
        WHERE OLD.created_at >= 0
          AND hour_utc = OLD.created_at / 3600000
          AND status = OLD.status
          AND is_imported = CASE WHEN OLD.trigger = 'imported' THEN 1 ELSE 0 END;
        DELETE FROM run_hourly_stats
        WHERE OLD.created_at >= 0
          AND hour_utc = OLD.created_at / 3600000
          AND status = OLD.status
          AND is_imported = CASE WHEN OLD.trigger = 'imported' THEN 1 ELSE 0 END
          AND cnt <= 0;
        INSERT INTO run_hourly_stats (hour_utc, status, is_imported, cnt, tokens)
        SELECT
          NEW.created_at / 3600000,
          NEW.status,
          CASE WHEN NEW.trigger = 'imported' THEN 1 ELSE 0 END,
          1,
          CASE WHEN NEW.trigger != 'imported' AND NEW.usage IS NOT NULL AND json_valid(NEW.usage)
            THEN COALESCE(json_extract(NEW.usage, '$.inputTokens') + json_extract(NEW.usage, '$.outputTokens'), 0)
            ELSE 0 END
        WHERE NEW.created_at >= 0
        ON CONFLICT(hour_utc, status, is_imported) DO UPDATE SET
          cnt = run_hourly_stats.cnt + 1,
          tokens = run_hourly_stats.tokens + excluded.tokens;
      END;

      CREATE TRIGGER IF NOT EXISTS runs_ad_hourly_stats AFTER DELETE ON runs
      WHEN OLD.created_at >= 0
        AND ((SELECT value FROM kv WHERE key = 'run_hourly_stats:cursor') IS NULL
          OR OLD.rowid <= CAST((SELECT value FROM kv WHERE key = 'run_hourly_stats:cursor') AS INTEGER))
      BEGIN
        UPDATE run_hourly_stats
        SET cnt = cnt - 1,
            tokens = tokens - (
              CASE WHEN OLD.trigger != 'imported' AND OLD.usage IS NOT NULL AND json_valid(OLD.usage)
                THEN COALESCE(json_extract(OLD.usage, '$.inputTokens') + json_extract(OLD.usage, '$.outputTokens'), 0)
                ELSE 0 END
            )
        WHERE hour_utc = OLD.created_at / 3600000
          AND status = OLD.status
          AND is_imported = CASE WHEN OLD.trigger = 'imported' THEN 1 ELSE 0 END;
        DELETE FROM run_hourly_stats
        WHERE hour_utc = OLD.created_at / 3600000
          AND status = OLD.status
          AND is_imported = CASE WHEN OLD.trigger = 'imported' THEN 1 ELSE 0 END
          AND cnt <= 0;
      END;
    `)
    if (db.prepare('SELECT 1 FROM runs LIMIT 1').get()) {
      db.prepare(`INSERT INTO kv (key, value) VALUES (?, '0') ON CONFLICT(key) DO UPDATE SET value = '0'`).run(RUN_STATS_CURSOR_KEY)
    }
  },
  // Tracks the latest memory/identity snapshot delivered to a resumed session without mutating its immutable prompt prefix.
  (db) => {
    addColumn(db, 'conversations', 'memory_context', 'TEXT')
  },
  // Covers listAudit(kind), avoiding a full table scan on filtered audit queries.
  (db) => {
    db.exec(`CREATE INDEX IF NOT EXISTS audit_kind_id ON audit(kind, id DESC)`)
  }
]

function migrate(db: Database.Database): void {
  // A rolled-back build opens a newer schema as is: migrations only add, so older code keeps working.
  const version = db.pragma('user_version', { simple: true }) as number
  for (let i = version; i < MIGRATIONS.length; i++) {
    db.transaction(() => {
      MIGRATIONS[i](db)
      db.pragma(`user_version = ${i + 1}`)
    })()
  }
}

/** Hands out the interrupted runs once, for recovery after startup. */
export function takeInterruptedRuns(): Run[] {
  const runs = interrupted
  interrupted = []
  return runs
}

export function getDb(): Database.Database {
  if (!database) throw new Error(`Database is not open for ${paths.home}`)
  return database
}

type RunRow = {
  id: string
  title: string
  provider: Run['provider']
  model: string | null
  status: RunStatus
  trigger: Run['trigger']
  trigger_ref: string | null
  conversation_key: string | null
  cwd: string
  prompt: string
  session_id: string | null
  parent_run_id: string | null
  result: string | null
  error: string | null
  usage: string | null
  created_at: number
  started_at: number | null
  finished_at: number | null
}

function toRun(r: RunRow): Run {
  return {
    id: r.id,
    title: r.title,
    provider: r.provider,
    model: r.model,
    status: r.status,
    trigger: r.trigger,
    triggerRef: r.trigger_ref,
    conversationKey: r.conversation_key,
    cwd: r.cwd,
    prompt: r.prompt,
    sessionId: r.session_id,
    parentRunId: r.parent_run_id,
    result: r.result,
    error: r.error,
    usage: r.usage ? (JSON.parse(r.usage) as RunUsage) : null,
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at
  }
}

export type ReplyState = 'not_applicable' | 'pending' | 'sending' | 'queued' | 'sent' | 'uncertain'
export const IMESSAGE_OUTBOX = 'imessage:outbox'

/** Persist delivery claims before I/O, even if the machine loses power after a send. */
export function replyTransaction<T>(fn: () => T): T {
  const db = getDb()
  if (db.inTransaction) return fn()
  db.pragma('synchronous = FULL')
  try { return db.transaction(fn)() }
  finally { db.pragma('synchronous = NORMAL') }
}

export function replyTransition(id: string, from: ReplyState, to: ReplyState): boolean {
  const update = () => !!stmt('UPDATE reply_delivery SET state = ? WHERE run_id = ? AND state = ?').run(to, id, from).changes
  return to === 'sending' ? replyTransaction(update) : update()
}

export function replyPayload(id: string, hash: string, count: number): void {
  stmt("UPDATE reply_delivery SET text_hash = ?, bubble_count = ? WHERE run_id = ? AND state = 'sending'").run(hash, count, id)
}

export function claimReplyNote(id: string): boolean {
  return replyTransaction(() => !!stmt("UPDATE reply_delivery SET noted = 1 WHERE run_id = ? AND state = 'uncertain' AND noted = 0").run(id).changes)
}

export function ownedReplyDestination(id: string): string | undefined {
  return (stmt('SELECT target FROM reply_delivery WHERE run_id = ?').get(id) as { target: string } | undefined)?.target
}

export function interruptedReplies(now = Date.now()): { run: Run; target: string; state: ReplyState }[] {
  const rows = stmt(`SELECT runs.*, d.target, d.state FROM reply_delivery d JOIN runs ON runs.id = d.run_id
    WHERE d.state IN ('pending','sending','queued','uncertain')
      AND (d.state != 'uncertain' OR d.noted = 0)
      AND runs.finished_at BETWEEN ? AND ? AND (runs.error IS NULL OR runs.error != ?) ORDER BY runs.finished_at`)
    .all(now - 60 * 60_000, now, INTERRUPTED_ERROR) as (RunRow & { target: string; state: ReplyState })[]
  return rows.map(row => ({ run: toRun(row), target: row.target, state: row.state }))
}

const INBOUND_RECEIPT_AGE = 6 * 3600_000

export function hasInboundReplyReceipt(trigger: Run['trigger'], messageId: string): boolean {
  return !!stmt('SELECT 1 FROM inbound_reply_receipts WHERE trigger = ? AND message_id = ? AND accepted_at >= ?')
    .get(trigger, messageId, Date.now() - INBOUND_RECEIPT_AGE)
}

export function rememberInboundReplyReceipts(trigger: Run['trigger'], ids?: string[]): void {
  if (!ids?.length) return
  replyTransaction(() => {
    const now = Date.now()
    stmt('DELETE FROM inbound_reply_receipts WHERE accepted_at < ?').run(now - INBOUND_RECEIPT_AGE)
    for (const id of ids) stmt('INSERT OR REPLACE INTO inbound_reply_receipts VALUES (?, ?, ?)').run(trigger, id, now)
  })
}

export function insertRun(run: Run, requestKey?: string, replyTo?: string, inboundIds?: string[]): Run {
  const insert = () => stmt(
    `INSERT INTO runs (id,title,provider,model,status,trigger,trigger_ref,conversation_key,cwd,prompt,session_id,parent_run_id,result,error,usage,created_at,started_at,finished_at,request_key)
     VALUES (@id,@title,@provider,@model,@status,@trigger,@triggerRef,@conversationKey,@cwd,@prompt,@sessionId,@parentRunId,@result,@error,@usage,@createdAt,@startedAt,@finishedAt,@requestKey)
     ON CONFLICT (COALESCE(parent_run_id, ''), request_key) WHERE request_key IS NOT NULL DO NOTHING`
  ).run({ ...run, usage: run.usage ? JSON.stringify(run.usage) : null, requestKey: requestKey ?? null })
  const inserted = replyTo ? replyTransaction(() => {
    const result = insert()
    if (result.changes) {
      stmt("INSERT OR IGNORE INTO reply_delivery (run_id, target, state) VALUES (?, ?, 'pending')").run(run.id, replyTo)
      rememberInboundReplyReceipts(run.trigger, inboundIds)
    }
    return result
  }) : insert()
  if (!inserted.changes) {
    const existing = stmt(`SELECT * FROM runs WHERE COALESCE(parent_run_id, '') = ? AND request_key = ?`)
      .get(run.parentRunId ?? '', requestKey) as RunRow
    return toRun(existing)
  }
  bus.emit('run:update', run)
  return run
}

const runColumns: Record<string, string> = {
  title: 'title',
  provider: 'provider',
  model: 'model',
  status: 'status',
  sessionId: 'session_id',
  result: 'result',
  error: 'error',
  usage: 'usage',
  startedAt: 'started_at',
  finishedAt: 'finished_at'
}

export function updateRun(id: string, patch: Partial<Run>): Run {
  const sets: string[] = []
  const values: Record<string, unknown> = { id }
  for (const [k, v] of Object.entries(patch)) {
    const col = runColumns[k]
    if (!col) continue
    sets.push(`${col} = @${k}`)
    values[k] = k === 'usage' && v ? JSON.stringify(v) : v
  }
  if (sets.length) stmt(`UPDATE runs SET ${sets.join(', ')} WHERE id = @id`).run(values)
  const run = getRun(id)!
  bus.emit('run:update', run)
  return run
}

export function getRun(id: string): Run | null {
  const row = stmt('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined
  return row ? toRun(row) : null
}

/** True once runs_fts has been fully populated; while false, searches fall back to the LIKE path. */
export function isRunsFtsReady(): boolean {
  return runsFtsReady
}

export interface FtsBackfillChunk {
  indexed: number
  cursor: number | null
  done: boolean
}

export interface FtsBackfillOptions {
  batchSize?: number
  yieldMs?: number
  signal?: AbortSignal
  onChunk?: (chunk: FtsBackfillChunk) => void
}

function backfillRunsFtsBatch(batchSize: number): FtsBackfillChunk {
  const db = getDb()
  let result: FtsBackfillChunk = { indexed: 0, cursor: null, done: true }
  db.transaction(() => {
    const row = stmt('SELECT value FROM kv WHERE key = ?').get(RUNS_FTS_CURSOR_KEY) as { value: string } | undefined
    if (!row) {
      result = { indexed: 0, cursor: null, done: true }
      return
    }
    const cursor = Number(row.value)
    const rows = stmt('SELECT rowid, title, prompt FROM runs WHERE rowid > ? ORDER BY rowid ASC LIMIT ?').all(cursor, batchSize) as {
      rowid: number
      title: string
      prompt: string
    }[]
    const insertFts = stmt('INSERT INTO runs_fts(rowid, title, prompt) VALUES (?, ?, ?)')
    for (const r of rows) insertFts.run(r.rowid, r.title, r.prompt)
    const nextCursor = rows.length ? rows[rows.length - 1].rowid : cursor
    const hasMore = !!stmt('SELECT 1 FROM runs WHERE rowid > ? LIMIT 1').get(nextCursor)
    if (!hasMore) {
      stmt('DELETE FROM kv WHERE key = ?').run(RUNS_FTS_CURSOR_KEY)
      result = { indexed: rows.length, cursor: null, done: true }
    } else {
      stmt('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(RUNS_FTS_CURSOR_KEY, String(nextCursor))
      result = { indexed: rows.length, cursor: nextCursor, done: false }
    }
  })()
  if (result.done) runsFtsReady = true
  return result
}

/**
 * Incrementally populates runs_fts in small transactions after the window opens so upgrading a 100k-run DB
 * never blocks startup. Safe to abort/restart at any chunk boundary; searches use LIKE until completion.
 */
export async function backfillRunsFtsChunked(opts: FtsBackfillOptions = {}): Promise<number> {
  if (runsFtsReady || opts.signal?.aborted || !database) return 0
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_FTS_BACKFILL_BATCH)
  const yieldMs = Math.max(0, opts.yieldMs ?? 0)
  let total = 0
  while (!opts.signal?.aborted && database) {
    const step = backfillRunsFtsBatch(batchSize)
    total += step.indexed
    opts.onChunk?.(step)
    if (step.done) break
    await new Promise<void>((resolve) => {
      if (yieldMs === 0) setImmediate(resolve)
      else setTimeout(resolve, yieldMs)
    })
  }
  return total
}

/** A search term as a LIKE pattern: "50%" or "a_b" match literally instead of acting as wildcards. */
const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`

/** Trigram FTS5 phrase prefilter for queries with >= 3 Unicode codepoints; paired with LIKE to preserve exact semantics. */
const ftsTrigramQuery = (q: string): string | null =>
  runsFtsReady && !q.includes('\0') && Array.from(q).length >= 3 ? `"${q.replace(/"/g, '""')}"` : null

/** Small FTS hit sets use exact rowids directly; larger ones try a bounded index-order scan before falling back to full FTS. */
const FTS_PROBE_LIMIT = 129
const MAX_WALK_LIMIT = 1000
const MAX_RUNS_WALK_BUDGET = 10_000
const MAX_CONVS_WALK_BUDGET = 6_000
const MAX_CONVS_TURN_BUDGET = 10_000
const CONV_SUMMARY_COLS = 'key, started_at startedAt, updated_at updatedAt, turns, title, provider, last_status lastStatus, source'

function probeRunsFts(fts: string): number[] | null {
  const rows = stmt('SELECT rowid FROM runs_fts WHERE runs_fts MATCH ? LIMIT ?').all(fts, FTS_PROBE_LIMIT) as { rowid: number }[]
  return rows.length < FTS_PROBE_LIMIT ? rows.map((r) => r.rowid) : null
}

export function listRuns(opts: { status?: RunStatus; trigger?: string; triggerRef?: string; since?: number; conversationKey?: string; parentRunId?: string; limit?: number; before?: number; beforeId?: string; q?: string }): Run[] {
  const where: string[] = []
  const innerWhere: string[] = []
  const outerWhere: string[] = []
  let hasIndexedEq = false
  const addIndexedEq = (clause: string) => {
    where.push(clause)
    if (!hasIndexedEq) {
      innerWhere.push(clause)
      hasIndexedEq = true
    } else {
      outerWhere.push(clause)
    }
  }
  const limit = opts.limit ?? 100
  const params: Record<string, unknown> = { limit }
  if (opts.conversationKey) (addIndexedEq('conversation_key = @ck'), (params.ck = opts.conversationKey))
  if (opts.parentRunId) (addIndexedEq('parent_run_id = @parent'), (params.parent = opts.parentRunId))
  if (opts.status) (addIndexedEq('status = @status'), (params.status = opts.status))
  if (opts.trigger) (where.push('trigger = @trigger'), outerWhere.push('trigger = @trigger'), (params.trigger = opts.trigger))
  if (opts.triggerRef) (where.push('trigger_ref = @triggerRef'), outerWhere.push('trigger_ref = @triggerRef'), (params.triggerRef = opts.triggerRef))
  if (opts.since !== undefined) (where.push('created_at >= @since'), innerWhere.push('created_at >= @since'), (params.since = opts.since))
  if (opts.before !== undefined) {
    params.before = opts.before
    if (opts.beforeId !== undefined) {
      where.push('(created_at, id) < (@before, @beforeId)')
      innerWhere.push('(created_at, id) < (@before, @beforeId)')
      params.beforeId = opts.beforeId
    } else {
      where.push('created_at < @before')
      innerWhere.push('created_at < @before')
    }
  }
  if (opts.q) {
    if (limit === 0) return []
    const like = likePattern(opts.q)
    const fts = ftsTrigramQuery(opts.q)
    const likeClause = "(title LIKE @q ESCAPE '\\' OR prompt LIKE @q ESCAPE '\\')"
    if (fts) {
      const exact = probeRunsFts(fts)
      if (exact) {
        if (!exact.length) return []
        const clauses = [...where, 'rowid IN (SELECT value FROM json_each(@rowids))', likeClause]
        const sql = `SELECT * FROM runs WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT @limit`
        return (stmt(sql).all({ ...params, rowids: JSON.stringify(exact), q: like }) as RunRow[]).map(toRun)
      }
      if (limit > 0 && limit <= MAX_WALK_LIMIT) {
        const budget = Math.min(Math.max(limit * 20, 2000), MAX_RUNS_WALK_BUDGET)
        const baseSql = `SELECT * FROM runs ${innerWhere.length ? 'WHERE ' + innerWhere.join(' AND ') : ''} ORDER BY created_at DESC, id DESC LIMIT @budget`
        const walkSql = `SELECT * FROM (${baseSql}) WHERE ${[...outerWhere, likeClause].join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT @limit`
        const rows = stmt(walkSql).all({ ...params, budget, q: like }) as RunRow[]
        if (rows.length === limit) return rows.map(toRun)
      }
      where.push('rowid IN (SELECT rowid FROM runs_fts WHERE runs_fts MATCH @fts)')
      params.fts = fts
    }
    where.push(likeClause)
    params.q = like
  }
  const sql = `SELECT * FROM runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, id DESC LIMIT @limit`
  return (stmt(sql).all(params) as RunRow[]).map(toRun)
}

/**
 * Projected active-run list for QuickPanel: uses runs_status index and omits prompt/result/usage overflow columns.
 * Ordered awaiting_approval -> running -> queued, newest first within each group.
 */
export function listActiveRunSummaries(limit = 150): RunSummary[] {
  return stmt(
    `SELECT id, title, provider, status, created_at AS createdAt, started_at AS startedAt
     FROM runs
     WHERE status IN ('awaiting_approval', 'running', 'queued')
     ORDER BY CASE status WHEN 'awaiting_approval' THEN 0 WHEN 'running' THEN 1 ELSE 2 END, created_at DESC, id DESC
     LIMIT ?`
  ).all(limit) as RunSummary[]
}

/** Projected recent-run list for QuickPanel's lazy Recent tab. */
export function listRecentRunSummaries(limit = 30): RunSummary[] {
  return stmt(
    `SELECT id, title, provider, status, created_at AS createdAt, started_at AS startedAt
     FROM runs
     ORDER BY created_at DESC, id DESC
     LIMIT ?`
  ).all(limit) as RunSummary[]
}

export type ScheduledRunState = Pick<Run, 'id' | 'status' | 'finishedAt'>

/** Conversation keys that currently have at least one active run; uses the runs_status index. */
export function activeConversationKeys(): Set<string> {
  const rows = stmt(
    `SELECT DISTINCT conversation_key FROM runs
     WHERE status IN ('queued', 'running', 'awaiting_approval') AND conversation_key IS NOT NULL`
  ).all() as { conversation_key: string }[]
  return new Set(rows.map((r) => r.conversation_key))
}

/** Newest first. The literal trigger lets SQLite use the partial index runs_scheduled. */
export function scheduledRunsSince(since: number, limit: number): ScheduledRunState[] {
  return stmt(`SELECT id, status, finished_at AS finishedAt FROM runs
    WHERE trigger = 'schedule' AND created_at >= ? ORDER BY created_at DESC LIMIT ?`).all(since, limit) as ScheduledRunState[]
}

export function listConversations(limit = 100, q?: string): import('@shared/types').ConversationSummary[] {
  if (!q) {
    return stmt(
      `SELECT ${CONV_SUMMARY_COLS}
       FROM conversation_summaries
       ORDER BY updated_at DESC LIMIT @limit`
    ).all({ limit }) as import('@shared/types').ConversationSummary[]
  }
  if (limit === 0) return []
  const like = likePattern(q)
  const fts = ftsTrigramQuery(q)
  if (fts) {
    const exact = probeRunsFts(fts)
    if (exact) {
      if (!exact.length) return []
      return stmt(
        `SELECT ${CONV_SUMMARY_COLS}
         FROM conversation_summaries
         WHERE key IN (
           SELECT r.conversation_key FROM runs r
           WHERE r.conversation_key IS NOT NULL
             AND r.rowid IN (SELECT value FROM json_each(@rowids))
             AND (r.title LIKE @q ESCAPE '\\' OR r.prompt LIKE @q ESCAPE '\\')
         )
         ORDER BY updated_at DESC LIMIT @limit`
      ).all({ limit, rowids: JSON.stringify(exact), q: like }) as import('@shared/types').ConversationSummary[]
    }
    if (limit > 0 && limit <= MAX_WALK_LIMIT) {
      const budget = Math.min(Math.max(limit * 12, 1200), MAX_CONVS_WALK_BUDGET)
      const turnBudget = Math.min(Math.max(limit * 24, 2400), MAX_CONVS_TURN_BUDGET)
      const rows = stmt(
        `SELECT ${CONV_SUMMARY_COLS}
         FROM (
           SELECT key, started_at, updated_at, turns, title, provider, last_status, source,
             SUM(turns) OVER (ORDER BY updated_at DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_turns
           FROM (
             SELECT key, started_at, updated_at, turns, title, provider, last_status, source
             FROM conversation_summaries
             ORDER BY updated_at DESC LIMIT @budget
           )
         ) cs
         WHERE cs.cum_turns <= @turnBudget
           AND EXISTS (
             SELECT 1 FROM runs r
             WHERE r.conversation_key = cs.key
               AND (r.title LIKE @q ESCAPE '\\' OR r.prompt LIKE @q ESCAPE '\\')
           )
         LIMIT @limit`
      ).all({ limit, budget, turnBudget, q: like }) as import('@shared/types').ConversationSummary[]
      if (rows.length === limit) return rows
    }
    return stmt(
      `SELECT ${CONV_SUMMARY_COLS}
       FROM conversation_summaries
       WHERE key IN (
         SELECT r.conversation_key FROM runs r
         WHERE r.conversation_key IS NOT NULL
           AND r.rowid IN (SELECT rowid FROM runs_fts WHERE runs_fts MATCH @fts)
           AND (r.title LIKE @q ESCAPE '\\' OR r.prompt LIKE @q ESCAPE '\\')
       )
       ORDER BY updated_at DESC LIMIT @limit`
    ).all({ limit, fts, q: like }) as import('@shared/types').ConversationSummary[]
  }
  return stmt(
    `SELECT ${CONV_SUMMARY_COLS}
     FROM conversation_summaries
     WHERE key IN (
       SELECT conversation_key FROM runs
       WHERE conversation_key IS NOT NULL AND (title LIKE @q ESCAPE '\\' OR prompt LIKE @q ESCAPE '\\')
     )
     ORDER BY updated_at DESC LIMIT @limit`
  ).all({ limit, q: like }) as import('@shared/types').ConversationSummary[]
}

const HOUR_MS = 3_600_000
const RUN_STATS_CURSOR_KEY = 'run_hourly_stats:cursor'
const DEFAULT_RUN_STATS_BATCH = 2000

export interface BackfillRunStatsOptions {
  batchSize?: number
  yieldMs?: number
  signal?: AbortSignal
  onChunk?: (info: { processed: number; cursor: number | null; done: boolean }) => void
}

export function isRunStatsRollupReady(): boolean {
  return kvGet<number>(RUN_STATS_CURSOR_KEY) === null
}

export async function backfillRunStatsChunked(opts: BackfillRunStatsOptions = {}): Promise<{ processed: number; chunks: number; done: boolean }> {
  if (opts.signal?.aborted || !database) return { processed: 0, chunks: 0, done: false }
  if (isRunStatsRollupReady()) return { processed: 0, chunks: 0, done: true }
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_RUN_STATS_BATCH)
  const yieldMs = Math.max(0, opts.yieldMs ?? 0)
  const selectRange = stmt(
    'SELECT MAX(rowid) maxRowId, COUNT(*) cnt FROM (SELECT rowid FROM runs WHERE rowid > ? ORDER BY rowid ASC LIMIT ?)'
  )
  const upsertChunk = stmt(
    `INSERT INTO run_hourly_stats (hour_utc, status, is_imported, cnt, tokens)
     SELECT
       created_at / 3600000 AS hour_utc,
       status,
       CASE WHEN trigger = 'imported' THEN 1 ELSE 0 END AS is_imported,
       COUNT(*) AS cnt,
       SUM(
         CASE WHEN trigger != 'imported' AND usage IS NOT NULL AND json_valid(usage)
           THEN COALESCE(json_extract(usage, '$.inputTokens') + json_extract(usage, '$.outputTokens'), 0)
           ELSE 0 END
       ) AS tokens
     FROM runs
     WHERE rowid > ? AND rowid <= ? AND created_at >= 0
     GROUP BY hour_utc, status, is_imported
     ON CONFLICT(hour_utc, status, is_imported) DO UPDATE SET
       cnt = run_hourly_stats.cnt + excluded.cnt,
       tokens = run_hourly_stats.tokens + excluded.tokens`
  )
  let totalProcessed = 0
  let chunks = 0
  let done = false
  while (!opts.signal?.aborted && database) {
    let stepProcessed = 0
    let nextCursor: number | null = null
    getDb().transaction(() => {
      const cursor = kvGet<number>(RUN_STATS_CURSOR_KEY)
      if (cursor === null) {
        done = true
        return
      }
      const range = selectRange.get(cursor, batchSize) as { maxRowId: number | null; cnt: number }
      if (!range.cnt || range.maxRowId === null) {
        kvSet(RUN_STATS_CURSOR_KEY, null)
        done = true
        return
      }
      upsertChunk.run(cursor, range.maxRowId)
      stepProcessed = range.cnt
      if (range.cnt < batchSize) {
        kvSet(RUN_STATS_CURSOR_KEY, null)
        done = true
      } else {
        kvSet(RUN_STATS_CURSOR_KEY, range.maxRowId)
        nextCursor = range.maxRowId
      }
    })()
    totalProcessed += stepProcessed
    chunks += 1
    opts.onChunk?.({ processed: stepProcessed, cursor: nextCursor, done })
    if (done) break
    await new Promise<void>((resolve) => {
      if (yieldMs === 0) setImmediate(resolve)
      else setTimeout(resolve, yieldMs)
    })
  }
  return { processed: totalProcessed, chunks, done }
}

function rawRunStats(sinceMs: number): { total: number; byStatus: Record<string, number>; byDay: { day: string; count: number; tokens: number }[] } {
  const rows = stmt('SELECT status, COUNT(*) c FROM runs WHERE created_at >= ? GROUP BY status').all(sinceMs) as { status: string; c: number }[]
  const byStatus = Object.fromEntries(rows.map((r) => [r.status, r.c]))
  const days = stmt(
      `SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch', 'localtime') day, COUNT(*) count,
        COALESCE(SUM(json_extract(usage,'$.inputTokens') + json_extract(usage,'$.outputTokens')),0) tokens
       FROM runs WHERE created_at >= ? AND trigger != 'imported' GROUP BY day ORDER BY day`
    )
    .all(sinceMs) as { day: string; count: number; tokens: number }[]
  return { total: rows.reduce((a, r) => a + r.c, 0), byStatus, byDay: days }
}

export function runStats(sinceMs: number): { total: number; byStatus: Record<string, number>; byDay: { day: string; count: number; tokens: number }[] } {
  if (!Number.isFinite(sinceMs) || sinceMs < 0 || !isRunStatsRollupReady()) {
    return rawRunStats(sinceMs)
  }
  const sinceInt = Math.ceil(sinceMs)
  const firstFullHour = Math.floor(sinceInt / HOUR_MS) + (sinceInt % HOUR_MS === 0 ? 0 : 1)
  const splitMs = firstFullHour * HOUR_MS

  const byStatus: Record<string, number> = {}
  const rollupStatus = stmt('SELECT status, SUM(cnt) c FROM run_hourly_stats WHERE hour_utc >= ? GROUP BY status HAVING c > 0')
    .all(firstFullHour) as { status: string; c: number }[]
  for (const r of rollupStatus) byStatus[r.status] = r.c

  const dayMap = new Map<string, { count: number; tokens: number }>()
  const addDay = (day: string, count: number, tokens: number) => {
    const cur = dayMap.get(day)
    if (cur) {
      cur.count += count
      cur.tokens += tokens
    } else {
      dayMap.set(day, { count, tokens })
    }
  }
  const rawRangeDaysStmt = stmt(
    `SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch', 'localtime') day, COUNT(*) count,
       COALESCE(SUM(json_extract(usage,'$.inputTokens') + json_extract(usage,'$.outputTokens')),0) tokens
     FROM runs WHERE created_at >= ? AND created_at < ? AND trigger != 'imported' GROUP BY day`
  )

  if (sinceInt < splitMs) {
    const partialStatus = stmt('SELECT status, COUNT(*) c FROM runs WHERE created_at >= ? AND created_at < ? GROUP BY status')
      .all(sinceMs, splitMs) as { status: string; c: number }[]
    for (const r of partialStatus) byStatus[r.status] = (byStatus[r.status] ?? 0) + r.c
    const partialDays = rawRangeDaysStmt.all(sinceMs, splitMs) as { day: string; count: number; tokens: number }[]
    for (const r of partialDays) addDay(r.day, r.count, r.tokens)
  }

  const rollupHours = stmt(
    `SELECT
       h.hour_utc hourUtc,
       strftime('%Y-%m-%d', h.hour_utc * 3600, 'unixepoch', 'localtime') dayStart,
       strftime('%Y-%m-%d', h.hour_utc * 3600 + 3599, 'unixepoch', 'localtime') dayEnd,
       h.count count,
       h.tokens tokens
     FROM (
       SELECT hour_utc, SUM(cnt) count, SUM(tokens) tokens
       FROM run_hourly_stats
       WHERE hour_utc >= ? AND is_imported = 0
       GROUP BY hour_utc
       HAVING count > 0
     ) h`
  ).all(firstFullHour) as { hourUtc: number; dayStart: string; dayEnd: string; count: number; tokens: number }[]

  for (const h of rollupHours) {
    if (h.dayStart === h.dayEnd) {
      addDay(h.dayStart, h.count, h.tokens)
    } else {
      // Straddling UTC hour (non-whole-hour timezone offset like UTC+5:30): split via raw range scan.
      const splitDays = rawRangeDaysStmt.all(h.hourUtc * HOUR_MS, (h.hourUtc + 1) * HOUR_MS) as { day: string; count: number; tokens: number }[]
      for (const r of splitDays) addDay(r.day, r.count, r.tokens)
    }
  }

  let total = 0
  for (const c of Object.values(byStatus)) total += c
  const byDay = [...dayMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([day, v]) => ({ day, count: v.count, tokens: v.tokens }))
  return { total, byStatus, byDay }
}

export function recordReplyLatency(id: string, deliveredMs: number): void {
  const row = getRun(id)
  if (row?.usage) updateRun(id, { usage: { ...row.usage, deliveredMs: Math.max(0, deliveredMs) } })
}

export function runTimings(now = Date.now()) {
  const rows = stmt(`SELECT trigger, usage FROM runs WHERE finished_at IS NOT NULL AND created_at >= ?
    AND usage IS NOT NULL AND json_valid(usage) AND json_extract(usage, '$.runPath') IS NOT NULL`)
    .all(now - 7 * 86_400_000) as { trigger: string; usage: string }[]
  return summarizeRunTimings(rows.map(row => ({ trigger: row.trigger, usage: JSON.parse(row.usage) as RunUsage })))
}

const seqs = new Map<string, number>()
const meetingCalls = new Map<string, Map<string, Record<string, unknown>>>()

export function forgetSeq(runId: string): void {
  seqs.delete(runId)
  meetingCalls.delete(runId)
}

export function appendEvent(runId: string, type: RunEventType, data: Record<string, unknown>, ts = Date.now()): RunEvent {
  let seq = seqs.get(runId)
  if (seq === undefined) {
    const row = stmt('SELECT MAX(seq) m FROM events WHERE run_id = ?').get(runId) as { m: number | null }
    seq = row.m ?? 0
  }
  seq += 1
  seqs.set(runId, seq)
  if (type === 'tool_call' && typeof data.id === 'string') {
    const input = data.input as Record<string, unknown> | undefined
    if (typeof input?.op === 'string' && ['meetings_read', 'meetings_text', 'meetings_archive'].includes(input.op)) {
      if (!meetingCalls.has(runId)) meetingCalls.set(runId, new Map())
      meetingCalls.get(runId)!.set(data.id, data)
    }
  }
  const stored = persistedMeetingEvent(type, data, typeof data.id === 'string' ? meetingCalls.get(runId)?.get(data.id) : undefined)
  if (type === 'tool_result' && typeof data.id === 'string') meetingCalls.get(runId)?.delete(data.id)
  const info = stmt('INSERT INTO events (run_id, seq, ts, type, data) VALUES (?,?,?,?,?)').run(runId, seq, ts, type, JSON.stringify(stored))
  const text = type === 'text' || type === 'user' ? String(data.text ?? '') : ''
  if (text) stmt('INSERT INTO transcript_fts (run_id, role, ts, text) VALUES (?,?,?,?)').run(runId, type === 'user' ? 'user' : 'assistant', ts, text)
  const ev: RunEvent = { id: Number(info.lastInsertRowid), runId, seq, ts, type, data }
  bus.emit('run:event', ev)
  return ev
}

type EventRow = { id: number; run_id: string; seq: number; ts: number; type: RunEventType; data: string }
const toEvent = (r: EventRow): RunEvent => ({ id: r.id, runId: r.run_id, seq: r.seq, ts: r.ts, type: r.type, data: JSON.parse(r.data) })

export function listEvents(runId: string, afterSeq = 0): RunEvent[] {
  const rows = stmt('SELECT * FROM events WHERE run_id = ? AND seq > ? ORDER BY seq').all(runId, afterSeq) as EventRow[]
  return rows.map(toEvent)
}

export function getEvent(runId: string, seq: number): RunEvent | null {
  const row = stmt('SELECT * FROM events WHERE run_id = ? AND seq = ?').get(runId, seq) as EventRow | undefined
  return row ? toEvent(row) : null
}

/** Tool results larger than this are stubbed in compact mode and fetched lazily on expand. */
const COMPACT_TOOL_RESULT_THRESHOLD = 256

const toCompactEvent = (r: EventRow): RunEvent => {
  if (r.type === 'tool_result') {
    const parsed = JSON.parse(r.data) as unknown
    if (Array.isArray(parsed)) {
      const [id, isError] = parsed as [unknown, unknown]
      return {
        id: r.id,
        runId: r.run_id,
        seq: r.seq,
        ts: r.ts,
        type: r.type,
        data: { id, isError: isError === true || isError === 1, outputOmitted: true }
      }
    }
    return { id: r.id, runId: r.run_id, seq: r.seq, ts: r.ts, type: r.type, data: parsed as Record<string, unknown> }
  }
  return toEvent(r)
}

export function listEventsMany(runIds: string[], options?: { compact?: boolean }): Record<string, RunEvent[]> {
  const unique = [...new Set(runIds)]
  const out: Record<string, RunEvent[]> = Object.fromEntries(unique.map((id) => [id, []]))
  const compact = options?.compact === true
  const parse = compact ? toCompactEvent : toEvent
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500)
    const placeholders = chunk.map(() => '?').join(',')
    const query = compact
      ? `SELECT id, run_id, seq, ts, type,
           CASE WHEN type = 'tool_result' AND length(data) > ${COMPACT_TOOL_RESULT_THRESHOLD}
             THEN json_extract(data, '$.id', '$.isError')
             ELSE data
           END AS data
         FROM events
         WHERE run_id IN (${placeholders})
           AND (
             type IN ('user','text','thinking','tool_call','tool_result','approval','error')
             OR (type = 'system' AND json_extract(data, '$.codexServerRequest') IS NOT NULL)
           )
         ORDER BY run_id, seq`
      : `SELECT * FROM events WHERE run_id IN (${placeholders}) ORDER BY run_id, seq`
    const rows = getDb().prepare(query).all(...chunk) as EventRow[]
    for (const r of rows) out[r.run_id].push(parse(r))
  }
  return out
}

/** UI-relevant events for a phone thread: skips thinking/usage/status/system and projects tool_result to id/isError in SQL. */
export function listThreadEvents(runId: string): RunEvent[] {
  const rows = stmt(
    `SELECT id, run_id, seq, ts, type,
       CASE WHEN type = 'tool_result' THEN json_extract(data, '$.id', '$.isError') ELSE data END AS data
     FROM events
     WHERE run_id = ? AND type IN ('user','text','error','tool_call','tool_result','approval')
     ORDER BY seq`
  ).all(runId) as {
    id: number
    run_id: string
    seq: number
    ts: number
    type: RunEventType
    data: string
  }[]
  return rows.map((r) => {
    if (r.type === 'tool_result') {
      const [id, isError] = JSON.parse(r.data) as [unknown, unknown]
      return { id: r.id, runId: r.run_id, seq: r.seq, ts: r.ts, type: r.type, data: { id, isError: isError === true } }
    }
    return { id: r.id, runId: r.run_id, seq: r.seq, ts: r.ts, type: r.type, data: JSON.parse(r.data) }
  })
}

type TranscriptHit = { runId: string; title: string; role: string; ts: number; snippet: string; source: Run['trigger']; triggerRef: string | null; conversationKey: string | null }
/** Best-ranked message per run: one long conversation must not fill every result slot with near-duplicate snippets. */
export function searchTranscripts(query: string, limit = 20): TranscriptHit[] {
  const q = query
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => `"${t.replace(/"/g, '""')}"`)
    .join(' ')
  if (!q) return []
  // Preparation copies evidence into internal prompts/briefs; recall must find the originals, not those copies.
  const rows = stmt(
      `SELECT f.run_id runId, r.title title, r.trigger source, r.trigger_ref triggerRef, r.conversation_key conversationKey, f.role role, f.ts ts, snippet(transcript_fts, 3, '[', ']', ' … ', 24) snippet
       FROM transcript_fts f JOIN runs r ON r.id = f.run_id
       WHERE transcript_fts MATCH ?
         AND NOT (r.trigger = 'agent' AND r.parent_run_id IS NOT NULL AND r.title LIKE '↳ Prepare · %')
       ORDER BY rank LIMIT ?`
    )
    .all(q, limit * 5) as TranscriptHit[]
  const seen = new Set<string>()
  return rows.filter((row) => !seen.has(row.runId) && !!seen.add(row.runId)).slice(0, limit)
}

export interface Conversation {
  key: string
  provider: string
  sessionId: string | null
  cwd: string | null
  context: string | null
  memoryContext?: string | null
}

export function getConversation(key: string): Conversation | null {
  const row = stmt('SELECT key, provider, session_id sessionId, cwd, context, memory_context memoryContext FROM conversations WHERE key = ?').get(key) as Conversation | undefined
  return row ?? null
}

export function upsertConversation(key: string, provider: string, sessionId: string | null, cwd: string | null, context: string | null, memoryContext: string | null = null): void {
  stmt(
    `INSERT INTO conversations (key, provider, session_id, cwd, context, memory_context, updated_at) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(key) DO UPDATE SET provider = excluded.provider, session_id = excluded.session_id, cwd = excluded.cwd, context = excluded.context, memory_context = excluded.memory_context, updated_at = excluded.updated_at`
  ).run(key, provider, sessionId, cwd, context, memoryContext, Date.now())
}

/** Seen-page fingerprints only matter while a session is live; old sessions just reload the page once. */
const SKILL_PAGE_TTL_MS = 7 * 86_400_000
const EVENTS_PRUNED_BEFORE_KEY = 'events:pruned_before'
const DEFAULT_PRUNE_BATCH_RUNS = 200
const DEFAULT_PRUNE_BATCH_EVENTS = 1000

export interface PruneChunkedOptions {
  batchRuns?: number
  batchEvents?: number
  yieldMs?: number
  signal?: AbortSignal
  onChunk?: (info: { deleted: number; runsProcessed: number; done: boolean }) => void
}

function pruneAuxiliary(now: number, retentionDays: number): number | null {
  stmt('DELETE FROM skill_pages WHERE ts < ?').run(now - SKILL_PAGE_TTL_MS)
  if (!retentionDays) return null
  const cutoff = now - retentionDays * 86_400_000
  stmt('DELETE FROM rsi_metrics WHERE ts < ?').run(cutoff)
  stmt('DELETE FROM correction_cases WHERE ts < ?').run(cutoff)
  return cutoff
}

function pruneEventsBatch(
  cursorTs: number,
  cursorRowId: number,
  cutoff: number,
  batchRuns: number,
  batchEvents: number
): { deleted: number; runsProcessed: number; done: boolean; cursorTs: number; cursorRowId: number } {
  const db = getDb()
  const selectRuns = cursorRowId > 0
    ? stmt(
      `SELECT rowid, id, finished_at FROM runs
       WHERE finished_at IS NOT NULL AND trigger != 'imported'
         AND (finished_at, rowid) > (?, ?) AND finished_at < ?
       ORDER BY finished_at, rowid LIMIT ?`
    )
    : stmt(
      `SELECT rowid, id, finished_at FROM runs
       WHERE finished_at IS NOT NULL AND trigger != 'imported'
         AND finished_at >= ? AND finished_at < ?
       ORDER BY finished_at, rowid LIMIT ?`
    )
  const deleteRunEvents = stmt(
    `DELETE FROM events WHERE id IN (
       SELECT id FROM events
       WHERE run_id = ? AND type IN ('tool_call','tool_result','thinking','system','usage')
       LIMIT ?
     )`
  )
  let result = { deleted: 0, runsProcessed: 0, done: true, cursorTs: cutoff, cursorRowId: 0 }
  db.transaction(() => {
    const candidates = (cursorRowId > 0
      ? selectRuns.all(cursorTs, cursorRowId, cutoff, batchRuns)
      : selectRuns.all(cursorTs, cutoff, batchRuns)
    ) as { rowid: number; id: string; finished_at: number }[]
    if (!candidates.length) {
      kvSet(EVENTS_PRUNED_BEFORE_KEY, cutoff)
      result = { deleted: 0, runsProcessed: 0, done: true, cursorTs: cutoff, cursorRowId: 0 }
      return
    }
    let deleted = 0
    let runsProcessed = 0
    let lastTs = cursorTs
    let lastRowId = cursorRowId
    for (const row of candidates) {
      const remaining = batchEvents - deleted
      const changed = Number(deleteRunEvents.run(row.id, remaining).changes)
      deleted += changed
      // If we hit the remaining budget, this run may still have eligible events; revisit it on the next chunk.
      if (changed >= remaining) break
      runsProcessed += 1
      lastTs = row.finished_at
      lastRowId = row.rowid
    }
    const done = runsProcessed === candidates.length && candidates.length < batchRuns
    kvSet(EVENTS_PRUNED_BEFORE_KEY, done ? cutoff : lastTs)
    result = { deleted, runsProcessed, done, cursorTs: lastTs, cursorRowId: lastRowId }
  })()
  return result
}

export function pruneEvents(retentionDays: number): number {
  const cutoff = pruneAuxiliary(Date.now(), retentionDays)
  if (cutoff === null) return 0
  const watermark = kvGet<number>(EVENTS_PRUNED_BEFORE_KEY) ?? 0
  if (cutoff <= watermark) return 0
  let total = 0
  let cursorTs = watermark
  let cursorRowId = 0
  while (true) {
    const step = pruneEventsBatch(cursorTs, cursorRowId, cutoff, DEFAULT_PRUNE_BATCH_RUNS, DEFAULT_PRUNE_BATCH_EVENTS)
    total += step.deleted
    if (step.done) break
    cursorTs = step.cursorTs
    cursorRowId = step.cursorRowId
  }
  if (total > 0) bus.emit('events:pruned')
  return total
}

export async function pruneEventsChunked(retentionDays: number, opts: PruneChunkedOptions = {}): Promise<number> {
  if (opts.signal?.aborted || !database) return 0
  const cutoff = pruneAuxiliary(Date.now(), retentionDays)
  if (cutoff === null) return 0
  const watermark = kvGet<number>(EVENTS_PRUNED_BEFORE_KEY) ?? 0
  if (cutoff <= watermark) return 0
  const batchRuns = Math.max(1, opts.batchRuns ?? DEFAULT_PRUNE_BATCH_RUNS)
  const batchEvents = Math.max(1, opts.batchEvents ?? DEFAULT_PRUNE_BATCH_EVENTS)
  const yieldMs = Math.max(0, opts.yieldMs ?? 0)
  let total = 0
  let cursorTs = watermark
  let cursorRowId = 0
  while (!opts.signal?.aborted && database) {
    const step = pruneEventsBatch(cursorTs, cursorRowId, cutoff, batchRuns, batchEvents)
    total += step.deleted
    if (step.deleted > 0) bus.emit('events:pruned')
    opts.onChunk?.({ deleted: step.deleted, runsProcessed: step.runsProcessed, done: step.done })
    if (step.done) break
    cursorTs = step.cursorTs
    cursorRowId = step.cursorRowId
    await new Promise<void>((resolve) => {
      if (yieldMs === 0) setImmediate(resolve)
      else setTimeout(resolve, yieldMs)
    })
  }
  return total
}

export function deleteConversation(key: string): void {
  stmt('DELETE FROM conversations WHERE key = ?').run(key)
}

type ApprovalRow = { id: string; run_id: string; tool: string; input: string; rule_id: string | null; status: Approval['status']; created_at: number; resolved_at: number | null }

const toApproval = (r: ApprovalRow): Approval => ({
  id: r.id,
  runId: r.run_id,
  tool: r.tool,
  input: JSON.parse(r.input),
  ruleId: r.rule_id,
  status: r.status,
  createdAt: r.created_at,
  resolvedAt: r.resolved_at
})

export function insertApproval(a: Approval): void {
  stmt('INSERT INTO approvals (id, run_id, tool, input, rule_id, status, created_at, resolved_at) VALUES (?,?,?,?,?,?,?,?)').run(
    a.id,
    a.runId,
    a.tool,
    JSON.stringify(a.input),
    a.ruleId,
    a.status,
    a.createdAt,
    a.resolvedAt
  )
  bus.emit('approval:update', a)
}

export function listApprovals(status?: Approval['status'], limit = 100): Approval[] {
  const rows = (
    status
      ? stmt('SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(status, limit)
      : stmt('SELECT * FROM approvals ORDER BY created_at DESC LIMIT ?').all(limit)
  ) as ApprovalRow[]
  return rows.map(toApproval)
}

export function audit(actor: AuditEntry['actor'], kind: string, summary: string, before?: unknown, after?: unknown): void {
  const ts = Date.now()
  if (kind === 'outbound' && /^(Rejected|Blocked)|denied|held for owner authorization/i.test(summary)) {
    const details = after as { runId?: string; requestId?: string; target?: string } | undefined
    recordAction('refusal', details?.target ?? 'outbound', 'refused', summary, details?.requestId ?? details?.runId)
  }
  const info = stmt('INSERT INTO audit (ts, actor, kind, summary, before, after) VALUES (?,?,?,?,?,?)')
    .run(ts, actor, kind, summary, before === undefined ? null : JSON.stringify(before), after === undefined ? null : JSON.stringify(after))
  bus.emit('audit:new', { id: Number(info.lastInsertRowid), ts, actor, kind, summary, before, after })
}

export function listAudit(kind?: string, limit = 100): AuditEntry[] {
  const rows = (
    kind
      ? stmt('SELECT * FROM audit WHERE kind = ? ORDER BY id DESC LIMIT ?').all(kind, limit)
      : stmt('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit)
  ) as { id: number; ts: number; actor: AuditEntry['actor']; kind: string; summary: string; before: string | null; after: string | null }[]
  return rows.map((r) => ({ ...r, before: r.before ? JSON.parse(r.before) : null, after: r.after ? JSON.parse(r.after) : null }))
}

export function kvGet<T>(key: string): T | null {
  const row = stmt('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined
  return row ? (JSON.parse(row.value) as T) : null
}

/** Read all kv entries whose key begins with `prefix` in a single indexed range scan. */
export function kvGetPrefix<T>(prefix: string): Map<string, T> {
  const rows = (prefix
    ? stmt('SELECT key, value FROM kv WHERE key >= ? AND key < ?')
      .all(prefix, prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1))
    : stmt('SELECT key, value FROM kv').all()) as { key: string; value: string }[]
  const out = new Map<string, T>()
  for (const row of rows) out.set(row.key, JSON.parse(row.value) as T)
  return out
}

/** null or undefined deletes the key (kvGet reads it back as null), so cleared markers don't pile up as rows. */
export function kvSet(key: string, value: unknown): void {
  if (value == null) stmt('DELETE FROM kv WHERE key = ?').run(key)
  else stmt('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
}

/** Apply multiple kv mutations in a single SQLite transaction. */
export function kvSetBatch(entries: readonly [string, unknown][]): void {
  if (!entries.length) return
  const tx = getDb().transaction((items: readonly [string, unknown][]) => {
    for (const [key, value] of items) kvSet(key, value)
  })
  tx(entries)
}

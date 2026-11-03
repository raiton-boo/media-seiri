import type { Database } from 'bun:sqlite';

/** `audit` が台帳だけから集める、数(通常の実行のデータ。dry-run は含まない) */
export type AuditStats = {
  /** ライブラリのファイルの数(サイドカーを含む) */
  libraryFiles: number;
  /** 内容(ハッシュ)の数。ファイル数より少なければ、同じ内容を、2 か所以上に置いている */
  contents: number;
  /** 同じ内容を、2 か所以上に置いているファイルの数(余分な分) */
  duplicateCopies: number;
  /** メタデータの行がない、ライブラリのファイル */
  withoutMetadata: number;
  /** サムネイルの記録がない、ライブラリのファイル */
  withoutThumb: number;
  /** できごとの、代表の写真が、なくなっているもの */
  eventsWithoutCover: number;
  /** できごとの、件数の記録と、実際に属する写真の数が合わないもの */
  eventsCountMismatch: number;
  /** 取り込みの途中で止まったまま残っている、ソースのファイル(実行が終わっているのに、完了・重複・エラー・対象外のどれでもない) */
  stuckSourceFiles: number;
  /** 状態が「実行中」のまま、残っている実行(ロックがなければ、異常終了のあと) */
  runningRuns: number;
  /** 日付の精度ごとの、写真の数(同じ内容は、1 枚) */
  datePrecision: Record<string, number>;
  /** 日付の取得元ごとの、写真の数 */
  dateSource: Record<string, number>;
  /** 置き場所の区分ごとの、ファイルの数 */
  buckets: Record<string, number>;
  /** よく使ったカメラ(多い順) */
  cameras: { name: string; count: number }[];
  /** 最後の検査(`verify`)。なければ null */
  lastVerify: {
    runId: number;
    status: string;
    startedAt: string;
    problems: number;
  } | null;
  /** 取り込みの実行(dry-run を除く)の数 */
  ingestRuns: number;
  /** 取り込み元(ボリューム)の数 */
  sourceVolumes: number;
};

const scalar = (db: Database, sql: string): number =>
  db.query<{ n: number }, []>(sql).get()?.n ?? 0;

const countMap = (db: Database, sql: string): Record<string, number> =>
  Object.fromEntries(
    db
      .query<{ key: string; n: number }, []>(sql)
      .all()
      .map((row) => [row.key, row.n])
  );

export const getAuditStats = (db: Database): AuditStats => {
  const lastVerify = db
    .query<
      { runId: number; status: string; startedAt: string; problems: number },
      []
    >(
      `SELECT r.run_id AS runId, r.status AS status, r.started_at AS startedAt,
         (SELECT count(*) FROM errors AS e WHERE e.run_id = r.run_id) AS problems
       FROM runs AS r WHERE r.kind = 'verify' ORDER BY r.run_id DESC LIMIT 1`
    )
    .get();
  return {
    libraryFiles: scalar(db, 'SELECT count(*) AS n FROM library_files'),
    contents: scalar(
      db,
      'SELECT count(DISTINCT content_id) AS n FROM library_files'
    ),
    duplicateCopies: scalar(
      db,
      `SELECT COALESCE(sum(n - 1), 0) AS n FROM
         (SELECT count(*) AS n FROM library_files GROUP BY content_id HAVING n > 1)`
    ),
    withoutMetadata: scalar(
      db,
      `SELECT count(*) AS n FROM library_files AS f
       WHERE NOT EXISTS (SELECT 1 FROM media_metadata AS m WHERE m.content_id = f.content_id)`
    ),
    withoutThumb: scalar(
      db,
      'SELECT count(*) AS n FROM library_files WHERE thumb_rel_path IS NULL'
    ),
    eventsWithoutCover: scalar(
      db,
      'SELECT count(*) AS n FROM album_events WHERE cover_library_file_id IS NULL'
    ),
    eventsCountMismatch: scalar(
      db,
      `SELECT count(*) AS n FROM album_events AS e
       WHERE e.file_count <> (SELECT count(*) FROM library_files AS f
                              WHERE f.album_event_id = e.album_event_id)`
    ),
    stuckSourceFiles: scalar(
      db,
      `SELECT count(*) AS n FROM source_files AS s JOIN runs AS r ON r.run_id = s.run_id
       WHERE r.is_dry_run = 0 AND r.status <> 'running'
         AND s.state IN ('scanned', 'analyzed', 'planned')`
    ),
    runningRuns: scalar(
      db,
      "SELECT count(*) AS n FROM runs WHERE status = 'running'"
    ),
    datePrecision: countMap(
      db,
      `SELECT date_precision AS key, count(*) AS n FROM media_metadata
       WHERE content_id IN (SELECT content_id FROM library_files) GROUP BY date_precision`
    ),
    dateSource: countMap(
      db,
      `SELECT date_source AS key, count(*) AS n FROM media_metadata
       WHERE content_id IN (SELECT content_id FROM library_files) GROUP BY date_source`
    ),
    buckets: countMap(
      db,
      'SELECT bucket AS key, count(*) AS n FROM library_files GROUP BY bucket'
    ),
    cameras: db
      .query<{ name: string; count: number }, []>(
        `SELECT trim(COALESCE(camera_make, '') || ' ' || COALESCE(camera_model, '')) AS name,
           count(*) AS count FROM media_metadata
         WHERE content_id IN (SELECT content_id FROM library_files)
           AND (camera_make IS NOT NULL OR camera_model IS NOT NULL)
         GROUP BY name ORDER BY count DESC, name LIMIT 3`
      )
      .all(),
    lastVerify: lastVerify ?? null,
    ingestRuns: scalar(
      db,
      "SELECT count(*) AS n FROM runs WHERE kind = 'ingest' AND is_dry_run = 0"
    ),
    sourceVolumes: scalar(
      db,
      `SELECT count(DISTINCT source_volume_id) AS n FROM runs
       WHERE kind = 'ingest' AND is_dry_run = 0`
    ),
  };
};

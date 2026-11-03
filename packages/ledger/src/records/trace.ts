import type { Database } from 'bun:sqlite';
import { type AlbumEvent, getAlbumEvent } from './album-events.ts';
import { type Content, getContent } from './contents.ts';
import {
  type LibraryFileRecord,
  listLibraryFilesByContent,
  listLibraryFilesByGroup,
} from './library-files.ts';
import { likeContains } from './like.ts';
import { getMediaMetadata, type MediaMetadata } from './media-metadata.ts';
import { listRepairAttempts, type RepairAttempt } from './repair-attempts.ts';

/** `trace` の探す相手の候補(内容ごとに 1 つ) */
export type TraceCandidate = {
  contentId: number;
  hash: string;
  /** 見つかった、ファイルのパス(ライブラリ側を優先。ハッシュで探したときは、ライブラリのパス) */
  label: string;
};

const HASH_PREFIX = /^[0-9a-f]{6,64}$/i;

/**
 * 利用者が打った文字から、内容の候補を探す。
 * 1) ハッシュの先頭(6 文字以上の 16 進) 2) ライブラリのパス(完全一致) 3) ライブラリ・取り込み元のパスの一部。
 * 完全一致が見つかれば、それだけを返す。同じ内容は、1 件にまとめる。
 */
export const findTraceCandidates = (
  db: Database,
  query: string
): TraceCandidate[] => {
  const text = query.trim().replaceAll('\\', '/');
  if (text === '') return [];
  const byHash = HASH_PREFIX.test(text)
    ? db
        .query<TraceCandidate, [string]>(
          `SELECT c.content_id AS contentId, c.hash AS hash,
             COALESCE((SELECT f.rel_path FROM library_files AS f WHERE f.content_id = c.content_id
                       ORDER BY f.library_file_id LIMIT 1), '(ライブラリにありません)') AS label
           FROM contents AS c WHERE c.hash LIKE ? ESCAPE '\\' ORDER BY c.hash LIMIT 50`
        )
        .all(`${text.toLowerCase()}%`)
    : [];
  if (byHash.length > 0) return byHash;

  const exact = db
    .query<TraceCandidate, [string]>(
      `SELECT c.content_id AS contentId, c.hash AS hash, f.rel_path AS label
       FROM library_files AS f JOIN contents AS c ON c.content_id = f.content_id
       WHERE f.rel_path = ? COLLATE NOCASE ORDER BY f.library_file_id`
    )
    .all(text.replace(/^\/+/, ''));
  if (exact.length > 0) return dedupeByContent(exact);

  const pattern = likeContains(text);
  const inLibrary = db
    .query<TraceCandidate, [string]>(
      `SELECT c.content_id AS contentId, c.hash AS hash, f.rel_path AS label
       FROM library_files AS f JOIN contents AS c ON c.content_id = f.content_id
       WHERE f.rel_path LIKE ? ESCAPE '\\' COLLATE NOCASE ORDER BY f.rel_path LIMIT 200`
    )
    .all(pattern);
  const inSources = db
    .query<TraceCandidate, [string, string]>(
      `SELECT c.content_id AS contentId, c.hash AS hash,
         COALESCE(s.entry_path, s.rel_path) AS label
       FROM source_files AS s JOIN contents AS c ON c.content_id = s.content_id
       WHERE s.rel_path LIKE ? ESCAPE '\\' COLLATE NOCASE
          OR s.entry_path LIKE ? ESCAPE '\\' COLLATE NOCASE
       ORDER BY s.source_file_id LIMIT 200`
    )
    .all(pattern, pattern);
  return dedupeByContent([...inLibrary, ...inSources]);
};

const dedupeByContent = (rows: TraceCandidate[]): TraceCandidate[] => {
  const seen = new Set<number>();
  return rows.filter((row) => {
    if (seen.has(row.contentId)) return false;
    seen.add(row.contentId);
    return true;
  });
};

/** 来歴の、ソース側のファイル 1 つ(どの実行で、どこから来て、どうなったか) */
export type TraceSource = {
  sourceFileId: number;
  runId: number;
  runStartedAt: string;
  isDryRun: boolean;
  volumeLabel: string | null;
  volumeUuid: string;
  /** ボリュームの中の相対パス。ZIP の中身なら、ZIP のパス */
  relPath: string;
  /** ZIP の中のパス */
  entryPath: string | null;
  sizeBytes: number;
  mtimeMs: number;
  state: string;
  ignoreReason: string | null;
  /** 重複でスキップされたとき、採用された、ライブラリのファイルのパス */
  duplicateOf: string | null;
  repairs: RepairAttempt[];
};

export type TraceError = {
  code: string;
  detail: string;
  occurredAt: string;
};

export type TraceLibraryFile = LibraryFileRecord & { runStartedAt: string };

export type Trace = {
  content: Content;
  metadata: MediaMetadata | undefined;
  libraryFiles: TraceLibraryFile[];
  sources: TraceSource[];
  /** ライブラリのファイルが属する、できごと(なければ null) */
  event: AlbumEvent | null;
  /** 同名グループの、別のファイル(RAW+JPEG の相方など) */
  groupMembers: LibraryFileRecord[];
  errors: TraceError[];
};

/** 内容 1 つの、来歴をすべて集める(読むだけ) */
export const getTrace = (
  db: Database,
  contentId: number
): Trace | undefined => {
  const content = getContent(db, contentId);
  if (!content) return undefined;
  const startedAt = db.query<{ at: string }, [number]>(
    'SELECT started_at AS at FROM runs WHERE run_id = ?'
  );
  const libraryFiles = listLibraryFilesByContent(db, contentId).map((file) => ({
    ...file,
    runStartedAt: startedAt.get(file.runId)?.at ?? '',
  }));

  const sources = db
    .query<
      Omit<TraceSource, 'isDryRun' | 'repairs'> & { isDryRun: number },
      [number]
    >(
      `SELECT s.source_file_id AS sourceFileId, s.run_id AS runId, r.started_at AS runStartedAt,
         r.is_dry_run AS isDryRun, v.label AS volumeLabel, v.volume_uuid AS volumeUuid,
         COALESCE(p.rel_path, s.rel_path) AS relPath, s.entry_path AS entryPath,
         s.size_bytes AS sizeBytes, s.mtime_ms AS mtimeMs, s.state AS state,
         s.ignore_reason AS ignoreReason,
         (SELECT f.rel_path FROM duplicate_links AS d
            JOIN library_files AS f ON f.library_file_id = d.adopted_library_file_id
          WHERE d.skipped_source_file_id = s.source_file_id) AS duplicateOf
       FROM source_files AS s
         JOIN runs AS r ON r.run_id = s.run_id
         JOIN volumes AS v ON v.volume_id = s.volume_id
         LEFT JOIN source_files AS p ON p.source_file_id = s.container_id
       WHERE s.content_id = ? ORDER BY s.source_file_id`
    )
    .all(contentId)
    .map((row) => ({
      ...row,
      isDryRun: row.isDryRun === 1,
      repairs: listRepairAttempts(db, row.sourceFileId),
    }));

  const eventId = libraryFiles.find(
    (file) => file.albumEventId !== null
  )?.albumEventId;
  const event = eventId == null ? null : (getAlbumEvent(db, eventId) ?? null);

  const groupIds = new Set(libraryFiles.map((file) => file.groupId));
  const groupMembers = [...groupIds]
    .flatMap((groupId) => listLibraryFilesByGroup(db, groupId))
    .filter((file) => file.contentId !== contentId);

  const errors = sources.length
    ? db
        .query<TraceError, []>(
          `SELECT code, detail, occurred_at AS occurredAt FROM errors
           WHERE source_file_id IN (${sources.map((s) => s.sourceFileId).join(',')})
           ORDER BY error_id`
        )
        .all()
    : [];

  return {
    content,
    metadata: getMediaMetadata(db, contentId),
    libraryFiles,
    sources,
    event,
    groupMembers,
    errors,
  };
};

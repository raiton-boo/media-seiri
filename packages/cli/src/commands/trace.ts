import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  findTraceCandidates,
  getTrace,
  type Trace,
  type TraceCandidate,
  type TraceSource,
} from '@file-seiri/ledger';
import { CliError } from '../cli-error.ts';
import type { CommandContext } from '../context.ts';
import { COPY_CHUNK_BYTES, hashWithoutCache } from '../copy/index.ts';
import { EXIT_CODES, type ExitCode } from '../exit-codes.ts';
import { formatBytes } from '../ingest/preflight.ts';
import { formatLocalTime } from '../log/format.ts';
import { openLibraryReadOnly } from '../log/open.ts';
import { emitReport } from '../present/plain.ts';
import type { Report, Row, Section, Tone } from '../present/report.ts';

export type TraceArguments = {
  /** 調べるファイル: ライブラリのパス・取り込み元のパスの一部・ハッシュの先頭 */
  target: string | undefined;
  library: string | undefined;
  /** 実体を読み直して、ハッシュまで照合する */
  deep: boolean;
};

/** 候補を、画面に出す最大の数 */
const SHOWN_CANDIDATES = 10;

const STATE_LABELS: Record<string, string> = {
  scanned: '検出しただけ',
  analyzed: '解析まで',
  planned: 'コピー予定のまま',
  duplicate: '重複としてスキップ',
  done: 'ライブラリへコピー',
  error: 'エラー',
  ignored: '対象外',
};

const PRECISION_LABELS: Record<string, string> = {
  full: '日時まで',
  date: '日付まで',
  month: '月まで',
  year: '年まで',
  none: '日付なし',
  invalid: '日付が不正',
};

const SOURCE_LABELS: Record<string, string> = {
  exif: 'EXIF',
  video: '動画の情報',
  json: 'JSON',
  filename: 'ファイル名',
  none: 'なし',
};

const REPAIR_LABELS: Record<string, string> = {
  video_remux: '動画の詰め直し',
  metadata_rewrite: 'メタデータの書き直し',
  image_salvage: '画像の救出',
};

const short = (hash: string): string => hash.slice(0, 12);

/** 取り込み元の見た目: `ドライブ名:パス`(ZIP の中身は、`ZIP のパス › 中のパス`) */
const sourceLabel = (source: TraceSource): string => {
  const drive = source.volumeLabel || source.volumeUuid.slice(0, 8);
  const path = source.entryPath
    ? `${source.relPath} › ${source.entryPath}`
    : source.relPath;
  return `${drive}:${path}`;
};

/** 台帳の撮影日時(`2024-03-05T10:20:30` など)を、読みやすくする */
const takenAtText = (takenAt: string): string => takenAt.replace('T', ' ');

type Step = { at: string; text: string };

/** 来歴を、時刻の順の行にする(撮影日時は、いつも先頭) */
const timeline = (
  context: CommandContext,
  trace: Trace
): { steps: string[]; steppedRuns: number } => {
  const time = (iso: string): string => formatLocalTime(iso, context.timeZone);
  const steps: Step[] = [];
  for (const source of trace.sources) {
    const mark = source.isDryRun ? '(dry-run)' : '';
    steps.push({
      at: source.runStartedAt,
      text: `#${source.runId} 取り込み元で発見${mark}  ${sourceLabel(source)}  [${STATE_LABELS[source.state] ?? source.state}]`,
    });
    if (source.duplicateOf) {
      steps.push({
        at: source.runStartedAt,
        text: `#${source.runId} 同じ内容を検出 → 既にある ${source.duplicateOf} を採用し、こちらはコピーせず`,
      });
    }
    for (const repair of source.repairs) {
      steps.push({
        at: repair.attemptedAt,
        text: `#${source.runId} 修復を試行(${REPAIR_LABELS[repair.method] ?? repair.method})→ ${repair.isSuccess ? '成功' : '失敗'}${repair.detail ? `: ${repair.detail}` : ''}`,
      });
    }
  }
  for (const file of trace.libraryFiles) {
    steps.push({
      at: file.createdAt,
      text: `#${file.runId} ライブラリに保存  ${file.relPath}${file.isRepaired ? '(修復したファイル)' : ''}`,
    });
  }
  for (const error of trace.errors) {
    steps.push({
      at: error.occurredAt,
      text: `エラー ${error.code} ${error.detail}`,
    });
  }
  steps.sort((a, b) => a.at.localeCompare(b.at));
  const lines = steps.map(({ at, text }) => `${time(at)}  ${text}`);
  const taken = trace.metadata?.takenAt;
  if (taken) {
    const meta = trace.metadata;
    lines.unshift(
      `${takenAtText(taken).padEnd(19)}  撮影(${SOURCE_LABELS[meta?.dateSource ?? 'none']}・${PRECISION_LABELS[meta?.datePrecision ?? 'none']})`
    );
  }
  return {
    steps: lines,
    steppedRuns: new Set(trace.sources.map((s) => s.runId)).size,
  };
};

type DiskState = 'ok' | 'missing' | 'size' | 'hash' | 'skipped';

const checkOnDisk = async (
  root: string,
  relPath: string,
  trace: Trace,
  deep: boolean
): Promise<DiskState> => {
  const path = join(root, relPath);
  if (!existsSync(path)) return 'missing';
  if (statSync(path).size !== trace.content.sizeBytes) return 'size';
  if (!deep) return 'ok';
  try {
    return (await hashWithoutCache(path, COPY_CHUNK_BYTES)) ===
      trace.content.hash
      ? 'ok'
      : 'hash';
  } catch {
    return 'skipped';
  }
};

const DISK_TEXT: Record<DiskState, { text: string; tone: Tone }> = {
  ok: { text: 'あります(台帳と、サイズが一致)', tone: 'ok' },
  missing: { text: 'ファイルが、見つかりません', tone: 'error' },
  size: { text: 'サイズが、台帳と違います', tone: 'error' },
  hash: { text: '中身が、台帳のハッシュと違います', tone: 'error' },
  skipped: { text: '読み取れませんでした', tone: 'warn' },
};

/** 複数の候補から、1 つ決める。端末なら選んでもらい、そうでなければ、一覧つきで止める */
const chooseCandidate = async (
  context: CommandContext,
  target: string,
  candidates: TraceCandidate[]
): Promise<TraceCandidate> => {
  const [only] = candidates;
  if (candidates.length === 1 && only) return only;
  const shown = candidates.slice(0, SHOWN_CANDIDATES);
  if (context.isInteractive) {
    return await context.ask.select(
      `「${target}」に合うファイルが ${candidates.length} 件あります。どれを調べますか?`,
      shown.map((candidate) => ({
        label: candidate.label,
        hint: `(${short(candidate.hash)})`,
        value: candidate,
      }))
    );
  }
  throw new CliError(
    [
      `「${target}」に合うファイルが ${candidates.length} 件あります。もう少し詳しく指定してください(ハッシュの先頭でも指定できます):`,
      ...shown.map(
        (candidate) => `  ${short(candidate.hash)}  ${candidate.label}`
      ),
      ...(candidates.length > shown.length
        ? [`  ほか ${candidates.length - shown.length} 件`]
        : []),
    ].join('\n')
  );
};

/**
 * `trace <ファイル> [--deep] [--library <パス>]`: 1 枚の写真の来歴をたどる。
 * 撮影 → 取り込み元で発見 → 重複の判定 → 修復 → ライブラリへ保存 → できごと、までを、台帳から並べ、実体も確かめる。
 * 何も書き換えない(台帳は、読み取り専用)。`--deep` は、実体を読み直して、ハッシュまで照合する。
 * 終了コード: 0 来歴あり・実体も一致 / 1 実体に問題あり / 2(エラー)見つからない・指定の誤り
 */
export const traceCommand = async (
  context: CommandContext,
  args: TraceArguments
): Promise<ExitCode> => {
  const target = args.target?.trim();
  if (!target) {
    throw new CliError(
      '調べるファイルを、指定してください(ライブラリのパス・ファイル名の一部・ハッシュの先頭)。\n例: seiri trace IMG_0001.jpg'
    );
  }
  const { ledger, root } = await openLibraryReadOnly(context, args.library);
  try {
    const { db } = ledger;
    const candidates = findTraceCandidates(db, target);
    if (candidates.length === 0) {
      throw new CliError(
        `台帳に、「${target}」に合うファイルがありません(ライブラリのパス・取り込み元のパスの一部・ハッシュの先頭で探しています)。`
      );
    }
    const chosen = await chooseCandidate(context, target, candidates);
    const trace = getTrace(db, chosen.contentId);
    if (!trace) throw new CliError('台帳の記録を読めませんでした。');

    const { content, metadata } = trace;
    const rows: Row[] = [
      { label: 'ハッシュ', value: `sha256:${content.hash}` },
      { label: 'サイズ', value: formatBytes(content.sizeBytes) },
    ];
    if (metadata) {
      if (metadata.cameraMake || metadata.cameraModel) {
        rows.push({
          label: 'カメラ',
          value: [metadata.cameraMake, metadata.cameraModel]
            .filter(Boolean)
            .join(' '),
        });
      }
      if (metadata.width && metadata.height) {
        rows.push({
          label: '大きさ',
          value: `${metadata.width} × ${metadata.height}`,
        });
      }
      if (metadata.gpsLat !== null && metadata.gpsLon !== null) {
        rows.push({
          label: '場所',
          value: `${metadata.gpsLat.toFixed(5)}, ${metadata.gpsLon.toFixed(5)}`,
        });
      }
      if (metadata.dateReason) {
        rows.push({
          label: '日付の決め方',
          value: `${SOURCE_LABELS[metadata.dateSource] ?? metadata.dateSource}(${metadata.dateReason})`,
          tone: metadata.dateSource === 'exif' ? undefined : 'warn',
        });
      }
    }

    const sections: Section[] = [{ title: '中身', tone: 'info', rows }];

    const flow = timeline(context, trace);
    sections.push({
      title: `来歴(${trace.sources.length} 回、取り込み元で見つかった)`,
      tone: 'info',
      lines: flow.steps.length > 0 ? flow.steps : ['記録がありません'],
    });

    // 実体の確認
    const driveConnected = existsSync(root);
    let problems = 0;
    const diskRows: Row[] = [];
    for (const file of trace.libraryFiles) {
      if (!driveConnected) break;
      const state = await checkOnDisk(root, file.relPath, trace, args.deep);
      if (state !== 'ok' && state !== 'skipped') problems += 1;
      const text = DISK_TEXT[state];
      diskRows.push({
        label: file.relPath,
        value:
          args.deep && state === 'ok' ? 'あります(ハッシュも一致)' : text.text,
        tone: text.tone,
      });
    }
    sections.push(
      trace.libraryFiles.length === 0
        ? {
            title: 'ライブラリの実体',
            tone: 'warn',
            lines: [
              'ライブラリには、ありません(取り込み元でだけ見つかった記録です)',
            ],
          }
        : !driveConnected
          ? {
              title: 'ライブラリの実体',
              tone: 'warn',
              lines: [`ドライブが接続されていません(確認できません): ${root}`],
            }
          : {
              title: `ライブラリの実体(${args.deep ? 'ハッシュまで照合' : '存在とサイズを確認。--deep でハッシュまで'})`,
              tone: problems > 0 ? 'error' : 'ok',
              rows: diskRows,
            }
    );

    // 関連
    const relation: Row[] = [];
    if (trace.event) {
      relation.push({
        label: 'できごと',
        value: `${takenAtText(trace.event.startAt)} 〜 ${takenAtText(trace.event.endAt)}(${trace.event.fileCount} 枚・規則 ${trace.event.rule})`,
      });
    }
    for (const member of trace.groupMembers) {
      relation.push({ label: '同名のペア', value: member.relPath });
    }
    if (relation.length > 0)
      sections.push({ title: '関連', tone: 'info', rows: relation });

    const first = trace.libraryFiles[0]?.relPath ?? chosen.label;
    const report: Report = {
      title: `来歴: ${first}`,
      badge:
        problems > 0
          ? { label: `実体に問題 ${problems} 件`, tone: 'error' }
          : trace.libraryFiles.length === 0
            ? { label: 'ライブラリになし', tone: 'warn' }
            : { label: '来歴を確認', tone: 'ok' },
      sections,
      hint:
        problems > 0
          ? 'ライブラリ全体の状態は、seiri audit で、まとめて調べられます'
          : undefined,
    };
    emitReport(context, report);
    return problems > 0 ? EXIT_CODES.completedWithErrors : EXIT_CODES.ok;
  } finally {
    ledger.close();
  }
};

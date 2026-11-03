import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AuditStats,
  compareWithSnapshot,
  getAuditStats,
  getDashboardSummary,
  INGEST_LOCK_NAME,
  isLockStale,
  readLock,
  snapshotPathOf,
} from '@file-seiri/ledger';
import { CliError } from '../cli-error.ts';
import { ledgerPathFor } from '../config/paths.ts';
import type { CommandContext } from '../context.ts';
import { COPY_CHUNK_BYTES, hashWithoutCache } from '../copy/index.ts';
import { EXIT_CODES, type ExitCode } from '../exit-codes.ts';
import { readConcurrency } from '../ingest/concurrency.ts';
import { formatBytes } from '../ingest/preflight.ts';
import { formatLocalTime } from '../log/format.ts';
import { openLibraryReadOnly } from '../log/open.ts';
import { emitReport } from '../present/plain.ts';
import type { Report, Row, Section, Tone } from '../present/report.ts';
import { listLibraryDiskFiles } from '../verify/disk-files.ts';
import { parseSampleRatio } from '../verify/sample.ts';
import {
  type FileProblem,
  listLedgerFiles,
  verifyLibrary,
} from '../verify/verify-library.ts';

export type AuditArguments = {
  library: string | undefined;
  /** 実体を読み直して、ハッシュまで照合する(時間がかかる) */
  deep: boolean;
  /** `--deep` の抜き取りの割合 */
  sample: string | undefined;
};

/** 問題のファイルを、画面に出す最大の数 */
const SHOWN = 8;

const count = (value: number): string => value.toLocaleString('en-US');

const ratioOf = (value: number, total: number): number =>
  total === 0 ? 0 : value / total;

/** 所見の数(終了コードと、札に使う) */
type Tally = { errors: number; warns: number };

/** 件数の行。0 なら緑、1 以上なら、指定の色 */
const issueRow = (
  tally: Tally,
  label: string,
  value: number,
  tone: 'warn' | 'error',
  note = ''
): Row => {
  if (value > 0) tally[tone === 'error' ? 'errors' : 'warns'] += 1;
  return {
    label,
    value: value === 0 ? '0 件' : `${count(value)} 件${note}`,
    tone: value === 0 ? 'ok' : tone,
  };
};

const problemLines = (problems: readonly FileProblem[]): string[] => [
  ...problems.slice(0, SHOWN).map((p) => `${p.relPath}: ${p.detail}`),
  ...(problems.length > SHOWN ? [`ほか ${problems.length - SHOWN} 件`] : []),
];

/** 台帳と実体の、存在・サイズだけの照合(読み直さない。速い) */
const quickCheck = (
  db: Parameters<typeof listLedgerFiles>[0],
  root: string
): {
  files: number;
  missing: FileProblem[];
  mismatched: FileProblem[];
  unreadable: FileProblem[];
  unregistered: string[];
} => {
  const ledgerFiles = listLedgerFiles(db);
  const missing: FileProblem[] = [];
  const mismatched: FileProblem[] = [];
  const unreadable: FileProblem[] = [];
  for (const file of ledgerFiles) {
    try {
      const size = statSync(join(root, file.relPath)).size;
      if (size !== file.sizeBytes) {
        mismatched.push({
          relPath: file.relPath,
          detail: `サイズが違います(台帳 ${file.sizeBytes} バイト、実際 ${size} バイト)`,
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        missing.push({
          relPath: file.relPath,
          detail: 'ファイルがありません(台帳には、あります)',
        });
      } else {
        unreadable.push({
          relPath: file.relPath,
          detail: `読み取れません: ${(error as Error).message}`,
        });
      }
    }
  }
  const known = new Set(ledgerFiles.map((file) => file.relPath.toLowerCase()));
  const unregistered = listLibraryDiskFiles(root).filter(
    (relPath) => !known.has(relPath.toLowerCase())
  );
  return {
    files: ledgerFiles.length,
    missing,
    mismatched,
    unreadable,
    unregistered,
  };
};

/** 日付の精度の、読みやすい名前(多い順に並べる) */
const PRECISION_LABELS: Record<string, string> = {
  full: '日時まで取れた',
  date: '日付まで',
  month: '月まで',
  year: '年まで',
  none: '日付なし',
  invalid: '日付が不正',
};

const SOURCE_LABELS: Record<string, string> = {
  exif: 'EXIF から',
  video: '動画の情報から',
  json: 'JSON から',
  filename: 'ファイル名から',
  none: 'なし',
};

const distribution = (
  entries: Record<string, number>,
  labels: Record<string, string>
): Row[] => {
  const total = Object.values(entries).reduce((sum, n) => sum + n, 0);
  return Object.entries(entries)
    .sort((a, b) => b[1] - a[1])
    .map(([key, n]) => ({
      label: labels[key] ?? key,
      value: `${count(n)} 件`,
      ratio: ratioOf(n, total),
    }));
};

const consistencySection = (stats: AuditStats, tally: Tally): Section => ({
  title: '台帳の整合',
  rows: [
    issueRow(
      tally,
      '同じ内容を 2 か所以上に置いている',
      stats.duplicateCopies,
      'warn',
      '(重複の取りこぼし)'
    ),
    issueRow(
      tally,
      '途中で止まったままのファイル',
      stats.stuckSourceFiles,
      'warn',
      '(取り込みを、もう一度実行してください)'
    ),
    issueRow(tally, '終わっていない実行', stats.runningRuns, 'warn'),
    issueRow(tally, 'メタデータの記録がない', stats.withoutMetadata, 'warn'),
    issueRow(
      tally,
      'できごとの代表の写真がない',
      stats.eventsWithoutCover,
      'warn'
    ),
    issueRow(
      tally,
      'できごとの枚数が、合わない',
      stats.eventsCountMismatch,
      'warn',
      '(seiri events で、計算し直せます)'
    ),
    {
      label: 'サムネイルの記録がない',
      value: `${count(stats.withoutThumb)} 件`,
      tone: stats.withoutThumb > 0 ? 'info' : 'ok',
    },
  ],
});

/**
 * `audit [--library <パス>] [--deep] [--sample <割合>]`: ライブラリ全体の健康診断。
 * 台帳の中身・台帳と実体の突き合わせ・ドライブの控え(スナップショット)・データの質・最後の検査を、1 つのレポートにまとめる。
 * 何も書き換えない(台帳は読み取り専用。ロックも取らない)。既定は、存在とサイズの確認(速い)。
 * `--deep` で、全ファイルを読み直して、ハッシュまで照合する(`--sample` で、一部だけ)。
 * 終了コード: 0 問題なし / 1 要対応あり
 */
export const auditCommand = async (
  context: CommandContext,
  args: AuditArguments
): Promise<ExitCode> => {
  const sampleRatio =
    args.sample === undefined ? 1 : parseSampleRatio(args.sample);
  if (args.sample !== undefined && !args.deep) {
    throw new CliError(
      '--sample は、--deep と一緒に指定してください(ハッシュを読み直すときの、抜き取りの割合です)。'
    );
  }
  const { ledger, root, libraryId } = await openLibraryReadOnly(
    context,
    args.library
  );
  try {
    const { db } = ledger;
    const tally: Tally = { errors: 0, warns: 0 };
    const stats = getAuditStats(db);
    const summary = getDashboardSummary(db);
    const time = (iso: string): string =>
      formatLocalTime(iso, context.timeZone).slice(0, 16);
    const sections: Section[] = [];

    // 概要
    const overview: Row[] = [
      { label: 'ライブラリ', value: root },
      {
        label: 'ファイル',
        value: `${count(summary.files.total)} 件(写真 ${count(summary.files.photos)} / 動画 ${count(summary.files.videos)} / RAW ${count(summary.files.raws)})・${formatBytes(summary.files.sizeBytes)}`,
      },
    ];
    if (summary.period) {
      overview.push({
        label: '撮影の期間',
        value: `${summary.period.from.slice(0, 10)} 〜 ${summary.period.to.slice(0, 10)}`,
      });
    }
    overview.push({
      label: '取り込み',
      value: `${count(stats.ingestRuns)} 回・取り込み元 ${count(stats.sourceVolumes)} か所${summary.lastIngestAt ? `・最後 ${time(summary.lastIngestAt)}` : ''}`,
    });
    sections.push({ title: '概要', tone: 'info', rows: overview });

    // 台帳と実体の突き合わせ
    const driveConnected = existsSync(root);
    if (!driveConnected) {
      tally.warns += 1;
      sections.push({
        title: '実体の照合',
        tone: 'warn',
        lines: [`ドライブが接続されていません(実体を確認できません): ${root}`],
      });
    } else if (args.deep) {
      const volume = context.resolveVolume(root);
      context.stdout(
        `実体を読み直しています${sampleRatio < 1 ? `(抜き取り ${Math.round(sampleRatio * 100)}%)` : ''}。時間がかかります…`
      );
      const started = Date.now();
      const report = await verifyLibrary({
        db,
        libraryRoot: root,
        hashFile: (path) => hashWithoutCache(path, COPY_CHUNK_BYTES),
        concurrency: readConcurrency(volume.mediaKind),
        sampleRatio,
        random: context.random,
        shouldStop: () => context.shouldStop(),
        onProgress: () => {},
      });
      const seconds = (Date.now() - started) / 1000;
      const bad =
        report.mismatched.length +
        report.missing.length +
        report.unreadable.length;
      sections.push({
        title: `実体の照合(ハッシュまで・${formatBytes(report.bytesRead)}を ${seconds.toFixed(1)} 秒で読んだ)`,
        tone: bad > 0 ? 'error' : report.stopped ? 'warn' : 'ok',
        rows: [
          {
            label: '一致',
            value: `${count(report.matched)} 件 / 検査 ${count(report.checked)} 件`,
            tone: 'ok',
            ratio: ratioOf(report.matched, report.checked),
          },
          issueRow(tally, '中身が違う', report.mismatched.length, 'error'),
          issueRow(tally, '欠落', report.missing.length, 'error'),
          issueRow(tally, '読み取り不可', report.unreadable.length, 'error'),
          ...(report.stopped
            ? [
                {
                  label: '中断',
                  value: '途中で止めたため、未登録は調べていません',
                  tone: 'warn' as Tone,
                },
              ]
            : [
                issueRow(
                  tally,
                  '台帳にないファイル',
                  report.unregistered.length,
                  'warn',
                  '(報告のみ)'
                ),
              ]),
        ],
      });
      const lines = [
        ...problemLines(report.mismatched),
        ...problemLines(report.missing),
        ...problemLines(report.unreadable),
        ...problemLines(
          report.unregistered.map((relPath) => ({
            relPath,
            detail: '台帳にありません',
          }))
        ),
      ];
      if (lines.length > 0)
        sections.push({ title: '問題のファイル', tone: 'error', lines });
      if (report.stopped) tally.warns += 1;
    } else {
      const quick = quickCheck(db, root);
      const bad =
        quick.missing.length +
        quick.mismatched.length +
        quick.unreadable.length;
      sections.push({
        title: '実体の照合(存在とサイズ。--deep でハッシュまで)',
        tone: bad > 0 ? 'error' : 'ok',
        rows: [
          {
            label: '台帳のファイル',
            value: `${count(quick.files)} 件`,
            ratio: ratioOf(quick.files - bad, quick.files),
            tone: bad > 0 ? 'error' : 'ok',
          },
          issueRow(tally, '欠落', quick.missing.length, 'error'),
          issueRow(tally, 'サイズが違う', quick.mismatched.length, 'error'),
          issueRow(tally, '読み取り不可', quick.unreadable.length, 'error'),
          issueRow(
            tally,
            '台帳にないファイル',
            quick.unregistered.length,
            'warn',
            '(報告のみ)'
          ),
        ],
      });
      const lines = [
        ...problemLines([
          ...quick.missing,
          ...quick.mismatched,
          ...quick.unreadable,
        ]),
        ...problemLines(
          quick.unregistered.map((relPath) => ({
            relPath,
            detail: '台帳にありません',
          }))
        ),
      ];
      if (lines.length > 0)
        sections.push({ title: '問題のファイル', tone: 'error', lines });
    }

    sections.push(consistencySection(stats, tally));

    // ドライブの控え(スナップショット)
    const snapshotRows: Row[] = [];
    if (!driveConnected) {
      snapshotRows.push({
        label: '台帳の控え',
        value: 'ドライブが接続されていないため、確認できません',
        tone: 'dim',
      });
    } else {
      try {
        const status = compareWithSnapshot({
          workingPath: ledgerPathFor(context.dataDir, libraryId),
          snapshotPath: snapshotPathOf(root),
          libraryId,
        });
        const text: Record<typeof status.kind, [string, Tone]> = {
          'no-snapshot': ['ドライブに、台帳の控えがありません', 'warn'],
          'working-missing': ['この Mac の台帳がありません', 'warn'],
          'in-sync': ['ドライブの控えは、最新です', 'ok'],
          'working-newer': [
            'この Mac の台帳のほうが新しい(seiri events で、控えを最新にできます)',
            'warn',
          ],
          'snapshot-newer': [
            'ドライブの控えのほうが新しい(別の Mac で取り込みましたか)',
            'warn',
          ],
        };
        const [message, tone] = text[status.kind];
        if (tone === 'warn') tally.warns += 1;
        snapshotRows.push({ label: '台帳の控え', value: message, tone });
      } catch (error) {
        tally.warns += 1;
        snapshotRows.push({
          label: '台帳の控え',
          value: `読めませんでした: ${error instanceof Error ? error.message : String(error)}`,
          tone: 'warn',
        });
      }
    }
    const lock = readLock(db, INGEST_LOCK_NAME);
    if (lock) {
      snapshotRows.push({
        label: '書き込み',
        value: isLockStale(lock.heartbeatAt, context.now())
          ? `ロックが残っています(保持者 ${lock.holder}。異常終了の可能性)`
          : `別の実行が、書き込み中です(保持者 ${lock.holder})`,
        tone: 'warn',
      });
      tally.warns += 1;
    }
    sections.push({ title: '台帳の控えと書き込み', rows: snapshotRows });

    // データの質
    const quality: Row[] = [
      ...distribution(stats.datePrecision, PRECISION_LABELS),
    ];
    sections.push({
      title: '日付の精度',
      tone: 'info',
      rows: quality,
    });
    const gpsTotal = summary.gps.with + summary.gps.without;
    sections.push({
      title: 'データの質',
      tone: 'info',
      rows: [
        ...distribution(stats.dateSource, SOURCE_LABELS).map((row) => ({
          ...row,
          label: `日付の取得元: ${row.label}`,
        })),
        {
          label: '位置情報あり',
          value: `${count(summary.gps.with)} / ${count(gpsTotal)} 件`,
          ratio: ratioOf(summary.gps.with, gpsTotal),
        },
        {
          label: '日付が決まらず _unknown に置いた',
          value: `${count(summary.attention.dateUnknown)} 件`,
          tone: summary.attention.dateUnknown > 0 ? 'info' : 'ok',
        },
        {
          label: '重複としてスキップした',
          value: `${count(summary.attention.duplicates)} 件`,
        },
        ...(stats.cameras.length > 0
          ? [
              {
                label: 'よく使ったカメラ',
                value: stats.cameras
                  .map((camera) => `${camera.name}(${count(camera.count)})`)
                  .join(' / '),
              },
            ]
          : []),
      ],
    });

    // 取り込みのエラー・最後の検査
    const history: Row[] = [
      {
        label: '取り込みのエラー記録',
        value: `${count(summary.attention.errors)} 件`,
        tone: summary.attention.errors > 0 ? 'info' : 'ok',
      },
    ];
    if (stats.lastVerify) {
      history.push({
        label: '最後の検査',
        value: `#${stats.lastVerify.runId}  ${time(stats.lastVerify.startedAt)}  ${stats.lastVerify.status === 'completed' ? '完了' : stats.lastVerify.status}  問題 ${stats.lastVerify.problems} 件`,
        tone: stats.lastVerify.problems > 0 ? 'warn' : 'ok',
      });
    } else {
      tally.warns += 1;
      history.push({
        label: '最後の検査',
        value: 'まだ、一度もありません(seiri verify で、確かめられます)',
        tone: 'warn',
      });
    }
    sections.push({ title: '記録', rows: history });

    const report: Report = {
      title: '監査レポート',
      badge:
        tally.errors > 0
          ? { label: `問題 ${tally.errors} 項目`, tone: 'error' }
          : tally.warns > 0
            ? { label: `注意 ${tally.warns} 項目`, tone: 'warn' }
            : { label: '問題なし', tone: 'ok' },
      sections,
      hint:
        tally.errors > 0
          ? '問題のファイルは、seiri trace <ファイル> で、来歴をたどれます'
          : args.deep
            ? undefined
            : '中身まで確かめるには、seiri audit --deep(時間がかかります。--sample 10% で、一部だけ)',
    };
    emitReport(context, report);
    if (context.shouldStop()) return EXIT_CODES.interrupted;
    return tally.errors + tally.warns > 0
      ? EXIT_CODES.completedWithErrors
      : EXIT_CODES.ok;
  } finally {
    ledger.close();
  }
};

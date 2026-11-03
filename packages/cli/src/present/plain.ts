import type { CommandContext } from '../context.ts';
import { formatTable } from '../table.ts';
import { showReport } from './index.ts';
import type { Report } from './report.ts';

/** 結果(`Report`)を、文字だけの行にする(端末でない・`NO_COLOR` のとき。色つきの枠と、同じ内容) */
export const plainReportLines = (report: Report): string[] => {
  const lines = [
    report.badge ? `${report.title} [${report.badge.label}]` : report.title,
  ];
  for (const section of report.sections) {
    lines.push('', section.title);
    for (const row of section.rows ?? [])
      lines.push(`  ${row.label}: ${row.value}`);
    for (const line of section.lines ?? []) lines.push(`  ${line}`);
    if (section.table) {
      for (const line of formatTable(section.table.header, section.table.rows))
        lines.push(`  ${line}`);
    }
  }
  if (report.hint) lines.push('', report.hint);
  return lines;
};

/** 端末では色つきの枠、そうでなければ、文字だけの行で出す */
export const emitReport = (context: CommandContext, report: Report): void => {
  if (context.fancy) {
    showReport(context, report);
    return;
  }
  for (const line of plainReportLines(report)) context.stdout(line);
};

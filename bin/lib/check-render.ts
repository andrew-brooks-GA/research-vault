import type { checkCitations } from './citations.ts';
import type { checkCodeLinks } from './codelinks.ts';
import { screenText } from './screen.ts';

export type ProseRow = ReturnType<typeof checkCitations>[number];
export type CodeRow = ReturnType<typeof checkCodeLinks>[number] & {
  approval?: 'approved' | 'pending'; verification?: 'recorded' | 'required'; verificationReason?: string;
};
type RowKeys<Row> = Row extends unknown ? keyof Row : never;
export type ReportRow<Row> = Row extends unknown ? Row & Partial<Record<Exclude<RowKeys<ProseRow | CodeRow>, keyof Row>, never>> : never;
export type CheckRow = ReportRow<ProseRow | CodeRow>;

export const CHECK_DISPLAY_MAX = 4096;
export const VERIFICATION_REQUIRED = 'verification required';
const CHECK_STATUS_COLUMN_MIN_WIDTH = 9;

// The mark beside an ambiguous row's other reason, in the text output and the report.
// File-derived values in the CLI text output and Markdown report pass through screenText (S-11).
export const ambiguous = (row: Pick<CheckRow, 'candidates'>) => (row.candidates ? `ambiguous: ${row.candidates.map((candidate: string) => screenText(candidate)).join(', ')}` : '');

// `file:line symbol` for a code row, the file alone for a prose row.
export const where = (fileReport: { file: string; code?: boolean }, row: Pick<CheckRow, 'line' | 'symbol'>) => {
  const file = screenText(fileReport.file, CHECK_DISPLAY_MAX);
  return fileReport.code ? `${file}:${row.line}${row.symbol ? ` ${screenText(row.symbol)}` : ''}` : file;
};
export function renderCheckRow(fileReport: { file: string; code?: boolean }, row: CheckRow): string {
  const requiresVerification = row.verification === 'required';
  const verifyOnly = row.status === 'ok' && requiresVerification;
  const note = row.reason ? screenText(row.reason) : row.unverified ? `${screenText(row.id)}, unverified` : !fileReport.code && row.id ? `${screenText(row.id)}, ${screenText(row.volatility)}` : '';
  const verification = verifyOnly ? `${VERIFICATION_REQUIRED}: ${screenText(row.key)} ${screenText(row.version, CHECK_DISPLAY_MAX)}` :
    requiresVerification ? VERIFICATION_REQUIRED : '';
  const tag = [note, ambiguous(row), verification, row.verificationReason && screenText(row.verificationReason)].filter(Boolean).join('; ');
  const label = verifyOnly ? 'VERIFY' : row.status.toUpperCase();
  return `${label.padEnd(CHECK_STATUS_COLUMN_MIN_WIDTH)} ${where(fileReport, row)}  ${screenText(row.value, CHECK_DISPLAY_MAX)}${tag ? `  (${tag})` : ''}`;
}

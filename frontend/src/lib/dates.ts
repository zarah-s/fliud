const DAY_MS = 86_400_000;
const AUTO_YEAR_WINDOW_DAYS = 180;

type FriendlyDateOptions = {
  relative?: boolean;
  weekday?: boolean;
  year?: 'auto' | 'always' | 'never';
  now?: Date;
};

function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function dayDifference(date: Date, now: Date) {
  return Math.round((startOfDay(date) - startOfDay(now)) / DAY_MS);
}

function formatDatePart(date: Date, options: FriendlyDateOptions, now: Date) {
  const diff = dayDifference(date, now);
  const inferredYear =
    date.getFullYear() !== now.getFullYear() &&
    Math.abs(diff) > AUTO_YEAR_WINDOW_DAYS;
  const includeYear =
    options.year === 'always' ||
    (options.year !== 'never' && inferredYear);
  return new Intl.DateTimeFormat(undefined, {
    ...(options.weekday ? { weekday: 'short' } : {}),
    month: 'short',
    day: 'numeric',
    ...(includeYear ? { year: 'numeric' } : {}),
  }).format(date);
}

export function parseUnixSeconds(
  value: string | number | null | undefined,
): Date | null {
  if (value === null || value === undefined) return null;
  const trimmed = typeof value === 'string' ? value.trim() : value;
  if (trimmed === '') return null;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatFriendlyTime(date: Date) {
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function formatFriendlyDate(
  date: Date,
  options: FriendlyDateOptions = {},
) {
  const now = options.now ?? new Date();
  if (options.relative ?? true) {
    const diff = dayDifference(date, now);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Tomorrow';
    if (diff === -1) return 'Yesterday';
  }
  return formatDatePart(date, options, now);
}

export function formatFriendlyDateTime(
  date: Date,
  options: FriendlyDateOptions = {},
) {
  const time = formatFriendlyTime(date);
  const dateLabel = formatFriendlyDate(date, options);
  return time ? `${dateLabel} at ${time}` : dateLabel;
}

export function formatFriendlyDateFromSeconds(
  value: string | number | null | undefined,
  options: FriendlyDateOptions = {},
) {
  const date = parseUnixSeconds(value);
  return date ? formatFriendlyDate(date, options) : '';
}

export function formatFriendlyDateTimeFromSeconds(
  value: string | number | null | undefined,
  options: FriendlyDateOptions = {},
) {
  const date = parseUnixSeconds(value);
  return date ? formatFriendlyDateTime(date, options) : '';
}

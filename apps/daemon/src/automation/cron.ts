export interface ParsedCronField {
  values: Set<number>;
  wildcard: boolean;
}

export interface ParsedCronExpression {
  minute: ParsedCronField;
  hour: ParsedCronField;
  dayOfMonth: ParsedCronField;
  month: ParsedCronField;
  dayOfWeek: ParsedCronField;
}

const CRON_SHORTCUTS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
  '@every_minute': '* * * * *',
};

function parseCronField(
  token: string,
  min: number,
  max: number,
  label: string,
  normalize?: (v: number) => number,
): ParsedCronField {
  const trimmed = token.trim();
  if (!trimmed) {
    throw new Error(`Empty cron ${label} field`);
  }

  const values = new Set<number>();
  const wildcard = trimmed === '*';

  for (const part of trimmed.split(',')) {
    const piece = part.trim();
    if (!piece) {
      throw new Error(`Invalid cron ${label} field: "${token}"`);
    }

    const slashParts = piece.split('/');
    if (slashParts.length > 2) {
      throw new Error(`Invalid step syntax in cron ${label} field: "${piece}"`);
    }

    const rangePart = slashParts[0]!;
    const stepStr = slashParts[1];
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) {
        throw new Error(`Invalid step value in cron ${label} field: "${piece}"`);
      }
      step = Number(stepStr);
      if (step < 1) {
        throw new Error(`Step must be >= 1 in cron ${label} field: "${piece}"`);
      }
    }

    let rangeStart: number;
    let rangeEnd: number;

    if (rangePart === '*') {
      rangeStart = min;
      rangeEnd = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]!) || !/^\d+$/.test(bounds[1]!)) {
        throw new Error(`Invalid range in cron ${label} field: "${piece}"`);
      }
      rangeStart = Number(bounds[0]);
      rangeEnd = Number(bounds[1]);
      if (rangeStart > rangeEnd) {
        throw new Error(`Range start > end in cron ${label} field: "${piece}"`);
      }
    } else {
      if (!/^\d+$/.test(rangePart)) {
        throw new Error(`Invalid value in cron ${label} field: "${piece}"`);
      }
      rangeStart = Number(rangePart);
      rangeEnd = stepStr !== undefined ? max : rangeStart;
    }

    if (rangeStart < min || rangeEnd > max) {
      throw new Error(
        `Value out of bounds (${min}-${max}) in cron ${label} field: "${piece}"`,
      );
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      values.add(normalize ? normalize(v) : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron ${label} field matched no values: "${token}"`);
  }

  return { values, wildcard };
}

export function parseCronExpression(expression: string): ParsedCronExpression {
  const raw = expression.trim();
  const expanded = CRON_SHORTCUTS[raw.toLowerCase()] ?? raw;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid cron expression "${expression}": expected 5 whitespace-separated fields (minute hour day-of-month month day-of-week)`,
    );
  }

  return {
    minute: parseCronField(fields[0]!, 0, 59, 'minute'),
    hour: parseCronField(fields[1]!, 0, 23, 'hour'),
    dayOfMonth: parseCronField(fields[2]!, 1, 31, 'day-of-month'),
    month: parseCronField(fields[3]!, 1, 12, 'month'),
    dayOfWeek: parseCronField(fields[4]!, 0, 7, 'day-of-week', (v) => (v === 7 ? 0 : v)),
  };
}

export function validateTimezone(timezone: string): string {
  const tz = timezone.trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    throw new Error(`Invalid IANA timezone: "${timezone}"`);
  }
}

export function validateCronExpression(expression: string, timezone = 'UTC'): void {
  parseCronExpression(expression);
  validateTimezone(timezone);
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

function getZonedParts(date: Date, timezone: string): ZonedParts {
  if (timezone === 'UTC') {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      dayOfWeek: date.getUTCDay(),
    };
  }

  const parts = getFormatter(timezone).formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dayOfWeek = 0;

  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'weekday') dayOfWeek = WEEKDAY_MAP[part.value] ?? 0;
  }

  return { year, month, day, hour, minute, dayOfWeek };
}

function matchesDay(parsed: ParsedCronExpression, day: number, dayOfWeek: number): boolean {
  const domMatches = parsed.dayOfMonth.values.has(day);
  const dowMatches = parsed.dayOfWeek.values.has(dayOfWeek);

  if (parsed.dayOfMonth.wildcard && parsed.dayOfWeek.wildcard) {
    return true;
  }
  if (parsed.dayOfMonth.wildcard) {
    return dowMatches;
  }
  if (parsed.dayOfWeek.wildcard) {
    return domMatches;
  }
  // Standard Vixie cron semantics: when both DOM and DOW are restricted, either match fires
  return domMatches || dowMatches;
}

/**
 * Computes the next UTC Date strictly after `fromDate` matching `expression` in `timezone`.
 * Uses coarse jumps (hour/day) when higher-order fields do not match so searches stay sub-millisecond.
 */
export function computeNextCronRun(
  expression: string,
  timezone = 'UTC',
  fromDate: Date = new Date(),
): Date {
  const parsed = parseCronExpression(expression);
  const tz = validateTimezone(timezone);

  // Start at the next whole minute strictly after fromDate
  let cursorMs = Math.floor(fromDate.getTime() / 60_000) * 60_000 + 60_000;
  const maxCursorMs = cursorMs + 5 * 366 * 24 * 60 * 60_000; // 5-year ceiling (covers Feb 29)

  while (cursorMs <= maxCursorMs) {
    const candidate = new Date(cursorMs);
    const parts = getZonedParts(candidate, tz);

    if (!parsed.month.values.has(parts.month)) {
      // Jump forward by 1 day (resets minute/hour checks safely across DST transitions)
      cursorMs += 24 * 60 * 60_000 - parts.hour * 60 * 60_000 - parts.minute * 60_000;
      continue;
    }

    if (!matchesDay(parsed, parts.day, parts.dayOfWeek)) {
      // Jump to start of next local day (minus 1h guard for DST fall-back, min +60m)
      const remainingMinutesInDay = (23 - parts.hour) * 60 + (60 - parts.minute);
      const jumpMinutes = Math.max(1, remainingMinutesInDay - (tz === 'UTC' ? 0 : 60));
      cursorMs += jumpMinutes * 60_000;
      continue;
    }

    if (!parsed.hour.values.has(parts.hour)) {
      const remainingMinutesInHour = 60 - parts.minute;
      cursorMs += Math.max(1, remainingMinutesInHour) * 60_000;
      continue;
    }

    if (!parsed.minute.values.has(parts.minute)) {
      cursorMs += 60_000;
      continue;
    }

    return candidate;
  }

  throw new Error(
    `Could not find next execution time for cron "${expression}" within 5 years`,
  );
}

import { describe, expect, it } from 'vitest';
import { computeNextCronRun, parseCronExpression, validateCronExpression } from './cron.js';

describe('Cron parser & next-run calculator', () => {
  it('parses standard 5-field expressions, ranges, steps, lists, and shortcuts', () => {
    const everyFive = parseCronExpression('*/5 * * * *');
    expect(everyFive.minute.values.has(0)).toBe(true);
    expect(everyFive.minute.values.has(5)).toBe(true);
    expect(everyFive.minute.values.has(55)).toBe(true);
    expect(everyFive.minute.values.has(3)).toBe(false);

    const weekdays = parseCronExpression('0 9 * * 1-5');
    expect(Array.from(weekdays.dayOfWeek.values)).toEqual([1, 2, 3, 4, 5]);

    const sunday7 = parseCronExpression('0 0 * * 7');
    expect(sunday7.dayOfWeek.values.has(0)).toBe(true);

    const daily = parseCronExpression('@daily');
    expect(Array.from(daily.minute.values)).toEqual([0]);
    expect(Array.from(daily.hour.values)).toEqual([0]);
  });

  it('computes next UTC execution accurately including leap-day schedules', () => {
    const from = new Date('2026-06-15T10:02:30.000Z');
    const nextEvery15 = computeNextCronRun('*/15 * * * *', 'UTC', from);
    expect(nextEvery15.toISOString()).toBe('2026-06-15T10:15:00.000Z');

    const exactMinute = computeNextCronRun(
      '0 10 * * *',
      'UTC',
      new Date('2026-06-15T10:00:00.000Z'),
    );
    expect(exactMinute.toISOString()).toBe('2026-06-16T10:00:00.000Z');

    const leapDay = computeNextCronRun('0 0 29 2 *', 'UTC', new Date('2026-03-01T00:00:00.000Z'));
    expect(leapDay.toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });

  it('respects IANA timezones when computing next execution', () => {
    // 09:00 America/New_York in July (EDT = UTC-4) is 13:00 UTC
    const from = new Date('2026-07-10T12:30:00.000Z');
    const nextNy = computeNextCronRun('0 9 * * *', 'America/New_York', from);
    expect(nextNy.toISOString()).toBe('2026-07-10T13:00:00.000Z');
  });

  it('rejects invalid cron expressions and invalid timezones', () => {
    expect(() => validateCronExpression('invalid')).toThrow(/expected 5/);
    expect(() => validateCronExpression('60 * * * *')).toThrow(/out of bounds/);
    expect(() => validateCronExpression('*/0 * * * *')).toThrow(/Step must be/);
    expect(() => validateCronExpression('10-5 * * * *')).toThrow(/Range start > end/);
    expect(() => validateCronExpression('0 9 * * *', 'Mars/Olympus_Mons')).toThrow(
      /Invalid IANA timezone/,
    );
  });
});

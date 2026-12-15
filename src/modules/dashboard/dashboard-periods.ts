export const DASHBOARD_TIME_ZONE = 'America/Argentina/Buenos_Aires';

const calendar = new Intl.DateTimeFormat('en', {
  timeZone: DASHBOARD_TIME_ZONE,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  timeZoneName: 'longOffset',
});

function offsetMs(timestamp: number) {
  const offset = calendar
    .formatToParts(timestamp)
    .find((part) => part.type === 'timeZoneName')?.value;
  const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(offset ?? '');
  if (!match) throw new Error(`Unexpected Buenos Aires UTC offset: ${offset}`);

  const [, sign, hours, minutes, seconds = '0'] = match;
  return (
    (sign === '-' ? -1 : 1) * (+hours * 3600 + +minutes * 60 + +seconds) * 1000
  );
}

function localDayStart(year: number, month: number, day: number) {
  const midnight = Date.UTC(year, month - 1, day);
  const candidate = midnight - offsetMs(midnight);
  // A Buenos Aires offset transition can skip midnight or delay the new day.
  return new Date(Math.max(candidate, midnight - offsetMs(candidate)));
}

export function dashboardPeriods(now: Date) {
  const parts = calendar.formatToParts(now);
  const year = Number(parts.find((part) => part.type === 'year')?.value);
  const month = Number(parts.find((part) => part.type === 'month')?.value);
  const day = Number(parts.find((part) => part.type === 'day')?.value);

  return {
    today: {
      gte: localDayStart(year, month, day),
      lt: localDayStart(year, month, day + 1),
    },
    month: {
      gte: localDayStart(year, month, 1),
      lt: localDayStart(year, month + 1, 1),
    },
  };
}

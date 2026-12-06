export type Meeting = { id: number; title: string; start_at: string; end_at: string; all_day: boolean; hidden: boolean };
export type Timed = { id: number; title: string; start: number; end: number };
export type BarDay = { day: string; tz: string };
export const hour = 3_600_000;
const dateStep = 24 * hour;

export function meetingWindow({ day, tz }: BarDay, offsetDays = 0) {
  // Wall-clock arithmetic on the server's date. Interpret each boundary in its
  // own zone offset so a DST transition can produce a 23- or 25-hour day.
  const midnight = Date.parse(day + "T00:00:00Z") + offsetDays * dateStep;
  day = new Date(midnight).toISOString().slice(0, 10);
  const wallClock = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "numeric", day: "numeric",
    hourCycle: "h23", hour: "numeric", minute: "numeric", second: "numeric",
  });
  function offset(at: number) {
    const parts = Object.fromEntries(wallClock.formatToParts(at).map(p => [p.type, Number(p.value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - at;
  }
  function instants(wall: number) {
    const before = offset(wall - dateStep);
    const after = offset(wall + dateStep);
    if (before === after) return [wall - before];
    const matches = [wall - before, wall - after].filter(at => at + offset(at) === wall);
    // Keep both occurrences of a repeated hour. A skipped hour advances across the gap.
    return matches.length ? matches.sort((a, b) => a - b) : [wall - before];
  }
  const tickAt = (h: number) => instants(midnight + h * hour);
  const days = Array.from({ length: 9 }, (_, i) => tickAt(4 + 24 * i)[0]);
  const ticks = [...new Set(Array.from({ length: 25 }, (_, i) => tickAt(i + 4)).flat())]
    .filter(at => at >= days[0] && at <= days[1]).sort((a, b) => a - b);
  const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: tz, ...options }).format;
  const label = offsetDays === 0 ? "Today" : offsetDays === 1 ? "Tomorrow" : offsetDays === -1 ? "Yesterday"
    : format({ weekday: "short", month: "short", day: "numeric" })(days[0]);
  return { day, label, days, ticks, morning: tickAt(7)[0], evening: tickAt(19)[0],
    time: format({ hour: "numeric", minute: "2-digit", hour12: true }),
    hourLabel: format({ hour: "numeric", hour12: true }), weekday: format({ weekday: "short" }) };
}

export type MeetingWindow = ReturnType<typeof meetingWindow>;
export function schedule(window: MeetingWindow, rows: Meeting[]) {
  // The API orders by start, then numeric ID. Keeping that order makes the
  // earliest start (lowest ID on a tie) win while several meetings are live.
  const timed = rows.filter(m => !m.hidden && !m.all_day).map(m => ({
    id: m.id, title: m.title, start: Date.parse(m.start_at), end: Date.parse(m.end_at),
  }));
  const allDay = rows.filter(m => !m.hidden && m.all_day && m.start_at <= window.day && window.day < m.end_at);
  return { window, allDay, timed };
}
export function onViewedDay(window: MeetingWindow, m: Meeting) {
  return m.all_day ? m.start_at <= window.day && window.day < m.end_at
    : Date.parse(m.start_at) < window.days[1] && Date.parse(m.end_at) > window.days[0];
}
export type Schedule = ReturnType<typeof schedule>;

export function meetingSummary({ timed, window }: Schedule, now: number) {
  const next = timed.find(m => m.end > now);
  if (!next) return "No upcoming meetings";
  if (next.start <= now) return `Now · ${next.title} until ${window.time(next.end)}`;
  const day = window.days.filter(start => start <= next.start).length - 1;
  const prefix = day <= 0 ? "" : day === 1 ? "Tomorrow " : window.weekday(window.days[day]) + " ";
  return `${prefix}${window.time(next.start)} · ${next.title}`;
}

export function timeline({ timed, window }: Schedule) {
  const [start, end] = window.days;
  const visible = timed.filter(m => m.start < end && m.end > start)
    .map(m => ({ ...m, start: Math.max(m.start, start), end: Math.min(m.end, end), col: 0, cols: 1 }));
  // Assign the first free column. Each connected overlap group shares a width.
  let groupStart = 0;
  let groupEnd = -Infinity;
  let ends: number[] = [];
  function finishGroup(until: number) {
    for (let j = groupStart; j < until; j++) visible[j].cols = ends.length;
  }
  visible.forEach((m, i) => {
    if (m.start >= groupEnd) {
      finishGroup(i);
      groupStart = i;
      ends = [];
    }
    const free = ends.findIndex(end => end <= m.start);
    m.col = free < 0 ? ends.length : free;
    ends[m.col] = m.end;
    groupEnd = Math.max(groupEnd, m.end);
  });
  finishGroup(visible.length);
  const first = Math.min(window.morning, visible[0]?.start ?? end);
  const last = visible.reduce((latest, m) => Math.max(latest, m.end), window.evening);
  const from = window.ticks.filter(t => t <= first).pop()!;
  const to = window.ticks.find(t => t >= last)!;
  return { visible, from, to, ticks: window.ticks.filter(t => t >= from && t <= to) };
}

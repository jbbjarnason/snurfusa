// Totals per person per day / week / month. Pure functions, no storage.
// An entry counts in the bucket of its start time (in TIME_ZONE).
import { STATS_DAYS, STATS_WEEKS } from "./config.js";
import { addDays, dayKey, mondayOf, monthOf } from "./time.js";

const round1 = (n) => Math.round(n * 10) / 10;

/** Earliest instant (ISO) any bucket can need, with a day of slack for the zone offset. */
export function statsWindowStart(at) {
  const today = dayKey(at);
  const earliest = [addDays(today, -(STATS_DAYS - 1)), addDays(mondayOf(today), -7 * (STATS_WEEKS - 1)), `${monthOf(today)}-01`].sort()[0];
  return `${addDays(earliest, -1)}T00:00:00.000Z`;
}

export function aggregate(entries, people, at) {
  const today = dayKey(at);
  const zero = () => Object.fromEntries(people.map((p) => [p.id, 0]));

  const days = Array.from({ length: STATS_DAYS }, (_, i) => ({ date: addDays(today, i - (STATS_DAYS - 1)), minutes: zero() }));
  const thisMonday = mondayOf(today);
  const weeks = Array.from({ length: STATS_WEEKS }, (_, i) => ({ week: addDays(thisMonday, 7 * (i - (STATS_WEEKS - 1))), minutes: zero() }));
  const byDay = new Map(days.map((d) => [d.date, d]));
  const byWeek = new Map(weeks.map((w) => [w.week, w]));
  const thisWeek = zero();
  const thisMonth = zero();

  for (const e of entries) {
    if (!(e.personId in thisWeek)) continue;
    const d = dayKey(e.start);
    const m = e.minutes;
    if (byDay.has(d)) byDay.get(d).minutes[e.personId] += m;
    const w = mondayOf(d);
    if (byWeek.has(w)) byWeek.get(w).minutes[e.personId] += m;
    if (w === thisMonday) thisWeek[e.personId] += m;
    if (monthOf(d) === monthOf(today)) thisMonth[e.personId] += m;
  }
  const tidy = (o) => {
    for (const k in o) o[k] = round1(o[k]);
    return o;
  };
  days.forEach((d) => tidy(d.minutes));
  weeks.forEach((w) => tidy(w.minutes));
  return {
    today,
    people: people.map((p) => ({ id: p.id, name: p.name })),
    thisWeek: { from: thisMonday, minutes: tidy(thisWeek) },
    thisMonth: { month: monthOf(today), minutes: tidy(thisMonth) },
    days,
    weeks,
  };
}

/**
 * Household streak (design §11): a day counts when anyone logged at least a
 * minute. `days` = consecutive counted days ending today, or ending yesterday
 * while nothing is logged yet today (so the streak does not drop every
 * morning). `longest` = the longest run ever. dayKeys: "YYYY-MM-DD" in TIME_ZONE.
 */
export function streak(dayKeys, today) {
  const set = new Set(dayKeys);
  const loggedToday = set.has(today);
  let days = 0;
  for (let d = loggedToday ? today : addDays(today, -1); set.has(d); d = addDays(d, -1)) days++;
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const d of [...set].sort()) {
    run = prev && addDays(prev, 1) === d ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = d;
  }
  return { days, longest, loggedToday };
}

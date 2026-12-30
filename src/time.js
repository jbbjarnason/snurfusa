// Calendar buckets in the household's time zone (Intl works in Node and Workers).
import { TIME_ZONE } from "./config.js";

const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });

/** "YYYY-MM-DD" of an instant, in TIME_ZONE. */
export function dayKey(date) {
  return fmt.format(new Date(date));
}

/** Add n days to a "YYYY-MM-DD" key (pure calendar arithmetic). */
export function addDays(key, n) {
  const d = new Date(`${key}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Monday ("YYYY-MM-DD") of the week that contains the day key. */
export function mondayOf(key) {
  const dow = new Date(`${key}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(key, -((dow + 6) % 7));
}

export const monthOf = (key) => key.slice(0, 7);

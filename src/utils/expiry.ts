import AppError from "./AppError";

// Product expiry dates are calendar dates (no time of day). They are stored at 00:00 UTC
// of that date, so "2027-03-31" is always 2027-03-31T00:00:00Z whatever the server zone.

/** Days ahead that count as "expiring soon" when the request does not say. */
export const EXPIRING_SOON_DAYS = 30;

const BD_OFFSET_MS = 6 * 60 * 60 * 1000; // Bangladesh is UTC+6 all year

const utcDate = (year: number, month: number, day: number): Date => new Date(Date.UTC(year, month - 1, day));

/** Today's date in Bangladesh, as 00:00 UTC of that date (comparable with stored expiry dates). */
export const todayBD = (now = new Date()): Date => {
  const bd = new Date(now.getTime() + BD_OFFSET_MS);
  return utcDate(bd.getUTCFullYear(), bd.getUTCMonth() + 1, bd.getUTCDate());
};

export const addDays = (date: Date, days: number): Date => new Date(date.getTime() + days * 24 * 60 * 60 * 1000);

/**
 * Parse an expiry date from a request body.
 *   "2027-03-31"      → that date
 *   "2027-03"         → last day of that month (packs often print only month/year)
 *   null / ""         → null (clear the date)
 *   undefined         → undefined (field not sent)
 */
export const parseExpiryDate = (value: unknown, label = "expiryDate"): Date | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null || (typeof value === "string" && value.trim() === "")) return null;
  if (typeof value !== "string") throw new AppError(`${label} must be a date like 2027-03-31 or 2027-03`, 400);

  const text = value.trim();
  const full = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const monthOnly = /^(\d{4})-(\d{2})$/.exec(text);
  if (!full && !monthOnly) throw new AppError(`${label} must be a date like 2027-03-31 or 2027-03`, 400);

  const year = Number((full || monthOnly)![1]);
  const month = Number((full || monthOnly)![2]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12) throw new AppError(`${label} is not a valid date`, 400);

  // Day 0 of the next month = last day of this month.
  const day = full ? Number(full[3]) : new Date(Date.UTC(year, month, 0)).getUTCDate();
  const date = utcDate(year, month, day);
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) throw new AppError(`${label} is not a valid date`, 400);
  return date;
};

/** [first day of the month, first day of the next month) for "YYYY-MM". */
export const monthRange = (value: string, label = "month"): { start: Date; end: Date } => {
  const m = /^(\d{4})-(\d{2})$/.exec(value.trim());
  const month = m ? Number(m[2]) : 0;
  if (!m || month < 1 || month > 12) throw new AppError(`${label} must look like 2027-03`, 400);
  const year = Number(m[1]);
  return { start: utcDate(year, month, 1), end: utcDate(year, month + 1, 1) };
};

/** "YYYY-MM-DD" for a stored expiry date, or null. */
export const formatExpiryDate = (date: Date | null | undefined): string | null =>
  date ? date.toISOString().slice(0, 10) : null;

export type ExpiryStatus = "EXPIRED" | "EXPIRING_SOON" | "OK" | "NO_DATE";

/** Expired = the date is before today (a product is still good ON its expiry date). */
export const expiryStatusOf = (date: Date | null | undefined, today: Date, soonDays = EXPIRING_SOON_DAYS): ExpiryStatus => {
  if (!date) return "NO_DATE";
  if (date < today) return "EXPIRED";
  if (date <= addDays(today, soonDays)) return "EXPIRING_SOON";
  return "OK";
};

/** Whole days from today to the expiry date (negative once expired), or null. */
export const daysUntil = (date: Date | null | undefined, today: Date): number | null =>
  date ? Math.round((date.getTime() - today.getTime()) / (24 * 60 * 60 * 1000)) : null;

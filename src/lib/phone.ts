import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";

// Country for numbers typed without a country code, picked from the visitor's timezone.
// Anything not listed falls back to US, which also covers Canada (+1).
const TZ_COUNTRIES: [string, CountryCode][] = [
  ["Australia/", "AU"],
  ["Pacific/Auckland", "NZ"],
  ["Europe/London", "GB"],
  ["Europe/Dublin", "IE"],
  ["Asia/Manila", "PH"],
  ["Asia/Bangkok", "TH"],
  ["Asia/Vientiane", "LA"],
  ["Asia/Singapore", "SG"],
  ["Asia/Kuala_Lumpur", "MY"],
  ["Asia/Ho_Chi_Minh", "VN"],
  ["Asia/Saigon", "VN"],
  ["Asia/Jakarta", "ID"],
  ["Asia/Kolkata", "IN"],
  ["Asia/Calcutta", "IN"],
  ["Asia/Tokyo", "JP"],
  ["Asia/Seoul", "KR"],
  ["Asia/Hong_Kong", "HK"],
  ["Asia/Dubai", "AE"],
];

export function countryFromTimezone(timezone?: string): CountryCode {
  return TZ_COUNTRIES.find(([prefix]) => timezone?.startsWith(prefix))?.[1] ?? "US";
}

export function browserTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/**
 * The number in E.164 (+15555550123), or undefined when it is not a real, dialable number.
 * A number typed with + or 00 keeps its own country code; one without takes the country of
 * the visitor's timezone.
 */
export function toE164(phone: string | undefined, timezone?: string): string | undefined {
  const raw = phone?.trim();
  if (!raw) return undefined;
  const normalized = raw.replace(/^\s*00/, "+");
  const parsed = parsePhoneNumberFromString(normalized, countryFromTimezone(timezone));
  return parsed?.isValid() ? parsed.number : undefined;
}

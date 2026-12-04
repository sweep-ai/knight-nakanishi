/** The visitor's IANA timezone (e.g. "Australia/Sydney"), or undefined if the browser hides it. */
export function browserTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

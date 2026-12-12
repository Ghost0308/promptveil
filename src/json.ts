// Small JSON helpers the adapters share. Not part of the public API.

type MapText = (text: string) => string;

/** Applies `fn` to every string value in a JSON-like value. Keys are left alone. */
export function mapJson(value: unknown, fn: MapText): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((item) => mapJson(item, fn));
  if (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapJson(item, fn)]));
  }
  return value;
}

/**
 * Applies `fn` to every string value inside JSON text, like a tool call's
 * arguments. Text that isn't valid JSON is passed to `fn` whole.
 */
export function mapJsonText(text: string, fn: MapText): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fn(text);
  }
  return JSON.stringify(mapJson(parsed, fn));
}

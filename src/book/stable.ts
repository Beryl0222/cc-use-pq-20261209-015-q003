export function stable(value: unknown, depth = 0): string {
  if (depth > 64) {
    throw new Error("receipt nesting exceeds limit");
  }
  if (Array.isArray(value)) {
    return "[" + value.map(item => stable(item, depth + 1)).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    const rows = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return "{" + rows.map(([key, child]) => JSON.stringify(key) + ":" + stable(child, depth + 1)).join(",") + "}";
  }
  const scalar = JSON.stringify(value);
  if (scalar === undefined) {
    throw new Error("receipt has an unsupported value");
  }
  return scalar;
}

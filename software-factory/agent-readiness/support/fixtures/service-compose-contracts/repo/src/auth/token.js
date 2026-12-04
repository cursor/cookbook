export function isAllowedScope(scope) {
  return scope === "read:billing" || scope === "write:billing";
}

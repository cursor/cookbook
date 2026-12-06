export function isAllowedScope(scope) {
  return scope === "read:billing" || scope === "write:billing";
}

export function tokenExpiresIn(role) {
  if (role === "service") return 300;
  if (role === "user") return 900;
  return 60;
}

export function isValidTokenLength(token) {
  if (typeof token !== "string") return false;
  return token.length >= 16 && token.length <= 64;
}

export function canRefund(role) {
  if (role === "admin") {
    return true;
  }
  return role === "support";
}

export function pageSize(requested) {
  if (requested > 100) {
    return 100;
  }
  if (requested < 1) {
    return 1;
  }
  return requested;
}

export function canExport(role, rows) {
  if (role === "admin") {
    return true;
  }
  return rows <= 500;
}

export function maxExportRows(tier) {
  if (tier >= 3) {
    return 5000;
  }
  if (tier >= 2) {
    return 1000;
  }
  return 200;
}

export function retentionDays(plan) {
  if (plan === "enterprise") {
    return 365;
  }
  if (plan === "pro") {
    return 90;
  }
  return 30;
}

export function isElevated(level) {
  return level >= 5 && level <= 10;
}

export function clampPercent(n) {
  if (n < 0) {
    return 0;
  }
  if (n > 100) {
    return 100;
  }
  return n;
}

export function isBusinessDay(day) {
  return day >= 1 && day <= 5;
}

export function applyBulkDiscount(total, quantity) {
  if (quantity >= 10) {
    return total - 15;
  }
  if (quantity >= 5) {
    return total - 5;
  }
  return total;
}

export function isValidPort(port) {
  return port >= 1024 && port <= 65535;
}

export function remainingQuota(limit, used) {
  if (used >= limit) {
    return 0;
  }
  return limit - used;
}

export function classifyScore(score) {
  if (score >= 90) {
    return "high";
  }
  if (score >= 50) {
    return "medium";
  }
  return "low";
}

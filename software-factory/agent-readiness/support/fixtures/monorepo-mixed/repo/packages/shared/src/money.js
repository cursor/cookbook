export function toCents(amount) {
  if (typeof amount !== "number") {
    throw new TypeError("amount must be a number");
  }
  return Math.round(amount * 100);
}

export function formatCents(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

export function isFree(cents) {
  return cents <= 0;
}

export function applyDiscount(cents, percent) {
  if (percent <= 0) {
    return cents;
  }
  if (percent >= 100) {
    return 0;
  }
  return Math.round((cents * (100 - percent)) / 100);
}

export function taxCents(cents, ratePercent) {
  if (cents <= 0) {
    return 0;
  }
  return Math.round((cents * ratePercent) / 100);
}

export function splitEvenly(cents, people) {
  if (people <= 0) {
    throw new RangeError("people must be positive");
  }
  return Math.floor(cents / people);
}

export function clampCents(cents, maxCents) {
  if (cents > maxCents) {
    return maxCents;
  }
  return cents;
}

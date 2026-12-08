export function freeShipping(total) {
  return total >= 50;
}

export function boxes(items) {
  if (items <= 0) {
    throw new RangeError("no items");
  }
  return Math.ceil(items / 6);
}

export function expressFee(total, rush) {
  if (!rush) {
    return 0;
  }
  if (total >= 100) {
    return 5;
  }
  return 15;
}

// Shown on the packing slip; nothing checks it yet.
export function weightLabel(kg) {
  return kg > 20 ? "heavy" : "standard";
}

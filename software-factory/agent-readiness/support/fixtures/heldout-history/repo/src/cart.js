export function discount(amount) {
  if (amount > 100) {
    return amount - 10;
  }
  return amount;
}

export function isValidCode(code) {
  if (typeof code !== "string") {
    return false;
  }
  return code.length === 6;
}

export function total(prices) {
  let sum = 0;
  for (const p of prices) {
    sum += p;
  }
  return sum;
}

export function isAdult(age) {
  return age >= 18;
}

export function nextPage(page, lastPage) {
  return page + 1;
}

export function parsePercent(text) {
  const n = Number(text);
  if (Number.isNaN(n)) {
    throw new TypeError("not a number");
  }
  return n / 100;
}

export function tax(amount) {
  return amount * 0.2;
}

export function calculateOrderTotal(amount, quantity) {
  if (quantity >= 10) return amount - 15;
  if (quantity >= 5) return amount - 5;
  return amount;
}

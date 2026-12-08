export function calculateFee(cents) {
  if (cents <= 0) return 0;
  return Math.max(30, Math.round(cents * 0.029));
}

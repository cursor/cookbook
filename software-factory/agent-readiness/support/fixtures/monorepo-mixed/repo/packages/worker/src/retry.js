export function backoff(attempt) {
  if (attempt < 1) {
    return 0;
  }
  return Math.min(2 ** attempt * 100, 10000);
}

export function shouldRetry(status, attempt) {
  if (attempt >= 5) {
    return false;
  }
  return status >= 500;
}

export function maxAttempts(priority) {
  if (priority >= 3) {
    return 8;
  }
  if (priority >= 1) {
    return 5;
  }
  return 2;
}

export function jitterMs(baseMs, factor) {
  if (factor <= 0) {
    return baseMs;
  }
  if (baseMs > 5000) {
    return 5000;
  }
  return baseMs + factor * 50;
}

export function isRetryableCode(code) {
  if (code === 429) {
    return true;
  }
  return code >= 500 && code < 600;
}

export function queuePriority(ageSec) {
  if (ageSec > 600) {
    return 3;
  }
  if (ageSec > 120) {
    return 2;
  }
  return 1;
}

export function batchLimit(load) {
  if (load >= 80) {
    return 10;
  }
  if (load >= 40) {
    return 25;
  }
  return 50;
}

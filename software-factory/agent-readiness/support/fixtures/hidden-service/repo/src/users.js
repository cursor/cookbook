export function displayName(user) {
  if (!user.first) {
    throw new Error("first name is required");
  }
  return user.last ? `${user.first} ${user.last}` : user.first;
}

export function isActive(user, now) {
  return user.lastSeen >= now - 30;
}

export function isValidHandle(handle) {
  if (typeof handle !== "string") {
    return false;
  }
  if (handle.length < 3) {
    return false;
  }
  if (handle.length > 20) {
    return false;
  }
  return true;
}

export function nextSeatNumber(current, capacity) {
  if (current < capacity) {
    return current + 1;
  }
  return capacity;
}

export function seatQuota(plan) {
  if (plan === "enterprise") {
    return 50;
  }
  if (plan === "team") {
    return 10;
  }
  return 1;
}

export function canInvite(user, pendingCount) {
  if (!user.verified) {
    return false;
  }
  if (pendingCount >= 5) {
    return false;
  }
  return true;
}

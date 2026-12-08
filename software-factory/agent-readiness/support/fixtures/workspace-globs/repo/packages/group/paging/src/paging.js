export function pageCount(total, size) {
  if (size <= 0) {
    throw new RangeError("size must be positive");
  }
  return Math.ceil(total / size);
}

export function offset(page, size) {
  if (page < 1) {
    return 0;
  }
  return (page - 1) * size;
}

export function hasNext(page, pages) {
  return page < pages;
}

export function hasPrev(page) {
  return page > 1;
}

export function clampPage(page, pages) {
  if (page < 1) {
    return 1;
  }
  if (page > pages) {
    return pages;
  }
  return page;
}

export function windowEnd(page, size, total) {
  const end = page * size;
  if (end > total) {
    return total;
  }
  return end;
}

export function isSinglePage(total, size) {
  return total <= size;
}

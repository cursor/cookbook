import assert from "node:assert/strict";
import { test } from "node:test";
import { clampPage, hasNext, hasPrev, isSinglePage, offset, pageCount, windowEnd } from "../src/paging.js";

test("pageCount rounds up and rejects a size of 0 or less", () => {
  assert.equal(pageCount(10, 5), 2);
  assert.equal(pageCount(11, 5), 3);
  assert.equal(pageCount(1, 5), 1);
  assert.throws(() => pageCount(10, 0), RangeError);
  assert.throws(() => pageCount(10, -1), RangeError);
  assert.equal(pageCount(10, 1), 10);
});

test("offset starts at 0 on page 1 and below", () => {
  assert.equal(offset(1, 10), 0);
  assert.equal(offset(2, 10), 10);
  assert.equal(offset(3, 10), 20);
  assert.equal(offset(0, 10), 0);
  assert.equal(offset(-1, 10), 0);
});

test("hasNext is false on the last page", () => {
  assert.equal(hasNext(1, 3), true);
  assert.equal(hasNext(2, 3), true);
  assert.equal(hasNext(3, 3), false);
  assert.equal(hasNext(4, 3), false);
});

test("hasPrev is false on page 1 and below", () => {
  assert.equal(hasPrev(0), false);
  assert.equal(hasPrev(1), false);
  assert.equal(hasPrev(2), true);
  assert.equal(hasPrev(5), true);
});

test("clampPage bounds to 1..pages", () => {
  assert.equal(clampPage(-1, 3), 1);
  assert.equal(clampPage(0, 3), 1);
  assert.equal(clampPage(1, 3), 1);
  assert.equal(clampPage(2, 3), 2);
  assert.equal(clampPage(3, 3), 3);
  assert.equal(clampPage(4, 3), 3);
  assert.equal(clampPage(9, 3), 3);
});

test("windowEnd clamps at total", () => {
  assert.equal(windowEnd(1, 10, 25), 10);
  assert.equal(windowEnd(2, 10, 25), 20);
  assert.equal(windowEnd(3, 10, 25), 25);
  assert.equal(windowEnd(3, 10, 30), 30);
});

test("isSinglePage checks whether all items fit on one page", () => {
  assert.equal(isSinglePage(5, 10), true);
  assert.equal(isSinglePage(10, 10), true);
  assert.equal(isSinglePage(11, 10), false);
});

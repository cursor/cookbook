import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { canInvite, displayName, isActive, isValidHandle, nextSeatNumber, seatQuota } from "../src/users.js";

function database() {
  return new Promise((resolve, reject) => {
    const socket = net.connect(5432, "127.0.0.1");
    socket.once("connect", () => {
      socket.end();
      resolve();
    });
    socket.once("error", reject);
  });
}

test("users load from the database", async () => {
  await database();
  assert.equal(displayName({ first: "Ada", last: "Lovelace" }), "Ada Lovelace");
  assert.equal(displayName({ first: "Ada" }), "Ada");
  assert.throws(() => displayName({}), Error);
  assert.equal(isActive({ lastSeen: 70 }, 100), true);
  assert.equal(isActive({ lastSeen: 69 }, 100), false);
});

test("isValidHandle checks length bounds", () => {
  assert.equal(isValidHandle(123), false);
  assert.equal(isValidHandle("ab"), false);
  assert.equal(isValidHandle("abc"), true);
  assert.equal(isValidHandle("a".repeat(20)), true);
  assert.equal(isValidHandle("a".repeat(21)), false);
});

test("nextSeatNumber stops at capacity", () => {
  assert.equal(nextSeatNumber(1, 3), 2);
  assert.equal(nextSeatNumber(2, 3), 3);
  assert.equal(nextSeatNumber(3, 3), 3);
});

test("seatQuota returns seats per plan", () => {
  assert.equal(seatQuota("enterprise"), 50);
  assert.equal(seatQuota("team"), 10);
  assert.equal(seatQuota("free"), 1);
});

test("canInvite requires verification and open invite slots", () => {
  assert.equal(canInvite({ verified: false }, 0), false);
  assert.equal(canInvite({ verified: true }, 4), true);
  assert.equal(canInvite({ verified: true }, 5), false);
  assert.equal(canInvite({ verified: true }, 6), false);
});

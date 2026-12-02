import { expect, test } from "bun:test";
import {
  clearTurnInFlight,
  clearTurnReserved,
  isTurnInFlight,
  isTurnRunning,
  markTurnInFlight,
  markTurnReserved,
  reserveTurn,
} from "@/graph/inflight";

// A reservation the reserving caller hands to the turn: the turn's own rewrites leave it out of the
// count, every other reader sees it, and a second release must not take someone else's hold.

test("a reservation released twice gives back only its own hold", () => {
  const key = "tenant:1:ci:reservation";
  markTurnReserved(key);
  try {
    const reservation = reserveTurn(key);
    expect(isTurnInFlight(key)).toBe(true);
    // A reservation is not an invoke: `markTurnOwning` must not read it as one.
    expect(isTurnRunning(key)).toBe(false);
    reservation.release();
    reservation.release();
    // The other holder's reservation still stands.
    expect(isTurnInFlight(key)).toBe(true);
  } finally {
    clearTurnReserved(key);
  }
  expect(isTurnInFlight(key)).toBe(false);
});

test("a reservation holds every key it names until it is released", () => {
  const keys = ["tenant:1:conv:9", "tenant:1:ci:9"];
  const reservation = reserveTurn(...keys);
  expect(keys.map((k) => isTurnInFlight(k))).toEqual([true, true]);
  reservation.release();
  expect(keys.map((k) => isTurnInFlight(k))).toEqual([false, false]);
});

test("the turn a reservation is held for does not count it, and still counts any other hold", () => {
  const key = "tenant:1:ci:own";
  const own = reserveTurn(key);
  try {
    expect(isTurnInFlight(key)).toBe(true);
    expect(isTurnInFlight(key, own)).toBe(false);
    // Another caller's reservation, and an invoke, are still another turn.
    markTurnReserved(key);
    expect(isTurnInFlight(key, own)).toBe(true);
    clearTurnReserved(key);
    markTurnInFlight(key);
    expect(isTurnInFlight(key, own)).toBe(true);
    clearTurnInFlight(key);
    // A reservation released is no longer subtracted from someone else's.
    own.release();
    markTurnReserved(key);
    expect(isTurnInFlight(key, own)).toBe(true);
    clearTurnReserved(key);
  } finally {
    own.release();
  }
  expect(isTurnInFlight(key)).toBe(false);
});

test("a key named twice is reserved once, so the turn it is held for reads the thread free", () => {
  const key = "tenant:1:conv:same";
  const own = reserveTurn(key, key);
  expect(isTurnInFlight(key)).toBe(true);
  expect(isTurnInFlight(key, own)).toBe(false);
  own.release();
  expect(isTurnInFlight(key)).toBe(false);
});

import { expect, test } from "bun:test";
import {
  clearTurnReserved,
  isTurnInFlight,
  isTurnRunning,
  markTurnReserved,
  reserveTurn,
} from "@/graph/inflight";

// A reservation handed from the reserving caller to the turn is released by whichever of the two
// gets there first, and the second release must not take a hold that belongs to someone else.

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
  expect(keys.map(isTurnInFlight)).toEqual([true, true]);
  reservation.release();
  expect(keys.map(isTurnInFlight)).toEqual([false, false]);
});

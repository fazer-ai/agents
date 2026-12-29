/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useSessionReads } from "@/client/hooks/useSessionReads";

let hidden = false;
const ownHidden = Object.getOwnPropertyDescriptor(document, "hidden");
afterAll(() => {
  if (ownHidden) Object.defineProperty(document, "hidden", ownHidden);
  else Reflect.deleteProperty(document, "hidden");
});

const show = (visible: boolean) =>
  act(async () => {
    hidden = !visible;
    document.dispatchEvent(new Event("visibilitychange"));
  });

// The hook's own timer, run by hand.
let check = async () => {};
const every = spyOn(globalThis, "setInterval").mockImplementation(((
  tick: () => void,
) => {
  check = () => act(async () => tick());
  return 0;
}) as unknown as typeof setInterval);
afterAll(() => every.mockRestore());

const HOUR = 60 * 60 * 1000;
let definitive = true;
const read = mock(async () => definitive);

describe("an open page reads the session again", () => {
  beforeEach(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden,
    });
    hidden = false;
    definitive = true;
    read.mockClear();
  });
  afterEach(() => {
    setSystemTime();
    cleanup();
  });

  test("on every way back to the tab, and never while hidden", async () => {
    renderHook(() => useSessionReads(true, read));
    await show(false);
    expect(read).toHaveBeenCalledTimes(0);
    await show(true);
    expect(read).toHaveBeenCalledTimes(1);
    await show(false);
    await show(true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  test("a page in view reads once the last answer is an hour old, and again when the read fails", async () => {
    renderHook(() => useSessionReads(true, read));
    await check();
    expect(read).toHaveBeenCalledTimes(0);
    setSystemTime(new Date(Date.now() + 2 * HOUR));
    definitive = false;
    await check();
    definitive = true;
    await check();
    await check();
    expect(read).toHaveBeenCalledTimes(2);
    setSystemTime(new Date(Date.now() + 2 * HOUR));
    hidden = true;
    await check();
    expect(read).toHaveBeenCalledTimes(2);
  });

  test("a page opened in the background reads when it is first shown", async () => {
    hidden = true;
    renderHook(() => useSessionReads(true, read));
    await show(true);
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("nobody signed in, nothing is read", async () => {
    renderHook(() => useSessionReads(false, read));
    setSystemTime(new Date(Date.now() + 2 * HOUR));
    await show(true);
    expect(read).toHaveBeenCalledTimes(0);
  });
});

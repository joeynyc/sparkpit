import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { HeldOutput } from "./held-output";

let written: string[];
let output: HeldOutput;

beforeEach(() => {
  jest.useFakeTimers();
  written = [];
  output = new HeldOutput((text) => written.push(text));
});

afterEach(() => {
  jest.useRealTimers();
});

test("a visible terminal gets each piece at once", () => {
  output.add("a");
  output.add("b");
  expect(written).toEqual(["a", "b"]);
});

test("a hidden terminal gets everything, in order, once a second", () => {
  output.setVisible(false);
  output.add("a");
  output.add("b");
  jest.advanceTimersByTime(999);
  expect(written).toEqual([]);
  jest.advanceTimersByTime(1);
  expect(written).toEqual(["ab"]);
  output.add("c");
  jest.advanceTimersByTime(1000);
  expect(written).toEqual(["ab", "c"]);
});

test("a flood is passed on every 64K characters without waiting", () => {
  output.setVisible(false);
  const piece = "x".repeat(40 * 1024);
  for (let i = 0; i < 4; i++) output.add(piece);
  expect(written.map((text) => text.length)).toEqual([80 * 1024, 80 * 1024]);
});

test("coming back shows held output first, then new output, and nothing twice", () => {
  output.setVisible(false);
  output.add("held");
  output.setVisible(true);
  output.add("new");
  jest.advanceTimersByTime(5000);
  expect(written).toEqual(["held", "new"]);
});

test("a discarded terminal is not written to again", () => {
  output.setVisible(false);
  output.add("held");
  output.discard();
  jest.advanceTimersByTime(5000);
  expect(written).toEqual([]);
});

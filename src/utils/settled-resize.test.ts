import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { SettledResize } from "./settled-resize";

let width: number;
let applied: number[];
let resize: SettledResize;

beforeEach(() => {
  jest.useFakeTimers();
  applied = [];
  resize = new SettledResize(() => applied.push(width));
});

afterEach(() => {
  jest.useRealTimers();
});

const changeTo = (next: number) => {
  width = next;
  resize.change();
};

test("single changes apply at once, and only once", () => {
  changeTo(1);
  expect(applied).toEqual([1]);
  jest.advanceTimersByTime(100);
  changeTo(2);
  expect(applied).toEqual([1, 2]);
  jest.advanceTimersByTime(5000);
  expect(applied).toEqual([1, 2]);
});

test("a long run applies its first size, then its last one once that rests", () => {
  for (let i = 1; i <= 120; i++) {
    changeTo(i);
    jest.advanceTimersByTime(16);
  }
  expect(applied).toEqual([1]);
  jest.advanceTimersByTime(83);
  expect(applied).toEqual([1]);
  jest.advanceTimersByTime(1);
  expect(applied).toEqual([1, 120]);
  changeTo(7);
  expect(applied).toEqual([1, 120, 7]);
});

test("a pane that is closed or hidden during a run applies nothing more", () => {
  changeTo(1);
  changeTo(2);
  resize.cancel();
  jest.advanceTimersByTime(5000);
  expect(applied).toEqual([1]);
});

test("a pane that is shown again right after a run was cut off applies its size at once", () => {
  changeTo(1);
  changeTo(2);
  resize.cancel();
  changeTo(3);
  jest.advanceTimersByTime(5000);
  expect(applied).toEqual([1, 3]);
});

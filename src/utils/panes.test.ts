import { expect, test } from "bun:test";
import { arrive, firstPanes, togglePane } from "./panes";

const FLEET = ["a", "b", "c", "d"];
const allOpen = { open: FLEET, recipients: FLEET };

test("a first visit from the nav opens and addresses all of a small fleet, none of a larger one", () => {
  expect(firstPanes(["a", "b"])).toEqual({ open: ["a", "b"], recipients: ["a", "b"] });
  expect(firstPanes(FLEET)).toEqual({ open: [], recipients: [] });
});

test("a first visit from an SSH button opens and addresses that node only", () => {
  expect(firstPanes(["a", "b"], "b")).toEqual({ open: ["b"], recipients: ["b"] });
});

test("a later SSH button keeps the other terminals open but addresses that node only", () => {
  expect(arrive(allOpen, "c")).toEqual({ open: FLEET, recipients: ["c"] });
  expect(arrive({ open: ["a"], recipients: ["a"] }, "c")).toEqual({ open: ["a", "c"], recipients: ["c"] });
  expect(arrive(arrive(allOpen, "c"), "d").recipients).toEqual(["d"]);
});

test("opening a terminal after an SSH button does not bring the left-out ones back", () => {
  const singled = arrive({ open: ["a", "b"], recipients: ["a", "b"] }, "c");
  expect(togglePane(singled, "d")).toEqual({ open: ["a", "b", "c", "d"], recipients: ["c", "d"] });
});

test("closing a terminal never adds a recipient", () => {
  const singled = arrive(allOpen, "c");
  expect(togglePane(singled, "a")).toEqual({ open: ["b", "c", "d"], recipients: ["c"] });
  expect(togglePane(singled, "c")).toEqual({ open: ["a", "b", "d"], recipients: [] });
});

test("closing and reopening a left-out terminal includes it", () => {
  const singled = arrive(allOpen, "c");
  expect(togglePane(togglePane(singled, "a"), "a").recipients).toEqual(["c", "a"]);
});

test("coming back through the nav addresses every open terminal", () => {
  expect(arrive(arrive(allOpen, "c"))).toEqual(allOpen);
});

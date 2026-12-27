import { expect, test } from "bun:test";
import type { NodeId } from "../../shared/types";
import { arriveAtPanes, firstPanes, includeAllOpen, leavePanes, type Panes, togglePane } from "./panes";

const PAIR = ["a", "b"];
const FLEET = ["a", "b", "c", "d"];
const allOpen = { open: FLEET, recipients: FLEET };

const comeBack = (panes: Panes, requested?: NodeId) => arriveAtPanes(leavePanes(panes), requested);

test("a first visit from the nav opens and addresses all of a small fleet, none of a larger one", () => {
  expect(arriveAtPanes(firstPanes(PAIR))).toEqual({ open: PAIR, recipients: PAIR });
  expect(arriveAtPanes(firstPanes(["a", "b", "c"]))).toEqual({ open: [], recipients: [] });
});

test("a first visit from an SSH button opens and addresses that node only", () => {
  expect(arriveAtPanes(firstPanes(PAIR, "b"), "b")).toEqual({ open: ["b"], recipients: ["b"] });
  expect(arriveAtPanes(firstPanes(FLEET, "b"), "b")).toEqual({ open: ["b"], recipients: ["b"] });
});

test("text left in a shell is not completed by a broadcast after returning through its SSH button", () => {
  expect(comeBack(allOpen, "c")).toEqual({ open: FLEET, recipients: [] });
});

test("text left in a shell of a two-node fleet is not completed by a broadcast after returning through the nav", () => {
  expect(comeBack(firstPanes(PAIR))).toEqual({ open: PAIR, recipients: [] });
});

test("an SSH button for a node without a terminal opens and addresses that one only", () => {
  expect(comeBack({ open: PAIR, recipients: PAIR }, "c")).toEqual({ open: ["a", "b", "c"], recipients: ["c"] });
});

test("no way back addresses a kept terminal, or more nodes than a first visit made the same way", () => {
  for (const nodeIds of [["a"], PAIR, FLEET]) {
    for (const requested of [undefined, ...nodeIds]) {
      for (let mask = 0; mask < 2 ** nodeIds.length; mask++) {
        const kept = nodeIds.filter((_, i) => mask & (1 << i));
        const { open, recipients } = comeBack({ open: kept, recipients: kept }, requested);
        expect(open).toEqual(expect.arrayContaining(kept));
        expect(recipients.filter((id) => kept.includes(id))).toEqual([]);
        expect(firstPanes(nodeIds, requested).recipients).toEqual(expect.arrayContaining(recipients));
      }
    }
  }
});

test("opening a terminal after a return adds that one and not the kept ones", () => {
  expect(togglePane(comeBack({ open: PAIR, recipients: PAIR }), "d")).toEqual({
    open: ["a", "b", "d"],
    recipients: ["d"],
  });
  expect(togglePane(comeBack({ open: PAIR, recipients: PAIR }, "c"), "d").recipients).toEqual(["c", "d"]);
});

test("closing a terminal never adds a recipient", () => {
  const back = comeBack({ open: PAIR, recipients: PAIR }, "c");
  expect(togglePane(back, "a")).toEqual({ open: ["b", "c"], recipients: ["c"] });
  expect(togglePane(back, "c")).toEqual({ open: PAIR, recipients: [] });
});

test("closing and reopening a kept terminal includes it, because its shell is new", () => {
  expect(togglePane(togglePane(comeBack(allOpen), "a"), "a").recipients).toEqual(["a"]);
});

test("including all open terminals lasts until the user leaves", () => {
  const included = includeAllOpen(comeBack(allOpen));
  expect(included).toEqual(allOpen);
  expect(comeBack(included).recipients).toEqual([]);
});

import { expect, test } from "bun:test";
import { firstPanes, includeAllOpen, returnToPanes, togglePane } from "./panes";

const PAIR = ["a", "b"];
const FLEET = ["a", "b", "c", "d"];
const allOpen = { open: FLEET, recipients: FLEET };

test("a first visit from the nav opens and addresses all of a small fleet, none of a larger one", () => {
  expect(firstPanes(PAIR)).toEqual({ open: PAIR, recipients: PAIR });
  expect(firstPanes(["a", "b", "c"])).toEqual({ open: [], recipients: [] });
});

test("a first visit from an SSH button opens and addresses that node only", () => {
  expect(firstPanes(PAIR, "b")).toEqual({ open: ["b"], recipients: ["b"] });
  expect(firstPanes(FLEET, "b")).toEqual({ open: ["b"], recipients: ["b"] });
});

test("coming back through the nav keeps the terminals of a larger fleet but addresses none", () => {
  expect(returnToPanes(allOpen, FLEET)).toEqual({ open: FLEET, recipients: [] });
});

test("coming back through the nav addresses the open terminals of a small fleet, and opens none", () => {
  expect(returnToPanes(firstPanes(PAIR), PAIR)).toEqual({ open: PAIR, recipients: PAIR });
  expect(returnToPanes({ open: ["b"], recipients: [] }, PAIR)).toEqual({ open: ["b"], recipients: ["b"] });
});

test("coming back through an SSH button addresses that node only", () => {
  expect(returnToPanes(allOpen, FLEET, "c")).toEqual({ open: FLEET, recipients: ["c"] });
  expect(returnToPanes(firstPanes(PAIR), PAIR, "b")).toEqual({ open: PAIR, recipients: ["b"] });
  expect(returnToPanes({ open: ["a"], recipients: ["a"] }, FLEET, "c")).toEqual({ open: ["a", "c"], recipients: ["c"] });
});

test("no return addresses more nodes than a first visit made the same way", () => {
  for (const nodeIds of [["a"], PAIR, FLEET]) {
    for (const requested of [undefined, ...nodeIds]) {
      const allowed = firstPanes(nodeIds, requested).recipients;
      for (let mask = 0; mask < 2 ** nodeIds.length; mask++) {
        const open = nodeIds.filter((_, i) => mask & (1 << i));
        const { recipients } = returnToPanes({ open, recipients: open }, nodeIds, requested);
        expect(allowed).toEqual(expect.arrayContaining(recipients));
      }
    }
  }
});

test("opening a terminal after a return adds that one and not the ones left open", () => {
  const back = returnToPanes({ open: ["a", "b"], recipients: ["a", "b"] }, FLEET);
  expect(togglePane(back, "d")).toEqual({ open: ["a", "b", "d"], recipients: ["d"] });
  const singled = returnToPanes({ open: ["a", "b"], recipients: ["a", "b"] }, FLEET, "c");
  expect(togglePane(singled, "d")).toEqual({ open: ["a", "b", "c", "d"], recipients: ["c", "d"] });
});

test("closing a terminal never adds a recipient", () => {
  const singled = returnToPanes(allOpen, FLEET, "c");
  expect(togglePane(singled, "a")).toEqual({ open: ["b", "c", "d"], recipients: ["c"] });
  expect(togglePane(singled, "c")).toEqual({ open: ["a", "b", "d"], recipients: [] });
});

test("closing and reopening a left-out terminal includes it", () => {
  const back = returnToPanes(allOpen, FLEET);
  expect(togglePane(togglePane(back, "a"), "a").recipients).toEqual(["a"]);
});

test("including all open terminals lasts until the next return", () => {
  const included = includeAllOpen(returnToPanes({ open: ["a", "b", "c"], recipients: [] }, FLEET));
  expect(included).toEqual({ open: ["a", "b", "c"], recipients: ["a", "b", "c"] });
  expect(returnToPanes(included, FLEET).recipients).toEqual([]);
});

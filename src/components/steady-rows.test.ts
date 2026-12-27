import { expect, test } from "bun:test";
import type { ContainerInfo } from "../../shared/types";
import { inPlace } from "./steady-rows";

const row = (id: string, state = "running"): ContainerInfo => ({ id, name: id, image: "", state, status: "", ports: "" });
const shown = (rows: ContainerInfo[]) => rows.map(({ id, state }) => `${id} ${state}`);

test("a stopped container keeps its place and shows its new state, also with RUNNING ONLY", () => {
  const held = [row("a"), row("b"), row("c")];
  const resent = [row("a"), row("c"), row("b", "exited"), row("d", "exited")];
  expect(shown(inPlace(held, resent, true))).toEqual(["a running", "b exited", "c running"]);
  expect(shown(inPlace(held, resent, false))).toEqual(["a running", "b exited", "c running", "d exited"]);
});

test("removed containers go and new ones come last, in the order the Spark reports", () => {
  const held = [row("m"), row("n", "exited")];
  expect(shown(inPlace(held, [row("b"), row("z"), row("n")], false))).toEqual(["n running", "b running", "z running"]);
});

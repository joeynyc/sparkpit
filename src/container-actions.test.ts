import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { atLimit, ContainerActions } from "./container-actions";

interface Sent {
  nodeId: string;
  name: string;
  action: string;
  answer: (exitCode: number, stdout?: string) => void;
  refuse: (status: number, error: string) => void;
  drop: () => void;
}

let sent: Sent[];
let restoreFetch: () => void;

beforeEach(() => {
  sent = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation(((_url: string, init: RequestInit) => {
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    sent.push({
      ...JSON.parse(String(init.body)),
      answer: (exitCode, stdout = "") => resolve(Response.json({ exitCode, stdout, stderr: "" })),
      refuse: (status, error) => resolve(Response.json({ error }, { status })),
      drop: () => reject(new TypeError("Failed to fetch")),
    });
    return promise;
  }) as typeof fetch);
  restoreFetch = () => spy.mockRestore();
});

afterEach(() => restoreFetch());

const stop = (actions: ContainerActions, nodeId: string, name: string) =>
  actions.run(nodeId, nodeId.toUpperCase(), { id: `id-${name}`, name }, "stop");
const sentTo = () => sent.map(({ nodeId, name }) => `${nodeId}/${name}`);

test("a container takes one action at a time, whoever is watching", async () => {
  const actions = new ContainerActions();
  const leaveTab = actions.subscribe(() => {});
  const first = stop(actions, "a", "web");
  leaveTab();
  await stop(actions, "a", "web");
  await actions.run("a", "A", { id: "id-web", name: "renamed" }, "restart");
  await actions.run("a", "A", { id: "recreated", name: "web" }, "restart");
  expect(sentTo()).toEqual(["a/web"]);

  sent[0].answer(0);
  await first;
  expect(actions.getState().running.a).toEqual([]);
  void stop(actions, "a", "web");
  expect(sent).toHaveLength(2);
});

test("containers with one name on two Sparks are independent", async () => {
  const actions = new ContainerActions();
  const onA = stop(actions, "a", "web");
  const listOfA = actions.getState().running.a;
  const onB = stop(actions, "b", "web");
  expect(sentTo()).toEqual(["a/web", "b/web"]);
  // Rows of a Spark render again only when its own list is a new one.
  expect(actions.getState().running.a).toBe(listOfA);

  sent[1].answer(0);
  await onB;
  expect(actions.getState().running).toEqual({ a: listOfA, b: [] });
  sent[0].answer(0);
  await onA;
});

test("a click beyond the limits is refused, not sent later", async () => {
  const actions = new ContainerActions();
  const running = ["one", "two", "three"].map((name) => stop(actions, "a", name));
  expect(atLimit(actions.getState().running, "a")).toBe(true);
  expect(atLimit(actions.getState().running, "b")).toBe(false);
  await stop(actions, "a", "four");

  running.push(stop(actions, "b", "one"));
  expect(atLimit(actions.getState().running, "c")).toBe(true);
  await stop(actions, "c", "one");

  for (const { answer } of sent) answer(0);
  await Promise.all(running);
  expect(sentTo()).toEqual(["a/one", "a/two", "a/three", "b/one"]);
  expect(atLimit(actions.getState().running, "a")).toBe(false);
});

test("each failure stays until dismissed or until that container's next action succeeds", async () => {
  const actions = new ContainerActions();
  const running = [stop(actions, "a", "one"), stop(actions, "a", "two"), stop(actions, "b", "one"), stop(actions, "b", "ok")];
  sent[0].answer(1, "permission denied\n");
  sent[1].refuse(429, "A already has 4 commands running");
  sent[2].drop();
  sent[3].answer(0);
  await Promise.all(running);
  expect(actions.getState().failures).toEqual({
    "a/one": "docker stop one on A failed: permission denied",
    "a/two": "docker stop two on A failed: A already has 4 commands running",
    "b/one": "docker stop one on B may or may not have happened: Failed to fetch",
  });
  expect(actions.getState().running).toEqual({ a: [], b: [] });

  const retry = stop(actions, "a", "one");
  sent[4].answer(0);
  await retry;
  actions.dismiss("b/one");
  expect(Object.keys(actions.getState().failures)).toEqual(["a/two"]);
});

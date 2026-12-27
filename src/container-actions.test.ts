import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { atLimit, ContainerActions } from "./container-actions";

interface Sent {
  nodeId: string;
  name: string;
  action: string;
  signal: AbortSignal;
  respond: (response: Response) => void;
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
    const { signal } = init;
    if (!signal) throw new Error("Missing action signal");
    signal.addEventListener("abort", () => reject(signal.reason));
    sent.push({
      ...JSON.parse(String(init.body)),
      signal,
      respond: resolve,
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
  const next = stop(actions, "a", "web");
  expect(sent).toHaveLength(2);
  sent[1].answer(0);
  await next;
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

test("a click beyond the limit is refused, not sent later", async () => {
  const actions = new ContainerActions();
  const running = [stop(actions, "a", "one"), stop(actions, "a", "two")];
  expect(atLimit(actions.getState().running)).toBe(false);
  running.push(stop(actions, "b", "one"));
  expect(atLimit(actions.getState().running)).toBe(true);
  await stop(actions, "a", "three");
  await stop(actions, "c", "one");

  for (const { answer } of sent) answer(0);
  await Promise.all(running);
  expect(sentTo()).toEqual(["a/one", "a/two", "b/one"]);
  expect(atLimit(actions.getState().running)).toBe(false);
});

test("stalled requests and incomplete bodies release their slots without retrying", async () => {
  jest.useFakeTimers();
  try {
    const actions = new ContainerActions();
    const waiting = stop(actions, "a", "one");
    const reading = stop(actions, "a", "two");
    const { signal, respond } = sent[1];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        signal.addEventListener("abort", () => controller.error(signal.reason));
      },
    });
    const response = new Response(body);
    respond(response);
    await Promise.resolve();
    expect(response.bodyUsed).toBe(true);

    jest.advanceTimersByTime(54_999);
    expect(sent[0].signal.aborted).toBe(false);
    expect(signal.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    await Promise.all([waiting, reading]);
    expect(sentTo()).toEqual(["a/one", "a/two"]);
    expect(actions.getState().running.a).toEqual([]);
    expect(actions.getState().failures).toEqual({
      "a/one": "docker stop one on A may or may not have happened: no result after 55 s",
      "a/two": "docker stop two on A may or may not have happened: no result after 55 s",
    });

    const retry = stop(actions, "a", "one");
    sent[2].answer(0);
    await retry;
    expect(Object.keys(actions.getState().failures)).toEqual(["a/two"]);
  } finally {
    jest.useRealTimers();
  }
});

test("each failure stays until dismissed or until that container's next action succeeds", async () => {
  const actions = new ContainerActions();
  const running = [stop(actions, "a", "one"), stop(actions, "a", "two"), stop(actions, "b", "one")];
  sent[0].answer(1, "permission denied\n");
  sent[1].refuse(429, "A already has 4 commands running");
  sent[2].drop();
  await Promise.all(running);
  expect(actions.getState().failures).toEqual({
    "a/one": "docker stop one on A failed: permission denied",
    "a/two": "docker stop two on A failed: A already has 4 commands running",
    "b/one": "docker stop one on B may or may not have happened: Failed to fetch",
  });
  expect(actions.getState().running).toEqual({ a: [], b: [] });

  const retry = stop(actions, "a", "one");
  sent[3].answer(0);
  await retry;
  actions.dismiss("b/one");
  expect(Object.keys(actions.getState().failures)).toEqual(["a/two"]);
});

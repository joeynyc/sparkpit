import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { type LinkStatus, openFleetLink } from "./fleet-link";

class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  constructor() {
    sockets.push(this);
  }
  close() {
    this.closed = true;
  }
  receive(type: "init" | "tick") {
    this.onmessage?.({ data: JSON.stringify({ type, payload: {} }) });
  }
}

/** What GET /api/session does: answer with a status, fail at once, or never answer. */
type Server = number | "down" | "hangs";

const REPLACED = ["WebSocket", "fetch", "document", "window"] as const;
const originals = REPLACED.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));

let server: Server;
let checks: number;
let sockets: FakeSocket[];
let statuses: LinkStatus[];
let page: EventTarget & { hidden: boolean };
let browser: EventTarget;
let stop: () => void;

beforeEach(() => {
  jest.useFakeTimers();
  server = "down";
  checks = 0;
  sockets = [];
  statuses = [];
  page = Object.assign(new EventTarget(), { hidden: false });
  browser = Object.assign(new EventTarget(), { location: { host: "localhost" } });
  const fakes = {
    WebSocket: FakeSocket,
    document: page,
    window: browser,
    fetch: (_url: string, { signal }: { signal: AbortSignal }) => {
      checks++;
      if (server === "down") return Promise.reject(new TypeError("connection refused"));
      if (server !== "hangs") return Promise.resolve(new Response(null, { status: server }));
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    },
  };
  for (const name of REPLACED) {
    Object.defineProperty(globalThis, name, { value: fakes[name], configurable: true, writable: true });
  }
  stop = openFleetLink((status) => statuses.push(status), () => {});
});

afterEach(() => {
  stop();
  jest.useRealTimers();
  REPLACED.forEach((name, i) => {
    const original = originals[i];
    if (original) Object.defineProperty(globalThis, name, original);
    else Reflect.deleteProperty(globalThis, name);
  });
});

async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Advances in small steps, letting each answered check schedule the next one. */
async function pass(ms: number) {
  for (let t = 0; t < ms; t += 50) {
    jest.advanceTimersByTime(50);
    await settle();
  }
}

async function checksDuring(ms: number) {
  const before = checks;
  await pass(ms);
  return checks - before;
}

function goLive() {
  sockets.at(-1)?.receive("init");
}

async function setHidden(hidden: boolean) {
  page.hidden = hidden;
  page.dispatchEvent(new Event("visibilitychange"));
  await settle();
}

test("the first connection opens a socket at once and is live with the snapshot", () => {
  expect(sockets).toHaveLength(1);
  expect(checks).toBe(0);
  expect(statuses).toEqual([]);
  goLive();
  expect(statuses).toEqual(["live"]);
});

test("no socket is opened until a restarted server answers", async () => {
  goLive();
  sockets[0].onclose?.();
  expect(statuses.at(-1)).toBe("reconnecting");
  await pass(5000);
  expect(checks).toBeGreaterThan(10);
  expect(sockets).toHaveLength(1);

  server = 200;
  await pass(300);
  expect(sockets).toHaveLength(2);
  expect(statuses.at(-1)).toBe("reconnecting"); // still showing the old readings
  goLive();
  expect(statuses.at(-1)).toBe("live");
});

test("checks slow down in a long outage, and further while the tab is hidden", async () => {
  goLive();
  sockets[0].onclose?.();
  await pass(61_000);
  const visible = await checksDuring(60_000);
  expect(visible).toBeGreaterThan(0);
  expect(visible).toBeLessThanOrEqual(60);
  await setHidden(true);
  await pass(2000);
  const hidden = await checksDuring(60_000);
  expect(hidden).toBeGreaterThan(0);
  expect(hidden).toBeLessThanOrEqual(6);
  const before = checks;
  await setHidden(false);
  expect(checks).toBe(before + 1);
});

test("setting the system clock back does not bring the quick pace back", async () => {
  goLive();
  sockets[0].onclose?.();
  await pass(61_000);
  const clock = spyOn(Date, "now").mockReturnValue(0);
  try {
    const retries = await checksDuring(10_000);
    expect(retries).toBeGreaterThan(0);
    expect(retries).toBeLessThanOrEqual(10);
  } finally {
    clock.mockRestore();
  }
});

test.each(["visibilitychange", "online"])("%s checks at once, without waiting for a hanging check", async (event) => {
  goLive();
  sockets[0].onclose?.();
  server = "hangs";
  await pass(300);
  server = 200;
  (event === "online" ? browser : page).dispatchEvent(new Event(event));
  await settle();
  expect(sockets).toHaveLength(2);
  await pass(6000); // the replaced check must not open a socket or schedule another check
  expect(sockets).toHaveLength(2);
  expect(checks).toBe(2);
});

test("a check that is never answered is given up and repeated", async () => {
  goLive();
  sockets[0].onclose?.();
  server = "hangs";
  await pass(1000);
  server = 200;
  await pass(5000);
  expect(sockets).toHaveLength(2);
});

test("a refused socket on a running server keeps being retried, and slows down too", async () => {
  goLive();
  server = 200;
  const refuseFor = async (ms: number) => {
    for (let t = 0; t < ms; t += 50) {
      const socket = sockets.at(-1);
      if (!socket?.closed) socket?.onclose?.();
      await pass(50);
    }
  };
  await refuseFor(61_000);
  const before = sockets.length;
  await refuseFor(10_000);
  expect(sockets.length - before).toBeGreaterThan(5);
  expect(sockets.length - before).toBeLessThanOrEqual(10);
  expect(statuses.filter((status) => status === "live")).toHaveLength(1);
  expect(statuses.at(-1)).toBe("reconnecting");
});

test("a locked tab recovers when the new link is opened in another tab", async () => {
  goLive();
  sockets[0].onclose?.();
  server = 401;
  await pass(300);
  expect(statuses.at(-1)).toBe("locked");
  await pass(60_000);
  await setHidden(true);
  await pass(1000);
  server = 200;
  await setHidden(false);
  expect(sockets).toHaveLength(2); // checked at once
  goLive();
  expect(statuses.at(-1)).toBe("live");
});

test("a socket that falls silent is replaced, and its late messages are ignored", async () => {
  goLive();
  for (let i = 0; i < 30; i++) {
    await pass(1000);
    sockets[0].receive("tick");
  }
  expect(statuses).toEqual(["live"]);
  await pass(30_000);
  expect(statuses.at(-1)).toBe("reconnecting");
  expect(sockets[0].closed).toBe(true);
  sockets[0].receive("init");
  expect(statuses.at(-1)).toBe("reconnecting");
});

test("a socket that never opens is given up and replaced", async () => {
  server = 200;
  await pass(11_000);
  expect(sockets[0].closed).toBe(true);
  expect(sockets).toHaveLength(2);
  goLive();
  expect(statuses.at(-1)).toBe("live");
});

test("a slow first snapshot is not cut off by the silence limit", async () => {
  sockets[0].onopen?.();
  await pass(60_000);
  expect(sockets[0].closed).toBe(false);
  goLive();
  expect(statuses).toEqual(["live"]);
});

test("stopping leaves nothing behind", async () => {
  goLive();
  sockets[0].onclose?.();
  server = "hangs";
  await pass(300);
  stop();
  server = 200;
  browser.dispatchEvent(new Event("online"));
  expect(await checksDuring(20_000)).toBe(0);
  expect(sockets).toHaveLength(1);
});

import { describe, expect, test } from "bun:test";
import { type AccessDenial, checkAccess, createAccessPolicy, tokenMatches } from "./security";

const policy = createAccessPolicy(7700, "a".repeat(32));
const cookie = `${policy.cookieName}=${policy.token}`;

describe("checkAccess", () => {
  const host = "127.0.0.1:7700";
  const origin = `http://${host}`;
  const cases: [string, Record<string, string>, AccessDenial | null][] = [
    ["allows a same-origin request carrying the session cookie", { host, origin, cookie }, null],
    ["allows a non-browser client with no Origin", { host: "localhost:7700", cookie }, null],
    ["refuses another site's request even with a cookie", { host, origin: "https://evil.example", cookie }, "origin"],
    ["refuses an opaque origin", { host, origin: "null", cookie }, "origin"],
    ["refuses a rebound hostname", { host: "evil.example:7700", origin: "http://evil.example:7700", cookie }, "host"],
    ["refuses the right host on the wrong port", { host: "127.0.0.1:9999", cookie }, "host"],
    ["refuses a request without the cookie", { host, origin }, "auth"],
    ["refuses a wrong token", { host, cookie: `${policy.cookieName}=${"b".repeat(32)}` }, "auth"],
    ["refuses a token under another cookie name", { host, cookie: `other=${policy.token}` }, "auth"],
    ["finds the session cookie among unrelated cookies", { host, cookie: `theme=dark; ${cookie}; other=1` }, null],
  ];
  test.each(cases)("%s", (_, headers, expected) => {
    const request = new Request(`${origin}/api/exec`, { method: "POST", headers });
    expect(checkAccess(request, policy)).toBe(expected);
  });
});

describe("tokens", () => {
  test("a prefix of the token does not match", () => {
    expect(tokenMatches(policy.token.slice(0, -1), policy)).toBe(false);
    expect(tokenMatches("", policy)).toBe(false);
    expect(tokenMatches(null, policy)).toBe(false);
  });

  test("generated tokens differ per launch", () => {
    expect(createAccessPolicy(7700).token).not.toBe(createAccessPolicy(7700).token);
  });

  test("a weak pinned token is rejected at startup", () => {
    expect(() => createAccessPolicy(7700, "hunter2")).toThrow();
  });
});

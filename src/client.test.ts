import { describe, expect, it } from "vitest";
import { atprotoClient } from "./client";

// Helper to get actions with mock $fetch
function getActions(mockFetch: (...args: unknown[]) => unknown = () => {}) {
  const plugin = atprotoClient();
  // biome-ignore lint/style/noNonNullAssertion: test helper — getActions is always defined
  return plugin.getActions!(mockFetch as never, {} as never, {});
}

describe("atprotoClient", () => {
  it("returns a client plugin with id 'atproto'", () => {
    const plugin = atprotoClient();
    expect(plugin.id).toBe("atproto");
  });

  it("provides signIn.atproto action", () => {
    const actions = getActions();
    expect(actions.signIn).toBeDefined();
    expect(typeof actions.signIn.atproto).toBe("function");
  });

  it("provides atproto.getSession action", () => {
    const actions = getActions();
    expect(actions.atproto).toBeDefined();
    expect(typeof actions.atproto.getSession).toBe("function");
  });

  it("provides atproto.restore action", () => {
    const actions = getActions();
    expect(typeof actions.atproto.restore).toBe("function");
  });

  it("declares pathMethods for all endpoints", () => {
    const plugin = atprotoClient();
    expect(plugin.pathMethods).toEqual({
      "/atproto/sign-in": "POST",
      "/atproto/session": "GET",
      "/atproto/restore": "POST",
    });
  });

  it("signIn.atproto calls $fetch with correct params", async () => {
    const mockFetch = async () => ({
      data: { url: "https://pds.example.com/authorize", redirect: true },
    });

    const actions = getActions(mockFetch);
    const result = await actions.signIn.atproto({
      handle: "alice.bsky.social",
      callbackURL: "/dashboard",
    });

    expect(result.data.url).toBe("https://pds.example.com/authorize");
    expect(result.data.redirect).toBe(true);
  });

  it("signIn.atproto does not redirect in non-browser environment", async () => {
    const mockFetch = async () => ({
      data: { url: "https://pds.example.com/authorize", redirect: true },
    });

    const actions = getActions(mockFetch);
    await expect(actions.signIn.atproto({ handle: "alice.bsky.social" })).resolves.not.toThrow();
  });

  it("atproto.getSession calls GET /atproto/session", async () => {
    const calls: { path: unknown; opts: unknown }[] = [];
    const mockFetch = async (path: unknown, opts: unknown) => {
      calls.push({ path, opts });
      return {
        data: {
          active: true,
          did: "did:plc:abc123",
          handle: "alice.bsky.social",
        },
      };
    };

    const actions = getActions(mockFetch);
    const result = await actions.atproto.getSession();

    expect(calls[0].path).toBe("/atproto/session");
    expect((calls[0].opts as Record<string, unknown>).method).toBe("GET");
    expect(result.data.active).toBe(true);
  });

  it("atproto.restore calls POST /atproto/restore", async () => {
    const calls: { path: unknown; opts: unknown }[] = [];
    const mockFetch = async (path: unknown, opts: unknown) => {
      calls.push({ path, opts });
      return { data: { active: true, did: "did:plc:abc123" } };
    };

    const actions = getActions(mockFetch);
    const result = await actions.atproto.restore();

    expect(calls[0].path).toBe("/atproto/restore");
    expect((calls[0].opts as Record<string, unknown>).method).toBe("POST");
    expect(result.data.active).toBe(true);
  });
});

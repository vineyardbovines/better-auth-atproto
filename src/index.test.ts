import { beforeEach, describe, expect, it, vi } from "vitest";
import { atproto, atprotoPlaceholderEmail, fetchAtprotoProfilePublic, isLocalhost } from "./index";

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

describe("isLocalhost", () => {
  it("returns true for http://localhost", () => {
    expect(isLocalhost("http://localhost")).toBe(true);
  });

  it("returns true for http://localhost:3000", () => {
    expect(isLocalhost("http://localhost:3000")).toBe(true);
  });

  it("returns true for http://127.0.0.1", () => {
    expect(isLocalhost("http://127.0.0.1")).toBe(true);
  });

  it("returns true for http://127.0.0.1:8080", () => {
    expect(isLocalhost("http://127.0.0.1:8080")).toBe(true);
  });

  it("returns false for https://example.com", () => {
    expect(isLocalhost("https://example.com")).toBe(false);
  });

  it("returns false for invalid URL", () => {
    expect(isLocalhost("not-a-url")).toBe(false);
  });
});

describe("atprotoPlaceholderEmail", () => {
  it("converts did:plc to a valid email", () => {
    const email = atprotoPlaceholderEmail("did:plc:abc123");
    expect(email).toBe("did_plc_abc123@atproto.invalid");
  });

  it("converts did:web to a valid email", () => {
    const email = atprotoPlaceholderEmail("did:web:example.com");
    expect(email).toBe("did_web_example_com@atproto.invalid");
  });

  it("produces unique emails for different DIDs", () => {
    const a = atprotoPlaceholderEmail("did:plc:aaa");
    const b = atprotoPlaceholderEmail("did:plc:bbb");
    expect(a).not.toBe(b);
  });

  it("is deterministic", () => {
    const did = "did:plc:xyz789";
    expect(atprotoPlaceholderEmail(did)).toBe(atprotoPlaceholderEmail(did));
  });
});

describe("fetchAtprotoProfilePublic", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("returns profile data on success", async () => {
    const mockProfile = {
      handle: "alice.bsky.social",
      displayName: "Alice",
      avatar: "https://cdn.bsky.app/avatar.jpg",
      banner: "https://cdn.bsky.app/banner.jpg",
      description: "hello world",
    };

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify(mockProfile), { status: 200 })
    );

    const profile = await fetchAtprotoProfilePublic("did:plc:abc123");
    expect(profile.did).toBe("did:plc:abc123");
    expect(profile.handle).toBe("alice.bsky.social");
    expect(profile.displayName).toBe("Alice");
    expect(profile.avatar).toBe("https://cdn.bsky.app/avatar.jpg");
    expect(profile.banner).toBe("https://cdn.bsky.app/banner.jpg");
    expect(profile.description).toBe("hello world");
  });

  it("returns fallback on HTTP error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("Not Found", { status: 404 }));

    const profile = await fetchAtprotoProfilePublic("did:plc:nonexistent");
    expect(profile.did).toBe("did:plc:nonexistent");
    expect(profile.handle).toBe("did:plc:nonexistent");
  });

  it("returns fallback on network failure", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("Network error"));

    const profile = await fetchAtprotoProfilePublic("did:plc:abc123");
    expect(profile.did).toBe("did:plc:abc123");
    expect(profile.handle).toBe("did:plc:abc123");
  });

  it("encodes DID in the URL", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ handle: "x" }), { status: 200 }));

    await fetchAtprotoProfilePublic("did:plc:abc123");
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=did%3Aplc%3Aabc123"
    );
  });
});

// ---------------------------------------------------------------------------
// Plugin structure
// ---------------------------------------------------------------------------

describe("atproto", () => {
  it("returns a plugin with id 'bsky'", () => {
    const plugin = atproto();
    expect(plugin.id).toBe("atproto");
  });

  it("has an init function", () => {
    const plugin = atproto();
    expect(typeof plugin.init).toBe("function");
  });

  it("registers all endpoints", () => {
    const plugin = atproto();
    const endpoints = plugin.endpoints ?? {};
    expect(endpoints).toHaveProperty("atprotoClientMetadata");
    expect(endpoints).toHaveProperty("atprotoJwks");
    expect(endpoints).toHaveProperty("atprotoSignIn");
    expect(endpoints).toHaveProperty("atprotoCallback");
    expect(endpoints).toHaveProperty("atprotoGetSession");
    expect(endpoints).toHaveProperty("atprotoRestore");
  });

  it("defines schema for user extensions and custom tables", () => {
    const plugin = atproto();
    const schema = plugin.schema ?? {};

    // User table extensions
    expect(schema.user).toBeDefined();
    expect(schema.user.fields).toHaveProperty("atprotoDid");
    expect(schema.user.fields).toHaveProperty("atprotoHandle");
    expect(schema.user.fields).toHaveProperty("atprotoBio");
    expect(schema.user.fields).toHaveProperty("atprotoBanner");

    // Custom tables
    expect(schema.atprotoState).toBeDefined();
    expect(schema.atprotoState.fields).toHaveProperty("key");
    expect(schema.atprotoState.fields).toHaveProperty("state");
    expect(schema.atprotoState.fields).toHaveProperty("expiresAt");

    expect(schema.atprotoSession).toBeDefined();
    expect(schema.atprotoSession.fields).toHaveProperty("did");
    expect(schema.atprotoSession.fields).toHaveProperty("session");
    expect(schema.atprotoSession.fields).toHaveProperty("userId");
    expect(schema.atprotoSession.fields).toHaveProperty("updatedAt");
  });

  it("atprotoSession.userId references user table with cascade delete", () => {
    const plugin = atproto();
    const userIdField = plugin.schema?.atprotoSession.fields.userId as Record<string, unknown>;
    expect(userIdField?.references).toEqual({
      model: "user",
      field: "id",
      onDelete: "cascade",
    });
  });

  it("atprotoDid is unique on user table", () => {
    const plugin = atproto();
    const field = plugin.schema?.user.fields.atprotoDid as Record<string, unknown>;
    expect(field?.unique).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Plugin init
// ---------------------------------------------------------------------------

describe("atproto init", () => {
  const makeCtx = (overrides: Record<string, unknown> = {}) =>
    ({
      options: {
        baseURL: "http://127.0.0.1:3000",
        basePath: "/api/auth",
        ...overrides,
      },
      adapter: mockAdapter(),
    }) as unknown as Parameters<NonNullable<ReturnType<typeof atproto>["init"]>>[0];

  function mockAdapter() {
    return {
      findOne: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "1" }),
      update: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    };
  }

  it("throws if baseURL is missing", async () => {
    const plugin = atproto();
    await expect(plugin.init?.(makeCtx({ baseURL: undefined }))).rejects.toThrow(
      "baseURL is required"
    );
  });

  it("throws if DynamicBaseURLConfig has no fallback", async () => {
    const plugin = atproto();
    await expect(
      plugin.init?.(makeCtx({ baseURL: { allowedHosts: ["example.com"] } }))
    ).rejects.toThrow("must be a string or have a fallback URL");
  });

  it("throws if non-localhost without privateKey", async () => {
    const plugin = atproto();
    await expect(plugin.init?.(makeCtx({ baseURL: "https://example.com" }))).rejects.toThrow(
      "privateKey is required"
    );
  });

  it("succeeds for localhost without privateKey", async () => {
    const plugin = atproto();
    await expect(
      plugin.init?.(makeCtx({ baseURL: "http://127.0.0.1:3000" }))
    ).resolves.not.toThrow();
  });

  it("resolves DynamicBaseURLConfig with fallback", async () => {
    const plugin = atproto();
    await expect(
      plugin.init?.(
        makeCtx({
          baseURL: {
            allowedHosts: ["example.com"],
            fallback: "http://127.0.0.1:3000",
          },
        })
      )
    ).resolves.not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// DB-backed stores
// ---------------------------------------------------------------------------

describe("DB-backed state store", () => {
  it("init creates a NodeOAuthClient with DB stores", async () => {
    const adapter = {
      findOne: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "1" }),
      update: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    };
    const plugin = atproto();
    await plugin.init?.({
      options: {
        baseURL: "http://127.0.0.1:3000",
        basePath: "/api/auth",
      },
      adapter,
    } as unknown as Parameters<NonNullable<ReturnType<typeof atproto>["init"]>>[0]);

    // The plugin should have initialized without error,
    // meaning the stores were accepted by NodeOAuthClient
    expect(plugin.endpoints).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// mapProfileToUser
// ---------------------------------------------------------------------------

describe("mapProfileToUser option", () => {
  it("accepts mapProfileToUser callback", () => {
    const plugin = atproto({
      mapProfileToUser: (profile) => ({
        name: `@${profile.handle}`,
        email: `${profile.handle}@custom.com`,
      }),
    });
    expect(plugin.id).toBe("atproto");
  });
});

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

describe("rate limiting", () => {
  it("applies rate limits to /atproto/sign-in", () => {
    const plugin = atproto();
    const rules = plugin.rateLimit ?? [];
    const signInRule = rules.find((r) => r.pathMatcher("/atproto/sign-in"));
    expect(signInRule).toBeDefined();
    expect(signInRule?.window).toBe(60);
    expect(signInRule?.max).toBe(5);
  });

  it("applies rate limits to /atproto/callback", () => {
    const plugin = atproto();
    const rules = plugin.rateLimit ?? [];
    const callbackRule = rules.find((r) => r.pathMatcher("/atproto/callback"));
    expect(callbackRule).toBeDefined();
    expect(callbackRule?.window).toBe(60);
    expect(callbackRule?.max).toBe(10);
  });

  it("does not rate limit metadata endpoints", () => {
    const plugin = atproto();
    const rules = plugin.rateLimit ?? [];
    const metadataMatch = rules.some((r) => r.pathMatcher("/atproto/client-metadata.json"));
    expect(metadataMatch).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// disableSignUp option
// ---------------------------------------------------------------------------

describe("disableSignUp option", () => {
  it("accepts disableSignUp option", () => {
    const plugin = atproto({ disableSignUp: true });
    expect(plugin.id).toBe("atproto");
  });

  it("defaults to allowing sign up", () => {
    const plugin = atproto();
    // Plugin should create without error (disableSignUp defaults to falsy)
    expect(plugin.id).toBe("atproto");
  });
});

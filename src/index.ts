import { Agent } from "@atproto/api";
import { JoseKey } from "@atproto/jwk-jose";
import type { OAuthSession } from "@atproto/oauth-client";
import type { NodeSavedSession, NodeSavedState } from "@atproto/oauth-client-node";
import { NodeOAuthClient } from "@atproto/oauth-client-node";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AtprotoProfile {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
  banner?: string;
  description?: string;
}

export interface AtprotoAuthOptions {
  /**
   * PEM-encoded ES256 private key for signing JWTs and DPoP proofs.
   * Required for production deployments. Optional for localhost development
   * (atproto allows unauthenticated loopback clients).
   *
   * Generate with: openssl ecparam -name prime256v1 -genkey -noout
   */
  privateKey?: string;
  clientMetadata?: {
    /** Display name shown during authorization. Defaults to "Better Auth". */
    clientName?: string;
    /** OAuth scopes to request. Defaults to "atproto transition:generic". */
    scope?: string;
  };
  /**
   * Customize how the atproto profile maps to better-auth user fields.
   * Return a partial user object to override defaults.
   */
  mapProfileToUser?: (profile: AtprotoProfile) => Partial<{
    name: string;
    email: string;
    image: string;
  }>;
  /**
   * When true, only allow sign-in for existing users. New users will
   * receive a FORBIDDEN error instead of being created automatically.
   */
  disableSignUp?: boolean;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export const atproto = (options: AtprotoAuthOptions = {}): BetterAuthPlugin => {
  let oauthClient: NodeOAuthClient;

  return {
    id: "atproto",

    schema: {
      user: {
        fields: {
          atprotoDid: { type: "string", required: false, unique: true },
          atprotoHandle: { type: "string", required: false },
          atprotoBio: { type: "string", required: false },
          atprotoBanner: { type: "string", required: false },
        },
      },
      atprotoState: {
        modelName: "atprotoState",
        fields: {
          key: { type: "string", unique: true },
          state: { type: "string" },
          expiresAt: { type: "date" },
        },
      },
      atprotoSession: {
        modelName: "atprotoSession",
        fields: {
          did: { type: "string", unique: true },
          session: { type: "string" },
          userId: {
            type: "string",
            references: {
              model: "user",
              field: "id",
              onDelete: "cascade",
            },
          },
          updatedAt: { type: "date" },
        },
      },
    },

    rateLimit: [
      {
        pathMatcher: (path) => path === "/atproto/sign-in",
        window: 60,
        max: 5,
      },
      {
        pathMatcher: (path) => path === "/atproto/callback",
        window: 60,
        max: 10,
      },
    ],

    init: async (ctx) => {
      const rawBaseURL = ctx.options.baseURL;
      if (!rawBaseURL) {
        throw new Error("[atproto] better-auth baseURL is required");
      }
      const baseURL = typeof rawBaseURL === "string" ? rawBaseURL : rawBaseURL.fallback;
      if (!baseURL) {
        throw new Error("[atproto] better-auth baseURL must be a string or have a fallback URL");
      }

      const basePath = ctx.options.basePath || "/api/auth";
      const prefix = `${baseURL}${basePath}`;
      const isLocal = isLocalhost(baseURL);
      const scope = options.clientMetadata?.scope || "atproto transition:generic";

      // RFC 8252: redirect URIs must use 127.0.0.1 (not "localhost") for loopback.
      const redirectUri = isLocal
        ? `http://127.0.0.1${new URL(baseURL).port ? `:${new URL(baseURL).port}` : ""}${basePath}/atproto/callback`
        : `${prefix}/atproto/callback`;

      if (!isLocal && !options.privateKey) {
        throw new Error(
          "[atproto] privateKey is required for non-localhost deployments. " +
            "Generate one with: openssl ecparam -name prime256v1 -genkey -noout"
        );
      }

      const keyset = options.privateKey
        ? [await JoseKey.fromImportable(options.privateKey, "atproto-key")]
        : [];

      const clientId = isLocal
        ? `http://localhost?redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent(scope)}`
        : `${prefix}/atproto/client-metadata.json`;

      const { adapter } = ctx;

      // DB-backed state store (ephemeral auth requests, TTL ~10 min)
      const stateStore = {
        set: async (key: string, val: NodeSavedState) => {
          const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
          const existing = await adapter.findOne<{ id: string }>({
            model: "atprotoState",
            where: [{ field: "key", value: key }],
          });
          if (existing) {
            await adapter.update({
              model: "atprotoState",
              where: [{ field: "id", value: existing.id }],
              update: {
                state: JSON.stringify(val),
                expiresAt,
              },
            });
          } else {
            await adapter.create({
              model: "atprotoState",
              data: {
                key,
                state: JSON.stringify(val),
                expiresAt,
              },
            });
          }
        },
        get: async (key: string): Promise<NodeSavedState | undefined> => {
          const row = await adapter.findOne<{
            state: string;
            expiresAt: Date;
          }>({
            model: "atprotoState",
            where: [{ field: "key", value: key }],
          });
          if (!row) return undefined;
          if (new Date(row.expiresAt) < new Date()) {
            await adapter.delete({
              model: "atprotoState",
              where: [{ field: "key", value: key }],
            });
            return undefined;
          }
          return JSON.parse(row.state) as NodeSavedState;
        },
        del: async (key: string) => {
          await adapter.delete({
            model: "atprotoState",
            where: [{ field: "key", value: key }],
          });
        },
      };

      // DB-backed session store (persists tokens + DPoP keys per DID)
      const sessionStore = {
        set: async (sub: string, val: NodeSavedSession) => {
          const existing = await adapter.findOne<{ id: string }>({
            model: "atprotoSession",
            where: [{ field: "did", value: sub }],
          });
          if (existing) {
            await adapter.update({
              model: "atprotoSession",
              where: [{ field: "id", value: existing.id }],
              update: {
                session: JSON.stringify(val),
                updatedAt: new Date(),
              },
            });
          } else {
            // Created before callback completes; userId backfilled later
            await adapter.create({
              model: "atprotoSession",
              data: {
                did: sub,
                session: JSON.stringify(val),
                userId: "",
                updatedAt: new Date(),
              },
            });
          }
        },
        get: async (sub: string): Promise<NodeSavedSession | undefined> => {
          const row = await adapter.findOne<{ session: string }>({
            model: "atprotoSession",
            where: [{ field: "did", value: sub }],
          });
          if (!row) return undefined;
          return JSON.parse(row.session) as NodeSavedSession;
        },
        del: async (sub: string) => {
          await adapter.delete({
            model: "atprotoSession",
            where: [{ field: "did", value: sub }],
          });
        },
      };

      oauthClient = new NodeOAuthClient({
        clientMetadata: {
          client_id: clientId,
          client_name: options.clientMetadata?.clientName || "Better Auth",
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          scope,
          response_types: ["code"],
          application_type: "web",
          token_endpoint_auth_method: isLocal ? "none" : "private_key_jwt",
          dpop_bound_access_tokens: true,
          ...(isLocal
            ? {}
            : {
                token_endpoint_auth_signing_alg: "ES256",
                jwks_uri: `${prefix}/atproto/jwks.json`,
              }),
        },
        keyset,
        stateStore,
        sessionStore,
      });
    },

    endpoints: {
      // -----------------------------------------------------------
      // OAuth client discovery
      // -----------------------------------------------------------

      atprotoClientMetadata: createAuthEndpoint(
        "/atproto/client-metadata.json",
        { method: "GET" },
        async (ctx) => {
          return ctx.json(oauthClient.clientMetadata);
        }
      ),

      atprotoJwks: createAuthEndpoint("/atproto/jwks.json", { method: "GET" }, async (ctx) => {
        return ctx.json(oauthClient.jwks);
      }),

      // -----------------------------------------------------------
      // Sign-in flow
      // -----------------------------------------------------------

      atprotoSignIn: createAuthEndpoint(
        "/atproto/sign-in",
        {
          method: "POST",
          body: z.object({
            handle: z.string(),
            callbackURL: z.string().optional(),
          }),
        },
        async (ctx) => {
          const { handle, callbackURL } = ctx.body;
          try {
            const url = await oauthClient.authorize(handle, {
              state: JSON.stringify({
                callbackURL: callbackURL || "/",
              }),
            });
            return ctx.json({
              url: url.toString(),
              redirect: true,
            });
          } catch {
            throw new APIError("BAD_REQUEST", {
              message: `Failed to initiate atproto auth for handle: ${handle}`,
            });
          }
        }
      ),

      atprotoCallback: createAuthEndpoint("/atproto/callback", { method: "GET" }, async (ctx) => {
        const url = new URL(ctx.request?.url ?? "");
        const params = url.searchParams;

        if (params.has("error")) {
          throw new APIError("UNAUTHORIZED", {
            message: `atproto auth error: ${params.get("error")} - ${params.get("error_description") || ""}`,
          });
        }

        // Exchange authorization code for atproto session
        let atSession: OAuthSession;
        let appState: { callbackURL?: string } = {};
        try {
          const result = await oauthClient.callback(params);
          atSession = result.session;
          appState = JSON.parse(result.state || "{}");
        } catch {
          throw new APIError("UNAUTHORIZED", {
            message: "Failed to complete atproto authentication",
          });
        }

        const did = atSession.did;

        // Fetch profile using authenticated Agent (richer data)
        const profile = await fetchProfileWithAgent(atSession);

        const { internalAdapter, adapter } = ctx.context;
        const placeholderEmail = atprotoPlaceholderEmail(did);

        // Check if user is already logged in (account linking)
        let currentUserId: string | undefined;
        try {
          const cookieName = ctx.context.authCookies.sessionToken.name;
          const sessionToken = await ctx.getSignedCookie(cookieName, ctx.context.secret);
          if (sessionToken) {
            const existingSession = await adapter.findOne<{ userId: string }>({
              model: "session",
              where: [
                {
                  field: "token",
                  value: sessionToken,
                },
              ],
            });
            if (existingSession) {
              currentUserId = existingSession.userId;
            }
          }
        } catch {
          // No existing session, proceed with normal flow
        }

        // Find existing linked account
        const existingUser = await internalAdapter.findOAuthUser(placeholderEmail, did, "atproto");

        let userId: string;

        if (existingUser) {
          userId = existingUser.user.id;

          if (!existingUser.linkedAccount) {
            await internalAdapter.linkAccount({
              providerId: "atproto",
              accountId: did,
              userId,
              accessToken: "atproto-session",
              refreshToken: undefined,
              accessTokenExpiresAt: undefined,
              refreshTokenExpiresAt: undefined,
            });
          }

          // Update user profile fields
          await adapter.update({
            model: "user",
            where: [{ field: "id", value: userId }],
            update: {
              atprotoDid: did,
              atprotoHandle: profile.handle,
              ...(profile.displayName && {
                name: profile.displayName,
              }),
              ...(profile.avatar && {
                image: profile.avatar,
              }),
              ...(profile.description !== undefined && {
                atprotoBio: profile.description,
              }),
              ...(profile.banner !== undefined && {
                atprotoBanner: profile.banner,
              }),
              updatedAt: new Date(),
            },
          });
        } else if (currentUserId) {
          // Account linking: user is logged in, link atproto to their account.
          // Respect the user's accountLinking config.
          const linkingEnabled = ctx.context.options.account?.accountLinking?.enabled !== false;
          if (!linkingEnabled) {
            throw new APIError("FORBIDDEN", {
              message:
                "Account linking is disabled. Cannot link atproto account to an existing user.",
            });
          }

          userId = currentUserId;

          await internalAdapter.linkAccount({
            providerId: "atproto",
            accountId: did,
            userId,
            accessToken: "atproto-session",
            refreshToken: undefined,
            accessTokenExpiresAt: undefined,
            refreshTokenExpiresAt: undefined,
          });

          await adapter.update({
            model: "user",
            where: [{ field: "id", value: userId }],
            update: {
              atprotoDid: did,
              atprotoHandle: profile.handle,
              ...(profile.description !== undefined && {
                atprotoBio: profile.description,
              }),
              ...(profile.banner !== undefined && {
                atprotoBanner: profile.banner,
              }),
              updatedAt: new Date(),
            },
          });
        } else {
          // New user — check disableSignUp
          if (options.disableSignUp) {
            throw new APIError("FORBIDDEN", {
              message: "Sign up is disabled. Only existing users can sign in with atproto.",
            });
          }

          const mapped = options.mapProfileToUser?.(profile);
          const result = await internalAdapter.createOAuthUser(
            {
              name: mapped?.name || profile.displayName || profile.handle || did,
              email: mapped?.email || placeholderEmail,
              image: mapped?.image || profile.avatar || undefined,
              emailVerified: false,
            },
            {
              providerId: "atproto",
              accountId: did,
              accessToken: "atproto-session",
              refreshToken: undefined,
              accessTokenExpiresAt: undefined,
              refreshTokenExpiresAt: undefined,
            }
          );
          userId = result.user.id;

          // Set atproto-specific fields via adapter (schema extensions)
          await adapter.update({
            model: "user",
            where: [{ field: "id", value: userId }],
            update: {
              atprotoDid: did,
              atprotoHandle: profile.handle,
              ...(profile.description !== undefined && {
                atprotoBio: profile.description,
              }),
              ...(profile.banner !== undefined && {
                atprotoBanner: profile.banner,
              }),
            },
          });
        }

        // Backfill userId on the atprotoSession row
        const sessionRow = await adapter.findOne<{ id: string }>({
          model: "atprotoSession",
          where: [{ field: "did", value: did }],
        });
        if (sessionRow) {
          await adapter.update({
            model: "atprotoSession",
            where: [{ field: "id", value: sessionRow.id }],
            update: { userId },
          });
        }

        // Create better-auth session
        const session = await internalAdapter.createSession(userId);

        // Set session cookie and redirect
        const { name, attributes } = ctx.context.authCookies.sessionToken;
        await ctx.setSignedCookie(name, session.token, ctx.context.secret, attributes);

        return ctx.redirect(appState.callbackURL || "/");
      }),

      // -----------------------------------------------------------
      // Session restoration (for making atproto API calls)
      // -----------------------------------------------------------

      atprotoGetSession: createAuthEndpoint(
        "/atproto/session",
        {
          method: "GET",
          use: [sessionMiddleware],
        },
        async (ctx) => {
          const user = ctx.context.session.user as Record<string, unknown>;
          const did = user?.atprotoDid as string | undefined;

          if (!did) {
            return ctx.json({ active: false });
          }

          try {
            const atSession = await oauthClient.restore(did);
            const agent = new Agent(atSession);
            const res = await agent.getProfile({
              actor: did,
            });
            return ctx.json({
              active: true,
              did,
              handle: res.data.handle,
              displayName: res.data.displayName,
              avatar: res.data.avatar,
              banner: res.data.banner,
              description: res.data.description,
            });
          } catch {
            return ctx.json({ active: false, did });
          }
        }
      ),

      atprotoRestore: createAuthEndpoint(
        "/atproto/restore",
        {
          method: "POST",
          use: [sessionMiddleware],
        },
        async (ctx) => {
          const user = ctx.context.session.user as Record<string, unknown>;
          const did = user?.atprotoDid as string | undefined;

          if (!did) {
            return ctx.json({ active: false });
          }

          try {
            await oauthClient.restore(did);
            return ctx.json({ active: true, did });
          } catch {
            return ctx.json({ active: false, did });
          }
        }
      ),
    },
  };
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Deterministic placeholder email for atproto users (who don't expose email). */
export function atprotoPlaceholderEmail(did: string): string {
  return `${did.replace(/[^a-zA-Z0-9]/g, "_")}@atproto.invalid`;
}

/** Fetch profile using an authenticated atproto Agent. */
async function fetchProfileWithAgent(session: OAuthSession): Promise<AtprotoProfile> {
  try {
    const agent = new Agent(session);
    const res = await agent.getProfile({ actor: session.did });
    return {
      did: session.did,
      handle: res.data.handle,
      displayName: res.data.displayName,
      avatar: res.data.avatar,
      banner: res.data.banner,
      description: res.data.description,
    };
  } catch {
    // Fall back to public API
    return fetchAtprotoProfilePublic(session.did);
  }
}

/** Fallback: fetch profile from the public API (no auth required). */
export async function fetchAtprotoProfilePublic(did: string): Promise<AtprotoProfile> {
  try {
    const res = await fetch(
      `https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`
    );
    if (res.ok) {
      const data = (await res.json()) as Record<string, string>;
      return {
        did,
        handle: data.handle,
        displayName: data.displayName,
        avatar: data.avatar,
        banner: data.banner,
        description: data.description,
      };
    }
  } catch {
    // Profile fetch is best-effort
  }
  return { did, handle: did };
}

export function isLocalhost(url: string): boolean {
  try {
    const u = new URL(url);
    return u.hostname === "localhost" || u.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

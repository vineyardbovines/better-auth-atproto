# CLAUDE.md

## Project

better-auth-bsky — A better-auth plugin for AT Protocol OAuth sign-in.

## Commands

- `bun run build` — Build with tsup (ESM + dts)
- `bun run test` — Run vitest
- `bun run test:watch` — Run vitest in watch mode
- `bun run typecheck` — Type-check without emitting
- `bun install` — Install dependencies (always use bun, not npm)

## Architecture

Two entry points:

- `src/index.ts` — Server plugin (`atprotoAuth()`). Wraps `@atproto/oauth-client-node` with better-auth endpoints, DB-backed state/session stores, and user/account management.
- `src/client.ts` — Client plugin (`atprotoAuthClient()`). Provides `signIn.atproto()`, `atproto.getSession()`, `atproto.restore()` actions.

Key design decisions:

- AT Protocol OAuth is not standard OAuth — authorization servers are per-user (each PDS is its own AS), DPoP is mandatory, and client identity is a publicly-hosted metadata URL. This is why `genericOAuth` can't be used.
- Localhost uses the atproto loopback `client_id` format (`http://localhost?redirect_uri=...`). Redirect URIs use `127.0.0.1` per RFC 8252. No private key or tunnel needed for dev.
- OAuth state and session stores are backed by the better-auth DB adapter (`atprotoState`, `atprotoSession` tables), not in-memory.
- Tokens are DPoP-bound and managed by `NodeOAuthClient` internally. The `account` table stores `accessToken: "atproto-session"` as a placeholder — real tokens live in `atprotoSession`.
- AT Protocol doesn't expose user emails. A deterministic placeholder (`did_plc_xxx@atproto.invalid`) is used for the required `email` field.
- Profile is fetched via authenticated `@atproto/api` Agent (richer data: bio, banner), falling back to the public API.
- Rate limiting is applied to `/atproto/sign-in` (5/60s) and `/atproto/callback` (10/60s) via the plugin `rateLimit` property.
- Account linking in the callback respects `account.accountLinking.enabled` from the user's better-auth config.
- `disableSignUp` option prevents new user creation (returns FORBIDDEN for unknown DIDs).

## Naming

All naming uses `atproto` (the protocol), not `bsky` (the app). This follows the AT Protocol spec where OAuth, DIDs, handles, and scopes are protocol-level concepts. The only Bluesky-specific code is the `public.api.bsky.app` fallback URL for profile fetching.

## Schema

Extends `user` with: `atprotoDid` (unique), `atprotoHandle`, `atprotoBio`, `atprotoBanner`.
Adds tables: `atprotoState` (ephemeral auth state, 10 min TTL), `atprotoSession` (persistent token storage keyed by DID).

## Style

- Tabs for indentation, double quotes
- ESM only (`"type": "module"`)
- Exported helpers are unit-testable (`isLocalhost`, `atprotoPlaceholderEmail`, `fetchAtprotoProfilePublic`)
- `createAuthEndpoint` from `better-auth/api` for all endpoints
- `internalAdapter` for user/account/session CRUD; raw `adapter` for schema extension fields and custom tables

# Release Hardening Design

Date: 2026-11-28
Status: Approved design, pending spec review

## Goal

Ship the current KasLyyDex as a hardened release: fix release-blocking auth/privacy and D1 correctness issues, reconcile stale docs/config, prove the result with full gates, deploy, and smoke test live routes. Feature scope is frozen.

## Scope

In scope:

- Auth identity semantics: password signup, Google sign-in/linking, allowlist role bootstrap.
- D1 write-path correctness: rate-limit accounting, idempotent completion/XP/notification writes, honest transaction documentation.
- Cache/origin headers: `requireOrigin`, `netlify-vary`, image query cache key.
- Release docs/config: README, CHANGELOG, `WEB-STATUS.md`, CI step name, Cloudflare env checklist, stale `.env.local`.
- Full verification: build, vinext build, aggregate tests, browser tests, Rust fmt/test/clippy, deploy, live smoke.

Out of scope:

- New routes, DTOs, features, or redesign work.
- Refactoring D1 to true batch/transaction semantics across all services.
- Touching legacy `crates/ui` Leptos SPA or `crates/app` Slint prototype.
- Changing product decisions that were already accepted in prior specs.

## Release Blockers From Audit

### 1. Privilege escalation via unverified password email

`signUp` sets `emailVerified: true` with no proof of ownership. `roleFromVerifiedAllowlist` then grants `admin` to any allowlisted email with that flag. Anyone who knows an allowlisted address can register it with a password and receive admin on first request.

### 2. Account pre-hijack via Google-by-email linking

`google()` links a verified Google identity to an existing password account by matching email. An attacker can pre-create the victim's email with a password, then the victim's Google login lands in the attacker-controlled row.

### 3. D1 transactions are auto-commit

`db/client.ts` deliberately makes `BEGIN/COMMIT/ROLLBACK` no-ops. Code and comments still claim rollback semantics. This overstates guarantees for:

- `completePost`: progress, completion, XP event, profile update, level-up notification can partially apply.
- `consumeRateLimit`: rejected requests leave the inserted `action_events` row, over-counting the window.

## Decisions

### Auth identity

- `signUp` writes `emailVerified: false` and returns an unverified identity.
- `roleFromVerifiedAllowlist` keeps its current contract: it requires `emailVerified: true`.
- Allowlisted admin role requires a Google-verified identity. Password-only accounts never bootstrap admin. Stored `user_roles` rows are a separate moderator/admin authority; changing `email_verified` alone does not revoke them.
- Google sign-in:
  - Existing `googleSub` match returns that identity.
  - Existing email with `passwordHash` and no matching `googleSub` returns `409 EMAIL_LINK_CONFLICT`; it must not link automatically.
  - Existing verified Google row may be linked only when it has no password hash.
  - Otherwise a new Google row is inserted with `emailVerified: true`.
- Release rollout backfills `auth_users`: `email_verified = 0` where `password_hash IS NOT NULL AND google_sub IS NULL`, then deletes stored roles for those same password-only rows:
  `DELETE FROM user_roles WHERE user_id IN (SELECT id FROM auth_users WHERE password_hash IS NOT NULL AND google_sub IS NULL);`
  The backfill alone does not remove admin/moderator authority because `user_roles` is the stored authority. Legacy password-only admins/moderators lose stored roles and must sign in with a Google-verified allowlisted identity to regain allowlist-derived admin.
- `SESSION_SECRET` is rotated during release so stale signed sessions with `emailVerified: true` cannot retain old admin claims; `.cloudflare/secrets.json` must carry the rotated value so deploy does not restore the old one. Consequence: all users must sign in again.

### D1 correctness

- Keep the `db.transaction` no-op adapter; do not claim rollback.
- Update comments/docs to state D1 auto-commit behavior explicitly.
- Rate limiters delete expired rows, check the count, then insert only when the request is admitted. Rejected requests must not leave an event row.
- `completePost` remains idempotent: `readingCompletions` and `xpEvents` use conflict keys, profile level repair remains, and retries must not mint a second XP event.
- Residual concurrency race between count and insert is acknowledged and documented; it is not solved by this release.

### Cache/origin

- Align auth route `requireOrigin` with `validators.ts` by honoring `x-forwarded-host` and `x-forwarded-proto`.
- Drop the dead `netlify-vary: query=u` header.
- Preserve full query string in Cloudflare cache key by configuration/docs; do not rely on Netlify-specific headers.
- Add tests for forwarded-origin acceptance and netlify header removal.

### Docs/config

- README/CHANGELOG must describe MangaDex-only catalog, Cloudflare Workers + D1, Northflank Axum, no Comick fallback, no `/the-loai`, no Postgres/Neon as runtime.
- `WEB-STATUS.md` release section must point to current commands and counts.
- CI step name becomes "Aggregate Node / D1 / API tests".
- Cloudflare env checklist documents `DB`, `ASSETS`, `SESSION_SECRET`, `GOOGLE_CLIENT_ID`, `READER_TICKET_SECRET`, `RUST_CONTENT_API_ORIGIN`.
- `.env.local` contains a live Neon credential (gitignored, not in history). Rotate the Neon password and delete the file only after explicit owner confirmation.

## Testing

- Auth:
  - Password signup stores `emailVerified=false` and cannot receive admin.
  - Allowlisted Google identity receives admin.
  - Google sign-in against an existing password account returns conflict and leaves `googleSub` null.
  - Backfilled password row no longer returns verified identity.
- D1:
  - Rejected comment/report/complete request leaves no new `action_events` row.
  - Simulated partial failure followed by retry awards XP once and repairs level.
  - `isTransactionControl` still treats transaction statements as no-ops, with honest docs.
- Cache/origin:
  - Auth route honors forwarded host/proto.
  - Image proxy response no longer sets `netlify-vary`.
- Gates:
  - `npm run build`
  - `npm run build:vinext`
  - `npm run test:aggregate`
  - `npm run test:browser`
  - `cargo fmt --check -p domain -p contracts -p reader-core -p reader-wasm -p server -p core`
  - `cargo test --workspace`
  - `cargo clippy --workspace --all-targets -- -D warnings`
  - deploy `cf deploy --prebuilt --secrets-file .cloudflare/secrets.json`
  - live smoke: `/`, `/search`, `/bxh`, `/tai-khoan`, `/thanh-vien/{userId}`, `/read/{chapterId}`

## Rollout

1. Freeze features.
2. Fix auth + add adversarial tests.
3. Fix D1 accounting/idempotency + tests.
4. Fix cache/origin + docs/config.
5. Run all gates.
6. Apply `email_verified` backfill to D1.
7. Delete stored `user_roles` rows for password-only accounts.
8. Rotate `SESSION_SECRET` in Worker secrets and in `.cloudflare/secrets.json` used by deploy.
9. Deploy Worker.
10. Live smoke and report actual Worker version.

No rollback is planned. Backfill, stored-role deletion and secret rotation are forward-only; users will be signed out.

## Risks

- Rotating `SESSION_SECRET` signs out every user; accepted as required to invalidate stale admin claims.
- D1 still lacks true multi-statement atomicity. This release reduces over-count and double-award risk but does not make `completePost` a database transaction.
- Cloudflare cache key correctness depends on dashboard/edge config; dropping a dead Netlify header does not configure Cloudflare by itself.
- Docs still contain legacy Leptos/Axum sections; this release reconciles current runtime sections, not historical reports.

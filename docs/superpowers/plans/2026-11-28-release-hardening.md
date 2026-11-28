# Release Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden KasLyyDex for release by fixing auth privilege escalation, Google account linking, D1 accounting/idempotency, cache/origin config and stale docs, then verify and deploy.

**Architecture:** The app remains Next 16 on Cloudflare Workers with D1 and an Axum content service. Auth identities come from `web/lib/auth/server.ts`; privileged roles come from allowlisted verified identities. D1 auto-commits statements, so release correctness depends on idempotent writes and honest accounting, not fake transactions.

**Tech Stack:** Next 16, React 19, Cloudflare Workers/D1, Drizzle, Node test runner, Playwright, Rust/Axum, `cf` CLI.

**Spec:** `docs/superpowers/specs/2026-11-28-release-hardening-design.md`

## Global Constraints

- Feature freeze: no new routes, DTOs, pages or product features.
- Password signup must set `emailVerified: false`.
- Admin role requires a Google-verified allowlisted identity.
- Google sign-in must not link into an existing password account.
- D1 transactions are auto-commit; never claim rollback semantics.
- Rejected rate-limited requests must not leave `action_events` rows.
- README/CHANGELOG must describe MangaDex-only, Cloudflare Workers/D1, Northflank Axum, no Comick/Postgres runtime.
- Release requires all gates green and a live smoke pass.

## Review Focus

- Allowlisted password email gaining admin → Task 1 test asserts unverified password identity and no admin.
- Google sign-in pre-hijack → Task 1 test asserts conflict for password-backed email.
- Rejected rate-limited request over-counting → Task 3 test asserts no new `action_events` row.
- Partial `completePost` retry double-awarding XP → Task 3 test asserts one XP event after retry.
- Stale signed session or stored `user_roles` row retaining admin after backfill → Task 2 deletes password-only stored roles and rotates `SESSION_SECRET` during rollout.

---

### Task 1: Auth identity hardening

**Files:**
- Modify: `web/lib/auth/server.ts` (`signUp`, `google`)
- Modify: `web/scripts/auth.test.mjs`
- Modify: `web/scripts/account.test.mjs` if role bootstrap assertions need updating

**Interfaces:**
- Consumes: `AccountIdentity`, `authUsers`, `roleFromVerifiedAllowlist`.
- Produces:
  - `passwordIdentity(id: string, email: string, name: string | null): AccountIdentity` with `emailVerified: false`.
  - `googleLinkPlan(existing: { googleSub: string | null; passwordHash: string | null }, sub: string): "link" | "conflict"`.

- [ ] **Step 1: Write failing tests in `web/scripts/auth.test.mjs`**

```js
test("password identities are never verified", () => {
  const identity = passwordIdentity("local:u", "reader@example.test", "Reader");
  assert.equal(identity.emailVerified, false);
});

test("allowlisted password identity gets no admin", () => {
  assert.equal(roleFromVerifiedAllowlist(passwordIdentity("local:u", "operator@example.test", null), ["operator@example.test"]), null);
});

test("google linking into a password account conflicts", () => {
  assert.equal(googleLinkPlan({ googleSub: null, passwordHash: "hash" }, "sub-1"), "conflict");
  assert.equal(googleLinkPlan({ googleSub: null, passwordHash: null }, "sub-1"), "link");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --import tsx --conditions=react-server --test scripts/auth.test.mjs`
Expected: FAIL because helpers are not exported.

- [ ] **Step 3: Implement the helpers and wire them into `workerProvider`**

In `signUp`, use `passwordIdentity(...)`, insert `emailVerified: false`.
In `google`, when `byEmail[0]` exists, use `googleLinkPlan`; on `"conflict"` throw `AuthRequestError(409, "EMAIL_LINK_CONFLICT", "Sign in with the original method for this email.")`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --import tsx --conditions=react-server --test scripts/auth.test.mjs scripts/account.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/lib/auth/server.ts web/scripts/auth.test.mjs web/scripts/account.test.mjs
git commit -m "fix(auth): close admin bootstrap and google link escalation"
```

### Task 2: Backfill and secret rotation release step

**Files:**
- Modify: `docs/superpowers/specs/2026-11-28-release-hardening-design.md` only if release instructions change
- Modify: `infra/cloudflare.md` (`SESSION_SECRET` rotation note)
- Modify: `docs/WEB-STATUS.md` (release checklist entry)

**Interfaces:**
- Consumes: deployed D1 database `kaslyydex`, Worker secret `SESSION_SECRET`.
- Produces: documented forward-only operations:
  - `UPDATE auth_users SET email_verified = 0 WHERE password_hash IS NOT NULL AND google_sub IS NULL;`
  - `DELETE FROM user_roles WHERE user_id IN (SELECT id FROM auth_users WHERE password_hash IS NOT NULL AND google_sub IS NULL);`
  - rotate Worker `SESSION_SECRET`.

- [ ] **Step 1: Add release checklist steps to `infra/cloudflare.md` and `docs/WEB-STATUS.md`**

State explicitly that the `email_verified` backfill alone does not remove stored roles, that the stored-role delete removes moderator/admin authority from legacy password-only accounts, and that secret rotation signs out all users. Keep the consequence: legacy password-only admins/moderators lose stored roles and must use verified Google to regain allowlist-derived admin. Note that `.cloudflare/secrets.json` must contain the rotated secret before deploy.

- [ ] **Step 2: Verify documentation contains all three exact operations**

Run: `rg "email_verified = 0|DELETE FROM user_roles|SESSION_SECRET" infra/cloudflare.md docs/WEB-STATUS.md`
Expected: all operations present.

- [ ] **Step 3: Commit**

```bash
git add infra/cloudflare.md docs/WEB-STATUS.md
git commit -m "docs(release): add auth backfill and secret rotation steps"
```

### Task 3: D1 accounting and idempotency

**Files:**
- Modify: `web/lib/moderation.ts` (`consumeRateLimit`)
- Modify: `web/lib/progression-api.ts` (`consumeRateLimit`, `completePost` comments/order only if needed)
- Modify: `web/lib/db/client.ts` (transaction comment)
- Modify: `web/scripts/community.test.mjs`
- Modify: `web/scripts/progression.test.mjs`
- Modify: `web/scripts/database.test.mjs`

**Interfaces:**
- Consumes: `actionEvents`, `xpEvents`, `readingCompletions`, `profiles`.
- Produces: rate limiter that inserts only admitted events; completion retry remains single-award.

- [ ] **Step 1: Write failing tests**

In `web/scripts/progression.test.mjs`, assert that a rejected `completePost` leaves no new `action_events` row for `reader_complete`.
In `web/scripts/community.test.mjs`, assert the same for a rejected comment/report.
In `web/scripts/progression.test.mjs`, keep/extend the existing retry test asserting one `xp_events` row after a simulated retry.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --import tsx --conditions=react-server --test scripts/progression.test.mjs scripts/community.test.mjs`
Expected: FAIL on rejected-event assertions.

- [ ] **Step 3: Reorder both rate limiters**

Delete expired rows, count active rows, throw before insert when `count >= max`, insert only after admission. Update comments to say D1 auto-commits and no rollback is implied.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --import tsx --conditions=react-server --test scripts/progression.test.mjs scripts/community.test.mjs scripts/database.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/lib/moderation.ts web/lib/progression-api.ts web/lib/db/client.ts web/scripts/community.test.mjs web/scripts/progression.test.mjs web/scripts/database.test.mjs
git commit -m "fix(d1): stop rejected rate-limit events and clarify auto-commit"
```

### Task 4: Cache/origin and docs drift

**Files:**
- Modify: `web/app/api/auth/[...path]/route.ts`
- Modify: `web/lib/content-proxy.ts`
- Modify: `web/scripts/auth.test.mjs`
- Modify: `web/scripts/content-proxy.test.mjs`
- Modify: `README.md`, `CHANGELOG.md`, `docs/WEB-STATUS.md`
- Modify: `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: existing `requireOrigin` in `web/lib/validators.ts`.
- Produces: auth route origin check with forwarded headers; image responses without `netlify-vary`.

- [ ] **Step 1: Write failing tests**

In `auth.test.mjs`, assert a POST with `x-forwarded-host: example.test` and `x-forwarded-proto: https` is accepted when `request.url` uses an internal host.
In `content-proxy.test.mjs`, assert image responses do not include `netlify-vary`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --import tsx --conditions=react-server --test scripts/auth.test.mjs scripts/content-proxy.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement origin/cache fixes and docs cleanup**

Use the validator `requireOrigin` implementation in the auth route. Remove the `netlify-vary` block. Rewrite README/CHANGELOG/WEB-STATUS current sections to MangaDex-only and Cloudflare/D1/Northflank. Rename CI step to "Aggregate Node / D1 / API tests". Add a release note that `.env.local` contains an unused live Neon credential: rotate the Neon password and delete the file only after explicit owner confirmation.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --import tsx --conditions=react-server --test scripts/auth.test.mjs scripts/content-proxy.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add "web/app/api/auth/[...path]/route.ts" web/lib/content-proxy.ts web/scripts/auth.test.mjs web/scripts/content-proxy.test.mjs README.md CHANGELOG.md docs/WEB-STATUS.md .github/workflows/ci.yml
git commit -m "fix(release): align origin checks, cache docs and runtime docs"
```

### Task 5: Full gate, release operations and live smoke

**Files:**
- No source changes except gate fixes.

**Interfaces:**
- Consumes: all prior tasks.
- Produces: deployed Worker with verified smoke results.

- [ ] **Step 1: Run web gates**

Run: `npm run build`, `npm run build:vinext`, `npm run test:aggregate`, `npm run test:browser`
Expected: all PASS.

- [ ] **Step 2: Run Rust gates**

Run: `cargo fmt --check -p domain -p contracts -p reader-core -p reader-wasm -p server -p core`, `cargo test --workspace`, `cargo clippy --workspace --all-targets -- -D warnings`
Expected: all PASS.

- [ ] **Step 3: Apply release operations**

Apply both D1 operations, then rotate `SESSION_SECRET` via Worker secrets:

```sql
UPDATE auth_users SET email_verified = 0 WHERE password_hash IS NOT NULL AND google_sub IS NULL;
DELETE FROM user_roles WHERE user_id IN (SELECT id FROM auth_users WHERE password_hash IS NOT NULL AND google_sub IS NULL);
```

The backfill alone does not remove stored roles; the delete removes stored admin/moderator roles from password-only accounts. Ensure `.cloudflare/secrets.json` already contains the rotated `SESSION_SECRET` before the deploy. Record actual D1 results and Worker version.

- [ ] **Step 4: Deploy**

Run: `cf deploy --prebuilt --secrets-file .cloudflare/secrets.json --message "Release hardening"`
Expected: complete with Worker version; the secrets file must not overwrite the rotation from Step 3.

- [ ] **Step 5: Live smoke**

Check `/`, `/search`, `/bxh`, `/tai-khoan`, `/thanh-vien/{userId}`, `/read/{chapterId}` for 200, no visible loading text after ready, no console errors, 0 horizontal overflow at 375px.

- [ ] **Step 6: Commit gate fixes if any**

```bash
git add -A
git commit -m "fix(release): address final gate findings"
```

## Self-Review Notes

- Spec auth decision covered by Task 1 and Task 2.
- D1 auto-commit decision covered by Task 3.
- Cache/origin decision covered by Task 4.
- Docs/config drift covered by Task 2 and Task 4.
- Release gates/deploy/smoke covered by Task 5.
- Review Focus: all five listed failure modes have owning tests or explicit rollout steps.

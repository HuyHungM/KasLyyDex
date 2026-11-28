import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { localD1 } from "./sqlite-harness.mjs";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

// Task 5 RED/GREEN harness. Real SQL migrations run in local SQLite and
// identity comes from a verified user mapped by the production helper.
// No production bypass: the clock, content fixture and hook exist only here.
const progression = await import("../lib/progression.ts");
const apiModule = await import("../lib/progression-api.ts");
const { identityFromVerifiedUser } = await import("../lib/auth/identity.ts");
const schema = await import("../lib/db/schema.ts");
const meService = await import("../lib/me/service.ts");

const MANGA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHAPTER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc";
const SECRET = "fixture-reader-secret-with-at-least-32-chars";
const T0 = Date.parse("2026-11-21T10:00:00.000Z");
let now = T0;

const migrationFiles = ["0000_cloudflare_d1.sql", "0001_profile_bio.sql"];

async function migratedDb() {
  const pg = localD1();
  const db = drizzle(pg, { schema });
  for (const file of migrationFiles) {
    const url = new URL(`../migrations/${file}`, import.meta.url);
    await pg.exec(await readFile(fileURLToPath(url), "utf8"));
  }
  return { pg, db };
}

// Production D1 makes BEGIN/COMMIT/ROLLBACK no-ops. Passing the callback
// through emulates that so a rejected write cannot hide behind harness rollback.
function autoCommitDb(db) {
  return Object.create(db, { transaction: { value: (work) => work(db) } });
}

function content(overrides = {}) {
  return {
    async chapterMetadata(id) {
      return {
        id, manga_id: MANGA, lang: "vi", pages: 10, external_url: null, unavailable: false,
        chapter: "1", title: "Chương 1",
        ...(overrides.metadata ?? {}),
      };
    },
    async pages() {
      return { pages: Array.from({ length: overrides.imageCount ?? 10 }, (_, index) => `/api/content/img?u=p${index}`) };
    },
  };
}

function request(path, body, origin = "http://localhost") {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify(body ?? {}),
  });
}

function api(db, user, overrides = {}) {
  return apiModule.createProgressionApi({
    db: () => overrides.db ?? db,
    identity: async () => user,
    now: () => now,
    content: () => (overrides.content ?? content)(),
    secret: () => (overrides.secret ?? (() => SECRET))(),
    hooks: overrides.hooks,
  });
}

async function json(res) {
  return { status: res.status, body: await res.json(), headers: res.headers };
}

async function openSession(handler, user) {
  assert.ok(typeof user?.id === "string");
  const res = await json(await handler.sessionPost(request("/api/v1/reader-sessions", {
    chapterId: CHAPTER, mangaId: MANGA, lang: "vi",
  })));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  return res.body;
}

async function checkpoints(handler, ticket, pages) {
  return json(await handler.checkpointPost(request("/api/v1/progress/checkpoint", { ticket, pages })));
}

let realIdentity;

before(async () => {
  // A verified user shape; the same mapping the adapter uses.
  realIdentity = identityFromVerifiedUser({
    id: "google|opaque-42",
    email: "reader@example.com",
    email_verified: true,
    confirmed_at: "2026-11-21T00:00:00.000Z",
    name: "Fixture Reader",
    user_metadata: { full_name: "Fixture Reader" },
    role: "admin",
    totalXp: 999_999,
  });
  assert.equal(realIdentity.id, "google|opaque-42");
});

// Step 1: pure contract.
test("all 13 Vietnamese realms and adjacent boundaries match the platform spec", () => {
  const boundaries = [
    [1, "Phàm Nhân"], [10, "Luyện Khí"], [50, "Trúc Cơ"], [100, "Kim Đan"],
    [200, "Nguyên Anh"], [300, "Hóa Thần"], [400, "Luyện Hư"], [500, "Hợp Thể"],
    [600, "Đại Thừa"], [700, "Độ Kiếp"], [800, "Chân Tiên"], [900, "Tiên Vương"],
    [1000, "Tiên Đế"],
  ];
  assert.equal(progression.REALMS.length, 13);
  for (const [level, title] of boundaries) {
    assert.equal(progression.realmForLevel(level).name, title, `level ${level}`);
    if (level > 1) assert.notEqual(progression.realmForLevel(level - 1).name, title, `level ${level - 1}`);
    if (level < 1000) assert.equal(progression.realmForLevel(level + 1).name, title, `level ${level + 1}`);
  }
  assert.equal(progression.realmForLevel(9).name, "Phàm Nhân");
  assert.equal(progression.realmForLevel(49).name, "Luyện Khí");
  assert.equal(progression.realmForLevel(999).name, "Tiên Vương");
});

test("level formula clamps to 1..1000 and uses progression_v1", () => {
  assert.equal(progression.PROGRESSION_RULE_VERSION, "progression_v1");
  assert.equal(progression.XP_PER_CHAPTER, 100);
  assert.equal(progression.levelFromXp(-500), 1);
  assert.equal(progression.levelFromXp(0), 1);
  assert.equal(progression.levelFromXp(199), 1);
  assert.equal(progression.levelFromXp(200), 2);
  assert.equal(progression.levelFromXp(199_800), 1000);
  assert.equal(progression.levelFromXp(500_000), 1000);
  const snapshot = progression.progressionForXp(400);
  assert.equal(snapshot.level, 3);
  assert.equal(snapshot.title, "Phàm Nhân");
  assert.equal(snapshot.ruleVersion, "progression_v1");
});

test("coverage is distinct, bounded and elapsed time uses required pages", () => {
  assert.equal(progression.requiredPages(10), 8);
  assert.equal(progression.requiredPages(11), 9);
  assert.equal(progression.minimumElapsedMs(10), 16_000);
  assert.equal(progression.minimumElapsedMs(4), 10_000);
  const merged = progression.mergePages([9, 2, 2], [10, 9, 11, 0, 1], 10);
  assert.deepEqual(merged, [1, 2, 9, 10], "out-of-range and duplicate pages never enter the union");
});

test("production route fails closed when Identity has no session", async () => {
  const res = await apiModule.productionProgressionApi().sessionPost(
    request("/api/v1/reader-sessions", { chapterId: CHAPTER, mangaId: MANGA, lang: "vi" }));
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "AUTH_NOT_CONFIGURED");
  assert.equal(res.headers.get("cache-control"), "private, no-store");
});

test("forged totalXp, percent and pageCount in a body grant nothing without a session", async () => {
  const { pg, db } = await migratedDb();
  try {
    const guest = api(db, null);
    const session = await json(await guest.sessionPost(request("/api/v1/reader-sessions", {
      chapterId: CHAPTER, mangaId: MANGA, lang: "vi",
      role: "admin", totalXp: 999_999, percent: 100, pageCount: 9999,
    })));
    assert.equal(session.status, 401);
    assert.equal(session.body.error.code, "UNAUTHENTICATED");
    assert.equal((await pg.query("select count(*)::int as n from reader_sessions")).rows[0].n, 0);

    const checkpoint = await json(await guest.checkpointPost(request("/api/v1/progress/checkpoint", {
      role: "admin", totalXp: 999_999, percent: 100, pageCount: 9999, pages: [1],
    })));
    assert.equal(checkpoint.status, 401);
    assert.equal(checkpoint.body.error.code, "UNAUTHENTICATED");
    assert.equal((await pg.query("select count(*)::int as n from reader_checkpoints")).rows[0].n, 0);
  } finally {
    await pg.close();
  }
});

// Step 3: signed tickets and authoritative metadata.
test("missing secret fails closed; forged, expired and mismatched tickets are rejected", async () => {
  const { pg, db } = await migratedDb();
  const user = realIdentity;
  try {
    const denied = await json(await api(db, user, { secret: () => apiModule.readTicketSecret({}) })
      .sessionPost(request("/api/v1/reader-sessions", { chapterId: CHAPTER, mangaId: MANGA, lang: "vi" })));
    assert.equal(denied.status, 503);
    assert.equal(denied.body.error.code, "READER_TICKET_NOT_CONFIGURED");

    const session = await openSession(api(db, user), user);
    assert.ok(typeof session.ticket === "string" && session.ticket.split(".").length === 3);
    const forged = await json(await api(db, user).checkpointPost(
      request("/api/v1/progress/checkpoint", { ticket: session.ticket.slice(0, -2) + "xy", pages: [1] })));
    assert.equal(forged.status, 401);
    assert.equal(forged.body.error.code, "INVALID_TICKET");

    const nowBefore = now;
    now = now + 31 * 60_000;
    const expired = await json(await api(db, user).checkpointPost(
      request("/api/v1/progress/checkpoint", { ticket: session.ticket, pages: [1] })));
    assert.equal(expired.status, 401);
    now = nowBefore;

    const other = await json(await api(db, { ...realIdentity, id: "google|opaque-99" })
      .checkpointPost(request("/api/v1/progress/checkpoint", { ticket: session.ticket, pages: [1] })));
    assert.equal(other.status, 403, "a ticket bound to another persisted user is refused");
  } finally {
    await pg.close();
  }
});

test("ticket claims bind user, chapter, manga, language, count and expiry", async () => {
  const { pg, db } = await migratedDb();
  try {
    const session = await openSession(api(db, realIdentity), realIdentity);
    const claims = await apiModule.verifyTicket(session.ticket, SECRET, now);
    assert.equal(claims.sub, realIdentity.id);
    assert.equal(claims.cid, CHAPTER);
    assert.equal(claims.mid, MANGA);
    assert.equal(claims.lang, "vi");
    assert.equal(claims.pages, 10);
    assert.equal(claims.exp - claims.iat, 30 * 60);
  } finally {
    await pg.close();
  }
});

test("upstream ownership, zero pages, external and unavailable chapters never yield a ticket", async () => {
  const { pg, db } = await migratedDb();
  try {
    const cases = [
      [{ metadata: { manga_id: "other-manga" } }, "CONTENT_MISMATCH"],
      [{ metadata: { lang: "en" } }, "CONTENT_MISMATCH"],
      [{ metadata: { id: OTHER } }, "CONTENT_MISMATCH"],
      [{ metadata: { pages: 0 }, imageCount: 0 }, "CONTENT_UNAVAILABLE"],
      [{ metadata: { external_url: "https://example.com" } }, "CONTENT_UNAVAILABLE"],
      [{ metadata: { unavailable: true } }, "CONTENT_UNAVAILABLE"],
      [{ imageCount: 9 }, "CONTENT_MISMATCH"],
    ];
    for (const [override, code] of cases) {
      const res = await json(await api(db, realIdentity, { content: () => content(override) })
        .sessionPost(request("/api/v1/reader-sessions", { chapterId: CHAPTER, mangaId: MANGA, lang: "vi" })));
      assert.equal(res.status, 409, JSON.stringify(res));
      assert.equal(res.body.error.code, code, JSON.stringify(res));
    }
    const badId = await json(await api(db, realIdentity).sessionPost(
      request("/api/v1/reader-sessions", { chapterId: "not-a-uuid", mangaId: MANGA, lang: "vi" })));
    assert.equal(badId.status, 400);
    const spoofed = await json(await api(db, realIdentity).checkpointPost(
      request("/api/v1/progress/checkpoint", { ticket: "x", pages: [1], percent: 100, pageCount: 1, totalXp: 999, role: "admin" })));
    assert.equal(spoofed.status, 400);
  } finally {
    await pg.close();
  }
});

// Step 4: monotone incremental coverage and rate limits.
test("checkpoints keep a distinct monotone union; legacy lastPageSeen means one page", async () => {
  const { pg, db } = await migratedDb();
  try {
    const handler = api(db, realIdentity);
    const session = await openSession(handler, realIdentity);
    const first = await checkpoints(handler, session.ticket, [3, 3, 10]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body.seenPages, [3, 10]);
    const outOfRange = await checkpoints(handler, session.ticket, [0, 11]);
    assert.equal(outOfRange.status, 400);
    const second = await checkpoints(handler, session.ticket, [4]);
    assert.deepEqual(second.body.seenPages, [3, 4, 10]);
    const legacy = await json(await handler.checkpointPost(request("/api/v1/progress/checkpoint", {
      ticket: session.ticket, lastPageSeen: 5,
    })));
    assert.deepEqual(legacy.body.seenPages, [3, 4, 5, 10], "one legacy page never implies 1..5");
  } finally {
    await pg.close();
  }
});

test("checkpoint rate limit is durable at 20 per account per minute", async () => {
  const { pg, db } = await migratedDb();
  try {
    const handler = api(db, realIdentity);
    const session = await openSession(handler, realIdentity);
    let last;
    for (let index = 0; index < 20; index += 1) {
      last = await checkpoints(handler, session.ticket, [(index % 10) + 1]);
      assert.equal(last.status, 200, `request ${index + 1}: ${JSON.stringify(last.body)}`);
    }
    const denied = await checkpoints(handler, session.ticket, [1]);
    assert.equal(denied.status, 429);
    assert.equal(denied.body.error.code, "RATE_LIMITED");
    const events = await pg.query("select count(*)::int as n from action_events where action = 'reader_checkpoint'");
    assert.equal(events.rows[0].n, 20, "rejected requests leave no durable event");
  } finally {
    await pg.close();
  }
});

// Step 5: completion, XP and atomicity.
async function validCoverage(handler, ticket, count = 10) {
  const pages = Array.from({ length: count }, (_, index) => index + 1);
  return checkpoints(handler, ticket, pages);
}

test("insufficient coverage and insufficient elapsed time award nothing", async () => {
  const { pg, db } = await migratedDb();
  try {
    const handler = api(db, realIdentity);
    const session = await openSession(handler, realIdentity);
    await checkpoints(handler, session.ticket, [1, 2, 3, 4, 5, 6, 7]);
    now = T0 + 16_000;
    let res = await json(await handler.completePost(request("/api/v1/progress/complete", { ticket: session.ticket })));
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "COVERAGE_INSUFFICIENT");
    const more = await checkpoints(handler, session.ticket, [8]);
    assert.equal(more.status, 200);
    now = T0 + 10_000;
    res = await json(await handler.completePost(request("/api/v1/progress/complete", { ticket: session.ticket })));
    assert.equal(res.status, 429);
    assert.equal(res.body.error.code, "TOO_FAST");
    now = T0 + 16_000;
    res = await json(await handler.completePost(request("/api/v1/progress/complete", { ticket: session.ticket })));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.awarded, true);
    assert.equal(res.body.xp, 100);
    now = T0;
  } finally {
    await pg.close();
  }
});

test("duplicate completions across sessions and languages never double XP", async () => {
  const { pg, db } = await migratedDb();
  try {
    const handler = api(db, realIdentity);
    const first = await openSession(handler, realIdentity);
    await validCoverage(handler, first.ticket);
    now = T0 + 16_000;
    const awarded = await json(await handler.completePost(request("/api/v1/progress/complete", { ticket: first.ticket })));
    assert.equal(awarded.body.awarded, true);
    const retry = await json(await handler.completePost(request("/api/v1/progress/complete", { ticket: first.ticket })));
    assert.equal(retry.body.awarded, false);
    assert.equal(retry.body.totalXp, 100);
    assert.equal(retry.body.level, 1);
    now = T0;

    const secondHandler = api(db, realIdentity, {
      content: () => ({ ...content(), async chapterMetadata(id) {
        return { ...(await content().chapterMetadata(id)), lang: "en" };
      } }),
    });
    const secondRes = await json(await secondHandler.sessionPost(request("/api/v1/reader-sessions", {
      chapterId: CHAPTER, mangaId: MANGA, lang: "en",
    })));
    assert.equal(secondRes.status, 200, JSON.stringify(secondRes.body));
    const second = secondRes.body;
    await validCoverage(secondHandler, second.ticket);
    now = T0 + 16_000;
    const otherLang = await json(await secondHandler
      .completePost(request("/api/v1/progress/complete", { ticket: second.ticket })));
    assert.equal(otherLang.body.awarded, false);
    assert.equal(otherLang.body.totalXp, 100);
    now = T0;

    const completions = await pg.query("select count(*)::int as n from reading_completions");
    const events = await pg.query("select count(*)::int as n from xp_events");
    assert.equal(completions.rows[0].n, 1);
    assert.equal(events.rows[0].n, 1);
  } finally {
    await pg.close();
  }
});

test("rate-limited completions leave no action_events row under D1 auto-commit", async () => {
  const { pg, db } = await migratedDb();
  try {
    const handler = api(db, realIdentity, { db: autoCommitDb(db) });
    const session = await openSession(handler, realIdentity);
    await validCoverage(handler, session.ticket);
    now = T0 + 16_000;
    for (let index = 0; index < 10; index += 1) {
      const accepted = await json(await handler.completePost(request("/api/v1/progress/complete", { ticket: session.ticket })));
      assert.equal(accepted.status, 200, `accept ${index + 1}: ${JSON.stringify(accepted.body)}`);
    }
    const denied = await json(await handler.completePost(request("/api/v1/progress/complete", { ticket: session.ticket })));
    assert.equal(denied.status, 429);
    assert.equal(denied.body.error.code, "RATE_LIMITED");
    const events = await pg.query("select count(*)::int as n from action_events where action = 'reader_complete'");
    assert.equal(events.rows[0].n, 10, "a rejected completion must not append a rate-limit event");
  } finally {
    now = T0;
    await pg.close();
  }
});

test("idempotent re-completion never overwrites the ordinary backward current page", async () => {
  const { pg, db } = await migratedDb();
  try {
    const handler = api(db, realIdentity);
    await meService.ensureProfile(db, realIdentity, { now: T0, allowlist: [] });
    const first = await openSession(handler, realIdentity);
    await validCoverage(handler, first.ticket);
    now = T0 + 16_000;
    const awarded = await json(await handler.completePost(request("/api/v1/progress/complete", { ticket: first.ticket })));
    assert.equal(awarded.body.awarded, true);
    const afterFirst = await db.select().from(schema.chapterProgress)
      .where(eq(schema.chapterProgress.chapterId, CHAPTER)).limit(1);
    assert.equal(afterFirst[0].page, 10, "first completion sets the observed current page");
    assert.equal(afterFirst[0].maxPage, 10);

    // Ordinary reread: Task 6 PUT is the authority for the current position.
    const reread = await meService.putProgress(db, realIdentity.id, CHAPTER, {
      mangaId: MANGA, lang: "vi", page: 2, total: 10,
      chapter: "1", title: "Chương 1", coverFile: null,
    }, T0 + 17_000);
    assert.equal(reread.page, 2);
    assert.equal(reread.maxPage, 10, "reread cannot regress monotone evidence");

    // A fresh session for the same chapter only observes pages 1..8. Its
    // completion evidence must not push the reread position forward again.
    // Move past the durable 60s checkpoint window so the earlier batch ages out.
    now = T0 + 61_000;
    const second = await openSession(handler, realIdentity);
    await validCoverage(handler, second.ticket, 8);
    now = T0 + 77_000;
    const retry = await json(await handler.completePost(request("/api/v1/progress/complete", { ticket: second.ticket })));
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.awarded, false);

    const afterRetry = await db.select().from(schema.chapterProgress)
      .where(eq(schema.chapterProgress.chapterId, CHAPTER)).limit(1);
    assert.equal(afterRetry[0].page, 2, "completion must preserve the ordinary backward current page");
    assert.ok(afterRetry[0].maxPage >= 10, "XP coverage stays monotone");
    const profile = await pg.query("select total_xp, level from profiles where user_id = $1", [realIdentity.id]);
    assert.equal(profile.rows[0].total_xp, 100);
    const events = await pg.query("select count(*)::int as n from xp_events where user_id = $1", [realIdentity.id]);
    assert.equal(events.rows[0].n, 1);

    // First-time completion on another chapter still sets its current page.
    now = T0 + 122_000;
    const otherHandler = api(db, realIdentity, { content: () => ({
      ...content(),
      async chapterMetadata(id) { return { ...(await content().chapterMetadata(id)), id }; },
    }) });
    const otherRes = await json(await otherHandler.sessionPost(request("/api/v1/reader-sessions", {
      chapterId: OTHER, mangaId: MANGA, lang: "vi",
    })));
    assert.equal(otherRes.status, 200, JSON.stringify(otherRes.body));
    await validCoverage(otherHandler, otherRes.body.ticket, 8);
    now = T0 + 138_000;
    const otherComplete = await json(await otherHandler.completePost(request("/api/v1/progress/complete", {
      ticket: otherRes.body.ticket,
    })));
    assert.equal(otherComplete.body.awarded, true);
    const otherProgress = await db.select().from(schema.chapterProgress)
      .where(eq(schema.chapterProgress.chapterId, OTHER)).limit(1);
    assert.equal(otherProgress[0].page, 8, "first completion still writes its current page");
    assert.equal(otherProgress[0].maxPage, 8);
    now = T0;
  } finally {
    await pg.close();
  }
});

test("concurrent completions of different chapters serialize profile totals and level-up events", async () => {
  const { pg, db } = await migratedDb();
  try {
    const user = realIdentity;
    const sessions = [];
    for (const id of [CHAPTER, OTHER]) {
      const handler = api(db, user, { content: () => ({
        ...content(),
        async chapterMetadata(chapterId) { return { ...(await content().chapterMetadata(chapterId)), id: chapterId }; },
      }) });
      const res = await json(await handler.sessionPost(request("/api/v1/reader-sessions", {
        chapterId: id, mangaId: MANGA, lang: "vi",
      })));
      assert.equal(res.status, 200);
      sessions.push(res.body.ticket);
    }
    const handler = api(db, user);
    for (const ticket of sessions) await validCoverage(handler, ticket);
    now = T0 + 16_000;
    const results = await Promise.all(sessions.map(async (ticket) =>
      json(await handler.completePost(request("/api/v1/progress/complete", { ticket })))));
    assert.deepEqual(results.map((res) => res.status), [200, 200]);
    assert.equal(results.filter((res) => res.body.awarded).length, 2);
    const profiles = await pg.query("select total_xp, level from profiles where user_id = $1", [user.id]);
    assert.equal(profiles.rows[0].total_xp, 200);
    assert.equal(profiles.rows[0].level, 2);
    const events = await pg.query("select count(*)::int as n from xp_events where user_id = $1", [user.id]);
    assert.equal(events.rows[0].n, 2);
    const notifications = await pg.query("select event_key from notifications where user_id = $1", [user.id]);
    assert.deepEqual(notifications.rows.map((row) => row.event_key), ["level:2"]);
    const roles = await pg.query("select role from user_roles where user_id = $1", [user.id]);
    assert.deepEqual(roles.rows, [], "XP never grants a role");
    now = T0;
  } finally {
    await pg.close();
  }
});

test("injected failure in the local harness still ends with one XP event after retry", async () => {
  const { pg, db } = await migratedDb();
  try {
    let fail = false;
    const handler = api(db, realIdentity, { hooks: {
      beforeCommit: async () => { if (fail) throw new Error("injected database failure"); },
    } });
    const session = await openSession(handler, realIdentity);
    await validCoverage(handler, session.ticket);
    now = T0 + 16_000;
    fail = true;
    const failed = await json(await handler.completePost(request("/api/v1/progress/complete", { ticket: session.ticket })));
    assert.equal(failed.status, 500);
    assert.equal(failed.body.error.code, "INTERNAL_ERROR");
    // The local SQLite harness really undoes the failed transaction; D1
    // auto-commits, so this emptiness check is a harness property only.
    for (const table of ["reading_completions", "xp_events", "chapter_progress", "notifications"]) {
      const rows = await pg.query(`select count(*)::int as n from ${table}`);
      assert.equal(rows.rows[0].n, 0, `${table} must be empty after the harness rollback`);
    }
    const checkpoints = await pg.query("select count(*)::int as n from reader_checkpoints");
    assert.equal(checkpoints.rows[0].n, 10);
    const profile = await pg.query("select total_xp, level from profiles");
    assert.equal(profile.rows[0].total_xp, 0);
    assert.equal(profile.rows[0].level, 1);
    fail = false;
    const retry = await json(await handler.completePost(request("/api/v1/progress/complete", { ticket: session.ticket })));
    assert.equal(retry.body.awarded, true);
    const events = await pg.query("select count(*)::int as n from xp_events where user_id = $1", [realIdentity.id]);
    assert.equal(events.rows[0].n, 1, "the retry must not mint a second XP event");
    now = T0;
  } finally {
    await pg.close();
  }
});

test("session route has a durable abuse limit and missing metadata fails closed", async () => {
  const { pg, db } = await migratedDb();
  try {
    const handler = api(db, realIdentity);
    let last;
    for (let index = 0; index < 30; index += 1) {
      last = await json(await handler.sessionPost(request("/api/v1/reader-sessions", {
        chapterId: CHAPTER, mangaId: MANGA, lang: "vi",
      })));
      assert.equal(last.status, 200);
    }
    const denied = await json(await handler.sessionPost(request("/api/v1/reader-sessions", {
      chapterId: CHAPTER, mangaId: MANGA, lang: "vi",
    })));
    assert.equal(denied.status, 429);

    const missing = await json(await api(db, realIdentity, {
      content: () => ({ async chapterMetadata() { return undefined; }, async pages() { return { pages: [] }; } }),
    }).sessionPost(request("/api/v1/reader-sessions", { chapterId: CHAPTER, mangaId: MANGA, lang: "vi" })));
    assert.equal(missing.status, 429, "abuse limit applies before metadata parsing");

    const clean = await migratedDb();
    try {
      const noMetadata = await json(await api(clean.db, realIdentity, {
        content: () => ({ async chapterMetadata() { return undefined; }, async pages() { return { pages: [] }; } }),
      }).sessionPost(request("/api/v1/reader-sessions", { chapterId: CHAPTER, mangaId: MANGA, lang: "vi" })));
      assert.equal(noMetadata.status, 503);
      assert.equal(noMetadata.body.error.code, "CONTENT_METADATA_UNAVAILABLE");
    } finally {
      await clean.pg.close();
    }
  } finally {
    await pg.close();
  }
});

test("guest imports only merge local history and never create XP or completions", async () => {
  const { pg, db } = await migratedDb();
  try {
    await meService.ensureProfile(db, realIdentity, { now, allowlist: [] });
    const summary = await meService.importGuest(db, realIdentity.id, {
      library: [], history: [{
        mangaId: MANGA, chapterId: CHAPTER, lang: "vi", page: 10, total: 10,
        chapter: "1", title: "local", coverFile: null, ts: now,
      }], settings: null, skipped: 0,
    }, now);
    assert.equal(summary.progressInserted, 1);
    for (const table of ["reading_completions", "xp_events", "reader_checkpoints"]) {
      const rows = await pg.query(`select count(*)::int as n from ${table}`);
      assert.equal(rows.rows[0].n, 0, `${table} must stay empty for guest imports`);
    }
    const profile = await pg.query("select total_xp, level from profiles");
    assert.equal(profile.rows[0].total_xp, 0);
  } finally {
    await pg.close();
  }
});

test("real SDK session identity is opaque and role checks remain independent of XP", async () => {
  const { pg, db } = await migratedDb();
  try {
    assert.equal(realIdentity.id, "google|opaque-42");
    const profile = await meService.ensureProfile(db, realIdentity, { now, allowlist: [] });
    assert.equal(profile.level, 1);
    now = T0 + 199_800;
    await db.update(schema.profiles).set({ totalXp: 199_800 }).where(eq(schema.profiles.userId, realIdentity.id));
    const level = await meService.getLevel(db, realIdentity.id);
    assert.equal(level.level, 1000);
    assert.equal(level.title, "Tiên Đế");
    assert.equal(level.source, "progression_v1");
    const roles = await pg.query("select role from user_roles");
    assert.deepEqual(roles.rows, [], "XP alone never populates a role");
    now = T0;
  } finally {
    await pg.close();
  }
});

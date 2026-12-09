import request from 'supertest';
import jwt from 'jsonwebtoken';
import { app } from '../src/app.js';
import { db } from '../src/db/index.js';
import { createTestDb, type TestDbInstance } from '../src/db/testHarness.js';
import { setPool } from '../src/db/pool.js';
import { env } from '../src/config/env.js';
import { resetRateLimits } from '../src/middleware/rateLimit.js';
import { spotStore } from '../src/spots/store.js';

const realPgDescribe = process.env.JDQ_REAL_PG_URL ? describe : describe.skip;

// Plan 133 WP-2: migration 119, DELETE /me, user blocking, photo reports.
realPgDescribe('Plan 133 WP-2 (real PostgreSQL)', () => {
  let fixture: TestDbInstance;
  const alice = 'p133-alice';
  const bob = 'p133-bob';
  const token = (id: string) => jwt.sign({ id, seed_id: `${id}-seed`, role: 'user', typ: 'session' }, env.JWT_SECRET);
  const as = (id: string) => `Bearer ${token(id)}`;

  beforeAll(async () => {
    fixture = await createTestDb();
    for (const id of [alice, bob]) {
      await fixture.pool.query(
        `INSERT INTO users(id, seed_id, display_name, email, handle, role, is_public, is_test)
         VALUES ($1, $2, $5, $3, $4, 'user', TRUE, FALSE)`,
        [id, `${id}-seed`, `${id}@test.local`, id.replace(/-/g, ''), id],
      );
    }
    await fixture.pool.query(
      `INSERT INTO social_activities(id, event_key, actor_id, verb, subject_type, subject_id, subject_title, subject_href, is_test)
       VALUES ('p133-act', 'p133-act-key', $1, 'spot_posted', 'spot', 'p133-subject', 'Bob''s beach', '/plaza', FALSE)`,
      [bob],
    );
    await fixture.pool.query(
      `INSERT INTO social_comments(id, activity_id, author_id, body, idempotency_key, is_test)
       VALUES ('p133-c1', 'p133-act', $1, 'Bob comment', 'p133-comment-key-1', FALSE),
              ('p133-c2', 'p133-act', $2, 'Alice comment', 'p133-comment-key-2', FALSE)`,
      [bob, alice],
    );
    await db.hydrateFromPg(fixture.pool);
    setPool(fixture.pool);
  }, 90000);

  afterAll(async () => {
    setPool(null);
    db.usersRepo.setPool(null);
    await fixture?.close();
  }, 90000);

  beforeEach(() => resetRateLimits());

  it('migration 119 adds user_blocks, users.deleted_at and spot_reports.photo_id', async () => {
    const cols = await fixture.pool.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND ((table_name = 'users' AND column_name = 'deleted_at')
            OR (table_name = 'spot_reports' AND column_name = 'photo_id')
            OR (table_name = 'user_blocks' AND column_name IN ('blocker_id', 'blocked_id')))`,
    );
    expect(cols.rowCount).toBe(4);
    await expect(
      fixture.pool.query(`INSERT INTO user_blocks(blocker_id, blocked_id) VALUES ($1, $1)`, [alice]),
    ).rejects.toThrow();
  });

  it('§2.3 blocking hides the blocked traveler’s Plaza posts, comments and spot notes; unblock restores them', async () => {
    const feedIds = async () =>
      (await request(app).get('/api/v1/plaza/feed').set('Authorization', as(alice))).body.data.items.map(
        (i: any) => i.id,
      );
    const commentAuthors = async () =>
      (
        await request(app).get('/api/v1/plaza/activities/p133-act/comments').set('Authorization', as(alice))
      ).body.data.items.map((c: any) => c.author.user_id);

    const spotId = spotStore.spots.find((s) => !s.is_test)!.id;
    const note = await request(app)
      .post(`/api/v1/spots/${spotId}/comments`)
      .set('Authorization', as(bob))
      .send({ content: 'Bob note p133' });
    expect(note.status).toBe(201);
    const noteVisible = async () =>
      (await request(app).get(`/api/v1/spots/${spotId}/comments`).set('Authorization', as(alice))).body.data.some(
        (l: any) => l.content === 'Bob note p133',
      );

    expect(await feedIds()).toContain('p133-act');
    expect(await commentAuthors()).toEqual(expect.arrayContaining([alice, bob]));
    expect(await noteVisible()).toBe(true);

    await fixture.pool.query('INSERT INTO user_follows(follower_id, following_id) VALUES ($1, $2), ($2, $1)', [
      alice,
      bob,
    ]);

    const self = await request(app).post(`/api/v1/users/${alice}/block`).set('Authorization', as(alice));
    expect([self.status, self.body.error?.code]).toEqual([400, 'CANNOT_BLOCK_SELF']);
    expect((await request(app).post('/api/v1/users/nobody/block').set('Authorization', as(alice))).status).toBe(404);

    const block = await request(app).post(`/api/v1/users/${bob}/block`).set('Authorization', as(alice));
    expect(block.status).toBe(200);

    expect(await feedIds()).not.toContain('p133-act');
    expect(await commentAuthors()).toEqual([alice]);
    expect(await noteVisible()).toBe(false);
    const follows = await fixture.pool.query(
      'SELECT 1 FROM user_follows WHERE follower_id IN ($1, $2) AND following_id IN ($1, $2)',
      [alice, bob],
    );
    expect(follows.rowCount).toBe(0);

    const list = await request(app).get('/api/v1/me/blocks').set('Authorization', as(alice));
    expect(list.body.data.items.map((b: any) => b.user_id)).toEqual([bob]);
    // Bob's own view is unaffected.
    expect(
      (await request(app).get('/api/v1/plaza/activities/p133-act/comments').set('Authorization', as(bob))).body.data
        .items.length,
    ).toBe(2);

    expect((await request(app).delete(`/api/v1/users/${bob}/block`).set('Authorization', as(alice))).status).toBe(200);
    expect(await commentAuthors()).toEqual(expect.arrayContaining([alice, bob]));
    expect(await noteVisible()).toBe(true);
  });

  it('§2.3 reports a single gallery photo without counting toward hiding the destination', async () => {
    const spotId = spotStore.spots.find((s) => !s.is_test)!.id;
    // spot_reports has an FK to spots: mirror the in-memory destination into this test database.
    await fixture.pool.query(
      `INSERT INTO spots (id, slug, name, description, category, subcategory, municipality, address,
                          gps_lat, gps_lng, price_level, source_type, source_name, trust_level, status)
       VALUES ($1, 'p133-report-spot', 'Plan 133 Beach', 'Fixture', 'nature_outdoors', 'beach', 'Bolinao',
               'Test Road, Bolinao', 16.32, 119.78, 1, 'lgu', 'Bolinao Tourism', 'lgu_verified', 'published')
       ON CONFLICT (id) DO NOTHING`,
      [spotId],
    );
    const res = await request(app)
      .post(`/api/v1/spots/${spotId}/reports`)
      .set('Authorization', as(alice))
      .send({ reason: 'misleading_photo', photo_id: 'photo-123', details: 'Not this place' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ photo_id: 'photo-123', weight: 0, spot_hidden: false });
    const row = await fixture.pool.query('SELECT photo_id, weight FROM spot_reports WHERE id = $1', [
      res.body.data.report_id,
    ]);
    expect(row.rows[0]).toEqual({ photo_id: 'photo-123', weight: 0 });
  });

  it('§2.2 DELETE /me anonymizes the account, removes sign-in methods and ends every session', async () => {
    const email = 'p133.delete@example.com';
    const password = 'DeleteMePassword123!';
    const reg = await request(app).post('/api/v1/auth/register').send({
      email,
      password,
      display_name: 'Leaving Soon',
      age_eligibility_declared: true,
      terms_accepted: true,
    });
    expect(reg.status).toBe(201);
    const userId = reg.body.data.user_id as string;
    const login = await request(app).post('/api/v1/auth/login').send({ email, password });
    const auth = `Bearer ${login.body.data.token}`;
    await fixture.pool.query(
      `INSERT INTO user_devices(id, user_id, token, platform) VALUES ('p133-dev', $1, 'fcm-p133-token-0123456789', 'android')`,
      [userId],
    );

    const noConfirm = await request(app).delete('/api/v1/me').set('Authorization', auth).send({});
    expect(noConfirm.status).toBe(400);

    const del = await request(app).delete('/api/v1/me').set('Authorization', auth).send({ confirm: 'DELETE' });
    expect(del.status).toBe(200);
    expect(del.body.data).toEqual({ deleted: true });

    // The old token is refused (the suspended check answers 403 before the epoch check's 401).
    expect([401, 403]).toContain((await request(app).get('/api/v1/auth/me').set('Authorization', auth)).status);
    expect((await request(app).post('/api/v1/auth/login').send({ email, password })).status).toBe(401);

    const user = await fixture.pool.query(
      'SELECT display_name, email, handle, is_public, deleted_at, suspended_at FROM users WHERE id = $1',
      [userId],
    );
    expect(user.rows[0]).toMatchObject({
      display_name: 'Deleted Explorer',
      email: `deleted-${userId}@guest.invalid`,
      handle: null,
      is_public: false,
    });
    expect(user.rows[0].deleted_at).not.toBeNull();
    for (const table of ['account_emails', 'password_credentials', 'auth_identities', 'user_devices']) {
      const left = await fixture.pool.query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [userId]);
      expect([table, left.rowCount]).toEqual([table, 0]);
    }

    // The email is free again for a new account.
    const again = await request(app).post('/api/v1/auth/register').send({
      email,
      password,
      display_name: 'Back Again',
      age_eligibility_declared: true,
      terms_accepted: true,
    });
    expect(again.status).toBe(201);
    expect(again.body.data.user_id).not.toBe(userId);
  });
});

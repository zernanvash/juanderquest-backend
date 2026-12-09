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

// Plan 133 WP-1 (security hardening) regression tests.
describe('Plan 133 WP-1 (in-memory)', () => {
  beforeEach(() => resetRateLimits());

  it('§1.3 a guest X-Device-Id equal to a user id can neither add nor remove that user’s like', async () => {
    const spotId = spotStore.spots.find((s) => !s.is_test)!.id;
    const login = await request(app).post('/api/v1/auth/demo-login').send({ seed_id: 'user-1' });
    expect(login.status).toBe(200);
    const victim = login.body.data.user.id as string;
    const auth = `Bearer ${login.body.data.token}`;
    const likedBy = async () =>
      (await request(app).get(`/api/v1/spots/${spotId}`).set('Authorization', auth)).body.data.liked;

    // A forged guest like does not land on the victim.
    await request(app).put(`/api/v1/spots/${spotId}/like`).set('x-device-id', victim);
    expect(await likedBy()).toBeFalsy();

    // The victim's own like survives a forged guest unlike.
    await request(app).put(`/api/v1/spots/${spotId}/like`).set('Authorization', auth);
    expect(await likedBy()).toBe(true);
    await request(app).delete(`/api/v1/spots/${spotId}/like`).set('x-device-id', victim);
    expect(await likedBy()).toBe(true);

    await request(app).delete(`/api/v1/spots/${spotId}/like`).set('Authorization', auth);
    await request(app).delete(`/api/v1/spots/${spotId}/like`).set('x-device-id', victim);
  });

  it('§1.3 rate-limits likes per actor', async () => {
    const spotId = spotStore.spots.find((s) => !s.is_test)!.id;
    let last = 0;
    for (let i = 0; i < 61; i += 1) {
      last = (await request(app).put(`/api/v1/spots/${spotId}/like`).set('x-device-id', 'p133-rl')).status;
    }
    expect(last).toBe(429);
    resetRateLimits();
    await request(app).delete(`/api/v1/spots/${spotId}/like`).set('x-device-id', 'p133-rl');
  });

  it('§1.4 throttles /trail/plan (30/min) and /routes (60/min) per IP', async () => {
    const plan = [];
    for (let i = 0; i < 31; i += 1) plan.push((await request(app).post('/api/v1/trail/plan').send({})).status);
    expect(plan.slice(0, 30).every((s) => s === 400)).toBe(true);
    expect(plan[30]).toBe(429);

    const routes = [];
    for (let i = 0; i < 61; i += 1) routes.push((await request(app).get('/api/v1/routes')).status);
    expect(routes.slice(0, 60).every((s) => s === 400)).toBe(true);
    expect(routes[60]).toBe(429);

    // The limiter is per route, not on the whole /api/v1 mount.
    expect((await request(app).get('/api/v1/health')).status).toBe(200);
  });

  it('§1.5 sends defense-in-depth headers, including on the upload folder', async () => {
    for (const path of ['/api/v1/health', '/api/v1/uploads/spot-photos/does-not-exist.jpg']) {
      const res = await request(app).get(path);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    }
  });
});

realPgDescribe('Plan 133 WP-1 (real PostgreSQL)', () => {
  let fixture: TestDbInstance;
  const ownerId = 'p133-owner';
  const staffId = 'p133-staff';
  const merchantId = 'p133-merchant';
  const token = (id: string) => jwt.sign({ id, seed_id: `${id}-seed`, role: 'user', typ: 'session' }, env.JWT_SECRET);

  beforeAll(async () => {
    fixture = await createTestDb();
    for (const id of [ownerId, staffId]) {
      await fixture.pool.query(
        `INSERT INTO users(id, seed_id, display_name, email, handle, role, is_public, is_test)
         VALUES ($1, $2, $5, $3, $4, 'user', TRUE, FALSE)`,
        [id, `${id}-seed`, `${id}@test.local`, id.replace(/-/g, ''), id],
      );
    }
    await fixture.pool.query(
      `INSERT INTO merchants(id, name, location, description, status, is_published, municipality)
       VALUES ($1, 'Plan 133 Cafe', 'Dagupan', 'Fixture shop', 'active', TRUE, 'Dagupan City')`,
      [merchantId],
    );
    await fixture.pool.query(
      `INSERT INTO merchant_memberships(id, merchant_id, user_id, role, status)
       VALUES ('p133-mm-1', $1, $2, 'owner', 'active'), ('p133-mm-2', $1, $3, 'staff', 'active')`,
      [merchantId, ownerId, staffId],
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

  it('§1.1 Google sign-in on an unverified account revokes older sessions and any bound wallet', async () => {
    const email = 'p133.victim@example.com';
    const password = 'AttackerPassword123!';
    const reg = await request(app).post('/api/v1/auth/register').send({
      email,
      password,
      display_name: 'Victim',
      age_eligibility_declared: true,
      terms_accepted: true,
    });
    expect(reg.status).toBe(201);
    const userId = reg.body.data.user_id as string;

    const attacker = await request(app).post('/api/v1/auth/login').send({ email, password });
    expect(attacker.status).toBe(200);
    const jwtA = `Bearer ${attacker.body.data.token}`;

    // An unverified account cannot bind a wallet.
    const bind = await request(app)
      .post('/api/v1/auth/wallet/bind')
      .set('Authorization', jwtA)
      .send({ address: '0x000000000000000000000000000000000000dEaD', signature: '0xdeadbeef' });
    expect([bind.status, bind.body.error?.code]).toEqual([403, 'EMAIL_VERIFICATION_REQUIRED']);

    // Simulate a wallet bound before this guard existed.
    const legacyWallet = '0x000000000000000000000000000000000000bEEF';
    await fixture.pool.query('UPDATE users SET wallet_address = $1 WHERE id = $2', [legacyWallet, userId]);
    await db.identityService.linkIdentity(userId, 'wallet', legacyWallet);

    const google = await request(app)
      .post('/api/v1/auth/google')
      .send({ credential: `dev_google:${email}:Real Victim` });
    expect(google.status).toBe(200);
    expect(google.body.data.user.id).toBe(userId);
    const jwtB = `Bearer ${google.body.data.token}`;

    expect((await request(app).get('/api/v1/auth/me').set('Authorization', jwtA)).status).toBe(401);
    expect((await request(app).get('/api/v1/auth/me').set('Authorization', jwtB)).status).toBe(200);

    const row = await fixture.pool.query('SELECT wallet_address FROM users WHERE id = $1', [userId]);
    expect(row.rows[0].wallet_address).toBeNull();
    const wallets = await fixture.pool.query(
      `SELECT 1 FROM auth_identities WHERE user_id = $1 AND provider = 'wallet'`,
      [userId],
    );
    expect(wallets.rowCount).toBe(0);
  });

  it('§1.2 staff cannot use owner-only merchant mutations; revoked staff lose all access', async () => {
    const owner = `Bearer ${token(ownerId)}`;
    const staff = `Bearer ${token(staffId)}`;

    const staffProfile = await request(app)
      .patch('/api/v1/merchant/profile')
      .set('Authorization', staff)
      .send({ description: 'staff edit' });
    expect([staffProfile.status, staffProfile.body.error?.code]).toEqual([403, 'MERCHANT_OWNER_REQUIRED']);
    const staffProduct = await request(app)
      .post('/api/v1/merchant/products')
      .set('Authorization', staff)
      .send({ name: 'Staff item' });
    expect(staffProduct.status).toBe(403);
    // Staff can still read the workspace.
    expect((await request(app).get('/api/v1/merchant/products').set('Authorization', staff)).status).toBe(200);

    expect(
      (
        await request(app)
          .patch('/api/v1/merchant/profile')
          .set('Authorization', owner)
          .send({ description: 'owner edit' })
      ).status,
    ).toBe(200);
    expect(
      (await request(app).post('/api/v1/merchant/products').set('Authorization', owner).send({ name: 'Owner item' }))
        .status,
    ).toBe(201);

    const revoke = await request(app).delete(`/api/v1/merchant/staff/${staffId}`).set('Authorization', owner);
    expect(revoke.status).toBe(200);
    for (const res of [
      await request(app).get('/api/v1/merchant/dashboard').set('Authorization', staff),
      await request(app).get('/api/v1/merchant/products').set('Authorization', staff),
    ]) {
      expect(res.status).toBe(403);
    }
  });
});

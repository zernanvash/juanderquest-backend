import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { app } from '../src/app.js';
import { env } from '../src/config/env.js';
import { db } from '../src/db/index.js';
import { setPool } from '../src/db/pool.js';
import { createTestDb, type TestDbInstance } from '../src/db/testHarness.js';

const realPg = process.env.JDQ_REAL_PG_URL ? describe : describe.skip;
jest.setTimeout(120_000);

realPg('Plan 127 WP-1: explorer level on GET /auth/me (real PostgreSQL)', () => {
  let fixture: TestDbInstance;
  const userId = `p127-user-${randomUUID()}`;

  const authHeader = (id: string) => ({
    Authorization: `Bearer ${jwt.sign({ id, seed_id: id, role: 'user', typ: 'session' }, env.JWT_SECRET, { expiresIn: '1h' })}`,
  });

  beforeAll(async () => {
    fixture = await createTestDb({ poolMax: 5 });
    setPool(fixture.pool);
    db.attachDurabilityPool(fixture.pool);
    db.usersRepo.setPool(fixture.pool);

    await fixture.pool.query(
      `INSERT INTO users(id, seed_id, display_name, email, role, demo_points, is_test)
       VALUES ($1::text, $1::text, 'Explorer 127', $1::text || '@example.test', 'user', 500, FALSE)`,
      [userId],
    );
  });

  afterAll(async () => {
    db.usersRepo.setPool(null);
    setPool(null);
    await fixture?.close();
  });

  it('defaults to level 1 (0 XP) when progression_totals has no row, regardless of PROGRESSION_ENABLED', async () => {
    const res = await request(app).get('/api/v1/auth/me').set(authHeader(userId));
    expect(res.status).toBe(200);
    expect(res.body.data.explorer).toEqual({
      level: 1,
      title: 'Novice Pathfinder',
      xp: 0,
      next_level_xp: 100,
      current_tier_base_xp: 0,
    });
  });

  it('computes explorer from progression_totals.explorer_xp and does not drop when points are spent', async () => {
    await fixture.pool.query(
      `INSERT INTO progression_totals (user_id, explorer_xp, civic_xp, civic_stamps)
       VALUES ($1::text, 350, 0, 0)
       ON CONFLICT (user_id) DO UPDATE SET explorer_xp = 350`,
      [userId],
    );

    const beforeSpend = await request(app).get('/api/v1/auth/me').set(authHeader(userId));
    expect(beforeSpend.status).toBe(200);
    expect(beforeSpend.body.data.explorer).toEqual({
      level: 3,
      title: 'Island Roamer',
      xp: 350,
      next_level_xp: 600,
      current_tier_base_xp: 300,
    });

    // Simulate spending spendable demo_points.
    await fixture.pool.query('UPDATE users SET demo_points = demo_points - 400 WHERE id = $1::text', [userId]);

    const afterSpend = await request(app).get('/api/v1/auth/me').set(authHeader(userId));
    expect(afterSpend.status).toBe(200);
    expect(afterSpend.body.data.demo_points).toBe(100);
    expect(afterSpend.body.data.explorer).toEqual(beforeSpend.body.data.explorer);
  });
});

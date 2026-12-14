import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { app } from '../src/app.js';
import { db } from '../src/db/index.js';
import { env } from '../src/config/env.js';
import { setPool } from '../src/db/pool.js';
import { spotStore } from '../src/spots/store.js';
import { assetStore } from '../src/spots/asset-store.js';
import { fieldLogStore } from '../src/spots/field-logs.js';
import { createTestDb, type TestDbInstance } from '../src/db/testHarness.js';

const realPg = process.env.JDQ_REAL_PG_URL ? describe : describe.skip;

// Minimal valid 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

realPg('Handout 135 beta-test medium fixes (real PostgreSQL)', () => {
  let fixture: TestDbInstance;
  const adminId = `admin-m135-${randomUUID().slice(0, 8)}`;
  const authorId = `author-m135-${randomUUID().slice(0, 8)}`;
  const travelerId = `traveler-m135-${randomUUID().slice(0, 8)}`;
  const spotId = `spot-m135-${randomUUID().slice(0, 8)}`;
  const originalFunding = env.QUEST_FUNDING_ENABLED;
  const originalJuanChoice = env.JUANCHOICE_ENABLED;
  const originalJuanChoiceWrites = env.JUANCHOICE_WRITES_ENABLED;

  const sign = (id: string, role: 'user' | 'admin' = 'user') =>
    jwt.sign({ id, seed_id: id, role, typ: 'session' }, env.JWT_SECRET);

  beforeAll(async () => {
    fixture = await createTestDb();
    setPool(fixture.pool);
    db.usersRepo.setPool(fixture.pool);
    await assetStore.hydrateFromPg(fixture.pool);
    env.QUEST_FUNDING_ENABLED = false;
    (env as any).JUANCHOICE_ENABLED = true;
    (env as any).JUANCHOICE_WRITES_ENABLED = true;

    for (const [id, name, role] of [
      [adminId, 'Admin M135', 'admin'],
      [authorId, 'Author M135', 'user'],
      [travelerId, 'Traveler M135', 'user'],
    ] as const) {
      await fixture.pool.query(
        'INSERT INTO users(id,seed_id,display_name,email,role,demo_points,is_test) VALUES($1,$2,$3,$4,$5,$6,false)',
        [id, id, name, `${id}@example.test`, role, 100],
      );
      db.users.push({
        id,
        seed_id: id,
        display_name: name,
        email: `${id}@example.test`,
        role,
        demo_points: 100,
        is_test: false,
      } as any);
    }

    await fixture.pool.query(
      `INSERT INTO spots(id, slug, name, description, category, subcategory, municipality, address, gps_lat, gps_lng,
         image_url, status, is_test, recommendation_suppressed, source_type, source_name, created_by)
       VALUES($1::text, $1::text, 'Beta Medium Cove', 'A test destination for medium fixes.', 'nature_outdoors', 'beach',
         'Bolinao', 'Patar, Bolinao', 16.3, 119.79, '', 'published', false, false, 'community', 'Author M135', $2)`,
      [spotId, authorId],
    );
    spotStore.spots.push({
      id: spotId,
      slug: spotId,
      name: 'Beta Medium Cove',
      description: 'A test destination for medium fixes.',
      category: 'nature_outdoors',
      subcategory: 'beach',
      municipality: 'Bolinao',
      address: 'Patar, Bolinao',
      gps_lat: 16.3,
      gps_lng: 119.79,
      image_url: '',
      status: 'published',
      is_test: false,
      created_by: authorId,
    } as any);
  }, 60000);

  afterAll(async () => {
    env.QUEST_FUNDING_ENABLED = originalFunding;
    (env as any).JUANCHOICE_ENABLED = originalJuanChoice;
    (env as any).JUANCHOICE_WRITES_ENABLED = originalJuanChoiceWrites;
    spotStore.spots = spotStore.spots.filter((s) => s.id !== spotId);
    fieldLogStore.logs = fieldLogStore.logs.filter((l) => l.spot_id !== spotId);
    db.users = db.users.filter((u) => ![adminId, authorId, travelerId].includes(u.id));
    setPool(null);
    db.usersRepo.setPool(null);
    if (fixture) await fixture.close();
  });

  it('#45: GET /quizzes/:id returns real question_count and pass_threshold for a 3-question quiz', async () => {
    const quizId = randomUUID();
    const versionId = randomUUID();
    const rewardScopeId = randomUUID();

    await fixture.pool.query(
      `INSERT INTO cultural_quizzes(id, destination_id, reward_scope_id, status, current_version, is_test)
       VALUES($1, $2, $3, 'published', 1, false)`,
      [quizId, spotId, rewardScopeId],
    );
    await fixture.pool.query(
      `INSERT INTO cultural_quiz_versions(id, quiz_id, version, title, description, language, radius_meters, xp_reward, time_limit_minutes, cooldown_hours)
       VALUES($1, $2, 1, 'Three-Question Heritage Quiz', 'Quick check.', 'en', 200, 25, 15, 24)`,
      [versionId, quizId],
    );
    for (let ordinal = 1; ordinal <= 3; ordinal += 1) {
      await fixture.pool.query(
        `INSERT INTO cultural_quiz_questions(id, version_id, ordinal, question_type, question_text, explanation)
         VALUES($1, $2, $3, 'multiple_choice', $4, 'Because history.')`,
        [randomUUID(), versionId, ordinal, `Question ${ordinal}?`],
      );
    }

    const res = await request(app)
      .get(`/api/v1/quizzes/${quizId}`)
      .set('Authorization', `Bearer ${sign(travelerId)}`);

    expect(res.status).toBe(200);
    expect(res.body.data.question_count).toBe(3);
    expect(res.body.data.pass_threshold).toBe(2);
  });

  it('#13: POST /spots/:id/comments/:logId/helpful blocks author self-votes with 403 SELF_VOTE', async () => {
    const createRes = await request(app)
      .post(`/api/v1/spots/${spotId}/comments`)
      .set('Authorization', `Bearer ${sign(authorId)}`)
      .send({ content: 'Bring reef-safe sunscreen for the cove.', tag: 'local_tip' });
    expect(createRes.status).toBe(201);
    const logId = createRes.body.data.id;

    // Author self-vote must be refused
    const selfRes = await request(app)
      .post(`/api/v1/spots/${spotId}/comments/${logId}/helpful`)
      .set('Authorization', `Bearer ${sign(authorId)}`);
    expect(selfRes.status).toBe(403);
    expect(selfRes.body.error.code).toBe('SELF_VOTE');

    // Another traveler can still mark helpful
    const otherRes = await request(app)
      .post(`/api/v1/spots/${spotId}/comments/${logId}/helpful`)
      .set('Authorization', `Bearer ${sign(travelerId)}`);
    expect(otherRes.status).toBe(200);
    expect(otherRes.body.data.helpful_count).toBe(1);
    expect(otherRes.body.data.is_helpful).toBe(true);
  });

  it('#44 + #41: approved opted-in quest photo lands in spot gallery and unlocks JuanChoice eligibility', async () => {
    // 1. Create a JuanChoice voting campaign and confirm fresh traveler is initially ACCOUNT_TOO_NEW
    const campaignId = randomUUID();
    const candidateId = randomUUID();
    await fixture.pool.query(
      `INSERT INTO juanchoice_campaigns(id, slug, region, theme, status, opens_at, closes_at, is_test)
       VALUES($1, $2, 'Pangasinan', 'Beta Medium Choice', 'voting', NOW() - INTERVAL '1 hour', NOW() + INTERVAL '2 days', false)`,
      [campaignId, `beta-medium-${campaignId.slice(0, 8)}`],
    );
    await fixture.pool.query(
      `INSERT INTO juanchoice_candidates(id, campaign_id, spot_id, status, is_test)
       VALUES($1, $2, $3, 'eligible', false)`,
      [candidateId, campaignId, spotId],
    );

    const beforeElig = await request(app)
      .get(`/api/v1/juanchoice/campaigns/${campaignId}/me`)
      .set('Authorization', `Bearer ${sign(travelerId)}`);
    expect(beforeElig.status).toBe(200);
    expect(beforeElig.body.data.eligibility.eligible).toBe(false);
    expect(beforeElig.body.data.eligibility.reason).toBe('ACCOUNT_TOO_NEW');

    // 2. Author creates a quest on the spot with a photo step
    const createQuestRes = await request(app)
      .post(`/api/v1/spots/${spotId}/quests`)
      .set('Authorization', `Bearer ${sign(authorId)}`)
      .send({
        title: 'Beta Medium Photo Quest',
        description: 'Capture a clean shoreline view at Beta Medium Cove.',
        category: 'eco',
        steps: [
          {
            step_order: 1,
            title: 'Take a cove photo',
            description: 'Upload a shoreline photo.',
            checkpoint_type: 'photo',
            required: true,
          },
        ],
      });
    expect(createQuestRes.status).toBe(201);
    const questId = createQuestRes.body.data.id;

    // 3. Traveler starts the quest and submits a photo proof with gallery_opt_in = true
    const startRes = await request(app)
      .post(`/api/v1/quests/${questId}/attempts`)
      .set('Authorization', `Bearer ${sign(travelerId)}`);
    expect([200, 201]).toContain(startRes.status);
    const attemptId = startRes.body.data.attempt?.id ?? startRes.body.data.id;

    const evidenceRes = await request(app)
      .post(`/api/v1/quests/${questId}/steps/1/evidence`)
      .set('Authorization', `Bearer ${sign(travelerId)}`)
      .field('idempotency_key', randomUUID())
      .field('checkpoint_type', 'photo')
      .field('gallery_opt_in', 'true')
      .attach('photo', TINY_PNG, { filename: 'cove.png', contentType: 'image/png' });
    expect(evidenceRes.status).toBe(200);

    // 4. Admin approves the photo step, then approves the attempt
    const stepApproveRes = await request(app)
      .patch(`/api/v1/admin/quest-attempts/${attemptId}/steps/1`)
      .set('Authorization', `Bearer ${sign(adminId, 'admin')}`)
      .send({ action: 'approve' });
    expect(stepApproveRes.status).toBe(200);

    const attemptApproveRes = await request(app)
      .patch(`/api/v1/admin/quest-attempts/${attemptId}`)
      .set('Authorization', `Bearer ${sign(adminId, 'admin')}`)
      .send({ action: 'approve' });
    expect(attemptApproveRes.status).toBe(200);

    // 5. Verify #44: exactly 1 attached spot_assets photo (no duplicate from step + attempt approval)
    const assetsRes = await fixture.pool.query(
      `SELECT id, url, status, spot_id, user_id FROM spot_assets WHERE spot_id = $1 AND status = 'attached'`,
      [spotId],
    );
    expect(assetsRes.rows).toHaveLength(1);
    expect(assetsRes.rows[0].user_id).toBe(travelerId);

    const spotDetailRes = await request(app).get(`/api/v1/spots/${spotId}`);
    expect(spotDetailRes.status).toBe(200);
    expect(spotDetailRes.body.data.image_url).toBe(assetsRes.rows[0].url);
    expect(Array.isArray(spotDetailRes.body.data.attached_assets)).toBe(true);
    expect(spotDetailRes.body.data.attached_assets.some((m: any) => m.id === assetsRes.rows[0].id)).toBe(true);

    // 6. Verify #41: traveler is now eligible and can cast a JuanChoice vote
    const afterElig = await request(app)
      .get(`/api/v1/juanchoice/campaigns/${campaignId}/me`)
      .set('Authorization', `Bearer ${sign(travelerId)}`);
    expect(afterElig.status).toBe(200);
    expect(afterElig.body.data.eligibility.eligible).toBe(true);

    const voteRes = await request(app)
      .put(`/api/v1/juanchoice/campaigns/${campaignId}/ballot`)
      .set('Authorization', `Bearer ${sign(travelerId)}`)
      .set('Idempotency-Key', randomUUID())
      .send({
        candidate_id: candidateId,
        expected_version: 0,
      });
    expect(voteRes.status).toBe(200);
    expect(voteRes.body.data.ballot.candidate_id).toBe(candidateId);

    // Clean up private evidence file if written
    const evRows = await fixture.pool.query('SELECT evidence_payload FROM quest_step_evidence WHERE attempt_id = $1', [
      attemptId,
    ]);
    for (const r of evRows.rows) {
      const fp = r.evidence_payload?.file_path;
      if (typeof fp === 'string') {
        const full = path.resolve(process.cwd(), 'uploads/private-evidence', fp);
        if (fs.existsSync(full)) fs.unlinkSync(full);
      }
    }
  });
});

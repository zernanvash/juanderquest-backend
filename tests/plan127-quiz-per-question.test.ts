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

realPg('Plan 127 WP-4: per-question quiz answers (real PostgreSQL)', () => {
  let fixture: TestDbInstance;

  const adminId = `p127-q-admin-${randomUUID()}`;
  const ownerId = `p127-q-owner-${randomUUID()}`;
  const otherId = `p127-q-other-${randomUUID()}`;
  const spotId = `p127-q-spot-${randomUUID()}`;
  const lat = 16.3204;
  const lng = 119.7847;

  const auth = (id: string, role = 'user') => ({
    Authorization: `Bearer ${jwt.sign({ id, seed_id: id, role, typ: 'session' }, env.JWT_SECRET, { expiresIn: '1h' })}`,
  });

  let quizId: string;

  beforeAll(async () => {
    fixture = await createTestDb({ poolMax: 5 });
    setPool(fixture.pool);
    await db.hydrateFromPg(fixture.pool);

    await fixture.pool.query(
      `INSERT INTO users (id, seed_id, display_name, email, role, admin_scope, is_test)
       VALUES
         ($1::text, $1::text, 'Quiz Admin 127', $1::text || '@example.test', 'admin', 'platform', FALSE),
         ($2::text, $2::text, 'Quiz Owner 127', $2::text || '@example.test', 'user', NULL, FALSE),
         ($3::text, $3::text, 'Quiz Other 127', $3::text || '@example.test', 'user', NULL, FALSE)`,
      [adminId, ownerId, otherId],
    );

    await fixture.pool.query(
      `INSERT INTO spots (
         id, slug, name, description, category, subcategory, municipality, address,
         gps_lat, gps_lng, price_level, source_type, source_name, trust_level, status
       ) VALUES (
         $1::text, $1::text, 'Cape Bolinao 127', 'Test spot',
         'culture_heritage', 'heritage_site', 'Bolinao', 'Bolinao, Pangasinan',
         $2, $3, 1, 'lgu', 'Bolinao Tourism', 'lgu_verified', 'published'
       )`,
      [spotId, lat, lng],
    );

    const questions = [1, 2, 3, 4, 5].map((ordinal) => ({
      ordinal,
      question_text: `Question ${ordinal} about Cape Bolinao heritage?`,
      explanation: `Explanation ${ordinal}: historical fact about Cape Bolinao.`,
      source_url: 'https://en.wikipedia.org/wiki/Cape_Bolinao_Lighthouse',
      options: [
        { ordinal: 1, option_text: `Correct ${ordinal}`, is_correct: true },
        { ordinal: 2, option_text: `Wrong A ${ordinal}`, is_correct: false },
        { ordinal: 3, option_text: `Wrong B ${ordinal}`, is_correct: false },
        { ordinal: 4, option_text: `Wrong C ${ordinal}`, is_correct: false },
      ],
    }));

    const created = await request(app)
      .post('/api/v1/admin/quizzes')
      .set(auth(adminId, 'admin'))
      .send({
        destination_id: spotId,
        title: 'Plan 127 Per-Question Quiz',
        description: 'Testing per-question reveal.',
        language: 'en',
        radius_meters: 200,
        xp_reward: 25,
        time_limit_minutes: 30,
        cooldown_hours: 24,
        questions,
      });
    expect(created.status).toBe(201);
    quizId = created.body.data.quiz.id;

    const pub = await request(app)
      .post(`/api/v1/admin/quizzes/${quizId}/publish`)
      .set(auth(adminId, 'admin'))
      .send();
    expect(pub.status).toBe(200);
  });

  afterAll(async () => {
    setPool(null);
    await fixture?.close();
  });

  it('enforces answer-once (409), wrong owner (403), closed attempt (409), and scores stored answers on submission', async () => {
    const start = await request(app)
      .post(`/api/v1/quizzes/${quizId}/attempts`)
      .set(auth(ownerId))
      .send({ lat, lng, idempotency_key: `start-${randomUUID()}` });
    expect(start.status).toBe(201);

    const attemptId = start.body.data.attempt.id as string;
    const questions = start.body.data.questions as Array<{
      id: string;
      options: Array<{ id: string; option_text: string }>;
    }>;
    expect(questions).toHaveLength(5);

    const q1 = questions[0];
    const q1CorrectOpt = q1.options.find((o) => o.option_text.startsWith('Correct'))!;
    const q1WrongOpt = q1.options.find((o) => o.option_text.startsWith('Wrong A'))!;

    // Wrong owner -> 403
    const wrongOwner = await request(app)
      .post(`/api/v1/quiz-attempts/${attemptId}/answers`)
      .set(auth(otherId))
      .send({ question_id: q1.id, selected_option_id: q1CorrectOpt.id });
    expect(wrongOwner.status).toBe(403);

    // First answer (wrong) -> 200 with reveal
    const first = await request(app)
      .post(`/api/v1/quiz-attempts/${attemptId}/answers`)
      .set(auth(ownerId))
      .send({ question_id: q1.id, selected_option_id: q1WrongOpt.id });
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({
      question_id: q1.id,
      correct: false,
      correct_option_id: q1CorrectOpt.id,
      explanation: 'Explanation 1: historical fact about Cape Bolinao.',
    });

    // Second answer for same question -> 409, leaves first unchanged
    const second = await request(app)
      .post(`/api/v1/quiz-attempts/${attemptId}/answers`)
      .set(auth(ownerId))
      .send({ question_id: q1.id, selected_option_id: q1CorrectOpt.id });
    expect(second.status).toBe(409);

    // Answer Q2..Q5 correctly via POST /answers
    for (let i = 1; i < questions.length; i++) {
      const q = questions[i];
      const rightOpt = q.options.find((o) => o.option_text.startsWith('Correct'))!;
      const ansRes = await request(app)
        .post(`/api/v1/quiz-attempts/${attemptId}/answers`)
        .set(auth(ownerId))
        .send({ question_id: q.id, selected_option_id: rightOpt.id });
      expect(ansRes.status).toBe(200);
      expect(ansRes.body.data.correct).toBe(true);
      expect(ansRes.body.data.correct_option_id).toBe(rightOpt.id);
    }

    // Attempt to overwrite Q1 to correct during PUT /submission -> must still score Q1 as wrong (4/5)
    const submission = await request(app)
      .put(`/api/v1/quiz-attempts/${attemptId}/submission`)
      .set(auth(ownerId))
      .send({
        answers: questions.map((q) => ({
          question_id: q.id,
          selected_option_id: q.options.find((o) => o.option_text.startsWith('Correct'))!.id,
        })),
        idempotency_key: `sub-${randomUUID()}`,
      });
    expect(submission.status).toBe(200);
    expect(submission.body.data.score).toBe(4);
    expect(submission.body.data.breakdown[0].is_correct).toBe(false);
    expect(submission.body.data.breakdown[0].selected_option_id).toBe(q1WrongOpt.id);

    // Closed attempt -> 409
    const afterClose = await request(app)
      .post(`/api/v1/quiz-attempts/${attemptId}/answers`)
      .set(auth(ownerId))
      .send({ question_id: q1.id, selected_option_id: q1CorrectOpt.id });
    expect(afterClose.status).toBe(409);
  });

  it('keeps the old batch-only submission path unchanged', async () => {
    const start = await request(app)
      .post(`/api/v1/quizzes/${quizId}/attempts`)
      .set(auth(otherId))
      .send({ lat, lng, idempotency_key: `start-batch-${randomUUID()}` });
    expect(start.status).toBe(201);

    const attemptId = start.body.data.attempt.id as string;
    const questions = start.body.data.questions as Array<{
      id: string;
      options: Array<{ id: string; option_text: string }>;
    }>;

    const submission = await request(app)
      .put(`/api/v1/quiz-attempts/${attemptId}/submission`)
      .set(auth(otherId))
      .send({
        answers: questions.map((q) => ({
          question_id: q.id,
          selected_option_id: q.options.find((o) => o.option_text.startsWith('Correct'))!.id,
        })),
        idempotency_key: `sub-batch-${randomUUID()}`,
      });
    expect(submission.status).toBe(200);
    expect(submission.body.data.score).toBe(5);
    expect(submission.body.data.passed).toBe(true);
  });
});

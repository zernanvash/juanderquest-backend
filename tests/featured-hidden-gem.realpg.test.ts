import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { app } from '../src/app.js';
import { env } from '../src/config/env.js';
import { db } from '../src/db/index.js';
import { setPool } from '../src/db/pool.js';
import { createTestDb, type TestDbInstance } from '../src/db/testHarness.js';
import { hiddenGemHighlights } from '../src/spots/highlights.js';
import { manilaDayKey } from '../src/spots/recommender.js';
import { spotStore, type Spot } from '../src/spots/store.js';

const realPg = process.env.JDQ_REAL_PG_URL ? describe : describe.skip;

function makeSpot(overrides: Partial<Spot> & { id: string; slug: string; name: string }): Spot {
  const nowIso = new Date().toISOString();
  return {
    description:
      'A serene Pangasinan destination surrounded by lush coastal limestone, shade trees, and welcoming local guides.',
    category: 'nature_outdoors',
    subcategory: 'waterfall',
    tags: ['scenic', 'hidden_gem', 'quiet'],
    municipality: 'Bolinao',
    address: 'Bolinao, Pangasinan',
    gps_lat: 16.345,
    gps_lng: 119.895,
    price_level: 1,
    hours: { daily: '07:00-17:00' },
    amenities: ['parking'],
    image_url: 'https://media.juanderquest.app/test/gem-cover.webp',
    source_type: 'editorial',
    source_name: 'JuanDerQuest Editorial',
    trust_level: 'lgu_verified',
    status: 'published',
    created_at: nowIso,
    updated_at: nowIso,
    is_test: false,
    ...overrides,
  };
}

realPg('Plan 136: Unified Featured Hidden Gem Spotlight (real PostgreSQL)', () => {
  let fixture: TestDbInstance;
  let originalSpots: Spot[];
  let originalActivityEvents: typeof spotStore.activityEvents;

  const userA = `u136-a-${randomUUID().slice(0, 8)}`;
  const userB = `u136-b-${randomUUID().slice(0, 8)}`;
  const blockedAuthor = `u136-blocked-${randomUUID().slice(0, 8)}`;

  const sign = (id: string) => jwt.sign({ id, seed_id: id, role: 'user', typ: 'session' }, env.JWT_SECRET);

  const insertUser = async (id: string, name: string, homeMunicipality: string | null = null) => {
    await fixture.pool.query(
      `INSERT INTO users(id, seed_id, display_name, email, role, demo_points, is_test, home_municipality, home_town_source)
       VALUES($1, $2, $3, $4, 'user', 100, false, $5, $6)`,
      [id, id, name, `${id}@example.test`, homeMunicipality, homeMunicipality ? 'manual' : null],
    );
    db.users.push({
      id,
      seed_id: id,
      display_name: name,
      email: `${id}@example.test`,
      role: 'user',
      demo_points: 100,
      is_test: false,
    } as any);
  };

  const insertSpotRow = async (s: Spot) => {
    await fixture.pool.query(
      `INSERT INTO spots(id, slug, name, description, category, subcategory, municipality, address, gps_lat, gps_lng,
         image_url, status, is_test, recommendation_suppressed, source_type, source_name, trust_level, created_by)
       VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, false, false, $13, $14, $15, $16)
       ON CONFLICT (id) DO NOTHING`,
      [
        s.id,
        s.slug,
        s.name,
        s.description,
        s.category,
        s.subcategory,
        s.municipality,
        s.address,
        s.gps_lat,
        s.gps_lng,
        s.image_url,
        s.status,
        s.source_type,
        s.source_name,
        s.trust_level,
        s.created_by ?? null,
      ],
    );
  };

  beforeAll(async () => {
    fixture = await createTestDb();
    setPool(fixture.pool);
    db.usersRepo.setPool(fixture.pool);
    originalSpots = [...spotStore.spots];
    originalActivityEvents = [...spotStore.activityEvents];

    await insertUser(userA, 'Traveler Alpha', 'Dagupan City');
    await insertUser(userB, 'Traveler Beta', null);
    await insertUser(blockedAuthor, 'Blocked Author', null);
  }, 60000);

  afterEach(() => {
    spotStore.spots = [...originalSpots];
    spotStore.activityEvents = [...originalActivityEvents];
    spotStore.preferences.delete(userA);
    spotStore.preferences.delete(userB);
    spotStore.interactions.delete(userA);
    spotStore.interactions.delete(userB);
    spotStore.feedImpressions.delete(userA);
    spotStore.feedImpressions.delete(userB);
  });

  afterAll(async () => {
    spotStore.spots = [...originalSpots];
    spotStore.activityEvents = [...originalActivityEvents];
    db.users = db.users.filter((u) => ![userA, userB, blockedAuthor].includes(u.id));
    setPool(null);
    db.usersRepo.setPool(null);
    if (fixture) await fixture.close();
  });

  it('prioritizes hidden gems over established landmarks and returns v2 contract fields + headers', async () => {
    const patar = makeSpot({
      id: 'spot-patar-136',
      slug: 'patar-white-beach',
      name: 'Patar White Beach',
      municipality: 'Bolinao',
      gps_lat: 16.3204,
      gps_lng: 119.7847,
    });
    const hundredIslands = makeSpot({
      id: 'spot-hundred-islands',
      slug: 'hundred-islands-national-park',
      name: 'Hundred Islands National Park',
      municipality: 'Alaminos City',
      gps_lat: 16.2063,
      gps_lng: 119.9706,
    });
    const bolinaoFalls = makeSpot({
      id: 'spot-bolinao-falls-136',
      slug: 'bolinao-falls-136',
      name: 'Bolinao Falls 1',
      municipality: 'Bolinao',
      gps_lat: 16.345,
      gps_lng: 119.895,
    });
    spotStore.spots = [patar, hundredIslands, bolinaoFalls];

    const res = await request(app).get('/api/v1/spots/highlights');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body.success).toBe(true);
    expect(res.body.meta).toEqual({
      algorithm: 'featured_hidden_gem_v2',
      estimated_not_live: true,
      location_source: 'none',
    });
    expect(res.body.data.length).toBe(3);

    const top = res.body.data[0];
    expect(top.id).toBe('spot-bolinao-falls-136');
    expect(top.slug).toBe('bolinao-falls-136');
    expect(top.is_hidden_gem).toBe(true);
    expect(top.badge_label).toBe('FEATURED · HIDDEN GEM');
    expect(top.distance_km).toBeNull();
    expect(typeof top.reason).toBe('string');
    expect(top.reason.length).toBeGreaterThan(0);

    // Established landmarks still remain graceful fallbacks with FEATURED badge
    const landmarkItem = res.body.data.find((d: any) => d.slug === 'patar-white-beach');
    expect(landmarkItem).toBeDefined();
    expect(landmarkItem.is_hidden_gem).toBe(false);
    expect(landmarkItem.badge_label).toBe('FEATURED');
  });

  it('ranks by GPS proximity, rounds distance_km to 1 decimal, sets location_source=gps, and ignores invalid coords', async () => {
    const nearBolinao = makeSpot({
      id: 'spot-near-136',
      slug: 'near-bolinao-cove-136',
      name: 'Near Bolinao Cove',
      municipality: 'Bolinao',
      gps_lat: 16.35,
      gps_lng: 119.9,
    });
    const farTayug = makeSpot({
      id: 'spot-far-136',
      slug: 'far-tayug-farm-136',
      name: 'Far Tayug Eco Farm',
      municipality: 'Tayug',
      gps_lat: 16.026,
      gps_lng: 120.746,
    });
    spotStore.spots = [farTayug, nearBolinao];

    const res = await request(app).get('/api/v1/spots/highlights?lat=16.36&lng=119.91');
    expect(res.status).toBe(200);
    expect(res.body.meta.location_source).toBe('gps');
    expect(res.body.data[0].id).toBe('spot-near-136');
    expect(typeof res.body.data[0].distance_km).toBe('number');
    expect(res.body.data[0].distance_km).toBeLessThan(5);
    expect(Number(res.body.data[0].distance_km.toFixed(1))).toBe(res.body.data[0].distance_km);

    // Invalid coordinates are ignored cleanly (no 400)
    const badRes = await request(app).get('/api/v1/spots/highlights?lat=999&lng=abc');
    expect(badRes.status).toBe(200);
    expect(badRes.body.meta.location_source).toBe('none');
    expect(badRes.body.data[0].distance_km).toBeNull();
  });

  it('falls back to user home_town when GPS is omitted and reports location_source=home_town', async () => {
    const dagupanGem = makeSpot({
      id: 'spot-dagupan-gem-136',
      slug: 'bonuan-mangrove-walk-136',
      name: 'Bonuan Mangrove Walk',
      municipality: 'Dagupan',
      gps_lat: 16.075,
      gps_lng: 120.34,
    });
    const alaminosGem = makeSpot({
      id: 'spot-alaminos-gem-136',
      slug: 'bued-ridge-lookout-136',
      name: 'Bued Ridge Lookout',
      municipality: 'Alaminos City',
      gps_lat: 16.16,
      gps_lng: 119.98,
    });
    spotStore.spots = [alaminosGem, dagupanGem];

    const res = await request(app)
      .get('/api/v1/spots/highlights')
      .set('Authorization', `Bearer ${sign(userA)}`);

    expect(res.status).toBe(200);
    expect(res.body.meta.location_source).toBe('home_town');
    expect(res.body.data[0].id).toBe('spot-dagupan-gem-136');
    expect(res.body.data[0].distance_km).toBeNull();
  });

  it('excludes estimated_busy, photo-less, and blocked-author spots', async () => {
    const busySpot = makeSpot({
      id: 'spot-busy-136',
      slug: 'busy-cove-136',
      name: 'Busy Cove',
      crowd_capacity_band: 'low',
    });
    const noPhotoSpot = makeSpot({
      id: 'spot-nophoto-136',
      slug: 'nophoto-ridge-136',
      name: 'No Photo Ridge',
      image_url: '',
    });
    const blockedSpot = makeSpot({
      id: 'spot-blocked-136',
      slug: 'blocked-author-spot-136',
      name: 'Blocked Author Spot',
      created_by: blockedAuthor,
    });
    const cleanSpot = makeSpot({
      id: 'spot-clean-136',
      slug: 'serene-lagoon-136',
      name: 'Serene Lagoon',
    });

    spotStore.spots = [busySpot, noPhotoSpot, blockedSpot, cleanSpot];

    // Push busySpot past low capacity busy threshold (8) with recent visits
    const nowIso = new Date().toISOString();
    spotStore.activityEvents = [
      { id: 'ev1', user_id: 'v1', spot_id: busySpot.id, activity_type: 'visit', created_at: nowIso, is_test: false },
      { id: 'ev2', user_id: 'v2', spot_id: busySpot.id, activity_type: 'visit', created_at: nowIso, is_test: false },
    ];

    await fixture.pool.query(`INSERT INTO user_blocks(blocker_id, blocked_id) VALUES($1, $2) ON CONFLICT DO NOTHING`, [
      userB,
      blockedAuthor,
    ]);

    const res = await request(app)
      .get('/api/v1/spots/highlights')
      .set('Authorization', `Bearer ${sign(userB)}`);

    expect(res.status).toBe(200);
    const ids = res.body.data.map((d: any) => d.id);
    expect(ids).toEqual(['spot-clean-136']);
  });

  it('reflects taste affinity, active published quest readiness, and 7-day impression fatigue', async () => {
    const foodGem = makeSpot({
      id: 'spot-food-136',
      slug: 'calasiao-puto-lane-136',
      name: 'Calasiao Puto Heritage Lane',
      category: 'eat_drink',
      subcategory: 'bakery',
      tags: ['local_food', 'hidden_gem'],
      municipality: 'Calasiao',
    });
    const natureGemA = makeSpot({
      id: 'spot-nature-a-136',
      slug: 'sual-hidden-cove-136',
      name: 'Sual Hidden Cove',
      category: 'nature_outdoors',
      subcategory: 'beach',
      tags: ['scenic', 'hidden_gem'],
      municipality: 'Sual',
    });
    const natureGemB = makeSpot({
      id: 'spot-nature-b-136',
      slug: 'anda-cliff-trail-136',
      name: 'Anda Cliff Trail',
      category: 'nature_outdoors',
      subcategory: 'trailhead',
      tags: ['scenic', 'hidden_gem'],
      municipality: 'Anda',
    });

    await insertSpotRow(foodGem);
    await insertSpotRow(natureGemA);
    await insertSpotRow(natureGemB);

    // Attach an active published quest to foodGem in PostgreSQL
    const questId = randomUUID();
    await fixture.pool.query(
      `INSERT INTO quests(id, title, description, category, location_name, gps_lat, gps_lng, reward_points, marker_code, marker_image_url, status, is_active, is_test)
       VALUES($1, 'Taste of Calasiao', 'Explore local heritage delicacies.', 'food_trade', 'Calasiao', 16.01, 120.36, 50, $2, 'https://media.juanderquest.app/test/marker.png', 'published', true, false)`,
      [questId, `JDQ-136-${questId.slice(0, 8)}`],
    );
    await fixture.pool.query(
      `INSERT INTO reviewed_quest_spot_bindings(id, quest_id, spot_id, status)
       VALUES($1, $2, $3, 'active')`,
      [randomUUID(), questId, foodGem.id],
    );

    spotStore.spots = [natureGemA, natureGemB, foodGem];

    // User B explicitly prefers eat_drink + local_food
    spotStore.setPreferences(userB, {
      categories: ['eat_drink'],
      tags: ['local_food'],
      occasions: [],
      price_levels: [],
      radius_km: 25,
      onboarding_state: 'completed',
    });

    const resTaste = await request(app)
      .get('/api/v1/spots/highlights')
      .set('Authorization', `Bearer ${sign(userB)}`);

    expect(resTaste.status).toBe(200);
    expect(resTaste.body.data[0].id).toBe(foodGem.id);
    expect(resTaste.body.data[0].has_active_quest).toBe(true);
    expect(resTaste.body.data[0].reason).toContain('Eat & Drink');

    // Now test impression fatigue between two identical-category peers (natureGemA vs natureGemB)
    spotStore.preferences.delete(userB);
    spotStore.spots = [natureGemA, natureGemB];

    const baseline = await request(app)
      .get('/api/v1/spots/highlights')
      .set('Authorization', `Bearer ${sign(userB)}`);
    expect(baseline.status).toBe(200);
    const initialTopId: string = baseline.body.data[0].id;
    const otherId = initialTopId === natureGemA.id ? natureGemB.id : natureGemA.id;

    // Insert 4 distinct days of impressions within the past 7 days for initialTopId
    const today = manilaDayKey();
    const baseMs = Date.parse(`${today}T00:00:00Z`);
    for (let d = 1; d <= 4; d++) {
      const dayStr = new Date(baseMs - d * 86_400_000).toISOString().slice(0, 10);
      await fixture.pool.query(
        `INSERT INTO spot_feed_impressions(user_id, spot_id, manila_day, seen_count)
         VALUES($1, $2, $3::date, 2)
         ON CONFLICT (user_id, spot_id, manila_day) DO UPDATE SET seen_count = 2`,
        [userB, initialTopId, dayStr],
      );
    }

    const fatigued = await request(app)
      .get('/api/v1/spots/highlights')
      .set('Authorization', `Bearer ${sign(userB)}`);
    expect(fatigued.status).toBe(200);
    expect(fatigued.body.data[0].id).toBe(otherId);
  });

  it('produces deterministic per-user daily rotation and stays backwards-compatible with legacy signature', () => {
    const spots = Array.from({ length: 6 }, (_, i) =>
      makeSpot({
        id: `spot-rot-136-${i}`,
        slug: `rotation-gem-${i}`,
        name: `Rotation Gem ${i}`,
        municipality: 'Bolinao',
      }),
    );
    spotStore.spots = spots;

    const day1 = Date.parse('2026-12-14T04:00:00Z');
    const firstCall = hiddenGemHighlights(spotStore, userB, day1);
    const secondCall = hiddenGemHighlights(spotStore, userB, day1);
    expect(firstCall.map((s) => s.id)).toEqual(secondCall.map((s) => s.id));
    expect(firstCall.length).toBe(3);

    // Across 14 Manila days, the top pick rotates deterministically
    const topIdsAcrossDays = new Set<string>();
    for (let d = 0; d < 14; d++) {
      const ts = day1 + d * 86_400_000;
      const picks = hiddenGemHighlights(spotStore, { userId: userB, now: ts });
      topIdsAcrossDays.add(picks[0].id);
    }
    expect(topIdsAcrossDays.size).toBeGreaterThan(1);
  });
});

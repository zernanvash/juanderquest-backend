import { db } from '../db/index.js';
import { manilaHour } from '../social/time.js';
import { assetStore } from './asset-store.js';
import { computeP95LogEngagers, spotQualityScore } from './quality.js';
import { buildUserTasteProfile, dailyExploreJitter, formatCategoryLabel, manilaDayKey } from './recommender.js';
import { distanceKm, type CrowdStatus, type Spot, type SpotStore } from './store.js';

// Editorial exclusions for the pilot, not a global popularity database.
const establishedLandmarks = new Set([
  'hundred-islands-national-park',
  'patar-white-beach',
  'minor-basilica-of-manaoag',
]);

export interface FeaturedHiddenGemOptions {
  userId?: string;
  lat?: number;
  lng?: number;
  homeTown?: string | null;
  blockedAuthorIds?: ReadonlySet<string>;
  visitedSpotIds?: ReadonlySet<string>;
  recentImpressions?: ReadonlyMap<string, number>;
  activeQuestSpotIds?: ReadonlySet<string>;
  now?: number;
}

export interface FeaturedHiddenGemItem {
  id: string;
  slug: string;
  name: string;
  municipality: string;
  image_url: string;
  crowd_status: CrowdStatus;
  is_hidden_gem: boolean;
  badge_label: 'FEATURED · HIDDEN GEM' | 'FEATURED';
  reason: string;
  distance_km: number | null;
  has_active_quest: boolean;
}

function normalizeTown(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+city$/i, '');
}

function isQuietCrowd(status: string): boolean {
  return status === 'quiet' || status === 'estimated_quiet';
}

function matchesBestTime(bestTime: string[] | undefined, hour: number): boolean {
  if (!bestTime || bestTime.length === 0) return false;
  let buckets: string[];
  if (hour >= 5 && hour <= 10) {
    buckets = ['morning', 'sunrise', 'breakfast', 'early_morning'];
  } else if (hour >= 11 && hour <= 14) {
    buckets = ['midday', 'noon', 'lunch', 'afternoon'];
  } else if (hour >= 15 && hour <= 18) {
    buckets = ['afternoon', 'sunset', 'late_afternoon', 'golden_hour'];
  } else {
    buckets = ['evening', 'night', 'dinner'];
  }
  return bestTime.some((raw) => {
    const val = raw.trim().toLowerCase().replace(/\s+/g, '_');
    return buckets.includes(val);
  });
}

function buildAssetPhotoIndex(): { urlBySpot: Map<string, string>; countBySpot: Map<string, number> } {
  const urlBySpot = new Map<string, string>();
  const primaryBySpot = new Set<string>();
  const countBySpot = new Map<string, number>();

  for (const a of assetStore.assets.values()) {
    if (!a.spot_id) continue;
    const isApprovedCatalog = a.status === 'approved' && Boolean(a.source && a.license && a.author);
    const isAttachedImage = a.status === 'attached' && a.media_type !== 'video' && Boolean(a.url);
    if (!isApprovedCatalog && !isAttachedImage) continue;

    const url = (isApprovedCatalog ? a.variants?.w640 || a.url : a.url)?.trim();
    if (!url) continue;

    countBySpot.set(a.spot_id, (countBySpot.get(a.spot_id) ?? 0) + 1);

    if (isApprovedCatalog && a.is_primary) {
      urlBySpot.set(a.spot_id, url);
      primaryBySpot.add(a.spot_id);
    } else if (!primaryBySpot.has(a.spot_id) && !urlBySpot.has(a.spot_id)) {
      urlBySpot.set(a.spot_id, url);
    }
  }

  return { urlBySpot, countBySpot };
}

function fallbackActiveQuestSpotIds(store: SpotStore): Set<string> {
  const publishedQuestIds = new Set<string>();
  for (const q of db.quests) {
    if (q.status === 'published' && q.is_active !== false && !q.is_test) {
      publishedQuestIds.add(q.id);
    }
  }
  const out = new Set<string>();
  for (const s of store.spots) {
    if (s.quest_id && (publishedQuestIds.size === 0 || publishedQuestIds.has(s.quest_id))) {
      out.add(s.id);
    }
  }
  return out;
}

function pickReason(params: {
  spot: Spot;
  isHiddenGem: boolean;
  crowdStatus: string;
  distanceKmVal: number | null;
  sameHomeTown: boolean;
  hasTasteMatch: boolean;
  hasActiveQuest: boolean;
}): string {
  const { spot, isHiddenGem, crowdStatus, distanceKmVal, sameHomeTown, hasTasteMatch, hasActiveQuest } = params;
  const quiet = isQuietCrowd(crowdStatus);

  if (distanceKmVal !== null && distanceKmVal <= 15) {
    if (quiet) return `${distanceKmVal} km away · Quiet right now`;
    if (hasActiveQuest) return `${distanceKmVal} km away · Active quest`;
    return `${distanceKmVal} km away · ${isHiddenGem ? 'Hidden gem' : 'Nearby pick'}`;
  }
  if (sameHomeTown) {
    if (hasActiveQuest) return `Near ${spot.municipality} · Active quest`;
    if (quiet) return `Near ${spot.municipality} · Quiet right now`;
    return `In your home town · ${spot.municipality}`;
  }
  if (hasTasteMatch) {
    return `Matches your ${formatCategoryLabel(spot.category)} picks`;
  }
  if (distanceKmVal !== null && distanceKmVal <= 40) {
    return `${distanceKmVal} km away · ${isHiddenGem ? 'Hidden gem' : spot.municipality}`;
  }
  if (hasActiveQuest) {
    return `Active quest in ${spot.municipality}`;
  }
  return isHiddenGem ? 'Quiet hidden gem to discover' : `Featured destination in ${spot.municipality}`;
}

/**
 * Per-user unified Featured Hidden Gem spotlight algorithm (`featured_hidden_gem_v2`).
 * Supports both legacy `(store, userId, now)` and options-object `(store, options)` calls.
 */
export function hiddenGemHighlights(store: SpotStore, userId?: string, now?: number): FeaturedHiddenGemItem[];
export function hiddenGemHighlights(store: SpotStore, options?: FeaturedHiddenGemOptions): FeaturedHiddenGemItem[];
export function hiddenGemHighlights(
  store: SpotStore,
  userIdOrOptions?: string | FeaturedHiddenGemOptions,
  nowArg?: number,
): FeaturedHiddenGemItem[] {
  const opts: FeaturedHiddenGemOptions =
    typeof userIdOrOptions === 'string' || userIdOrOptions === undefined
      ? { userId: userIdOrOptions, now: nowArg }
      : userIdOrOptions;

  const now = opts.now ?? Date.now();
  const userId = opts.userId;
  const hasGps =
    opts.lat !== undefined && opts.lng !== undefined && Number.isFinite(opts.lat) && Number.isFinite(opts.lng);
  const normalizedHomeTown = !hasGps && opts.homeTown && opts.homeTown.trim() ? normalizeTown(opts.homeTown) : null;

  const taste = buildUserTasteProfile(store, userId, now);
  const visitedSet = new Set<string>(taste.visitedSpotIds);
  if (opts.visitedSpotIds) {
    for (const id of opts.visitedSpotIds) visitedSet.add(id);
  }

  const activeQuestSet = opts.activeQuestSpotIds ?? fallbackActiveQuestSpotIds(store);
  const { urlBySpot, countBySpot } = buildAssetPhotoIndex();

  // Stage A — Hard eligibility gates (excluding visited first)
  const baseEligible: Array<{ spot: Spot; imageUrl: string; crowdStatus: CrowdStatus }> = [];
  for (const s of store.spots) {
    if (s.status !== 'published') continue;
    if (s.is_test) continue;
    if (store.isSuppressed(s, now)) continue;
    if (s.created_by && opts.blockedAuthorIds?.has(s.created_by)) continue;

    const imageUrl = (s.image_url || '').trim() || urlBySpot.get(s.id) || '';
    if (!imageUrl) continue;

    const crowd = store.crowd(s, now);
    if (crowd.crowd_status === 'estimated_busy') continue;

    baseEligible.push({ spot: s, imageUrl, crowdStatus: crowd.crowd_status });
  }

  if (baseEligible.length === 0) return [];

  const unvisited = baseEligible.filter((item) => !visitedSet.has(item.spot.id));
  // Relax ONLY the visited gate if the eligible pool would otherwise be empty
  const pool = unvisited.length > 0 ? unvisited : baseEligible;

  // Precompute quality normalization & Manila time signals
  const uniqueEngagers = store.uniqueEngagerCounts();
  const p95LogEngagers = computeP95LogEngagers(pool.map((p) => uniqueEngagers.get(p.spot.id) ?? 0));
  const manilaDay = manilaDayKey(now);
  const hourManila = manilaHour(new Date(now));
  const fallbackFatigue = !opts.recentImpressions && userId ? store.getFatigueDaysForDay(userId, manilaDay) : undefined;

  // Stage B — Balanced weighted 0–100 score
  const scored = pool.map(({ spot: s, imageUrl, crowdStatus }) => {
    const isHiddenGem = !establishedLandmarks.has(s.slug) && s.id !== 'spot-hundred-islands';

    // 1. Hidden Gem Priority (30%)
    let hiddenGemScore = 0;
    if (isHiddenGem) {
      const exposure = 1 / (1 + Math.log1p(Math.max(0, store.trend(s.id))));
      const trust =
        s.trust_level === 'lgu_verified' || s.trust_level === 'editorial' || Boolean(s.reviewed_by && s.reviewed_at)
          ? 1.0
          : s.trust_level === 'community'
            ? 0.75
            : 0.6;
      hiddenGemScore = 30 * (0.7 * exposure + 0.3 * trust);
    }

    // 2. Location & Proximity (25%)
    let distRounded: number | null = null;
    let sameHomeTown = false;
    let locationNorm = 0.5;
    if (hasGps) {
      const dist = distanceKm(opts.lat!, opts.lng!, s.gps_lat, s.gps_lng);
      distRounded = Math.round(dist * 10) / 10;
      locationNorm = dist <= 15 ? 1.0 : dist <= 40 ? 0.7 : dist <= 80 ? 0.35 : 0.1;
    } else if (normalizedHomeTown) {
      sameHomeTown = normalizeTown(s.municipality) === normalizedHomeTown;
      locationNorm = sameHomeTown ? 1.0 : 0.35;
    }
    const locationScore = 25 * locationNorm;

    // 3. Personal Taste Affinity (20%)
    let tasteNorm = 0.5;
    if (userId && taste.hasSignals) {
      const catW = taste.categoryWeights.get(s.category) ?? 0;
      const subW = s.subcategory ? (taste.subcategoryWeights.get(s.subcategory) ?? 0) : 0;
      const tagWs = (s.tags || []).map((t) => taste.tagWeights.get(t) ?? 0).filter((w) => w > 0);
      const tagW = tagWs.length > 0 ? Math.min(1, tagWs.reduce((a, b) => a + b, 0) / Math.min(2, tagWs.length)) : 0;
      const occWs = (s.good_for || []).map((g) => taste.tagWeights.get(g) ?? 0).filter((w) => w > 0);
      const occW = occWs.length > 0 ? Math.max(...occWs) : 0;
      const bestTag = Math.max(tagW, occW);
      tasteNorm = Math.min(1, Math.max(catW * 0.85, 0.55 * catW + 0.15 * subW + 0.3 * bestTag));
    }
    const tasteScore = 20 * tasteNorm;

    // 4. Crowd Serene Bonus (10%)
    const crowdNorm = isQuietCrowd(crowdStatus) ? 1.0 : crowdStatus === 'unknown' ? 0.6 : 0.5;
    const crowdScore = 10 * crowdNorm;

    // 5. Content & Quest Readiness (10%)
    const totalPhotos = (store.photoCounts.get(s.id) ?? 0) + (countBySpot.get(s.id) ?? 0);
    const quality = spotQualityScore(
      s,
      uniqueEngagers.get(s.id) ?? 0,
      p95LogEngagers,
      store.upheldReportCounts.get(s.id) ?? 0,
      totalPhotos,
    );
    const hasActiveQuest = activeQuestSet.has(s.id);
    const bestTimeBonus = matchesBestTime(s.best_time, hourManila) ? 1.0 : 0.0;
    const readinessNorm = Math.min(1, 0.5 * quality + 0.35 * (hasActiveQuest ? 1 : 0) + 0.15 * bestTimeBonus);
    const readinessScore = 10 * readinessNorm;

    // 6. Freshness & Daily Rotation (5%)
    const jitter = dailyExploreJitter(userId || 'guest', s.id, manilaDay);
    const impressions = opts.recentImpressions?.get(s.id) ?? fallbackFatigue?.get(s.id) ?? 0;
    const freshnessScore = 5 * jitter - Math.min(5, Math.max(0, impressions) * 1.75);

    const totalScore = Math.max(
      0,
      Math.min(100, hiddenGemScore + locationScore + tasteScore + crowdScore + readinessScore + freshnessScore),
    );

    const reason = pickReason({
      spot: s,
      isHiddenGem,
      crowdStatus,
      distanceKmVal: distRounded,
      sameHomeTown,
      hasTasteMatch: Boolean(userId && taste.hasSignals && tasteNorm >= 0.6),
      hasActiveQuest,
    });

    const item: FeaturedHiddenGemItem = {
      id: s.id,
      slug: s.slug,
      name: s.name,
      municipality: s.municipality,
      image_url: imageUrl,
      crowd_status: crowdStatus,
      is_hidden_gem: isHiddenGem,
      badge_label: isHiddenGem ? 'FEATURED · HIDDEN GEM' : 'FEATURED',
      reason,
      distance_km: distRounded,
      has_active_quest: hasActiveQuest,
    };

    return { item, score: totalScore, jitter };
  });

  scored.sort((a, b) => b.score - a.score || b.jitter - a.jitter || a.item.id.localeCompare(b.item.id));
  return scored.slice(0, 3).map((entry) => entry.item);
}

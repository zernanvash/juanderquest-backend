import { rankExploreSpotsPage } from '../src/spots/recommender.js';
import { SpotStore, type Spot } from '../src/spots/store.js';

// Plan 126a: in the default Explore feed, spots with a photo rank above spots without one.
function makeSpot(idx: number, withPhoto: boolean, overrides: Partial<Spot> = {}): Spot {
  const towns = ['Bolinao', 'Alaminos', 'Dagupan City', 'Lingayen', 'San Fabian', 'Anda'];
  const cats = ['nature_outdoors', 'eat_drink', 'culture_heritage', 'activities_wellness'];
  const createdAt = new Date(Date.now() - 40 * 86_400_000).toISOString();
  return {
    id: `spot-126-${idx}`,
    slug: `spot-126-${String(idx).padStart(3, '0')}`,
    name: `Spot 126 ${idx}`,
    description: 'A scenic Pangasinan destination with local food stalls and clean facilities.',
    category: cats[idx % cats.length],
    subcategory: 'beach',
    tags: ['scenic'],
    municipality: towns[idx % towns.length],
    address: `Address ${idx}`,
    gps_lat: 16.0 + (idx % 20) * 0.01,
    gps_lng: 120.0 + (idx % 20) * 0.01,
    price_level: 1,
    hours: { daily: '08:00-17:00' },
    amenities: ['parking'],
    image_url: withPhoto ? `https://example.com/${idx}.jpg` : '',
    source_type: 'editorial',
    source_name: 'JuanDerQuest',
    trust_level: 'editorial',
    status: 'published',
    created_by: `author-${(idx % 6) + 1}`,
    created_at: createdAt,
    updated_at: createdAt,
    ...overrides,
  };
}

function storeWith(photos: number, bare: number): SpotStore {
  const store = new SpotStore();
  store.spots = [
    ...Array.from({ length: bare }, (_, i) => makeSpot(i, false)),
    ...Array.from({ length: photos }, (_, i) => makeSpot(100 + i, true)),
  ];
  return store;
}

const hasPhoto = (item: { image_url?: string | null }) => Boolean(item.image_url);

describe('Plan 126a: photo-first Explore', () => {
  it('page 1 shows only spots with a photo while enough exist, then the rest follow', () => {
    const store = storeWith(12, 12);
    const page = rankExploreSpotsPage(store, { userId: 'u-126-a', offset: 0, limit: 24, refreshSeed: 's1' });
    const flags = page.items.map(hasPhoto);
    expect(flags.slice(0, 12).every(Boolean)).toBe(true);
    expect(flags.slice(12).some(Boolean)).toBe(false);
  });

  it('a spot whose only photo is an approved gallery photo counts as photographed', () => {
    const store = storeWith(0, 6);
    store.photoCounts.set('spot-126-3', 2);
    const page = rankExploreSpotsPage(store, { userId: 'u-126-b', offset: 0, limit: 6, refreshSeed: 's1' });
    expect(page.items[0].id).toBe('spot-126-3');
  });

  it('search and a single-category filter keep their own order', () => {
    const store = storeWith(5, 5);
    const bareName = 'Spot 126 2';
    const search = rankExploreSpotsPage(store, { userId: 'u-126-c', search: bareName, offset: 0, limit: 10 });
    expect(search.items[0].name).toBe(bareName);
    const cat = rankExploreSpotsPage(store, {
      userId: 'u-126-c',
      categories: ['nature_outdoors'],
      offset: 0,
      limit: 10,
    });
    expect(cat.items.length).toBeGreaterThan(0);
  });

  it('paging stays complete and duplicate-free', () => {
    const store = storeWith(9, 9);
    const opts = { userId: 'u-126-d', refreshSeed: 'seed-126', now: Date.now() };
    const full = rankExploreSpotsPage(store, { ...opts, offset: 0, limit: 18 });
    const p1 = rankExploreSpotsPage(store, { ...opts, offset: 0, limit: 9 });
    const p2 = rankExploreSpotsPage(store, { ...opts, offset: 9, limit: 9 });
    const ids = [...p1.items, ...p2.items].map((i) => i.id);
    expect(new Set(ids).size).toBe(18);
    expect(ids).toEqual(full.items.map((i) => i.id));
    expect(p1.items.every(hasPhoto)).toBe(true);
  });
});

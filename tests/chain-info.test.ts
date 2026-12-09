import request from 'supertest';
import { app } from '../src/app.js';

describe('GET /api/v1/chain/info (Plan 134)', () => {
  it('returns public test-network metadata and contract addresses without secrets', async () => {
    const res = await request(app).get('/api/v1/chain/info');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('public');
    expect(res.body.success).toBe(true);

    const data = res.body.data;
    expect([80002, 84532]).toContain(data.chainId);
    expect(typeof data.name).toBe('string');
    expect(typeof data.currency).toBe('string');
    expect(data.isTestnet).toBe(true);
    expect(data.explorer).toMatch(/^https:\/\//);
    expect(typeof data.confirmations).toBe('number');
    expect(typeof data.mintingEnabled).toBe('boolean');
    expect(data.contracts.token).toMatch(/^0x[0-9a-f]{40}$/);
    expect(data.contracts.distributor).toMatch(/^0x[0-9a-f]{40}$/);
    expect(data.contracts.badge).toMatch(/^0x[0-9a-f]{40}$/);

    // Must never leak RPC credentials, private keys, or internal wallet lists
    expect(data).not.toHaveProperty('rpcUrls');
    expect(data).not.toHaveProperty('privateKey');
    expect(data).not.toHaveProperty('wallets');
  });
});

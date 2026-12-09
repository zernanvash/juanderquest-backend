import type { Pool } from 'pg';

/** Plan 133 §2.3: user blocking (migration 119 `user_blocks`). */

export interface BlockedUser {
  user_id: string;
  display_name: string;
  handle: string | null;
  avatar_url: string | null;
  blocked_at: string;
}

/** Ids the viewer has blocked; empty when signed out or the table can't be read (never blocks a page). */
export async function blockedIdsFor(pool: Pool | null | undefined, viewerId: string | null | undefined) {
  if (!pool || !viewerId) return new Set<string>();
  try {
    const res = await pool.query<{ blocked_id: string }>('SELECT blocked_id FROM user_blocks WHERE blocker_id = $1', [
      viewerId,
    ]);
    return new Set(res.rows.map((r) => r.blocked_id));
  } catch {
    return new Set<string>();
  }
}

/** Blocks `blockedId` for `blockerId` and removes follows in both directions. False when the user doesn't exist. */
export async function blockUser(pool: Pool, blockerId: string, blockedId: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const target = await client.query('SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NULL', [blockedId]);
    if (!target.rowCount) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query(`INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [
      blockerId,
      blockedId,
    ]);
    await client.query(
      `DELETE FROM user_follows
        WHERE (follower_id = $1 AND following_id = $2) OR (follower_id = $2 AND following_id = $1)`,
      [blockerId, blockedId],
    );
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function unblockUser(pool: Pool, blockerId: string, blockedId: string): Promise<void> {
  await pool.query('DELETE FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2', [blockerId, blockedId]);
}

export async function listBlocks(pool: Pool, blockerId: string): Promise<BlockedUser[]> {
  const res = await pool.query(
    `SELECT b.blocked_id, b.created_at, u.display_name, u.handle, u.avatar_url
       FROM user_blocks b
       JOIN users u ON u.id = b.blocked_id
      WHERE b.blocker_id = $1
      ORDER BY b.created_at DESC
      LIMIT 500`,
    [blockerId],
  );
  return res.rows.map((r: any) => ({
    user_id: String(r.blocked_id),
    display_name: String(r.display_name),
    handle: r.handle ?? null,
    avatar_url: r.avatar_url ?? null,
    blocked_at: new Date(r.created_at).toISOString(),
  }));
}

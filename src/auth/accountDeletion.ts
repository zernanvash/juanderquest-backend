import type { Pool } from 'pg';

/**
 * Plan 133 §2.2: self-service account deletion (Play Store requirement).
 * The users row is anonymized, not removed, so points ledgers, quest history and moderation
 * records keep a valid user_id. Every sign-in method, session, device and social link is removed.
 */
export const DELETED_DISPLAY_NAME = 'Deleted Explorer';

/** `@guest.invalid` is a placeholder domain (identityService.isPlaceholderEmail); users.email is NOT NULL UNIQUE. */
export const deletedEmailFor = (userId: string) => `deleted-${userId}@guest.invalid`;

export async function deleteAccount(pool: Pool, userId: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE users
          SET deleted_at = NOW(),
              suspended_at = COALESCE(suspended_at, NOW()),
              suspended_reason = 'account_deleted',
              session_epoch = COALESCE(session_epoch, 0) + 1,
              display_name = $2,
              email = $3,
              avatar_url = NULL,
              bio = NULL,
              status_text = NULL,
              handle = NULL,
              wallet_address = NULL,
              home_municipality = NULL,
              home_town_source = NULL,
              favorite_spot_id = NULL,
              featured_badges = '{}',
              is_public = FALSE,
              share_activity = FALSE,
              progress_public = FALSE,
              updated_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL`,
      [userId, DELETED_DISPLAY_NAME, deletedEmailFor(userId)],
    );
    if (!updated.rowCount) {
      await client.query('ROLLBACK');
      return false;
    }
    for (const table of ['account_emails', 'password_credentials', 'auth_identities', 'user_devices']) {
      await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
    }
    await client.query('DELETE FROM user_follows WHERE follower_id = $1 OR following_id = $1', [userId]);
    await client.query('DELETE FROM user_blocks WHERE blocker_id = $1 OR blocked_id = $1', [userId]);
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

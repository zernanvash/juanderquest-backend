import { randomBytes } from 'crypto';

export interface WsTicketRecord {
  userId: string;
  sessionEpoch: number;
  expiresAt: number;
}

const DEFAULT_TICKET_TTL_MS = 30_000;
const MAX_ACTIVE_TICKETS = 10_000;

const tickets = new Map<string, WsTicketRecord>();

function pruneExpired(now: number): void {
  for (const [key, rec] of tickets) {
    if (rec.expiresAt <= now) {
      tickets.delete(key);
    }
  }
}

/**
 * Issue a short-lived, single-use WebSocket auth ticket bound to the caller's
 * userId and sessionEpoch. Used by cookie-authenticated web clients to connect
 * to `/api/v1/realtime` without exposing the HttpOnly session JWT to JS.
 */
export function issueWsTicket(
  userId: string,
  sessionEpoch: number,
  ttlMs = DEFAULT_TICKET_TTL_MS,
): { ticket: string; expiresInMs: number } {
  const now = Date.now();
  if (tickets.size >= 1_000) {
    pruneExpired(now);
  }
  if (tickets.size >= MAX_ACTIVE_TICKETS) {
    const oldest = tickets.keys().next().value;
    if (oldest) tickets.delete(oldest);
  }
  const ticket = randomBytes(32).toString('base64url');
  tickets.set(ticket, {
    userId,
    sessionEpoch,
    expiresAt: now + ttlMs,
  });
  return { ticket, expiresInMs: ttlMs };
}

/**
 * Consume a single-use WebSocket auth ticket. Always deletes the ticket on
 * lookup so it cannot be replayed.
 */
export function consumeWsTicket(ticket: unknown): { userId: string; sessionEpoch: number } | null {
  if (typeof ticket !== 'string' || ticket.length < 16 || ticket.length > 128) return null;
  const rec = tickets.get(ticket);
  if (!rec) return null;
  tickets.delete(ticket);
  if (rec.expiresAt <= Date.now()) return null;
  return { userId: rec.userId, sessionEpoch: rec.sessionEpoch };
}

export function clearWsTicketsForTest(): void {
  tickets.clear();
}

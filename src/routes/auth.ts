import { Router, Response } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { env } from '../config/env.js';
import { validateRequest } from '../middleware/validate.js';
import {
  authenticateToken,
  optionalAuthenticateToken,
  AuthRequest,
  invalidateSessionScopeCache,
  sendSuspendedResponse,
} from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { randomUUID } from 'crypto';
import { getAddress } from 'ethers/address';
import { verifyMessage } from 'ethers/hash';
import { clearSessionCookie, setSessionCookie } from '../auth/sessionCookie.js';
import { signSessionToken } from '../auth/tokens.js';
import { safeCosmeticsFor } from '../shop/render.js';
import { forwardAsyncRouteErrors } from '../middleware/asyncRoutes.js';
import { getPool } from '../db/pool.js';
import { devGoogleCredentialsEnabled, verifyGoogleCredential } from '../auth/google.js';
import { accountLoginThrottle } from '../auth/loginThrottle.js';
import {
  canonicalTown,
  getHomeTown,
  getHomeTownState,
  recordHomeTownSighting,
  setHomeTown,
  setHomeTownGps,
} from '../social/homeTown.js';
import { PANGASINAN_MUNICIPALITIES } from './affiliates.js';
import { getExplorerLevel } from '../progression/levels.js';
import { issueWsTicket } from '../realtime/tickets.js';
import { log } from '../utils/logger.js';
import { DELETED_DISPLAY_NAME, deleteAccount, deletedEmailFor } from '../auth/accountDeletion.js';

const router = Router();

const walletChallenges = new Map<string, { nonce: string; message: string; expiresAt: number }>();
const WALLET_CHALLENGE_TTL_MS = 5 * 60_000;

const walletAddressSchema = z.string().transform((value, ctx) => {
  try {
    return getAddress(value);
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'A valid EVM wallet address is required' });
    return z.NEVER;
  }
});
const localWalletIdentifierSchema = z.coerce.string().trim().min(1, 'A local wallet identifier is required').max(100);

const issueToken = (user: (typeof db.users)[number], rememberMe = false) => signSessionToken(user, rememberMe);

type UserRecord = (typeof db.users)[number];

const rejectIfSuspended = (res: Response, user: UserRecord | undefined): boolean => {
  if (!user?.suspended_at) return false;
  clearSessionCookie(res);
  sendSuspendedResponse(res);
  return true;
};

const findWalletUser = async (address: string): Promise<UserRecord | undefined> => {
  const seedId = `wallet:${address.toLowerCase()}`;

  // 1. Check if an account is already linked to this wallet address
  const existingByWallet = await db.findUserByWalletAddressDurable(address);
  if (existingByWallet) {
    return existingByWallet;
  }

  // 2. Check if an account already exists with seedId
  const existingBySeed = db.usersRepo.getPool() ? await db.findUserBySeedDurable(seedId) : db.findUserBySeed(seedId);

  if (existingBySeed && !existingBySeed.wallet_address) {
    return await db.bindWalletAddress(existingBySeed.id, address);
  }
  return existingBySeed;
};

const createWalletUser = (address: string, email: string, displayName?: string): Promise<UserRecord> => {
  const normalized = address.toLowerCase();
  return db.findOrCreateUserDurable({
    seed_id: `wallet:${normalized}`,
    display_name: displayName?.trim() || `Traveler ${address.slice(0, 6)}…${address.slice(-4)}`,
    email,
    avatar_url: `https://api.dicebear.com/7.x/identicon/svg?seed=${encodeURIComponent(normalized)}`,
    role: 'user',
    demo_points: 100,
    mjdq_balance: 100000,
    jdq_governance_balance: 15,
    scout_reputation: 250,
    is_public: false,
    handle: null,
    bio: null,
    status_text: null,
    wallet_address: address,
  });
};

const WALLET_ONBOARDING_TTL_SECONDS = 15 * 60;

/**
 * Plan 67: a wallet only signs straight in when its account already has a real
 * email and password (or Google). A new wallet, or a legacy wallet-only record,
 * gets a short grant to finish the account with email + password first.
 */
const walletSignIn = async (
  res: Response,
  address: string,
  rememberMe: boolean,
  extra: Record<string, unknown> = {},
) => {
  const user = await findWalletUser(address);
  if (rejectIfSuspended(res, user)) return;
  if (user && (await db.identityService.hasCompletedCredentials(user.id, user.email))) {
    const token = issueToken(user, rememberMe);
    setSessionCookie(res, token, rememberMe);
    return res.status(200).json({
      success: true,
      data: {
        status: 'authenticated',
        account_completion_required: false,
        token,
        user,
        wallet_address: address,
        ...extra,
      },
    });
  }
  const grant = randomUUID();
  await db.challengeService.createChallenge({
    purpose: 'wallet_onboarding_grant',
    targetIdentifier: grant,
    boundUserId: user?.id ?? null,
    ttlSeconds: WALLET_ONBOARDING_TTL_SECONDS,
    customCode: address.toLowerCase(),
  });
  res.setHeader('Cache-Control', 'private, no-store');
  return res.status(200).json({
    success: true,
    data: {
      status: 'requires_account_completion',
      account_completion_required: true,
      wallet_address: address,
      wallet_onboarding_grant: grant,
      expires_in_seconds: WALLET_ONBOARDING_TTL_SECONDS,
      existing_display_name: user?.display_name ?? null,
      message: 'Please set up your email and password to complete your wallet account.',
      ...extra,
    },
  });
};

router.get('/auth/wallet/config', (_req, res) =>
  res.status(200).json({
    success: true,
    data: {
      mode: env.WALLET_AUTH_MODE,
      guest_login_enabled: env.GUEST_LOGIN_ENABLED,
      google_client_id: env.GOOGLE_CLIENT_ID || null,
      google_dev_credentials: devGoogleCredentialsEnabled(),
    },
  }),
);

// The email budget for the day is used up (see AuthMailerService.checkSendAllowance). This says
// nothing about any account, so every route may answer it the same way.
const mailUnavailable = (res: Response, retryAfterSeconds: number) => {
  res.setHeader('Retry-After', String(retryAfterSeconds));
  return res.status(503).json({
    success: false,
    error: {
      code: 'EMAIL_TEMPORARILY_UNAVAILABLE',
      message: 'We cannot send email codes right now. Please try again later.',
    },
  });
};

// Unified authentication routes: email/password, Google verification, password recovery,
// durable challenge resolution, and guest retirement.

const registerSchema = z.object({
  body: z.object({
    email: z.string().trim().email().max(255),
    password: z.string().min(8, 'Password must be at least 8 characters').max(100),
    display_name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100),
    age_eligibility_declared: z.boolean().refine((val) => val === true, {
      message: 'You must confirm that you meet the age eligibility requirement.',
    }),
    terms_accepted: z.boolean().refine((val) => val === true, {
      message: 'You must accept the terms of service and privacy notice.',
    }),
  }),
});

router.post(
  '/auth/register',
  rateLimit({ policyId: 'auth:register', windowMs: 60_000, max: 10 }),
  validateRequest(registerSchema),
  async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const { email, password, display_name } = req.body;
    const normalizedEmail = db.identityService.normalizeEmail(email);

    try {
      // 1. Check if email is already registered as an identity or account email
      const existingIdentity = await db.identityService.findIdentity('email', normalizedEmail);
      if (existingIdentity) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'EMAIL_ALREADY_EXISTS',
            message: 'An account with this email address already exists. Please sign in.',
          },
        });
      }

      // Check the email budget before creating anything, so a refused sign-up can simply be retried.
      const allowance = await db.mailerService.checkSendAllowance(normalizedEmail);
      if (!allowance.allowed && allowance.reason === 'DAILY_CAP')
        return mailUnavailable(res, allowance.retryAfterSeconds);

      // 2. Create the user record
      const seedId = `usr-${randomUUID().slice(0, 12)}`;
      const user = await db.findOrCreateUserDurable({
        seed_id: seedId,
        display_name: display_name.trim(),
        email: normalizedEmail,
        role: 'user',
        demo_points: 100,
        mjdq_balance: 100000,
        jdq_governance_balance: 15,
        scout_reputation: 250,
        is_public: false,
      });

      // 3. Link email identity and record unverified email
      await db.identityService.linkIdentity(user.id, 'email', normalizedEmail);
      await db.identityService.setPassword(user.id, password);
      await db.identityService.recordAccountEmail(user.id, normalizedEmail, false);
      await db.identityService.declareOnboardingPolicy(user.id, '1.0.0');

      // 4. Issue OTP code for email verification
      const challenge = await db.challengeService.createChallenge({
        purpose: 'signup_verify',
        targetIdentifier: normalizedEmail,
        boundUserId: user.id,
        ttlSeconds: 600,
      });

      await db.mailerService.queueAuthEmail({
        id: randomUUID(),
        recipientEmail: normalizedEmail,
        templateType: 'signup_otp',
        code: challenge.code,
      });

      return res.status(201).json({
        success: true,
        data: {
          message: 'Account created. Verification code sent to your email.',
          email: normalizedEmail,
          user_id: user.id,
          dev_code: process.env.NODE_ENV !== 'production' ? challenge.code : undefined,
        },
      });
    } catch (err) {
      log.error('[auth] register error:', { error: err });
      return res.status(503).json({
        success: false,
        error: { code: 'STORAGE_UNAVAILABLE', message: 'Failed to process registration. Please try again.' },
      });
    }
  },
);

router.post(
  '/auth/email/verify',
  rateLimit({ policyId: 'auth:email-verify', windowMs: 60_000, max: 20 }),
  validateRequest(
    z.object({
      body: z.object({
        email: z.string().email(),
        code: z.string().trim().length(6),
        remember_me: z.boolean().optional(),
      }),
    }),
  ),
  async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const { email, code, remember_me } = req.body;
    const normalizedEmail = db.identityService.normalizeEmail(email);

    try {
      const result = await db.challengeService.consumeChallenge({
        purpose: 'signup_verify',
        targetIdentifier: normalizedEmail,
        code,
      });

      if (!result.valid) {
        return res.status(400).json({
          success: false,
          error: { code: result.error || 'INVALID_CODE', message: 'Verification code is invalid or has expired.' },
        });
      }

      await db.identityService.markEmailVerified(normalizedEmail);

      const identity = await db.identityService.findIdentity('email', normalizedEmail);
      if (!identity) {
        return res
          .status(404)
          .json({ success: false, error: { code: 'USER_NOT_FOUND', message: 'User identity not found.' } });
      }

      const user = db.usersRepo.getPool()
        ? await db.usersRepo.findById(identity.user_id)
        : db.findUserById(identity.user_id);
      if (!user) {
        return res.status(404).json({ success: false, error: { code: 'USER_NOT_FOUND', message: 'User not found.' } });
      }
      if (rejectIfSuspended(res, user)) return;

      const remember = remember_me === true;
      const token = issueToken(user, remember);
      setSessionCookie(res, token, remember);

      return res.status(200).json({
        success: true,
        data: { token, user, message: 'Email verified successfully.' },
      });
    } catch (err) {
      log.error('[auth] email verify error:', { error: err });
      return res
        .status(503)
        .json({ success: false, error: { code: 'STORAGE_UNAVAILABLE', message: 'Verification unavailable.' } });
    }
  },
);

// Sends a new sign-up code. Same answer whether or not the email has an unverified account (no enumeration).
router.post(
  '/auth/email/resend',
  rateLimit({ policyId: 'auth:email-resend', windowMs: 60_000, max: 3 }),
  validateRequest(z.object({ body: z.object({ email: z.string().email() }) })),
  async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const normalizedEmail = db.identityService.normalizeEmail(req.body.email);
    const message = 'If this email has an unverified account, a new code has been sent.';
    try {
      const allowance = await db.mailerService.checkSendAllowance(normalizedEmail);
      if (!allowance.allowed && allowance.reason === 'DAILY_CAP')
        return mailUnavailable(res, allowance.retryAfterSeconds);
      const accountEmail = allowance.allowed ? await db.identityService.findAccountEmail(normalizedEmail) : null;
      if (!accountEmail || accountEmail.is_verified) return res.status(200).json({ success: true, data: { message } });

      const challenge = await db.challengeService.createChallenge({
        purpose: 'signup_verify',
        targetIdentifier: normalizedEmail,
        boundUserId: accountEmail.user_id,
        ttlSeconds: 600,
      });
      await db.mailerService.queueAuthEmail({
        id: randomUUID(),
        recipientEmail: normalizedEmail,
        templateType: 'signup_otp',
        code: challenge.code,
      });
      return res.status(200).json({
        success: true,
        data: { message, dev_code: process.env.NODE_ENV !== 'production' ? challenge.code : undefined },
      });
    } catch (err) {
      log.error('[auth] resend verification error:', { error: err });
      return res
        .status(503)
        .json({ success: false, error: { code: 'STORAGE_UNAVAILABLE', message: 'Verification unavailable.' } });
    }
  },
);

router.post(
  '/auth/login',
  rateLimit({ policyId: 'auth:login', windowMs: 60_000, max: 15 }),
  validateRequest(
    z.object({
      body: z.object({
        email: z.string().email(),
        password: z.string().min(1),
        remember_me: z.boolean().optional(),
      }),
    }),
  ),
  async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const { email, password, remember_me } = req.body;
    const normalizedEmail = db.identityService.normalizeEmail(email);

    if (accountLoginThrottle.isThrottled(normalizedEmail)) {
      return res.status(401).json({
        success: false,
        error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' },
      });
    }

    try {
      const identity = await db.identityService.findIdentity('email', normalizedEmail);
      if (!identity) {
        accountLoginThrottle.recordFailure(normalizedEmail);
        return res.status(401).json({
          success: false,
          error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' },
        });
      }

      const valid = await db.identityService.verifyUserPassword(identity.user_id, password);
      if (!valid) {
        accountLoginThrottle.recordFailure(normalizedEmail);
        return res.status(401).json({
          success: false,
          error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' },
        });
      }

      const user = db.usersRepo.getPool()
        ? await db.usersRepo.findById(identity.user_id)
        : db.findUserById(identity.user_id);
      if (!user) {
        accountLoginThrottle.recordFailure(normalizedEmail);
        return res
          .status(401)
          .json({ success: false, error: { code: 'USER_NOT_FOUND', message: 'Account no longer exists.' } });
      }

      accountLoginThrottle.recordSuccess(normalizedEmail);
      if (rejectIfSuspended(res, user)) return;

      const remember = remember_me === true;
      const token = issueToken(user, remember);
      setSessionCookie(res, token, remember);

      return res.status(200).json({
        success: true,
        data: { token, user },
      });
    } catch (err) {
      log.error('[auth] email login error:', { error: err });
      return res
        .status(503)
        .json({ success: false, error: { code: 'STORAGE_UNAVAILABLE', message: 'Login service unavailable.' } });
    }
  },
);

router.post(
  '/auth/password/forgot',
  rateLimit({ policyId: 'auth:password-forgot', windowMs: 60_000, max: 5 }),
  validateRequest(z.object({ body: z.object({ email: z.string().email() }) })),
  async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const { email } = req.body;
    const normalizedEmail = db.identityService.normalizeEmail(email);

    try {
      // Checked before the account lookup and before a new code replaces the current one.
      const allowance = await db.mailerService.checkSendAllowance(normalizedEmail);
      if (!allowance.allowed && allowance.reason === 'DAILY_CAP')
        return mailUnavailable(res, allowance.retryAfterSeconds);
      const identity = allowance.allowed ? await db.identityService.findIdentity('email', normalizedEmail) : null;
      if (identity) {
        const challenge = await db.challengeService.createChallenge({
          purpose: 'password_reset',
          targetIdentifier: normalizedEmail,
          boundUserId: identity.user_id,
          ttlSeconds: 600,
        });

        await db.mailerService.queueAuthEmail({
          id: randomUUID(),
          recipientEmail: normalizedEmail,
          templateType: 'password_reset_otp',
          code: challenge.code,
        });

        return res.status(200).json({
          success: true,
          data: {
            message: 'If an account exists with this email, a recovery code has been sent.',
            dev_code: process.env.NODE_ENV !== 'production' ? challenge.code : undefined,
          },
        });
      }

      // Consistent return to avoid enumeration
      return res.status(200).json({
        success: true,
        data: { message: 'If an account exists with this email, a recovery code has been sent.' },
      });
    } catch (err) {
      log.error('[auth] forgot password error:', { error: err });
      return res
        .status(503)
        .json({ success: false, error: { code: 'STORAGE_UNAVAILABLE', message: 'Password recovery unavailable.' } });
    }
  },
);

router.post(
  '/auth/password/verify-code',
  rateLimit({ policyId: 'auth:password-verify-code', windowMs: 60_000, max: 15 }),
  validateRequest(
    z.object({
      body: z.object({
        email: z.string().email(),
        code: z.string().trim().length(6),
      }),
    }),
  ),
  async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const { email, code } = req.body;
    const normalizedEmail = db.identityService.normalizeEmail(email);

    try {
      const result = await db.challengeService.consumeChallenge({
        purpose: 'password_reset',
        targetIdentifier: normalizedEmail,
        code,
      });

      if (!result.valid) {
        return res.status(400).json({
          success: false,
          error: { code: result.error || 'INVALID_CODE', message: 'Recovery code is invalid or has expired.' },
        });
      }

      // Create a short-lived reset grant token
      const resetGrant = randomUUID();
      await db.challengeService.createChallenge({
        purpose: 'password_reset_grant',
        targetIdentifier: resetGrant,
        boundUserId: result.boundUserId,
        ttlSeconds: 300,
        customCode: 'VALID_GRANT',
      });

      return res.status(200).json({
        success: true,
        data: { reset_grant: resetGrant, message: 'Recovery code verified.' },
      });
    } catch (err) {
      log.error('[auth] verify code error:', { error: err });
      return res
        .status(503)
        .json({ success: false, error: { code: 'STORAGE_UNAVAILABLE', message: 'Verification unavailable.' } });
    }
  },
);

router.post(
  '/auth/password/reset',
  rateLimit({ policyId: 'auth:password-reset', windowMs: 60_000, max: 10 }),
  validateRequest(
    z.object({
      body: z.object({
        reset_grant: z.string().uuid(),
        new_password: z.string().min(8).max(100),
      }),
    }),
  ),
  async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const { reset_grant, new_password } = req.body;

    try {
      const result = await db.challengeService.consumeChallenge({
        purpose: 'password_reset_grant',
        targetIdentifier: reset_grant,
        code: 'VALID_GRANT',
      });

      if (!result.valid || !result.boundUserId) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_RESET_GRANT', message: 'Password reset grant is invalid or expired.' },
        });
      }

      await db.identityService.setPassword(result.boundUserId, new_password);
      await db.bumpSessionEpoch(result.boundUserId);
      invalidateSessionScopeCache(result.boundUserId);

      return res.status(200).json({
        success: true,
        data: { message: 'Password has been successfully reset. Please sign in with your new password.' },
      });
    } catch (err) {
      log.error('[auth] password reset error:', { error: err });
      return res
        .status(503)
        .json({ success: false, error: { code: 'STORAGE_UNAVAILABLE', message: 'Password reset unavailable.' } });
    }
  },
);

router.post(
  '/auth/google',
  rateLimit({ policyId: 'auth:google', windowMs: 60_000, max: 20 }),
  validateRequest(
    z.object({
      body: z.object({
        credential: z.string().min(1).max(4096),
        remember_me: z.boolean().optional(),
        // A first Google sign-in creates an account, so it carries the same declarations as /auth/register.
        age_eligibility_declared: z.boolean().optional(),
        terms_accepted: z.boolean().optional(),
      }),
    }),
  ),
  async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    // Never trust an unverified ID token: verifyGoogleCredential checks signature,
    // issuer, audience, expiry and email verification before anything is read.
    const verification = await verifyGoogleCredential(req.body.credential);
    if (!verification.ok) {
      return verification.reason === 'UNAVAILABLE'
        ? res.status(503).json({
            success: false,
            error: {
              code: 'GOOGLE_SIGNIN_UNAVAILABLE',
              message: 'Google sign-in is not available right now. Use email or wallet sign-in.',
            },
          })
        : res.status(401).json({
            success: false,
            error: {
              code: 'INVALID_GOOGLE_CREDENTIAL',
              message: 'Google could not confirm this sign-in. Please try again.',
            },
          });
    }
    const { profile } = verification;
    const email = db.identityService.normalizeEmail(profile.email);

    try {
      let user: UserRecord | undefined;
      let created = false;
      const byGoogle = await db.identityService.findIdentity('google', profile.sub);
      const emailAccount = await db.identityService.findAccountEmail(email);
      const userId = byGoogle?.user_id ?? (await db.identityService.findIdentity('email', email))?.user_id;
      if (userId) {
        user = db.usersRepo.getPool() ? await db.usersRepo.findById(userId) : db.findUserById(userId);
        if (!user)
          return res
            .status(401)
            .json({ success: false, error: { code: 'USER_NOT_FOUND', message: 'Account no longer exists.' } });
        if (rejectIfSuspended(res, user)) return;
        if (!byGoogle) {
          // Plan 72 Phase 2: If the account's email is not verified, delete that user's password_credentials row
          // before linking Google and marking the email verified. Whoever created the password never proved they own the email.
          const isUnverified = emailAccount ? !emailAccount.is_verified : true;
          await db.identityService.linkGoogleToAccount(user.id, profile.sub, email, isUnverified);
          if (isUnverified) {
            // Plan 133 §1.1: linkGoogleToAccount bumped session_epoch and cleared the wallet (in its
            // transaction on PostgreSQL), so older JWTs now fail; reload so the new token carries the new epoch.
            if (db.usersRepo.getPool()) {
              const fresh = await db.usersRepo.findById(user.id);
              if (fresh) {
                user = fresh;
                const memIdx = db.users.findIndex((u) => u.id === fresh.id);
                if (memIdx >= 0) db.users[memIdx] = fresh;
              }
            } else {
              user.wallet_address = null;
              user.session_epoch = (user.session_epoch ?? 0) + 1;
            }
            invalidateSessionScopeCache(user.id);
          }
        }
      } else {
        if (req.body.terms_accepted !== true || req.body.age_eligibility_declared !== true) {
          return res.status(400).json({
            success: false,
            error: {
              code: 'TERMS_REQUIRED',
              message: 'Accept the terms and confirm the age requirement to create your account.',
            },
          });
        }
        user = await db.findOrCreateUserDurable({
          seed_id: `usr-${randomUUID().slice(0, 12)}`,
          display_name: (profile.name ?? email.split('@')[0]).slice(0, 100),
          email,
          avatar_url: profile.picture ?? undefined,
          role: 'user',
          demo_points: 100,
          mjdq_balance: 100000,
          jdq_governance_balance: 15,
          scout_reputation: 250,
          is_public: false,
        });
        await db.identityService.linkIdentity(user.id, 'google', profile.sub);
        await db.identityService.linkIdentity(user.id, 'email', email);
        await db.identityService.recordAccountEmail(user.id, email, true);
        await db.identityService.declareOnboardingPolicy(user.id, '1.0.0');
        created = true;
      }

      const remember = req.body.remember_me === true;
      const token = issueToken(user, remember);
      setSessionCookie(res, token, remember);
      return res
        .status(created ? 201 : 200)
        .json({ success: true, data: { status: 'authenticated', token, user, created } });
    } catch (err) {
      log.error('[auth] google sign-in error:', { error: err });
      return res.status(503).json({
        success: false,
        error: { code: 'STORAGE_UNAVAILABLE', message: 'Google sign-in is unavailable. Please try again.' },
      });
    }
  },
);

// Authenticated identities endpoint
router.get('/auth/identities', authenticateToken, async (req: AuthRequest, res: Response) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const identities = await db.identityService.listUserIdentities(req.user!.id);
    return res.status(200).json({
      success: true,
      data: { identities },
    });
  } catch (_err) {
    return res
      .status(503)
      .json({ success: false, error: { code: 'STORAGE_UNAVAILABLE', message: 'Could not load identities.' } });
  }
});

// Retired guest login endpoint
router.post(
  '/auth/guest-login',
  rateLimit({ policyId: 'auth:guest-login', windowMs: 60_000, max: 5 }),
  validateRequest(z.object({ body: z.object({ remember_me: z.boolean().optional() }).strict() })),
  optionalAuthenticateToken,
  async (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'private, no-store');
    // Enforce retirement: return stable GUEST_LOGIN_RETIRED error with guidance
    if (!env.GUEST_LOGIN_ENABLED) {
      return res.status(410).json({
        success: false,
        error: {
          code: 'GUEST_LOGIN_RETIRED',
          message: 'Guest login has been retired. Please create an account with email, Google, or wallet.',
        },
      });
    }

    try {
      if (env.NODE_ENV === 'production' && !db.usersRepo.getPool()) throw new Error('Durable storage required');
      let user;
      if (req.user) {
        user = db.usersRepo.getPool() ? await db.usersRepo.findById(req.user.id) : db.findUserById(req.user.id);
        if (!user || user.seed_id !== req.user.seed_id)
          return res
            .status(401)
            .json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Session account no longer exists.' } });
        if (!user.seed_id.startsWith('guest:') || user.role !== 'user')
          return res.status(409).json({
            success: false,
            error: { code: 'SESSION_EXISTS', message: 'Sign out before starting a guest account.' },
          });
        if (rejectIfSuspended(res, user)) return;
      } else {
        const identity = randomUUID();
        user = await db.findOrCreateUserDurable({
          seed_id: `guest:${identity}`,
          display_name: `Guest ${identity.slice(0, 8)}`,
          email: `${identity}@guest.invalid`,
          role: 'user',
          is_public: false,
          demo_points: 0,
          mjdq_balance: 0,
          jdq_governance_balance: 0,
          scout_reputation: 0,
        });
      }
      const remember = req.body.remember_me !== false;
      const token = issueToken(user, remember);
      setSessionCookie(res, token, remember);
      return res.json({ success: true, data: { user, auth_method: 'guest' } });
    } catch {
      return res.status(503).json({
        success: false,
        error: { code: 'STORAGE_UNAVAILABLE', message: 'Guest account storage is unavailable. Please try again.' },
      });
    }
  },
);

router.post(
  '/auth/wallet/challenge',
  rateLimit({ policyId: 'auth:wallet-challenge', windowMs: 60_000, max: 20 }),
  validateRequest(z.object({ body: z.object({ address: walletAddressSchema }) })),
  (req, res) => {
    if (env.WALLET_AUTH_MODE !== 'signature') {
      return res.status(409).json({
        success: false,
        error: { code: 'AUTH_MODE_MISMATCH', message: 'Wallet signatures are disabled in local auth mode.' },
      });
    }
    const address = getAddress(req.body.address);
    const nonce = randomUUID();
    const message = [
      'Sign in to JuanDerQuest',
      '',
      `Wallet: ${address}`,
      `Nonce: ${nonce}`,
      'This request does not trigger a blockchain transaction or cost gas.',
    ].join('\n');
    walletChallenges.set(address.toLowerCase(), { nonce, message, expiresAt: Date.now() + WALLET_CHALLENGE_TTL_MS });
    return res.status(200).json({ success: true, data: { message, expires_in_seconds: 300 } });
  },
);

router.post(
  '/auth/wallet/login',
  rateLimit({ policyId: 'auth:wallet-login', windowMs: 60_000, max: 20 }),
  validateRequest(
    z.object({
      body: z.object({
        address: walletAddressSchema,
        signature: z.string().min(1),
        remember_me: z.boolean().optional(),
      }),
    }),
  ),
  async (req, res) => {
    if (env.WALLET_AUTH_MODE !== 'signature') {
      return res.status(409).json({
        success: false,
        error: { code: 'AUTH_MODE_MISMATCH', message: 'Use the local wallet bypass in local auth mode.' },
      });
    }
    const address = getAddress(req.body.address);
    const key = address.toLowerCase();
    const challenge = walletChallenges.get(key);
    walletChallenges.delete(key);
    if (!challenge || challenge.expiresAt <= Date.now()) {
      return res.status(401).json({
        success: false,
        error: { code: 'INVALID_CHALLENGE', message: 'Wallet challenge is missing, expired, or already used.' },
      });
    }
    try {
      const recovered = getAddress(verifyMessage(challenge.message, req.body.signature));
      if (recovered !== address) throw new Error('Address mismatch');
    } catch {
      return res.status(401).json({
        success: false,
        error: { code: 'INVALID_SIGNATURE', message: 'The wallet signature could not be verified.' },
      });
    }
    try {
      return await walletSignIn(res, address, req.body.remember_me === true);
    } catch (err) {
      log.error('[auth] durable user creation failed in wallet login:', { error: err });
      return res.status(503).json({
        success: false,
        error: { code: 'STORAGE_UNAVAILABLE', message: 'Durable user storage is unavailable. Please try again later.' },
      });
    }
  },
);

router.post(
  '/auth/wallet/local-login',
  rateLimit({ policyId: 'auth:wallet-local-login', windowMs: 60_000, max: 20 }),
  validateRequest(
    z.object({ body: z.object({ address: localWalletIdentifierSchema, remember_me: z.boolean().optional() }) }),
  ),
  async (req, res) => {
    if (
      env.NODE_ENV === 'production' ||
      env.WALLET_AUTH_MODE !== 'local' ||
      (env.NODE_ENV !== 'test' && !env.ALLOW_INSECURE_LOCAL_WALLET_AUTH)
    ) {
      return res.status(403).json({
        success: false,
        error: { code: 'LOCAL_AUTH_DISABLED', message: 'Local wallet bypass is disabled.' },
      });
    }
    const address = String(req.body.address).trim();
    try {
      return await walletSignIn(res, address, req.body.remember_me === true, { auth_method: 'local_bypass' });
    } catch (err) {
      log.error('[auth] durable user creation failed in local wallet login:', { error: err });
      return res.status(503).json({
        success: false,
        error: { code: 'STORAGE_UNAVAILABLE', message: 'Durable user storage is unavailable. Please try again later.' },
      });
    }
  },
);

const completeWalletSchema = z.object({
  body: z.object({
    wallet_onboarding_grant: z.string().uuid(),
    wallet_address: z.string().trim().min(1).max(100),
    email: z.string().trim().email().max(255),
    password: z.string().min(8, 'Password must be at least 8 characters').max(100),
    display_name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100).optional(),
    age_eligibility_declared: z.boolean().optional(),
    terms_accepted: z.boolean().optional(),
    remember_me: z.boolean().optional(),
  }),
});

const walletCompletionError = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ success: false, error: { code, message } });

// Plan 67: finish a wallet sign-up/sign-in by giving the account an email and password.
router.post(
  '/auth/wallet/complete-registration',
  rateLimit({ policyId: 'auth:wallet-complete', windowMs: 60_000, max: 10 }),
  validateRequest(completeWalletSchema),
  async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const { wallet_onboarding_grant, email, password, display_name } = req.body;
    // Signature mode only ever issues grants for checksummed EVM addresses; local mode uses free-form test identifiers.
    let address = String(req.body.wallet_address).trim();
    if (env.WALLET_AUTH_MODE === 'signature') {
      try {
        address = getAddress(address);
      } catch {
        return walletCompletionError(res, 400, 'VALIDATION_ERROR', 'A valid EVM wallet address is required');
      }
    }
    const normalizedEmail = db.identityService.normalizeEmail(email);
    if (db.identityService.isPlaceholderEmail(normalizedEmail)) {
      return walletCompletionError(
        res,
        400,
        'EMAIL_REQUIRED',
        'Use a real email address you can sign in and recover your account with.',
      );
    }

    try {
      const grant = await db.challengeService.consumeChallenge({
        purpose: 'wallet_onboarding_grant',
        targetIdentifier: wallet_onboarding_grant,
        code: address.toLowerCase(),
      });
      if (!grant.valid) {
        return walletCompletionError(
          res,
          401,
          'INVALID_ONBOARDING_GRANT',
          'Your wallet check expired. Connect your wallet again to continue.',
        );
      }
      const walletUser = await findWalletUser(address);
      if (grant.boundUserId && walletUser?.id !== grant.boundUserId) {
        return walletCompletionError(
          res,
          409,
          'WALLET_ACCOUNT_CHANGED',
          'This wallet changed accounts. Connect your wallet again to continue.',
        );
      }

      let user: UserRecord | undefined;
      const emailOwner = await db.identityService.findIdentity('email', normalizedEmail);
      if (emailOwner) {
        // The email already has an account: the wallet joins it only with that account's password.
        if (!(await db.identityService.verifyUserPassword(emailOwner.user_id, password))) {
          return walletCompletionError(
            res,
            409,
            'EMAIL_ALREADY_EXISTS',
            "This email is already registered. Enter that account's password to link your wallet, or use a different email.",
          );
        }
        if (walletUser && walletUser.id !== emailOwner.user_id) {
          return walletCompletionError(
            res,
            409,
            'WALLET_HAS_OWN_ACCOUNT',
            'This wallet already has its own JuanderQuest progress. Use a new email to keep that account.',
          );
        }
        user = db.usersRepo.getPool()
          ? await db.usersRepo.findById(emailOwner.user_id)
          : db.findUserById(emailOwner.user_id);
        if (!user) return walletCompletionError(res, 404, 'USER_NOT_FOUND', 'Account not found.');
        if (rejectIfSuspended(res, user)) return;
        if (user.wallet_address && user.wallet_address.toLowerCase() !== address.toLowerCase()) {
          return walletCompletionError(
            res,
            409,
            'ACCOUNT_HAS_OTHER_WALLET',
            'That account already has a different wallet. Unlink it in Settings first, or use a different email.',
          );
        }
        if (!user.wallet_address) user = await db.bindWalletAddress(user.id, address);
      } else {
        if (!walletUser && (req.body.terms_accepted !== true || req.body.age_eligibility_declared !== true)) {
          return walletCompletionError(
            res,
            400,
            'TERMS_REQUIRED',
            'Accept the terms and confirm the age requirement to create your account.',
          );
        }
        if (walletUser) {
          // Legacy wallet-only account: keep its progress, give it a real email.
          user = (await db.setUserEmail(walletUser.id, normalizedEmail)) ?? walletUser;
          if (display_name) user = (await db.updateUserProfile(user.id, { display_name })) ?? user;
        } else {
          user = await createWalletUser(address, normalizedEmail, display_name);
        }
        await db.identityService.linkIdentity(user.id, 'email', normalizedEmail);
        await db.identityService.setPassword(user.id, password);
        await db.identityService.recordAccountEmail(user.id, normalizedEmail, false);
        await db.identityService.declareOnboardingPolicy(user.id, '1.0.0');
      }
      await db.identityService.linkIdentity(user.id, 'wallet', address);

      const remember = req.body.remember_me === true;
      const token = issueToken(user, remember);
      setSessionCookie(res, token, remember);
      return res
        .status(200)
        .json({ success: true, data: { status: 'authenticated', token, user, wallet_address: address } });
    } catch (err: any) {
      if (err?.code === 'WALLET_ALREADY_BOUND' || err?.code === 'IDENTITY_ALREADY_BOUND' || err?.code === '23505') {
        return walletCompletionError(
          res,
          409,
          'ACCOUNT_CONFLICT',
          'This email or wallet is already linked to another account.',
        );
      }
      log.error('[auth] wallet account completion failed:', { error: err });
      return walletCompletionError(res, 503, 'STORAGE_UNAVAILABLE', 'Account setup is unavailable. Please try again.');
    }
  },
);

router.post(
  '/auth/wallet/bind',
  rateLimit({ policyId: 'auth:wallet-bind', windowMs: 60_000, max: 20 }),
  authenticateToken,
  validateRequest(z.object({ body: z.object({ address: walletAddressSchema, signature: z.string().min(1) }) })),
  async (req: AuthRequest, res: Response) => {
    const address = getAddress(req.body.address);
    const key = address.toLowerCase();

    if (env.WALLET_AUTH_MODE === 'signature') {
      const challenge = walletChallenges.get(key);
      walletChallenges.delete(key);
      if (!challenge || challenge.expiresAt <= Date.now()) {
        return res.status(401).json({
          success: false,
          error: { code: 'INVALID_CHALLENGE', message: 'Wallet challenge is missing, expired, or already used.' },
        });
      }
      try {
        const recovered = getAddress(verifyMessage(challenge.message, req.body.signature));
        if (recovered !== address) throw new Error('Address mismatch');
      } catch {
        return res.status(401).json({
          success: false,
          error: { code: 'INVALID_SIGNATURE', message: 'The wallet signature could not be verified.' },
        });
      }
    } else {
      const challenge = walletChallenges.get(key);
      if (challenge) {
        walletChallenges.delete(key);
        try {
          const recovered = getAddress(verifyMessage(challenge.message, req.body.signature));
          if (recovered !== address) throw new Error('Address mismatch');
        } catch {
          if (!env.ALLOW_INSECURE_LOCAL_WALLET_AUTH && env.NODE_ENV !== 'test') {
            return res.status(401).json({
              success: false,
              error: { code: 'INVALID_SIGNATURE', message: 'The wallet signature could not be verified.' },
            });
          }
        }
      }
    }

    try {
      // Plan 133 §1.1: an account whose email was never verified can't bind a wallet (pre-hijacking guard).
      if (await db.identityService.hasOnlyUnverifiedEmails(req.user!.id)) {
        return res.status(403).json({
          success: false,
          error: {
            code: 'EMAIL_VERIFICATION_REQUIRED',
            message: 'Verify your email before linking a wallet.',
          },
        });
      }
      const existingUser = await db.findUserByWalletAddressDurable(address);
      if (existingUser && existingUser.id !== req.user!.id) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'WALLET_ALREADY_BOUND',
            message: 'This wallet address is already linked to another JuanDerQuest traveler account.',
          },
        });
      }

      const updatedUser = await db.bindWalletAddress(req.user!.id, address);
      return res.status(200).json({
        success: true,
        data: {
          user: updatedUser,
          wallet_address: address,
          message: 'Wallet successfully linked to your traveler passport.',
        },
      });
    } catch (err: any) {
      if (err?.code === 'WALLET_ALREADY_BOUND') {
        return res.status(409).json({
          success: false,
          error: {
            code: 'WALLET_ALREADY_BOUND',
            message: 'This wallet address is already linked to another JuanDerQuest traveler account.',
          },
        });
      }
      if (err?.code === 'USER_NOT_FOUND') {
        return res.status(404).json({
          success: false,
          error: { code: 'USER_NOT_FOUND', message: 'Traveler account not found.' },
        });
      }
      log.error('[auth] wallet binding failed:', { error: err });
      return res.status(503).json({
        success: false,
        error: { code: 'STORAGE_UNAVAILABLE', message: 'Durable user storage is unavailable. Please try again later.' },
      });
    }
  },
);

router.delete(
  '/auth/wallet/unbind',
  rateLimit({ policyId: 'auth:wallet-unbind', windowMs: 60_000, max: 20 }),
  authenticateToken,
  async (req: AuthRequest, res: Response) => {
    try {
      const user = db.usersRepo.getPool() ? await db.usersRepo.findById(req.user!.id) : db.findUserById(req.user!.id);

      if (!user) {
        return res.status(404).json({
          success: false,
          error: { code: 'USER_NOT_FOUND', message: 'Traveler account not found.' },
        });
      }

      if (!user.wallet_address) {
        return res.status(400).json({
          success: false,
          error: { code: 'WALLET_NOT_BOUND', message: 'No wallet address is currently bound to this account.' },
        });
      }

      const [hasVerifiedEmail, hasPassword, hasGoogle] = await Promise.all([
        db.identityService.hasVerifiedPrimaryEmail(user.id, user.email),
        db.identityService.hasPasswordCredential(user.id),
        db.identityService.hasGoogleIdentity(user.id),
      ]);
      if (!hasVerifiedEmail || (!hasPassword && !hasGoogle)) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'OTHER_SIGNIN_REQUIRED_BEFORE_WALLET_UNBIND',
            message:
              "Verify your email and keep a password or Google sign-in linked before unlinking your wallet so you don't lose access to your account.",
          },
        });
      }

      const updatedUser = await db.unbindWalletAddress(req.user!.id);
      return res.status(200).json({
        success: true,
        data: {
          user: updatedUser,
          message: 'Wallet unlinked successfully.',
        },
      });
    } catch (err: any) {
      log.error('[auth] wallet unbinding failed:', { error: err });
      return res.status(503).json({
        success: false,
        error: { code: 'STORAGE_UNAVAILABLE', message: 'Durable user storage is unavailable. Please try again later.' },
      });
    }
  },
);

const EMAIL_CHANGE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

router.get('/auth/email/change/eligibility', authenticateToken, async (req: AuthRequest, res: Response) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const user = db.usersRepo.getPool() ? await db.usersRepo.findById(req.user!.id) : db.findUserById(req.user!.id);
  if (!user) {
    return res.status(404).json({
      success: false,
      error: { code: 'USER_NOT_FOUND', message: 'Traveler account not found.' },
    });
  }

  const walletAddress = user.wallet_address?.trim() || null;
  const [hasGoogleLinked, hasPassword, lastChangedAt] = await Promise.all([
    db.identityService.hasGoogleIdentity(user.id),
    db.identityService.hasPasswordCredential(user.id),
    db.identityService.getLastEmailChangeAt(user.id),
  ]);

  let eligible = true;
  let reason: string | null = null;
  let cooldownUntil: string | null = null;

  if (!walletAddress) {
    eligible = false;
    reason = 'WALLET_REQUIRED_FOR_EMAIL_CHANGE';
  } else if (lastChangedAt) {
    const expiresMs = lastChangedAt.getTime() + EMAIL_CHANGE_COOLDOWN_MS;
    if (expiresMs > Date.now()) {
      eligible = false;
      reason = 'EMAIL_CHANGE_COOLDOWN';
      cooldownUntil = new Date(expiresMs).toISOString();
    }
  }

  return res.status(200).json({
    success: true,
    data: {
      eligible,
      reason,
      bound_wallet_address: walletAddress,
      current_email: user.email ?? null,
      has_google_linked: hasGoogleLinked,
      has_password: hasPassword,
      cooldown_until: cooldownUntil,
    },
  });
});

const emailChangeRequestSchema = z.object({
  body: z.object({
    new_email: z.string().trim().email('A valid email address is required').max(255),
  }),
});

router.post(
  '/auth/email/change/request',
  rateLimit({ policyId: 'auth:email-change-request', windowMs: 60_000, max: 5 }),
  authenticateToken,
  validateRequest(emailChangeRequestSchema),
  async (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const user = db.usersRepo.getPool() ? await db.usersRepo.findById(req.user!.id) : db.findUserById(req.user!.id);
    if (!user) {
      return res.status(404).json({
        success: false,
        error: { code: 'USER_NOT_FOUND', message: 'Traveler account not found.' },
      });
    }

    const walletAddress = user.wallet_address?.trim() || null;
    if (!walletAddress) {
      return res.status(403).json({
        success: false,
        error: {
          code: 'WALLET_REQUIRED_FOR_EMAIL_CHANGE',
          message: 'Connect a blockchain wallet before changing your email.',
        },
      });
    }

    const lastChangedAt = await db.identityService.getLastEmailChangeAt(user.id);
    if (lastChangedAt) {
      const remainingMs = lastChangedAt.getTime() + EMAIL_CHANGE_COOLDOWN_MS - Date.now();
      if (remainingMs > 0) {
        const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
        res.setHeader('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
          success: false,
          error: {
            code: 'EMAIL_CHANGE_COOLDOWN',
            message: 'You can only change your email once every 24 hours.',
            retry_after_seconds: retryAfterSeconds,
          },
        });
      }
    }

    const normalizedNewEmail = db.identityService.normalizeEmail(req.body.new_email);
    const currentNormalized = db.identityService.normalizeEmail(user.email ?? '');
    if (normalizedNewEmail === currentNormalized) {
      return res.status(400).json({
        success: false,
        error: { code: 'EMAIL_UNCHANGED', message: 'Enter a different email address.' },
      });
    }

    if (await db.identityService.isEmailClaimedByAnotherUser(user.id, normalizedNewEmail)) {
      return res.status(409).json({
        success: false,
        error: { code: 'EMAIL_ALREADY_IN_USE', message: 'This email is already associated with another account.' },
      });
    }

    const allowance = await db.mailerService.checkSendAllowance(normalizedNewEmail);
    if (!allowance.allowed) {
      res.setHeader('Retry-After', String(allowance.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        error: {
          code: 'EMAIL_RATE_LIMITED',
          message: 'Too many email requests. Please try again later.',
          retry_after_seconds: allowance.retryAfterSeconds,
        },
      });
    }

    const siweNonce = randomUUID().replace(/-/g, '');
    const expiresAtIso = new Date(Date.now() + 10 * 60_000).toISOString();
    const siweMessage = [
      'JuanDerQuest Email Migration',
      `Account: ${user.id}`,
      `Wallet: ${walletAddress}`,
      `From: ${user.email ?? 'none'}`,
      `To: ${normalizedNewEmail}`,
      `Nonce: ${siweNonce}`,
      `Expires: ${expiresAtIso}`,
    ].join('\n');

    const challenge = await db.challengeService.createChallenge({
      purpose: 'email_change',
      targetIdentifier: normalizedNewEmail,
      boundUserId: user.id,
      ttlSeconds: 600,
      maxAttempts: 5,
      metadata: {
        old_email: user.email ?? '',
        wallet_address: walletAddress,
        siwe_nonce: siweNonce,
        siwe_message: siweMessage,
      },
    });

    await db.mailerService.queueAuthEmail({
      id: randomUUID(),
      recipientEmail: normalizedNewEmail,
      templateType: 'email_change_otp',
      code: challenge.code,
    });

    return res.status(200).json({
      success: true,
      data: {
        challenge_id: challenge.challengeId,
        new_email: normalizedNewEmail,
        wallet_address: walletAddress,
        siwe_message: siweMessage,
        expires_at: challenge.expiresAt.toISOString(),
      },
    });
  },
);

const emailChangeConfirmSchema = z.object({
  body: z.object({
    challenge_id: z.string().trim().min(1),
    otp_code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'A 6-digit verification code is required'),
    wallet_signature: z.string().trim().min(1),
  }),
});

router.post(
  '/auth/email/change/confirm',
  rateLimit({ policyId: 'auth:email-change-confirm', windowMs: 60_000, max: 10 }),
  authenticateToken,
  validateRequest(emailChangeConfirmSchema),
  async (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const user = db.usersRepo.getPool() ? await db.usersRepo.findById(req.user!.id) : db.findUserById(req.user!.id);
    if (!user) {
      return res.status(404).json({
        success: false,
        error: { code: 'USER_NOT_FOUND', message: 'Traveler account not found.' },
      });
    }

    const walletAddress = user.wallet_address?.trim() || null;
    if (!walletAddress) {
      return res.status(403).json({
        success: false,
        error: {
          code: 'WALLET_REQUIRED_FOR_EMAIL_CHANGE',
          message: 'Connect a blockchain wallet before changing your email.',
        },
      });
    }

    const activeChallenge = await db.challengeService.findActiveChallengeById(
      req.body.challenge_id,
      'email_change',
      user.id,
    );
    const storedSiweMessage =
      activeChallenge && activeChallenge.metadata && typeof activeChallenge.metadata.siwe_message === 'string'
        ? activeChallenge.metadata.siwe_message
        : null;
    if (!activeChallenge || !storedSiweMessage) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_OR_EXPIRED_CHALLENGE', message: 'Verification challenge is invalid or expired.' },
      });
    }

    const requireSignature = env.WALLET_AUTH_MODE === 'signature' || !env.ALLOW_INSECURE_LOCAL_WALLET_AUTH;
    if (requireSignature) {
      try {
        const recovered = getAddress(verifyMessage(storedSiweMessage, req.body.wallet_signature));
        if (recovered !== getAddress(walletAddress)) {
          throw new Error('Wallet address mismatch');
        }
      } catch {
        return res.status(401).json({
          success: false,
          error: { code: 'INVALID_WALLET_SIGNATURE', message: 'The wallet signature could not be verified.' },
        });
      }
    }

    const consumed = await db.challengeService.consumeChallengeById({
      challengeId: req.body.challenge_id,
      purpose: 'email_change',
      code: req.body.otp_code,
      boundUserId: user.id,
    });
    if (!consumed.valid || !consumed.targetIdentifier) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_OR_EXPIRED_CHALLENGE', message: 'Verification code is invalid or expired.' },
      });
    }

    let migration: { oldEmail: string; newEmail: string; googleUnlinked: boolean };
    try {
      migration = await db.identityService.migrateEmailTransaction({
        userId: user.id,
        newEmail: consumed.targetIdentifier,
        walletAddress,
        ipAddress: req.ip ?? null,
      });
    } catch (err: any) {
      if (err?.code === 'EMAIL_ALREADY_IN_USE') {
        return res.status(409).json({
          success: false,
          error: { code: 'EMAIL_ALREADY_IN_USE', message: 'This email is already associated with another account.' },
        });
      }
      if (err?.code === 'WALLET_REQUIRED_FOR_EMAIL_CHANGE') {
        return res.status(403).json({
          success: false,
          error: {
            code: 'WALLET_REQUIRED_FOR_EMAIL_CHANGE',
            message: 'Connect a blockchain wallet before changing your email.',
          },
        });
      }
      throw err;
    }

    const memUser = db.users.find((u) => u.id === user.id);
    if (memUser) memUser.email = migration.newEmail;

    await db.bumpSessionEpoch(user.id);
    invalidateSessionScopeCache(user.id);

    const updatedUser =
      (db.usersRepo.getPool() ? await db.usersRepo.findById(user.id) : db.findUserById(user.id)) ?? user;
    const token = issueToken(updatedUser);
    setSessionCookie(res, token, false);

    if (migration.oldEmail && !db.identityService.isPlaceholderEmail(migration.oldEmail)) {
      try {
        await db.mailerService.queueAuthEmail({
          id: randomUUID(),
          recipientEmail: migration.oldEmail,
          templateType: 'email_changed_alert',
        });
      } catch {
        // Best-effort security alert; never fail or roll back a committed migration.
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        token,
        user: updatedUser,
        google_unlinked: migration.googleUnlinked,
        message: 'Email updated successfully.',
      },
    });
  },
);

const loginSchema = z.object({
  body: z.object({
    seed_id: z.string().trim().min(1).max(100),
  }),
});

router.post(
  '/auth/demo-login',
  rateLimit({ policyId: 'auth:demo-login', windowMs: 60_000, max: 20 }),
  validateRequest(loginSchema),
  async (req, res) => {
    if (!env.ALLOW_DEMO_LOGIN || (env.NODE_ENV === 'production' && !env.ALPHA_WALLET_SIMULATION_ENABLED)) {
      return res.status(403).json({
        success: false,
        error: {
          code: 'DEMO_LOGIN_DISABLED',
          message: 'Demo login is disabled for this environment.',
        },
      });
    }

    const { seed_id } = req.body;
    let user;
    try {
      // Never issue a JWT for a process-local seed when protected routes read
      // identities from PostgreSQL. A missing durable seed is not a login.
      user = db.usersRepo.getPool() ? await db.findUserBySeedDurable(seed_id) : db.findUserBySeed(seed_id);
    } catch {
      return res.status(503).json({
        success: false,
        error: {
          code: 'STORAGE_UNAVAILABLE',
          message: 'Durable user storage is unavailable. Please try again later.',
        },
      });
    }

    // Production hardening (2026-10-17 incident): demo login must never create accounts
    // or hand out privileged sessions there, even when the flag is switched on for a
    // presentation. Development keeps the canonical auto-provisioned demo users.
    const isProduction = env.NODE_ENV === 'production';

    if (!user && !isProduction && (seed_id === 'user-1' || seed_id === 'admin-1')) {
      try {
        if (seed_id === 'user-1') {
          user = await db.findOrCreateUserDurable({
            id: '11111111-1111-1111-1111-111111111111',
            seed_id: 'user-1',
            display_name: 'Juan Dela Cruz',
            email: 'juan@juanderquest.ph',
            avatar_url: 'https://api.dicebear.com/7.x/avataaars/svg?seed=Juan',
            role: 'user',
            demo_points: 100,
            scout_reputation: 250,
            is_public: true,
            handle: 'juandelacruz',
            bio: 'Pangasinan explorer & cultural heritage scout.',
            status_text: 'Exploring Hundred Islands & Bolinao ðŸŒŠ',
          });
        } else if (seed_id === 'admin-1') {
          user = await db.findOrCreateUserDurable({
            id: '22222222-2222-2222-2222-222222222222',
            seed_id: 'admin-1',
            display_name: 'Tourism Officer Admin',
            email: 'admin@pangasinan.gov.ph',
            avatar_url: 'https://api.dicebear.com/7.x/avataaars/svg?seed=Admin',
            role: 'admin',
            demo_points: 0,
            scout_reputation: 1000,
            is_public: false,
          });
        }
      } catch (err) {
        log.warn('[auth] Auto-provision of canonical demo user failed:', { error: err });
      }
    }

    if (!user) {
      return res.status(404).json({
        success: false,
        error: {
          code: 'NOT_FOUND',
          message: `Seed user with ID '${seed_id}' not found.`,
        },
      });
    }

    // Plan 133 §1.5: in production only flagged test travelers, even if the flag is switched on by mistake.
    if (isProduction && (user.role !== 'user' || !user.is_test)) {
      return res.status(403).json({
        success: false,
        error: {
          code: 'DEMO_LOGIN_RESERVED',
          message: 'Demo login is limited to traveler accounts.',
        },
      });
    }

    if (rejectIfSuspended(res, user)) return;

    const token = signSessionToken(user);
    setSessionCookie(res, token, false);

    return res.status(200).json({
      success: true,
      data: {
        token,
        user,
      },
    });
  },
);

const simulatedWalletLoginSchema = z.object({
  body: z.object({
    username: z.string().min(2, 'Username must be at least 2 characters'),
    password: z.string().min(2, 'Password must be at least 2 characters'),
  }),
});

// These IDs belong to deterministic development/demo fixtures, not accounts
// created through simulated login. Never let a public username claim them.
const reservedSimulatedSeeds = new Set([
  'user-1',
  'user-2',
  'user-3',
  'admin-1',
  'coastal',
  'maya',
  'pao',
  'user-coastal',
  'user-maya',
  'user-pao',
]);

router.post(
  '/auth/simulated-wallet-login',
  rateLimit({ policyId: 'auth:simulated-wallet-login', windowMs: 60_000, max: 20 }),
  validateRequest(simulatedWalletLoginSchema),
  async (req, res) => {
    if (env.NODE_ENV === 'production' || (env.NODE_ENV !== 'test' && !env.ALLOW_INSECURE_LOCAL_WALLET_AUTH))
      return res.status(403).json({
        success: false,
        error: {
          code: 'SIMULATED_LOGIN_DISABLED',
          message: 'Simulated login is unavailable on this server. Connect a wallet instead.',
        },
      });
    const { username } = req.body;
    const cleanUsername = username.trim();
    const seedId = `user-${cleanUsername.toLowerCase().replace(/[^a-z0-9]/g, '-')}`;

    if (reservedSimulatedSeeds.has(cleanUsername.toLowerCase()) || reservedSimulatedSeeds.has(seedId)) {
      return res.status(403).json({
        success: false,
        error: {
          code: 'SIMULATED_LOGIN_RESERVED',
          message: 'Simulated login is unavailable on this server. Connect a wallet instead.',
        },
      });
    }

    // Passwordless by design: anyone who knows a simulated username can enter
    // that simulated account. Never expose this route on a public host.
    let user = db.usersRepo.getPool() ? await db.findUserBySeedDurable(seedId) : db.findUserBySeed(seedId);

    if (user && (user.role !== 'user' || Boolean(user.is_test))) {
      return res.status(403).json({
        success: false,
        error: {
          code: 'SIMULATED_LOGIN_RESERVED',
          message: 'Simulated login is unavailable on this server. Connect a wallet instead.',
        },
      });
    }
    if (rejectIfSuspended(res, user)) return;

    if (!user) {
      try {
        user = await db.findOrCreateUserDurable({
          seed_id: seedId,
          display_name: cleanUsername,
          email: `${cleanUsername.toLowerCase().replace(/[^a-z0-9]/g, '')}@juanderquest.local`,
          avatar_url: `https://api.dicebear.com/7.x/avataaars/svg?seed=${encodeURIComponent(cleanUsername)}`,
          role: 'user',
          demo_points: 100,
          mjdq_balance: 100000,
          jdq_governance_balance: 15,
          scout_reputation: 250,
          is_public: false,
          handle: null,
          bio: null,
          status_text: null,
        });

        db.ledger.push({
          id: `ledg_welcome_${Date.now()}`,
          user_id: user.id,
          entry_type: 'poa_reward',
          mjdq_delta: 100000,
          jdq_delta: 15,
          burned_mjdq: 0,
          description: 'MetaMask Starter Pack: 100,000 mJDQ + 15 JDQ + 250 Scout Rep',
          created_at: new Date().toISOString(),
        });
      } catch (err) {
        log.error('[auth] durable user creation failed in simulated login:', { error: err });
        return res.status(503).json({
          success: false,
          error: {
            code: 'STORAGE_UNAVAILABLE',
            message: 'Durable user storage is unavailable. Please try again later.',
          },
        });
      }
    }

    const token = signSessionToken(user);
    setSessionCookie(res, token, false);

    const simulatedAddress = `0x${Array.from({ length: 40 }, () => Math.floor(Math.random() * 16).toString(16)).join('')}`;

    return res.status(200).json({
      success: true,
      data: {
        token,
        user,
        simulated_wallet_address: simulatedAddress,
        message: 'Simulated MetaMask Wallet Connected Successfully! Starter Demo Pack Credited.',
      },
    });
  },
);

router.post('/auth/session/upgrade', authenticateToken, async (req: AuthRequest, res: Response) => {
  if (!req.headers.authorization)
    return res
      .status(400)
      .json({ success: false, error: { code: 'BEARER_REQUIRED', message: 'A legacy bearer session is required.' } });
  try {
    const user = db.usersRepo.getPool() ? await db.usersRepo.findById(req.user!.id) : db.findUserById(req.user!.id);
    if (!user)
      return res
        .status(401)
        .json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Session account no longer exists.' } });
    const rememberMe = req.body?.remember_me === true;
    setSessionCookie(res, issueToken(user, rememberMe), rememberMe);
    return res.json({ success: true, data: user });
  } catch {
    return res
      .status(503)
      .json({ success: false, error: { code: 'DATABASE_OUTAGE', message: 'Session could not be upgraded.' } });
  }
});

router.post('/auth/logout', (_req, res) => {
  clearSessionCookie(res);
  return res.json({ success: true });
});

// DELETE /me — Plan 133 §2.2: self-service account deletion (Play Store). Anonymizes the account,
// removes every sign-in method, session and device, and ends all sessions at once.
router.delete(
  '/me',
  authenticateToken,
  rateLimit({ policyId: 'auth:delete-account', windowMs: 60 * 60_000, max: 3, keyStrategy: 'actor' }),
  validateRequest(z.object({ body: z.object({ confirm: z.literal('DELETE') }) })),
  async (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const userId = req.user!.id;
    if (req.user!.role !== 'user') {
      return res.status(409).json({
        success: false,
        error: {
          code: 'STAFF_ACCOUNT',
          message: 'Admin accounts are removed by another admin, not from the app.',
        },
      });
    }
    try {
      const pool = db.usersRepo.getPool();
      if (pool) {
        if (!(await deleteAccount(pool, userId))) {
          return res
            .status(404)
            .json({ success: false, error: { code: 'USER_NOT_FOUND', message: 'Account no longer exists.' } });
        }
        const fresh = await db.usersRepo.findById(userId);
        const memIdx = db.users.findIndex((u) => u.id === userId);
        if (fresh && memIdx >= 0) db.users[memIdx] = fresh;
      } else {
        const user = db.findUserById(userId);
        if (!user) {
          return res
            .status(404)
            .json({ success: false, error: { code: 'USER_NOT_FOUND', message: 'Account no longer exists.' } });
        }
        Object.assign(user, {
          display_name: DELETED_DISPLAY_NAME,
          email: deletedEmailFor(userId),
          avatar_url: '',
          handle: undefined,
          bio: undefined,
          wallet_address: null,
          is_public: false,
          suspended_at: new Date().toISOString(),
          session_epoch: (user.session_epoch ?? 0) + 1,
        });
      }
      invalidateSessionScopeCache(userId);
      clearSessionCookie(res);
      return res.status(200).json({ success: true, data: { deleted: true } });
    } catch (err) {
      log.error('[auth] account deletion error:', { error: err });
      return res.status(503).json({
        success: false,
        error: { code: 'STORAGE_UNAVAILABLE', message: 'Account deletion is unavailable. Please try again.' },
      });
    }
  },
);

router.post(
  ['/auth/sessions/revoke-all', '/sessions/revoke-all'],
  authenticateToken,
  async (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'private, no-store');
    try {
      const userId = req.user!.id;
      await db.bumpSessionEpoch(userId);
      invalidateSessionScopeCache(userId);
      clearSessionCookie(res);
      return res.status(200).json({
        success: true,
        data: { message: 'All active sessions have been revoked.' },
      });
    } catch (err) {
      log.error('[auth] revoke-all sessions error:', { error: err });
      return res.status(503).json({
        success: false,
        error: { code: 'DATABASE_UNAVAILABLE', message: 'Failed to revoke sessions. Please try again.' },
      });
    }
  },
);

router.get('/auth/me', authenticateToken, async (req: AuthRequest, res: Response) => {
  const userId = req.user?.id;
  let user;
  try {
    user = db.usersRepo.getPool() ? await db.usersRepo.findById(userId!) : db.findUserById(userId!);
  } catch {
    return res
      .status(503)
      .json({ success: false, error: { code: 'DATABASE_OUTAGE', message: 'Session could not be validated.' } });
  }

  if (!user) {
    clearSessionCookie(res);
    return res.status(401).json({
      success: false,
      error: {
        code: 'UNAUTHORIZED',
        message: 'Session account no longer exists.',
      },
    });
  }

  res.setHeader('Cache-Control', 'private, no-store');
  const cosmetics = (await safeCosmeticsFor([user.id])).get(user.id);
  let explorerXp = 0;
  const pool = db.usersRepo.getPool();
  if (pool) {
    const { rows } = await pool.query<{ explorer_xp: string | number }>(
      'SELECT explorer_xp FROM progression_totals WHERE user_id = $1',
      [user.id],
    );
    explorerXp = Number(rows[0]?.explorer_xp ?? 0);
  }
  return res.status(200).json({
    success: true,
    data: {
      ...user,
      home_municipality: await getHomeTown(user.id),
      cosmetics: cosmetics ?? { banner: null, frame: null, title: null, nameColor: null },
      explorer: getExplorerLevel(explorerXp),
    },
  });
});

// Home town (Plan 100 WP-7): GPS-derived by default (5 distinct days in 30), with an off switch for manual selection.
router.get('/me/home-town', authenticateToken, async (req: AuthRequest, res: Response) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const state = await getHomeTownState(req.user!.id);
  return res.json({
    success: true,
    data: { ...state, options: PANGASINAN_MUNICIPALITIES },
  });
});

const homeTownSchema = z.object({ municipality: z.string().max(80).nullable() });

router.put('/me/home-town', authenticateToken, async (req: AuthRequest, res: Response) => {
  const current = await getHomeTownState(req.user!.id);
  if (current.home_town_gps) {
    return res.status(409).json({
      success: false,
      error: {
        code: 'GPS_HOME_TOWN_ENABLED',
        message: 'Turn off GPS home town in Settings before choosing manually.',
      },
    });
  }
  const parsed = homeTownSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'municipality must be a town name or null.' },
    });
  }
  const raw = parsed.data.municipality;
  const town = raw === null || raw.trim() === '' ? null : canonicalTown(raw);
  if (town === undefined) {
    return res
      .status(400)
      .json({ success: false, error: { code: 'UNKNOWN_TOWN', message: 'Choose a town in Pangasinan.' } });
  }
  await setHomeTown(req.user!.id, town, 'manual');
  return res.json({
    success: true,
    data: { home_municipality: town, home_town_source: 'manual', home_town_gps: false },
  });
});

const homeTownGpsSchema = z.object({ enabled: z.boolean() });

router.put('/me/home-town/gps', authenticateToken, async (req: AuthRequest, res: Response) => {
  const parsed = homeTownGpsSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'enabled must be a boolean.' },
    });
  }
  const state = await setHomeTownGps(req.user!.id, parsed.data.enabled);
  return res.json({ success: true, data: state });
});

const sightingSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracy: z.number().min(0),
  is_mocked: z.boolean().optional().default(false),
});

router.post('/me/home-town/sighting', authenticateToken, async (req: AuthRequest, res: Response) => {
  const parsed = sightingSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Invalid location sighting payload.' },
    });
  }
  const result = await recordHomeTownSighting(req.user!.id, parsed.data);
  return res.json({ success: true, data: result });
});

// First-run tutorials (owner 2026-11-04): which ones this account has seen, so
// each shows once per account, even after clearing app data or on a new phone.
const TUTORIAL_KEY = /^[a-z0-9_]{1,40}$/;
const memoryTutorials = new Map<string, Record<string, string>>();

async function tutorialsSeen(userId: string): Promise<Record<string, string>> {
  const pool = getPool();
  if (!pool) return { ...(memoryTutorials.get(userId) ?? {}) };
  const { rows } = await pool.query<{ tutorials_seen: Record<string, string> | null }>(
    'SELECT tutorials_seen FROM users WHERE id = $1',
    [userId],
  );
  return rows[0]?.tutorials_seen ?? {};
}

router.get('/me/tutorials', authenticateToken, async (req: AuthRequest, res: Response) => {
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({ success: true, data: { seen: await tutorialsSeen(req.user!.id) } });
});

router.post('/me/tutorials/:key/seen', authenticateToken, async (req: AuthRequest, res: Response) => {
  const key = req.params.key;
  if (!TUTORIAL_KEY.test(key)) {
    return res
      .status(400)
      .json({ success: false, error: { code: 'INVALID_TUTORIAL_KEY', message: 'Unknown tutorial.' } });
  }
  const userId = req.user!.id;
  const seen = await tutorialsSeen(userId);
  // The first time counts; seeing it again keeps the original time.
  if (!seen[key]) {
    seen[key] = new Date().toISOString();
    const pool = getPool();
    if (pool) {
      await pool.query('UPDATE users SET tutorials_seen = $2::jsonb WHERE id = $1', [userId, JSON.stringify(seen)]);
    } else {
      memoryTutorials.set(userId, seen);
    }
  }
  return res.json({ success: true, data: { seen } });
});

// Plan 129 WP-2: issue a 30s single-use WebSocket ticket for cookie-authed web clients.
router.post(
  '/auth/ws-ticket',
  authenticateToken,
  rateLimit({ policyId: 'auth-ws-ticket', windowMs: 60_000, max: 60, keyStrategy: 'actor' }),
  (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const { ticket, expiresInMs } = issueWsTicket(req.user!.id, req.user!.sep ?? 0);
    return res.status(200).json({
      success: true,
      data: {
        ticket,
        expires_in_ms: expiresInMs,
      },
    });
  },
);

forwardAsyncRouteErrors(router);

export default router;

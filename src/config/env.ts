import dotenv from 'dotenv';
import { bool, cleanEnv, str, port, num } from 'envalid';
import { existsSync } from 'fs';
import { join } from 'path';
import { validateAndParseCorsOrigin } from './cors.js';

// JDQ_ENV selects an explicit profile file (`.env.dev`, `.env.prod`, ...).
// Profiles never fall back to the default `.env`, so switching to the
// production profile cannot silently inherit development credentials.
const requestedProfile = process.env.JDQ_ENV?.trim();
if (requestedProfile) {
  if (!/^[A-Za-z0-9_-]+$/.test(requestedProfile)) {
    throw new Error(`JDQ_ENV must be a simple profile name (letters, digits, "-", "_"), got "${requestedProfile}".`);
  }
  const profileFile = join(__dirname, '..', '..', `.env.${requestedProfile}`);
  if (!existsSync(profileFile)) {
    throw new Error(
      `JDQ_ENV=${requestedProfile} requires ${profileFile}, but it does not exist. Refusing to fall back to .env.`,
    );
  }
  dotenv.config({ path: profileFile });
} else {
  dotenv.config();
}

export const insecureLocalWalletAuthForbidden = (profile: string | undefined, nodeEnv: string, enabled: boolean) =>
  enabled && (nodeEnv === 'production' || profile === 'prod');

const isLocalRuntime = process.env.NODE_ENV !== 'production';

export function questFundingEnabledByDefault(profile = requestedProfile, nodeEnv = process.env.NODE_ENV): boolean {
  if (nodeEnv === 'production') return false;
  if (!profile) return true; // Unprofiled local development.
  return ['dev', 'development', 'test', 'local'].includes(profile.trim().toLowerCase());
}

const rawEnv = cleanEnv(process.env, {
  PORT: port({ default: process.env.NODE_ENV === 'production' ? 4000 : 4100 }),
  HOST: str({ default: '127.0.0.1' }),
  NODE_ENV: str({ choices: ['development', 'test', 'production'], default: 'development' }),
  DATABASE_URL: str({ default: 'postgres://postgres:postgres@localhost:5432/juanderquest' }),
  // Restricted runtime uses verify; owner-only db-migrate applies DDL first.
  DB_MIGRATION_MODE: str({ choices: ['apply', 'verify'], default: 'apply' }),
  // Local development/test keeps the prototype fallback; production always fails closed.
  ALLOW_IN_MEMORY_FALLBACK: bool({ default: isLocalRuntime }),
  // Prototype fixtures are local-only and can never be enabled in production.
  SEED_DEVELOPMENT_DATA: bool({ default: isLocalRuntime }),
  // Fail fast in production when the real secret is missing; dev/test get a throwaway default.
  JWT_SECRET:
    process.env.NODE_ENV === 'production' ? str() : str({ default: 'dev_only_jwt_secret_do_not_use_in_production' }),
  CORS_ORIGIN: process.env.NODE_ENV === 'production' ? str() : str({ default: '*' }),
  WALLET_AUTH_MODE: str({
    choices: ['local', 'signature'],
    default: process.env.NODE_ENV === 'test' ? 'local' : 'signature',
  }),
  ALLOW_INSECURE_LOCAL_WALLET_AUTH: bool({ default: false }),
  // Deprecated physical marker-code proof path. Tests keep parity; every other
  // runtime must explicitly opt in and production refuses it outright.
  ALLOW_LEGACY_MARKER_PROOF: bool({ default: process.env.NODE_ENV === 'test' }),
  // Demo accounts include an admin fixture; never enable them by default in development.
  ALLOW_DEMO_LOGIN: bool({ default: process.env.NODE_ENV === 'test' }),
  GUEST_LOGIN_ENABLED: bool({ default: false }),
  // Plan 67: OAuth web client ID for Google Identity Services. Empty keeps Google sign-in unavailable.
  GOOGLE_CLIENT_ID: str({ default: '' }),
  // Sign everyone out: session tokens issued before this ISO time are rejected. Empty = no cutoff.
  SESSIONS_VALID_AFTER: str({ default: '' }),
  ALPHA_WALLET_SIMULATION_ENABLED: bool({ default: false }),
  // Merchant offers in the prototype migrations are fixtures, not live deals.
  MARKETPLACE_ENABLED: bool({ default: isLocalRuntime }),
  // Only explicit local profiles or unprofiled local development enable the
  // prototype by default; named deployment profiles stay closed even if a
  // legacy profile file accidentally says NODE_ENV=development.
  QUEST_FUNDING_ENABLED: bool({ default: questFundingEnabledByDefault() }),
  SPOT_PHOTO_STORAGE: str({ choices: ['local', 'azure', 'r2'], default: 'local' }),
  // Plan 128.4: Cloudflare R2 (S3-compatible). Secrets come from the operator's private env file.
  R2_ENDPOINT: str({ default: '' }),
  R2_ACCESS_KEY_ID: str({ default: '' }),
  R2_SECRET_ACCESS_KEY: str({ default: '' }),
  R2_BUCKET: str({ default: 'jdq-media' }),
  R2_PUBLIC_BASE_URL: str({ default: '' }),
  // Redirect old /api/v1/uploads/spot-photos/<file> links to R2 once those files are copied there.
  R2_LEGACY_UPLOAD_REDIRECT: bool({ default: false }),
  AZURE_STORAGE_CONNECTION_STRING: str({ default: '' }),
  AZURE_STORAGE_CONTAINER_NAME: str({ default: 'spot-photos' }),
  LOCAL_UPLOAD_DIR: str({ default: 'uploads/spot-photos' }),
  VALHALLA_URL: str({ default: 'http://127.0.0.1:8002' }),
  VALHALLA_COVERAGE_BBOX: str({ default: '119.70,15.65,121.05,16.55' }),
  VALHALLA_COVERAGE_LABEL: str({ default: 'Pangasinan' }),
  // Trail NIM is optional; credentials are read only from the private key file.
  NIM_BASE_URL: str({ default: 'https://integrate.api.nvidia.com/v1' }),
  NIM_MODEL: str({ default: 'nvidia/nemotron-3.5-lightning-30b-a3b' }),
  // Hosted cuOpt is evaluation-only; an owner must opt in explicitly.
  TRAILS_CUOPT_ENABLED: bool({ default: false }),
  PROGRESSION_ENABLED: bool({ default: true }),
  PROGRESSION_EMIT_OUTBOX_ENABLED: bool({ default: true }),
  PROGRESSION_OUTBOX_WORKER_ENABLED: bool({ default: false }),
  PROGRESSION_OUTBOX_WORKER_INTERVAL_MS: num({ default: 5000 }),
  PROGRESSION_OUTBOX_WORKER_BATCH_SIZE: num({ default: 20 }),
  JUANCHOICE_ENABLED: bool({ default: false }),
  JUANCHOICE_WRITES_ENABLED: bool({ default: false }),
  JUANCHOICE_BATCH_WRITES_ENABLED: bool({ default: false }),
  JUANCHOICE_PROMOTION_ENABLED: bool({ default: false }),
  JUANCHOICE_ECONOMY_ENABLED: bool({ default: false }),
  // Plan 65 quadratic vote boosts (in-app points only); separate from the quarantined budget economy.
  JUANCHOICE_BOOSTS_ENABLED: bool({ default: false }),
  JUANCHOICE_FINALIZER_WORKER_ENABLED: bool({ default: false }),
  // Plan 116 §6.5 daily retention job (src/jobs/retention.ts).
  RETENTION_JOB_ENABLED: bool({ default: false }),
  RETENTION_DRY_RUN: bool({ default: false }),
  // Plan 117 WP-3 suspicious activity scanner (src/jobs/risk-scan.ts).
  RISK_SCAN_ENABLED: bool({ default: false }),
  JUANCHOICE_FINALIZER_INTERVAL_MS: num({ default: 30000 }),
  JUANCHOICE_SCHEDULER_ENABLED: bool({ default: false }),
  JUANCHOICE_SCHEDULER_INTERVAL_MS: num({ default: 60000 }),
  JUANCHOICE_SCHEDULER_BATCH_SIZE: num({ default: 20 }),
  JUANCHOICE_PRESENTATION_MODE: bool({ default: false }),
  JUANCHOICE_PRESENTATION_CAMPAIGN_ID: str({ default: '' }),
  JUANCHOICE_PRESENTATION_DB_NAME: str({ default: '' }),
  JDQ_PRESENTATION_PROFILE: str({ default: 'local' }),
  PUSH_ENABLED: bool({ default: false }),
  FCM_SERVICE_ACCOUNT_FILE: str({ default: '' }),
  PLAZA_STANDINGS_INTERVAL_MS: num({ default: 300000 }),
  PUSH_DISPATCH_INTERVAL_MS: num({ default: 30000 }),
  CHAIN_ID: num({ default: 80002 }),
  CHAIN_RPC_URLS: str({ default: 'https://polygon-amoy-bor-rpc.publicnode.com,https://polygon-amoy.drpc.org' }),
  CHAIN_TOKEN_ADDRESS: str({ default: '0x575c4B5b2E046AcCb003ba852dF185126d6197b9' }),
  CHAIN_DISTRIBUTOR_ADDRESS: str({ default: '0x3542402bcB93e142437779EEEa9e16D7163854ce' }),
  CHAIN_BADGE_ADDRESS: str({ default: '0xC9b1Cc4f980edf71daCa182944ECb67E494B3E9b' }),
  CHAIN_CONFIRMATIONS: num({ default: 64 }),
  CHAIN_START_BLOCK: num({ default: 50776900 }),
  CHAIN_OVERVIEW_CACHE_SECONDS: num({ default: 60 }),
  CHAIN_LOW_BALANCE_CHECK_MINUTES: num({ default: 10 }),
  CHAIN_ALERTS_ENABLED: bool({ default: false }),
  // Plan 50: mint earned achievements as soulbound badges. The issuer key is
  // read from this file path at runtime; never put the key itself in env.
  CHAIN_BADGE_MINTING_ENABLED: bool({ default: false }),
  CHAIN_ISSUER_KEY_FILE: str({ default: '' }),
  CHAIN_BADGE_MINT_INTERVAL_SECONDS: num({ default: 30 }),
  CHAIN_BADGE_MAX_ATTEMPTS: num({ default: 5 }),
  PUBLIC_API_BASE: str({ default: 'https://api.juanderquest.app' }),
});

const flagOverrides: Record<string, any> = {};

// The proxy intentionally supports scoped test overrides; cleanEnv's readonly
// type does not describe that existing runtime behavior.
type MutableEnv = { -readonly [K in keyof typeof rawEnv]: (typeof rawEnv)[K] };
export const env: MutableEnv = new Proxy({} as any, {
  get(_target, prop: string) {
    if (prop in flagOverrides) {
      return flagOverrides[prop];
    }
    return (rawEnv as any)[prop];
  },
  set(_target, prop: string, value) {
    flagOverrides[prop] = value;
    return true;
  },
  has(_target, prop: string) {
    return prop in flagOverrides || prop in rawEnv;
  },
  ownKeys(_target) {
    return Reflect.ownKeys(rawEnv);
  },
  getOwnPropertyDescriptor(_target, prop) {
    return {
      enumerable: true,
      configurable: true,
      writable: true,
      value: (env as any)[prop],
    };
  },
});

if (env.NODE_ENV === 'production' && env.WALLET_AUTH_MODE === 'local') {
  throw new Error('Production requires signature wallet authentication');
}

if (env.NODE_ENV === 'development' && env.PORT === 4000) {
  throw new Error('Port 4000 is reserved for the public alpha API. Use development port 4100.');
}

if (env.NODE_ENV === 'production' && env.ALLOW_IN_MEMORY_FALLBACK) {
  throw new Error('ALLOW_IN_MEMORY_FALLBACK cannot be enabled in production');
}

if (env.NODE_ENV === 'production' && env.ALLOW_LEGACY_MARKER_PROOF) {
  throw new Error('ALLOW_LEGACY_MARKER_PROOF cannot be enabled in production');
}

if (insecureLocalWalletAuthForbidden(requestedProfile, env.NODE_ENV, env.ALLOW_INSECURE_LOCAL_WALLET_AUTH)) {
  throw new Error('ALLOW_INSECURE_LOCAL_WALLET_AUTH cannot be enabled in production or the prod profile');
}

if (env.NODE_ENV === 'production' && env.SEED_DEVELOPMENT_DATA) {
  throw new Error('SEED_DEVELOPMENT_DATA cannot be enabled in production');
}

if (env.SPOT_PHOTO_STORAGE === 'azure' && !env.AZURE_STORAGE_CONNECTION_STRING) {
  throw new Error('AZURE_STORAGE_CONNECTION_STRING is required when SPOT_PHOTO_STORAGE=azure');
}

if (env.SPOT_PHOTO_STORAGE === 'r2') {
  const missing = (['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_PUBLIC_BASE_URL'] as const).filter(
    (key) => !env[key],
  );
  if (missing.length > 0) {
    throw new Error(`${missing.join(', ')} required when SPOT_PHOTO_STORAGE=r2`);
  }
  if (!/^https:\/\/[^/]+/.test(env.R2_PUBLIC_BASE_URL)) {
    throw new Error('R2_PUBLIC_BASE_URL must be an https URL');
  }
}

if (!Number.isInteger(env.PROGRESSION_OUTBOX_WORKER_INTERVAL_MS) || env.PROGRESSION_OUTBOX_WORKER_INTERVAL_MS <= 0) {
  throw new Error('PROGRESSION_OUTBOX_WORKER_INTERVAL_MS must be a positive integer');
}

if (!Number.isInteger(env.PROGRESSION_OUTBOX_WORKER_BATCH_SIZE) || env.PROGRESSION_OUTBOX_WORKER_BATCH_SIZE <= 0) {
  throw new Error('PROGRESSION_OUTBOX_WORKER_BATCH_SIZE must be a positive integer');
}

if (!Number.isInteger(env.JUANCHOICE_FINALIZER_INTERVAL_MS) || env.JUANCHOICE_FINALIZER_INTERVAL_MS <= 0) {
  throw new Error('JUANCHOICE_FINALIZER_INTERVAL_MS must be a positive integer');
}

if (!Number.isInteger(env.JUANCHOICE_SCHEDULER_INTERVAL_MS) || env.JUANCHOICE_SCHEDULER_INTERVAL_MS <= 0) {
  throw new Error('JUANCHOICE_SCHEDULER_INTERVAL_MS must be a positive integer');
}
if (
  !Number.isInteger(env.JUANCHOICE_SCHEDULER_BATCH_SIZE) ||
  env.JUANCHOICE_SCHEDULER_BATCH_SIZE < 1 ||
  env.JUANCHOICE_SCHEDULER_BATCH_SIZE > 100
) {
  throw new Error('JUANCHOICE_SCHEDULER_BATCH_SIZE must be an integer from 1 to 100');
}

// Fail-closed validation for CORS_ORIGIN across environments
validateAndParseCorsOrigin(env.CORS_ORIGIN, env.NODE_ENV, env.JUANCHOICE_PRESENTATION_MODE);

// Profile safety: `prod` must never point at a development database, and
// `dev` must never seed demo fixtures into a real/alpha/presentation database.
if (requestedProfile === 'prod') {
  if (env.SEED_DEVELOPMENT_DATA) {
    throw new Error(
      'JDQ_ENV=prod forbids SEED_DEVELOPMENT_DATA=true: dummy fixtures must never load into the real UX database.',
    );
  }
  if (env.ALLOW_IN_MEMORY_FALLBACK) {
    throw new Error(
      'JDQ_ENV=prod requires ALLOW_IN_MEMORY_FALLBACK=false so the real UX always exercises durable storage.',
    );
  }
  const dbName = extractDatabaseName(env.DATABASE_URL);
  if (dbName && /(^|_)(dev|test)(_|$)/i.test(dbName)) {
    throw new Error(
      `JDQ_ENV=prod refuses development database "${dbName}". Point DATABASE_URL at the production/UX database.`,
    );
  }
}

if (requestedProfile === 'dev') {
  const dbName = extractDatabaseName(env.DATABASE_URL);
  const protectedDatabases = new Set(['juanderquest', 'juanderquest_alpha', 'juanderquest_prod']);
  if (dbName && (protectedDatabases.has(dbName) || dbName.startsWith('juanderquest_presentation'))) {
    throw new Error(
      `JDQ_ENV=dev refuses non-development database "${dbName}"; dummy fixtures must not touch it. Use a *_dev database.`,
    );
  }
}

// Local safety: a non-production run must never reach the live alpha
// database, and a development run must name its profile (JDQ_ENV=dev uses
// .env.dev) so the *_dev database guard above always applies.
const LIVE_DATABASE_PORTS = new Set(['55433']);
const LIVE_DATABASE_NAMES = new Set(['juanderquest_alpha']);

export function localRuntimeSafetyError(
  nodeEnv: string,
  profile: string | undefined,
  databaseUrl: string,
): string | null {
  if (nodeEnv === 'production') return null;
  let port = '';
  try {
    port = new URL(databaseUrl).port;
  } catch {
    /* checked by name below */
  }
  const dbName = extractDatabaseName(databaseUrl);
  if (LIVE_DATABASE_PORTS.has(port) || (dbName && LIVE_DATABASE_NAMES.has(dbName))) {
    return `NODE_ENV=${nodeEnv} refuses the live alpha database${dbName ? ` "${dbName}"` : ''}. Local runs use a *_dev database.`;
  }
  if (nodeEnv === 'development' && !profile) {
    return 'NODE_ENV=development requires JDQ_ENV (e.g. JDQ_ENV=dev, which loads .env.dev and only allows *_dev databases).';
  }
  return null;
}

const localSafetyError = localRuntimeSafetyError(env.NODE_ENV, requestedProfile, env.DATABASE_URL);
if (localSafetyError) throw new Error(localSafetyError);

export const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function extractDatabaseName(databaseUrl: string): string | null {
  try {
    const parsed = new URL(databaseUrl);
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') return null;
    const dbName = parsed.pathname.replace(/^\//, '').trim();
    return /^[a-z][a-z0-9_]*$/.test(dbName) ? dbName : null;
  } catch {
    return null;
  }
}

export function isPresentationDatabaseName(
  dbName: string,
  nodeEnv: string,
  profile: string = process.env.JDQ_PRESENTATION_PROFILE || 'local',
): boolean {
  if (dbName === 'juanderquest_presentation') return true;
  if (profile === 'public' && process.env.JDQ_TEST_HARNESS_SCOPE !== 'isolated_script_drill') {
    return false;
  }
  return (
    (nodeEnv === 'test' || process.env.JDQ_ALLOW_PRESENTATION_TEST_DB === 'true') &&
    (dbName === 'juanderquest_presentation_test' ||
      dbName.startsWith('juanderquest_presentation_test') ||
      dbName.startsWith('test_db_') ||
      dbName.startsWith('juanderquest_presentation_drill_'))
  );
}

export function validatePresentationModeConfig(targetEnv: typeof env = env): void {
  if (!targetEnv.JUANCHOICE_PRESENTATION_MODE) {
    return;
  }

  if (targetEnv.ALLOW_IN_MEMORY_FALLBACK) {
    throw new Error('JUANCHOICE_PRESENTATION_MODE cannot be enabled when ALLOW_IN_MEMORY_FALLBACK is true.');
  }

  if (targetEnv.NODE_ENV === 'production' && targetEnv.WALLET_AUTH_MODE !== 'signature') {
    throw new Error('JUANCHOICE_PRESENTATION_MODE requires signature wallet authentication in production.');
  }

  const presentationProfile = targetEnv.JDQ_PRESENTATION_PROFILE?.trim() || 'local';
  if (presentationProfile !== 'local' && presentationProfile !== 'public') {
    throw new Error('JDQ_PRESENTATION_PROFILE must be "local" or "public".');
  }

  const expectedCorsOrigin =
    presentationProfile === 'public' ? 'https://presentation.juanderquest.app' : 'http://127.0.0.1:3200';

  if (
    targetEnv.NODE_ENV === 'production' &&
    (targetEnv.HOST !== '127.0.0.1' || targetEnv.PORT !== 4200 || targetEnv.CORS_ORIGIN !== expectedCorsOrigin)
  ) {
    throw new Error(
      `JUANCHOICE_PRESENTATION_MODE in ${presentationProfile} profile requires dedicated loopback API port 4200 and web origin ${expectedCorsOrigin}.`,
    );
  }

  const campaignId = targetEnv.JUANCHOICE_PRESENTATION_CAMPAIGN_ID?.trim();
  if (!campaignId || !UUID_V4_REGEX.test(campaignId)) {
    throw new Error('JUANCHOICE_PRESENTATION_MODE requires a valid UUID for JUANCHOICE_PRESENTATION_CAMPAIGN_ID.');
  }

  const dbNameSetting = targetEnv.JUANCHOICE_PRESENTATION_DB_NAME?.trim();
  if (presentationProfile === 'public' && process.env.JDQ_TEST_HARNESS_SCOPE !== 'isolated_script_drill') {
    if (process.env.JDQ_ALLOW_PRESENTATION_TEST_DB === 'true') {
      throw new Error(
        'JDQ_ALLOW_PRESENTATION_TEST_DB is forbidden in public presentation profile outside isolated script drill harness.',
      );
    }
    if (dbNameSetting !== 'juanderquest_presentation') {
      throw new Error(
        `Public presentation profile requires canonical database "juanderquest_presentation", got "${dbNameSetting}".`,
      );
    }
  }

  if (!dbNameSetting || !isPresentationDatabaseName(dbNameSetting, targetEnv.NODE_ENV, presentationProfile)) {
    throw new Error('JUANCHOICE_PRESENTATION_MODE requires a dedicated presentation database name.');
  }

  const actualDbName = extractDatabaseName(targetEnv.DATABASE_URL);
  if (!actualDbName) {
    throw new Error(
      'JUANCHOICE_PRESENTATION_MODE: DATABASE_URL must be a valid connection string containing a database name.',
    );
  }

  if (actualDbName !== dbNameSetting) {
    throw new Error(
      `JUANCHOICE_PRESENTATION_MODE database mismatch: configured allowlist "${dbNameSetting}" does not match DATABASE_URL database "${actualDbName}".`,
    );
  }

  if (targetEnv.NODE_ENV === 'production') {
    const databaseUrl = new URL(targetEnv.DATABASE_URL);
    if (
      databaseUrl.hostname !== '127.0.0.1' ||
      databaseUrl.port !== '55434' ||
      databaseUrl.username !== 'jdq_presentation' ||
      databaseUrl.search ||
      databaseUrl.hash
    ) {
      throw new Error('JUANCHOICE_PRESENTATION_MODE requires dedicated loopback PostgreSQL on port 55434.');
    }
  }
}

if (env.CHAIN_ID !== 80002 && env.CHAIN_ID !== 84532) {
  throw new Error(`CHAIN_ID must be 80002 or 84532, got ${env.CHAIN_ID}`);
}

const ADDRESS_REGEX = /^0x[0-9a-fA-F]{40}$/;
if (!ADDRESS_REGEX.test(env.CHAIN_TOKEN_ADDRESS)) {
  throw new Error(`CHAIN_TOKEN_ADDRESS must be a valid 40-hex address, got "${env.CHAIN_TOKEN_ADDRESS}"`);
}
if (!ADDRESS_REGEX.test(env.CHAIN_DISTRIBUTOR_ADDRESS)) {
  throw new Error(`CHAIN_DISTRIBUTOR_ADDRESS must be a valid 40-hex address, got "${env.CHAIN_DISTRIBUTOR_ADDRESS}"`);
}
if (!ADDRESS_REGEX.test(env.CHAIN_BADGE_ADDRESS)) {
  throw new Error(`CHAIN_BADGE_ADDRESS must be a valid 40-hex address, got "${env.CHAIN_BADGE_ADDRESS}"`);
}

validatePresentationModeConfig(env);

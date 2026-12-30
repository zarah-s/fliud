import { Pool } from "pg";

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallet_users (
      privy_user_id TEXT PRIMARY KEY,
      stellar_address TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS linked_identity_hashes (
      privy_user_id TEXT NOT NULL REFERENCES wallet_users(privy_user_id) ON DELETE CASCADE,
      identity_type TEXT NOT NULL,
      identity_hash CHAR(64) NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (privy_user_id, identity_type, identity_hash)
    );
    CREATE INDEX IF NOT EXISTS linked_identity_hash_lookup
      ON linked_identity_hashes (identity_hash);
    CREATE TABLE IF NOT EXISTS discord_identity_directory (
      privy_user_id TEXT NOT NULL REFERENCES wallet_users(privy_user_id) ON DELETE CASCADE,
      identity_hash CHAR(64) NOT NULL,
      canonical_value TEXT NOT NULL,
      base_username TEXT NOT NULL,
      discriminator TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (privy_user_id, identity_hash)
    );
    CREATE INDEX IF NOT EXISTS discord_identity_base_username
      ON discord_identity_directory (base_username);
    CREATE INDEX IF NOT EXISTS discord_identity_canonical_value
      ON discord_identity_directory (canonical_value);
    CREATE TABLE IF NOT EXISTS indexed_deposits (
      deposit_id BIGINT PRIMARY KEY,
      identity_hash CHAR(64) NOT NULL,
      vault_address TEXT NOT NULL,
      funder_address TEXT NOT NULL,
      token_address TEXT NOT NULL,
      amount NUMERIC(38, 0) NOT NULL,
      funded_at BIGINT NOT NULL,
      refund_window BIGINT NOT NULL,
      consumed BOOLEAN NOT NULL DEFAULT false,
      last_seen_ledger BIGINT NOT NULL
    );
    ALTER TABLE indexed_deposits ADD COLUMN IF NOT EXISTS verifier_address TEXT NOT NULL DEFAULT '';
    ALTER TABLE indexed_deposits ADD COLUMN IF NOT EXISTS refunder_address TEXT;
    ALTER TABLE indexed_deposits ADD COLUMN IF NOT EXISTS reference CHAR(64) NOT NULL DEFAULT '';
    ALTER TABLE indexed_deposits ADD COLUMN IF NOT EXISTS fee_bps INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE indexed_deposits ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'funded';
    ALTER TABLE indexed_deposits ADD COLUMN IF NOT EXISTS fund_tx_hash TEXT;
    ALTER TABLE indexed_deposits ADD COLUMN IF NOT EXISTS claim_tx_hash TEXT;
    ALTER TABLE indexed_deposits ADD COLUMN IF NOT EXISTS refund_tx_hash TEXT;
    ALTER TABLE indexed_deposits ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
    ALTER TABLE indexed_deposits ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;
    ALTER TABLE indexed_deposits ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
    UPDATE indexed_deposits
       SET refunded_at = updated_at
     WHERE status = 'refunded' AND refunded_at IS NULL;
    CREATE INDEX IF NOT EXISTS indexed_deposits_identity
      ON indexed_deposits (identity_hash, consumed, funded_at DESC);
    CREATE TABLE IF NOT EXISTS proof_cache (
      privy_user_id TEXT NOT NULL REFERENCES wallet_users(privy_user_id) ON DELETE CASCADE,
      identity_type TEXT NOT NULL,
      identity_hash CHAR(64) NOT NULL,
      wallet_address TEXT NOT NULL,
      circuit_version INTEGER NOT NULL,
      vk_hash TEXT NOT NULL,
      issued_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL,
      kid TEXT,
      proof_payload TEXT NOT NULL,
      generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (privy_user_id, identity_type, identity_hash, wallet_address, circuit_version, vk_hash)
    );
    CREATE INDEX IF NOT EXISTS proof_cache_user
      ON proof_cache (privy_user_id, identity_hash, wallet_address);
    CREATE TABLE IF NOT EXISTS indexer_state (
      name TEXT PRIMARY KEY,
      cursor TEXT,
      last_ledger BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS token_metadata (
      token_address TEXT PRIMARY KEY,
      symbol TEXT,
      decimals INTEGER,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

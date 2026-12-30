import { chainEnabled, config } from "./config.js";
import { pool } from "./db.js";
import {
  eventBigInt,
  eventHex,
  getContractEvents,
  getLatestLedger,
  NotFoundError,
  normalizeTokenMetadata,
  parseContractEvent,
  readDeposit,
  readTokenMetadata,
  type DepositRecord,
} from "./stellar.js";

const INDEXER_NAME = "router_events";

type IndexerState = {
  cursor: string | null;
  lastLedger: number;
};

async function loadState(): Promise<IndexerState> {
  const result = await pool.query(
    "SELECT cursor, last_ledger::text FROM indexer_state WHERE name = $1",
    [INDEXER_NAME],
  );
  return {
    cursor: (result.rows[0]?.cursor as string | undefined) ?? null,
    lastLedger: Number(result.rows[0]?.last_ledger ?? 0),
  };
}

async function saveState(
  state: IndexerState,
  cursor: string | null,
): Promise<void> {
  await pool.query(
    `INSERT INTO indexer_state (name, cursor, last_ledger, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (name) DO UPDATE SET
       cursor = COALESCE(EXCLUDED.cursor, indexer_state.cursor),
       last_ledger = GREATEST(indexer_state.last_ledger, EXCLUDED.last_ledger),
       updated_at = now()`,
    [INDEXER_NAME, cursor, state.lastLedger],
  );
}

async function upsertDeposit(
  deposit: DepositRecord,
  ledger: number,
  status?: "funded" | "claimed" | "refunded",
  fundTxHash = "",
): Promise<void> {
  const finalStatus = status ?? (deposit.consumed ? "claimed" : "funded");
  await pool.query(
    `INSERT INTO indexed_deposits (
        deposit_id, identity_hash, vault_address, funder_address, token_address,
        amount, funded_at, refund_window, consumed, last_seen_ledger,
        verifier_address, refunder_address, reference, fee_bps, status,
        fund_tx_hash, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now())
      ON CONFLICT (deposit_id) DO UPDATE SET
        identity_hash = EXCLUDED.identity_hash,
        vault_address = EXCLUDED.vault_address,
        funder_address = EXCLUDED.funder_address,
        token_address = EXCLUDED.token_address,
        amount = EXCLUDED.amount,
        funded_at = EXCLUDED.funded_at,
        refund_window = EXCLUDED.refund_window,
        verifier_address = EXCLUDED.verifier_address,
        refunder_address = EXCLUDED.refunder_address,
        reference = EXCLUDED.reference,
        fee_bps = EXCLUDED.fee_bps,
        consumed = CASE
          WHEN indexed_deposits.status <> 'funded' THEN indexed_deposits.consumed
          ELSE EXCLUDED.consumed
        END,
        status = CASE
          WHEN indexed_deposits.status <> 'funded' THEN indexed_deposits.status
          ELSE EXCLUDED.status
        END,
        fund_tx_hash = CASE
          WHEN EXCLUDED.fund_tx_hash <> '' THEN EXCLUDED.fund_tx_hash
          ELSE indexed_deposits.fund_tx_hash
        END,
        last_seen_ledger = GREATEST(indexed_deposits.last_seen_ledger, EXCLUDED.last_seen_ledger),
        updated_at = now()`,
    [
      deposit.id.toString(),
      deposit.identityHash,
      deposit.vault,
      deposit.funder,
      deposit.token,
      deposit.amount.toString(),
      deposit.fundedAt.toString(),
      deposit.refundWindow.toString(),
      deposit.consumed || finalStatus !== "funded",
      ledger,
      deposit.verifier,
      deposit.refunder,
      deposit.reference,
      deposit.feeBps,
      finalStatus,
      fundTxHash,
    ],
  );
}

async function markConsumed(
  depositId: bigint,
  ledger: number,
  status: "claimed" | "refunded",
  txHash = "",
  ledgerClosedAt = "",
): Promise<void> {
  const closedAtMs = Date.parse(ledgerClosedAt);
  const settledAt = Number.isFinite(closedAtMs)
    ? new Date(closedAtMs).toISOString()
    : null;
  const claimedAt = status === "claimed" ? settledAt : null;
  const refundedAt = status === "refunded" ? settledAt : null;
  const result = await pool.query(
    `UPDATE indexed_deposits
        SET consumed = true,
            status = $2,
            claim_tx_hash = CASE
              WHEN $2 = 'claimed' AND $4 <> '' THEN $4
              ELSE claim_tx_hash
            END,
            refund_tx_hash = CASE
              WHEN $2 = 'refunded' AND $4 <> '' THEN $4
              ELSE refund_tx_hash
            END,
            claimed_at = CASE
              WHEN $2 = 'claimed' THEN COALESCE(claimed_at, $5::timestamptz, now())
              ELSE claimed_at
            END,
            refunded_at = CASE
              WHEN $2 = 'refunded' THEN COALESCE(refunded_at, $5::timestamptz, now())
              ELSE refunded_at
            END,
            last_seen_ledger = GREATEST(last_seen_ledger, $3),
            updated_at = now()
      WHERE deposit_id = $1`,
    [depositId.toString(), status, ledger, txHash, claimedAt ?? refundedAt],
  );
  if ((result.rowCount ?? 0) > 0) return;
  try {
    const deposit = await readDeposit(depositId);
    await upsertDeposit(deposit, ledger, status);
    if (
      (status === "claimed" && (txHash || claimedAt)) ||
      (status === "refunded" && (txHash || refundedAt))
    ) {
      await pool.query(
        `UPDATE indexed_deposits
            SET claim_tx_hash = CASE
                  WHEN $2 = 'claimed' AND $3 <> '' THEN $3
                  ELSE claim_tx_hash
                END,
                refund_tx_hash = CASE
                  WHEN $2 = 'refunded' AND $3 <> '' THEN $3
                  ELSE refund_tx_hash
                END,
                claimed_at = CASE
                  WHEN $2 = 'claimed' THEN COALESCE(claimed_at, $4::timestamptz, now())
                  ELSE claimed_at
                END,
                refunded_at = CASE
                  WHEN $2 = 'refunded' THEN COALESCE(refunded_at, $4::timestamptz, now())
                  ELSE refunded_at
                END
          WHERE deposit_id = $1`,
        [depositId.toString(), status, txHash, claimedAt ?? refundedAt],
      );
    }
  } catch (error) {
    if (error instanceof NotFoundError) return;
    throw error;
  }
}

async function processEvent(
  event: ReturnType<typeof parseContractEvent>,
): Promise<void> {
  if (!event) return;
  const { topic, data, ledger } = event;
  if (topic === "deposit_created") {
    const id = eventBigInt(data.id);
    try {
      const deposit = await readDeposit(id);
      await upsertDeposit(deposit, ledger, undefined, event.txHash);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
    return;
  }
  if (topic === "deposit_settled") {
    await markConsumed(
      eventBigInt(data.id),
      ledger,
      "claimed",
      event.txHash,
      event.ledgerClosedAt,
    );
    return;
  }
  if (topic === "deposit_refunded") {
    await markConsumed(
      eventBigInt(data.id),
      ledger,
      "refunded",
      event.txHash,
      event.ledgerClosedAt,
    );
  }
}

export async function pollIndexerOnce(): Promise<void> {
  if (!chainEnabled) return;
  const state = await loadState();
  let startLedger: number | undefined;
  if (!state.cursor) {
    if (state.lastLedger > 0) startLedger = state.lastLedger;
    else if (config.indexerStartLedger !== undefined) {
      startLedger = config.indexerStartLedger;
    } else {
      startLedger = await getLatestLedger();
    }
  }

  let cursor = state.cursor;
  let latestLedger = state.lastLedger;
  for (let page = 0; page < 50; page += 1) {
    const response = await getContractEvents({
      contractIds: [config.routerId],
      cursor: cursor ?? undefined,
      startLedger: cursor ? undefined : startLedger,
      limit: 100,
    });
    const events = response.events ?? [];
    for (const raw of events) {
      const event = parseContractEvent(raw);
      await processEvent(event);
      latestLedger = Math.max(latestLedger, raw.ledger);
    }
    const nextCursor = response.cursor || cursor;
    latestLedger = Math.max(latestLedger, response.latestLedger ?? 0);
    await saveState({ cursor: nextCursor, lastLedger: latestLedger }, nextCursor);
    cursor = nextCursor;
    startLedger = undefined;
    if (events.length < 100) break;
    if (!cursor) break;
  }
}

let timer: NodeJS.Timeout | null = null;
let polling = false;

export function startIndexer(): void {
  if (!chainEnabled) {
    console.warn(
      "inbox indexer disabled: ROUTER_ID, RPC_SOURCE_ACCOUNT, and SOROBAN_RPC_URL are required",
    );
    return;
  }
  if (timer) return;
  const run = async () => {
    if (polling) return;
    polling = true;
    try {
      await pollIndexerOnce();
    } catch (error) {
      console.warn(
        "indexer poll failed:",
        error instanceof Error ? error.message : "unknown error",
      );
    } finally {
      polling = false;
    }
  };
  void run();
  timer = setInterval(run, config.indexerPollMs);
  timer.unref();
}

export function stopIndexer(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

export async function getTokenMetadataCached(
  token: string,
): Promise<{ symbol: string | null; decimals: number | null }> {
  const result = await pool.query(
    "SELECT symbol, decimals, updated_at::text FROM token_metadata WHERE token_address = $1",
    [token],
  );
  const row = result.rows[0];
  if (row && row.symbol !== null && row.decimals !== null) {
    const cached = {
      symbol: row.symbol as string,
      decimals: Number(row.decimals),
    };
    const normalized = normalizeTokenMetadata(token, cached);
    if (normalized.symbol !== cached.symbol) {
      await pool.query(
        "UPDATE token_metadata SET symbol = $2, updated_at = now() WHERE token_address = $1",
        [token, normalized.symbol],
      );
    }
    return normalized;
  }
  const metadata = await readTokenMetadata(token);
  if (metadata.symbol !== null || metadata.decimals !== null) {
    await pool.query(
      `INSERT INTO token_metadata (token_address, symbol, decimals, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (token_address) DO UPDATE SET
         symbol = COALESCE(EXCLUDED.symbol, token_metadata.symbol),
         decimals = COALESCE(EXCLUDED.decimals, token_metadata.decimals),
         updated_at = now()`,
      [token, metadata.symbol, metadata.decimals],
    );
  }
  return metadata;
}

export { eventHex };

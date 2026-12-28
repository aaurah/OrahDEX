/**
 * Keeper Registry API
 *
 * The Keeper Registry is the identity spine of OrahDEX.
 * Keepers are wallets that register with roles and metadata.
 *
 * Roles:
 *   Trader          — standard trading, order placement
 *   LiquidityKeeper — LP provision, earns fee revenue share
 *   Relayer         — cross-chain bridge relaying, earns bridge fees
 *   OracleKeeper    — price oracle contribution (Phase 4)
 *
 * Endpoints:
 *   POST   /api/keeper/register          — register or update a Keeper
 *   GET    /api/keeper/:address          — get Keeper profile + tier + earnings
 *   GET    /api/keepers                  — list all active Keepers
 *   DELETE /api/keeper/:address          — deactivate a Keeper
 *   GET    /api/keeper/:address/roles    — check roles
 *   GET    /api/keeper/:address/earnings — cumulative fee earnings
 */

import { Router } from "express";
import { db } from "@workspace/db";
import {
  keepersTable,
  keeperEarningsTable,
  ordersTable,
  liquidityPositionsTable,
} from "@workspace/db/schema";
import { eq, and, sum, count, sql as drizzleSql, desc } from "drizzle-orm";
import { requireWalletReadProof } from "../lib/walletReadAccess.js";
import { logger } from "../lib/logger.js";
import {
  getActiveHtlcs,
  getHtlcEvents,
  getKeeperActions,
  registerRelayerKeeper,
} from "../lib/htlcWatcher.js";
import { computeKeeperReputation } from "../lib/keeperReputation.js";
import { requireAdminToken } from "../middleware/adminAuth.js";
import { requireSocialMutationAuth } from "../lib/socialMutationAuth.js";

const router = Router();
interface KeeperProfileInput {
  walletAddress: string;
  uri: string;
  displayName: string;
  avatarUrl: string;
}

function parseKeeperProfile(value: unknown): KeeperProfileInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid profile body");
  const body = value as Record<string, unknown>;
  if (typeof body.walletAddress !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(body.walletAddress.trim())) {
    throw new Error("Invalid EVM wallet");
  }
  const cleanField = (field: unknown, maxLength: number): string => {
    if (field == null) return "";
    if (typeof field !== "string") throw new Error("Invalid profile field");
    const cleaned = field.trim();
    if (cleaned.length > maxLength) throw new Error("Profile field too long");
    return cleaned;
  };
  return {
    walletAddress: body.walletAddress.trim(),
    uri: cleanField(body.uri, 2048),
    displayName: cleanField(body.displayName, 40),
    avatarUrl: cleanField(body.avatarUrl, 2048),
  };
}

// ── Volume-only tier config (mirrors v1.ts) ──────────────────────────────────
const TIER_CONFIG = [
  { tier: 3 as const, name: "Archon"   as const, feeBps: 15, discountPct: 50, threshold: 500 },
  { tier: 2 as const, name: "Elder"    as const, feeBps: 20, discountPct: 33, threshold: 50  },
  { tier: 1 as const, name: "Guardian" as const, feeBps: 25, discountPct: 17, threshold: 5   },
  { tier: 0 as const, name: "Standard" as const, feeBps: 30, discountPct: 0,  threshold: 0   },
];

async function computeKeeperTier(
  address: string,
): Promise<{ tier: 0|1|2|3; tierName: string; feeBps: number; discountPct: number }> {
  // Volume from filled orders
  let volumeBsv = 0;
  try {
    const [res] = await db.select({
      v: drizzleSql<string>`COALESCE(SUM(quantity::numeric * COALESCE(price::numeric, 0)), 0)`,
    }).from(ordersTable).where(
      and(eq(ordersTable.walletAddress, address), eq(ordersTable.status, "filled")),
    );
    volumeBsv = parseFloat(res?.v ?? "0");
  } catch { /* ignore */ }

  // Base tier from volume
  let tier = 0 as 0|1|2|3;
  for (const cfg of TIER_CONFIG) {
    if (volumeBsv >= cfg.threshold) { tier = cfg.tier; break; }
  }

  const cfg = TIER_CONFIG.find(c => c.tier === tier) ?? TIER_CONFIG[3];
  return { tier, tierName: cfg.name, feeBps: cfg.feeBps, discountPct: cfg.discountPct };
}

// ── POST /api/keeper/register ─────────────────────────────────────────────────
router.post("/keeper/register", async (req, res) => {
  try {
    const body = req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
    if (["roles", "tier", "feeBps", "discountPct", "active"].some((key) =>
      Object.prototype.hasOwnProperty.call(body, key))) {
      res.status(400).json({ error: "Keeper roles and fee tiers are assigned by OrahDEX." });
      return;
    }

    let profile: KeeperProfileInput;
    try {
      profile = parseKeeperProfile(body);
    } catch {
      res.status(400).json({ error: "Keeper profile fields are invalid or too long." });
      return;
    }

    const { walletAddress, uri, displayName, avatarUrl } = profile;
    const addr = walletAddress.trim().toLowerCase();
    const context = {
      purpose: "keeper-register",
      walletAddress: addr,
      uri,
      displayName,
      avatarUrl,
    };
    requireSocialMutationAuth(req, res, addr, "post", context);
    if (res.headersSent) return;

    const [keeper] = await db.insert(keepersTable).values({
      walletAddress: addr,
      uri,
      roles:         ["Trader"],
      displayName,
      avatarUrl,
      active:        true,
      registeredAt:  new Date(),
      updatedAt:     new Date(),
    })
    .onConflictDoUpdate({
      target: keepersTable.walletAddress,
      set: {
        uri,
        displayName,
        avatarUrl,
        updatedAt:   new Date(),
      },
    })
    .returning();

    const roles = Array.isArray(keeper?.roles) ? keeper.roles as string[] : [];
    const tierInfo = await computeKeeperTier(addr);

    logger.info({ addr, tier: tierInfo.tier }, "Keeper profile updated");

    res.json({
      success:      true,
      walletAddress: addr,
      roles,
      ...tierInfo,
      displayName:  keeper.displayName,
      avatarUrl:    keeper.avatarUrl,
      registeredAt: keeper.registeredAt,
    });
  } catch (err: any) {
    logger.error({ err: err?.message }, "POST /keeper/register failed");
    res.status(500).json({ error: "Registration failed" });
  }
});

// ── GET /api/keeper/relayer-events ────────────────────────────────────────────
// MUST be registered before /keeper/:address to avoid /:address catching it.
//
// Returns historical records with a flag that new BSV HTLC automation is paused.
//
// Query params:
//   address (optional) — auto-register caller as Relayer Keeper for notifications
//   limit   (optional) — max events to return (default 50, max 200)
//
router.get("/keeper/relayer-events", async (req, res) => {
  try {
    const address = (req.query.address as string | undefined)?.toLowerCase();
    const limit   = Math.min(200, parseInt((req.query.limit as string) ?? "50", 10) || 50);

    // Auto-register confirmed Relayer keepers for push notifications
    if (address) {
      try {
        const [row] = await db.select({ roles: keepersTable.roles })
          .from(keepersTable)
          .where(eq(keepersTable.walletAddress, address));
        const roles: string[] = Array.isArray(row?.roles) ? (row.roles as string[]) : [];
        if (roles.includes("Relayer")) registerRelayerKeeper(address);
      } catch {
        // non-fatal
      }
    }

    const active  = getActiveHtlcs();
    const events  = await getHtlcEvents(limit);
    const actions = await getKeeperActions(address, limit);

    res.json({
      settlementPaused: true,
      activeCount:   active.length,
      active,
      events,
      // keeperActions: actions for this specific keeper (if address supplied),
      //                or all recent actions (if no address supplied)
      keeperActions: actions,
      fetchedAt:     new Date().toISOString(),
    });
  } catch (err: any) {
    logger.error({ err }, "keeper/relayer-events: fetch failed");
    res.status(500).json({ error: "Failed to fetch relayer events" });
  }
});

// ── GET /api/keeper/:address ──────────────────────────────────────────────────
router.get("/keeper/:address", async (req, res) => {
  try {
    const addr = req.params.address?.toLowerCase() ?? "";
    if (!addr) { res.status(400).json({ error: "address required" }); return; }

    const [keeper] = await db.select().from(keepersTable)
      .where(eq(keepersTable.walletAddress, addr));

    const tierInfo = await computeKeeperTier(addr);

    // LP position count
    let lpCount = 0;
    try {
      const [lp] = await db.select({ c: count() }).from(liquidityPositionsTable)
        .where(and(
          eq(liquidityPositionsTable.walletAddress, addr),
          eq(liquidityPositionsTable.status, "active"),
        ));
      lpCount = lp?.c ?? 0;
    } catch { /* ignore */ }

    // Cumulative earnings
    let totalEarningsUsdt = "0";
    try {
      const [earn] = await db.select({
        total: drizzleSql<string>`COALESCE(SUM(amount::numeric), 0)`,
      }).from(keeperEarningsTable)
        .where(eq(keeperEarningsTable.walletAddress, addr));
      totalEarningsUsdt = earn?.total ?? "0";
    } catch { /* ignore */ }

    if (!keeper) {
      // Return a non-Keeper profile — still shows tier info
      res.json({
        walletAddress: addr,
        isKeeper:    false,
        active:      false,
        roles:       [],
        ...tierInfo,
        lpPositionCount: lpCount,
        totalEarningsUsdt,
      });
      return;
    }

    res.json({
      walletAddress: addr,
      isKeeper:      true,
      active:        keeper.active,
      roles:         keeper.roles,
      uri:           keeper.uri,
      displayName:   keeper.displayName,
      avatarUrl:     keeper.avatarUrl,
      registeredAt:  keeper.registeredAt,
      updatedAt:     keeper.updatedAt,
      ...tierInfo,
      lpPositionCount: lpCount,
      totalEarningsUsdt,
    });
  } catch (err: any) {
    logger.error({ err: err?.message }, "GET /keeper/:address failed");
    res.status(500).json({ error: "Failed to fetch Keeper" });
  }
});

// ── GET /api/keepers ──────────────────────────────────────────────────────────
router.get("/keepers", async (req, res) => {
  try {
    const limitN = Math.min(parseInt((req.query.limit as string) ?? "50"), 200);
    const role   = req.query.role as string | undefined;

    const keepers = await db.select().from(keepersTable)
      .where(eq(keepersTable.active, true))
      .orderBy(desc(keepersTable.registeredAt))
      .limit(limitN);

    const filtered = role
      ? keepers.filter(k => (k.roles as string[]).includes(role))
      : keepers;

    // Attach tier info for each keeper
    const result = await Promise.all(
      filtered.map(async k => {
        const tierInfo = await computeKeeperTier(
          k.walletAddress,
        );
        return {
          walletAddress: k.walletAddress,
          displayName:   k.displayName,
          avatarUrl:     k.avatarUrl,
          roles:         k.roles,
          registeredAt:  k.registeredAt,
          ...tierInfo,
        };
      }),
    );

    res.json({ keepers: result, total: result.length });
  } catch (err: any) {
    logger.error({ err: err?.message }, "GET /keepers failed");
    res.status(500).json({ error: "Failed to list Keepers" });
  }
});

// ── DELETE /api/keeper/:address ───────────────────────────────────────────────
router.delete("/keeper/:address", requireAdminToken, async (req, res) => {
  try {
    const addr = (req.params.address as string)?.toLowerCase() ?? "";
    if (!addr) { res.status(400).json({ error: "address required" }); return; }

    await db.update(keepersTable)
      .set({ active: false, updatedAt: new Date() })
      .where(eq(keepersTable.walletAddress, addr));

    res.json({ success: true, walletAddress: addr, active: false });
  } catch (err: any) {
    logger.error({ err: err?.message }, "DELETE /keeper/:address failed");
    res.status(500).json({ error: "Deactivation failed" });
  }
});

// ── GET /api/keeper/:address/roles ────────────────────────────────────────────
router.get("/keeper/:address/roles", async (req, res) => {
  try {
    const addr = req.params.address?.toLowerCase() ?? "";
    const [keeper] = await db.select({ roles: keepersTable.roles, active: keepersTable.active })
      .from(keepersTable)
      .where(eq(keepersTable.walletAddress, addr));

    const roles = keeper?.active ? (keeper.roles as string[]) : [];
    res.json({
      walletAddress: addr,
      isKeeper:      !!keeper?.active,
      roles,
      hasRole: (role: string) => roles.includes(role),
      isTrader:          roles.includes("Trader"),
      isLiquidityKeeper: roles.includes("LiquidityKeeper"),
      isRelayer:         roles.includes("Relayer"),
      isOracleKeeper:    roles.includes("OracleKeeper"),
    });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch roles" });
  }
});

// ── GET /api/keeper/:address/earnings ─────────────────────────────────────────
router.get("/keeper/:address/earnings", async (req, res) => {
  if (!requireWalletReadProof(req, res, req.params.address ?? "")) return;
  try {
    const addr   = req.params.address?.toLowerCase() ?? "";
    const limitN = Math.min(parseInt((req.query.limit as string) ?? "50"), 200);

    const rows = await db.select().from(keeperEarningsTable)
      .where(eq(keeperEarningsTable.walletAddress, addr))
      .orderBy(desc(keeperEarningsTable.earnedAt))
      .limit(limitN);

    const [totals] = await db.select({
      total: drizzleSql<string>`COALESCE(SUM(amount::numeric), 0)`,
    }).from(keeperEarningsTable)
      .where(eq(keeperEarningsTable.walletAddress, addr));

    const bySource = rows.reduce<Record<string, number>>((acc, r) => {
      acc[r.source] = (acc[r.source] ?? 0) + parseFloat(r.amount);
      return acc;
    }, {});

    res.json({
      walletAddress:    addr,
      totalUsdt:        parseFloat(totals?.total ?? "0"),
      bySource,
      recentEarnings:   rows,
    });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch earnings" });
  }
});

// ── GET /api/keeper/:address/reputation ──────────────────────────────────────
//   Deterministic reputation score for a Keeper address.
//   Scoring model and badge definitions are documented in keeperReputation.ts.
//   Computable for any address — score 0 if no keeper_actions rows exist.
//
router.get("/keeper/:address/reputation", async (req, res) => {
  try {
    const addr = req.params.address?.toLowerCase();
    if (!addr) { res.status(400).json({ error: "address required" }); return; }

    const reputation = await computeKeeperReputation(addr);
    res.json(reputation);
  } catch (err: any) {
    logger.error({ err }, "keeper/reputation: computation failed");
    res.status(500).json({ error: "Failed to compute reputation" });
  }
});

// ── GET /api/keeper/:address/actions ─────────────────────────────────────────
//   Per-keeper HTLC action history — foundation for Keeper reputation scoring.
//   Returns OBSERVED / CLAIMED / REFUNDED entries for this keeper address,
//   newest first. Query ?limit=N (max 200, default 50).
//
router.get("/keeper/:address/actions", async (req, res) => {
  if (!requireWalletReadProof(req, res, req.params.address ?? "")) return;
  try {
    const addr  = req.params.address?.toLowerCase();
    const limit = Math.min(200, parseInt((req.query.limit as string) ?? "50", 10) || 50);
    if (!addr) { res.status(400).json({ error: "address required" }); return; }

    const actions = await getKeeperActions(addr, limit);

    const summary = actions.reduce<Record<string, number>>((acc, a) => {
      acc[a.action] = (acc[a.action] ?? 0) + 1;
      return acc;
    }, {});

    res.json({
      walletAddress: addr,
      totalActions:  actions.length,
      summary,       // e.g. { OBSERVED: 14, CLAIMED: 3 }
      actions,
    });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch keeper actions" });
  }
});

export default router;

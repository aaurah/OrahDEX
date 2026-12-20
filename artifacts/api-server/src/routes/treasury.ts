import { Router, type IRouter } from "express";
import { sweepTreasury } from "../lib/treasurySweep.js";
import { resolveTreasurySweepMode } from "../lib/treasurySweepCore.js";
import { logger } from "../lib/logger.js";
import { requireAdminToken } from "../middleware/adminAuth.js";
import { canAdminSessionAccess, requiredAdminPermission } from "../middleware/adminPolicy.mjs";
import { spotKillSwitchActive } from "../lib/spotTradingFlags.mjs";

const router: IRouter = Router();

function requireTreasuryOwner(
  req: import("express").Request,
  res: import("express").Response,
  next: import("express").NextFunction,
) {
  const required = requiredAdminPermission("POST", "/treasury/sweep");
  if (!req.adminSession || !canAdminSessionAccess(req.adminSession, required)) {
    res.status(403).json({ error: "Only the owner can manage treasury sweeps." });
    return;
  }
  next();
}

// Dry-run is the default. Execution requires an explicit { execute: true } body.
router.post("/admin/treasury/sweep", requireAdminToken, requireTreasuryOwner, async (req, res) => {
  try {
    const body = req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
    const dryRunRequested = String(req.query.dryRun ?? "") === "1" || body.dryRun === true;
    const executeRequested = body.execute === true;
    const mode = resolveTreasurySweepMode(dryRunRequested, executeRequested);
    if (mode === "invalid") {
      res.status(400).json({ error: "Choose either dry-run or execution, not both." });
      return;
    }
    if (mode === "execute" && spotKillSwitchActive(process.env)) {
      res.status(503).json({
        error: "Treasury sweep execution is halted by the trading kill switch. Dry-run remains available.",
        code: "SPOT_KILL_SWITCH_ACTIVE",
      });
      return;
    }
    res.json(await sweepTreasury(mode === "dry-run"));
  } catch (error: unknown) {
    logger.warn({
      errorName: error instanceof Error ? error.name : "unknown",
    }, "treasury: manual sweep failed");
    res.status(500).json({ error: "Could not safely process the treasury sweep." });
  }
});

export default router;

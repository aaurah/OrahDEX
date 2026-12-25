import { Router, Request, Response } from "express";
import { executionSurfaceUnavailable } from "../lib/executionSurfacePolicy.mjs";

const router = Router();

router.post("/coinbase/onramp-token", (_req: Request, res: Response) => {
  const decision = executionSurfaceUnavailable("coinbaseOnrampTokens");
  res.status(503).json({ code: decision.code, error: decision.error, token: null });
});

router.get("/coinbase/onramp-config", (_req: Request, res: Response) => {
  res.json({
    configured: false,
    available: false,
    reason: executionSurfaceUnavailable("coinbaseOnrampTokens").error,
  });
});

export default router;

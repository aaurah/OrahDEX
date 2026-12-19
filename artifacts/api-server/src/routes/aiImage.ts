/**
 * aiImage.ts — RETIRED (re-audit 14 F-14).
 *
 * POST /social/ai/image was unauthenticated (5/min/IP) and burned paid
 * provider spend under IP rotation. It is replaced by the signed NFT AI
 * generator: POST /api/nft/ai/generate (signed single-use challenge,
 * per-address/IP limits, cloud daily caps) returning a job whose result
 * carries { imageDataUri, metadata } — the Create Post flow should poll
 * GET /api/nft/ai/generate/:jobId with the submit-time poll token and use
 * result.imageDataUri where it previously used this endpoint's
 * { image, size } response.
 */
import { Router, type IRouter } from "express";

const router: IRouter = Router();

router.post("/social/ai/image", (_req, res) => {
  res.status(410).json({
    error: "This endpoint has been retired. Use POST /api/nft/ai/generate (signed challenge) instead.",
    code: "AI_IMAGE_ENDPOINT_REMOVED",
    replacement: {
      create: "POST /api/nft/ai/generate",
      poll: "GET /api/nft/ai/generate/:jobId?address=0x… (header x-nft-ai-poll-token)",
      resultField: "result.imageDataUri",
    },
  });
});

export default router;

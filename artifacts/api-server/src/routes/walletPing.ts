import type { Request, Response } from "express";
import { db } from "@workspace/db";
import { walletsTable } from "@workspace/db/schema";
import { requireSocialMutationAuth } from "../lib/socialMutationAuth.js";
import { logger } from "../lib/logger.js";

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export async function walletPingHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = req.body && typeof req.body === "object"
      ? req.body as Record<string, unknown>
      : {};
    const address = body.address;
    if (typeof address !== "string" || !EVM_ADDRESS_RE.test(address.trim())) {
      res.status(400).json({ error: "A valid EVM wallet address is required." });
      return;
    }

    const addr = address.trim().toLowerCase();
    const networkType = "evm";

    const rawProvider = body.provider;
    const provider = rawProvider == null
      ? null
      : typeof rawProvider === "string"
        ? rawProvider.trim() || null
        : rawProvider;
    if (provider !== null && (typeof provider !== "string" || provider.length > 100)) {
      res.status(400).json({ error: "provider must be a string of at most 100 characters." });
      return;
    }
    const chainId = body.chainId == null ? null : String(body.chainId);
    if (chainId !== null && !/^[1-9]\d{0,9}$/.test(chainId)) {
      res.status(400).json({ error: "chainId must be a positive numeric chain identifier." });
      return;
    }

    const context = {
      purpose: "wallet-ping",
      address: addr,
      network: networkType,
      provider,
      chainId,
    };
    requireSocialMutationAuth(req, res, addr, "follow-official", context);
    if (res.headersSent) return;

    const now = new Date();
    const inserted = await db.insert(walletsTable)
      .values({
        address: addr,
        networkType,
        provider,
        chainId,
        firstSeen: now,
        lastSeen: now,
      })
      .onConflictDoUpdate({
        target: walletsTable.address,
        set: {
          lastSeen: now,
          ...(provider && { provider }),
          ...(chainId !== null && { chainId }),
          networkType,
        },
      })
      .returning({ address: walletsTable.address });

    res.json({ success: true, address: addr, isNew: inserted.length > 0 });
  } catch (err: any) {
    logger.error({ err: err?.message }, "Failed to ping wallet");
    res.status(500).json({ error: "Failed to register wallet" });
  }
}

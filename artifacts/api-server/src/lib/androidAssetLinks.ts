import type { RequestHandler } from "express";

export const ANDROID_ASSET_LINKS_PATH = "/.well-known/assetlinks.json";

/**
 * Serve only this fixed public association file. Do not enable dotfiles on the
 * general static server or route requests through wallet/session middleware.
 */
export function createAndroidAssetLinksHandler(assetPath: string): RequestHandler {
  return (_req, res) => {
    res.sendFile(assetPath, {
      dotfiles: "allow",
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  };
}

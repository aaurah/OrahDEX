import "./index.css";
import { githubPreviewLiveUrl } from "./lib/githubPreviewRoute";

const STAGING = import.meta.env.VITE_ORAHDEX_STAGING_CATALOG === "true";

async function start() {
  if (import.meta.env.VITE_ORAHDEX_STRICT_PREVIEW === "true") {
    await import("./strict-preview-main");
    return;
  }
  const liveUrl = githubPreviewLiveUrl(
    window.location.hostname,
    window.location.pathname,
    import.meta.env.BASE_URL,
  );
  if (liveUrl) {
    window.location.replace(liveUrl);
    return;
  }

  if (STAGING) {
    const [{ createElement }, { createRoot }, { default: App }] =
      await Promise.all([
        import("react"),
        import("react-dom/client"),
        import("./StagingCatalogApp"),
      ]);

    createRoot(document.getElementById("root")!).render(createElement(App));
    return;
  }

  await import("./production-main");
}

start().catch(console.error);

import "./index.css";

const READ_ONLY_PREVIEW = import.meta.env.VITE_ORAHDEX_READ_ONLY === "true";

async function start() {
  if (READ_ONLY_PREVIEW) {
    const { installReadOnlyPreviewGuards } = await import("./lib/readOnlyPreview");
    installReadOnlyPreviewGuards();
    await import("./preview-main");
    return;
  }

  await import("./production-main");
}

start().catch(console.error);

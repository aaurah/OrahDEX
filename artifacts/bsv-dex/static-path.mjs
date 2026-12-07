import path from "node:path";

export function stripBasePath(requestPath, basePath = "/") {
  const rawPath = String(requestPath).split("?", 1)[0];
  const prefix = `/${String(basePath).split("/").filter(Boolean).join("/")}`;
  if (prefix === "/") return rawPath;
  if (rawPath === prefix) return "/";
  if (rawPath.startsWith(`${prefix}/`)) return rawPath.slice(prefix.length);
  return rawPath;
}

export function resolveStaticPath(root, requestPath) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(String(requestPath).split("?", 1)[0]);
  } catch {
    return null;
  }

  const normalizedPath = decodedPath.replace(/\\/g, "/");
  const resolvedRoot = path.resolve(root);
  const resolvedFile = path.resolve(resolvedRoot, `.${normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`}`);
  const relativePath = path.relative(resolvedRoot, resolvedFile);
  if (
    relativePath === ".."
    || relativePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativePath)
  ) {
    return null;
  }
  return resolvedFile;
}

/** Routes same-origin app API calls to the isolated preview API when configured. */
export function routePreviewApiRequest(
  requestUrl: string | URL,
  apiBase: string,
  pageOrigin: string,
): URL {
  const page = new URL(pageOrigin);
  const request = new URL(String(requestUrl), page);
  const configuredApi = new URL(apiBase, page);
  if (
    configuredApi.origin === page.origin ||
    request.origin !== page.origin ||
    !/^\/api(?:\/|$)/.test(request.pathname)
  ) return request;

  const suffix = request.pathname.replace(/^\/api(?=\/|$)/, "");
  const target = new URL(
    `${configuredApi.pathname.replace(/\/$/, "")}${suffix}`,
    configuredApi.origin,
  );
  target.search = request.search;
  target.hash = request.hash;
  return target;
}

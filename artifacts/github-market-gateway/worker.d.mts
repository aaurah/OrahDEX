export function handleRequest(
  request: Request,
  fetchUpstream?: typeof fetch,
  now?: number,
): Promise<Response>;

/** Only allowlisted diagnostics may leave a HandCash SDK failure boundary.
 * Never serialize the SDK error: it can contain credentials and signed headers.
 */
export function handCashConnectionError(upstreamStatus?: number) {
  if (upstreamStatus === 401 || upstreamStatus === 403) {
    return {
      code: "HANDCASH_ACCESS_REJECTED",
      status: 401,
      error: "HandCash rejected account access. The server app credentials, account authorization or profile permission need checking. This does not necessarily mean you declined approval.",
    };
  }
  if (upstreamStatus === 429) {
    return {
      code: "HANDCASH_RATE_LIMITED",
      status: 503,
      error: "HandCash is temporarily rate-limiting connections. Please try again shortly.",
    };
  }
  if (upstreamStatus !== undefined && upstreamStatus >= 500) {
    return {
      code: "HANDCASH_PROVIDER_UNAVAILABLE",
      status: 502,
      error: "HandCash's profile service is temporarily unavailable. Please try again shortly.",
    };
  }
  if (upstreamStatus !== undefined && upstreamStatus >= 200 && upstreamStatus < 300) {
    return {
      code: "HANDCASH_PROFILE_INVALID",
      status: 502,
      error: "HandCash responded without a usable public profile. The app's public profile permission and response format need checking.",
    };
  }
  return {
    code: "HANDCASH_CONNECTION_FAILED",
    status: 502,
    error: "The server could not verify your HandCash profile. This may be a connection, SDK or authorization error; your approval has not been confirmed.",
  };
}

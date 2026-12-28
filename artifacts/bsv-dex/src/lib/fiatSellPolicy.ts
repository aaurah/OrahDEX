/**
 * Fiat off-ramp providers are not part of the verified owner-only pilot.
 * Keeping this explicit code-level false prevents flags or a passing spot
 * readiness response from opening an unreviewed external money path.
 */
export const FIAT_SELL_PILOT_COVERED = false;

export function isFiatSellAvailable(input: { spotPilotAllowed: boolean }): boolean {
  return FIAT_SELL_PILOT_COVERED && input.spotPilotAllowed;
}

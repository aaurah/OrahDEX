/** Legacy redirect guard retained for compatibility; independent previews never redirect off-origin. */
export function githubPreviewLiveUrl(
  _hostname: string,
  _pathname: string,
  _basePath: string,
): string | null {
  return null;
}

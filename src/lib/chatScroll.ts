export interface ScrollMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

/**
 * Return true when the scroll container is at or within `thresholdPx` of the bottom.
 * Used so auto-scrolling to new messages does not yank a user who scrolled up to read.
 */
export function isNearBottom(metrics: ScrollMetrics, thresholdPx = 80): boolean {
  const distanceFromBottom = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  return distanceFromBottom <= thresholdPx;
}

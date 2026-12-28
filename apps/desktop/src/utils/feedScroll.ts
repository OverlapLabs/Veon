export const NEAR_BOTTOM_THRESHOLD_PX = 64;

export function feedPosition(distance: number) {
  if (distance <= NEAR_BOTTOM_THRESHOLD_PX) return 'bottom';
  return distance > 120 ? 'away' : 'near';
}

// A smooth scroll can still be moving after the last line becomes readable.
// A second message must finish that movement, not queue a second animation.
export function followBehavior(requested: ScrollBehavior, moving: boolean, reducedMotion: boolean): ScrollBehavior {
  return requested === 'smooth' && !moving && !reducedMotion ? 'smooth' : 'auto';
}

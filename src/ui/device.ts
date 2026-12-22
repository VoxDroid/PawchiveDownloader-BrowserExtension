/** A phone or tablet: Firefox for Android, the one mobile browser this runs in. */
export function onPhone(): boolean {
  return /\bAndroid\b/.test(navigator.userAgent);
}

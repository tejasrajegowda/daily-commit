// The page's own ways to reach a network that no native wall sees. A peer connection opens its own
// sockets, outside the web view's request path, so the page loses the constructors before any other
// code of the app runs (wallsFirst.ts, the first import of main.tsx). Interface objects are own,
// configurable properties of the window, so deleting them removes them; a property that can't be
// deleted is left as it is rather than stopping the app from starting.

export const PAGE_PATHS: readonly string[] = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel'];

export function removePagePaths(g: typeof globalThis): void {
  for (const name of PAGE_PATHS) Reflect.deleteProperty(g, name);
}

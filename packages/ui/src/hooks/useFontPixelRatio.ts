import { useLayoutEffect } from 'react';

export function useFontPixelRatio() {
  useLayoutEffect(() => {
    const window = globalThis.window;
    const root = globalThis.document?.documentElement;
    if (!window || !root) return;
    let resolution: MediaQueryList | undefined;
    const updatePixelSize = () => {
      resolution?.removeEventListener('change', updatePixelSize);
      const ratio = window.devicePixelRatio || 1;
      const pixelRatio = Math.round(ratio * 1_000_000) / 1_000_000;
      root.style.setProperty('--font-pixel-ratio', String(pixelRatio));
      root.style.setProperty('--code-grid-pixel', `${1 / pixelRatio}px`);
      resolution = window.matchMedia(`(resolution: ${ratio}dppx)`);
      resolution.addEventListener('change', updatePixelSize);
    };
    updatePixelSize();
    return () => resolution?.removeEventListener('change', updatePixelSize);
  }, []);
}

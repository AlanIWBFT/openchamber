import React from 'react';
import { useFontPreferences } from '@/hooks/useFontPreferences';
import { CODE_FONT_OPTION_MAP, CUSTOM_FONT_ID, DEFAULT_MONO_FONT, DEFAULT_UI_FONT, UI_FONT_OPTION_MAP, UI_FONT_WEIGHT_VALUES, customFontStack } from '@/lib/fontOptions';
import { loadMonoFont, loadUiFont } from '@/lib/fontLoader';
import { useUIStore } from '@/stores/useUIStore';

const withThemeFont = (variable: string, stack: string) => `var(${variable}, ${stack}), ${stack}`;

export function useAppFontEffects() {
  const { uiFont, monoFont, customUiFont, customMonoFont } = useFontPreferences();
  const uiFontWeight = useUIStore((state) => state.uiFontWeight);
  const fontPixelAlignment = useUIStore(state => state.fontPixelAlignment);

  React.useLayoutEffect(() => {
    const window = globalThis.window;
    const root = globalThis.document?.documentElement;
    if (!window || !root) return;
    let resolution: MediaQueryList | undefined;
    const updatePixelSize = () => {
      resolution?.removeEventListener('change', updatePixelSize);
      const ratio = window.devicePixelRatio || 1;
      // Chromium zoom can report values such as 1.24999997 for a 1.25 scale.
      const pixelRatio = Math.round(ratio * 1_000_000) / 1_000_000;
      root.style.setProperty('--font-pixel-ratio', String(pixelRatio));
      root.style.setProperty('--code-grid-pixel', `${1 / pixelRatio}px`);
      resolution = window.matchMedia(`(resolution: ${ratio}dppx)`);
      resolution.addEventListener('change', updatePixelSize);
    };
    updatePixelSize();
    return () => resolution?.removeEventListener('change', updatePixelSize);
  }, []);

  React.useLayoutEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }

    const root = document.documentElement;
    root.style.setProperty('--font-pixel-align', fontPixelAlignment ? '1' : '0');
    const defaultUiStack = UI_FONT_OPTION_MAP[DEFAULT_UI_FONT].stack;
    const defaultMonoStack = CODE_FONT_OPTION_MAP[DEFAULT_MONO_FONT].stack;
    const chosenUiStack = uiFont === CUSTOM_FONT_ID
      ? customFontStack(customUiFont, defaultUiStack)
      : UI_FONT_OPTION_MAP[uiFont]?.stack ?? defaultUiStack;
    const chosenMonoStack = monoFont === CUSTOM_FONT_ID
      ? customFontStack(customMonoFont, defaultMonoStack)
      : CODE_FONT_OPTION_MAP[monoFont]?.stack ?? defaultMonoStack;
    const uiStack = uiFont === DEFAULT_UI_FONT ? withThemeFont('--theme-font-ui', chosenUiStack) : chosenUiStack;
    const monoStack = monoFont === DEFAULT_MONO_FONT ? withThemeFont('--theme-font-code', chosenMonoStack) : chosenMonoStack;
    void loadUiFont(uiFont);
    void loadMonoFont(monoFont);

    root.style.setProperty('--font-sans', uiStack);
    root.style.setProperty('--font-heading', uiStack);
    root.style.setProperty('--font-family-sans', uiStack);
    root.style.setProperty('--font-mono', monoStack);
    root.style.setProperty('--font-family-mono', monoStack);
    root.style.setProperty('--ui-regular-font-weight', String(UI_FONT_WEIGHT_VALUES[uiFontWeight] ?? 400));

    if (document.body) {
      document.body.style.fontFamily = uiStack;
    }
  }, [uiFont, monoFont, customUiFont, customMonoFont, uiFontWeight, fontPixelAlignment]);
}

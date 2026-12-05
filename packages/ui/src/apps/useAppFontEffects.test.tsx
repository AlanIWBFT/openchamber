import { expect, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';
import { useUIStore } from '@/stores/useUIStore';
import { CODE_FONT_OPTION_MAP, DEFAULT_MONO_FONT } from '@/lib/fontOptions';
import { useAppFontEffects } from './useAppFontEffects';

test('a selected local code font uses the default monospace fallback independently of the UI font', async () => {
  const dom = new Window();
  const globals = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true };
  const descriptors = Object.getOwnPropertyDescriptors(globalThis);
  const { monoFont, customMonoFont, uiFont } = useUIStore.getState();
  Object.assign(globalThis, globals);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  function Harness() {
    useAppFontEffects();
    return <code>中文 English</code>;
  }
  try {
    useUIStore.setState({ monoFont: 'jetbrains-mono', uiFont: 'system' });
    await act(async () => root.render(<Harness />));
    const style = document.documentElement.style;
    expect(style.getPropertyValue('--font-mono').startsWith('"JetBrains Mono",')).toBe(true);
    await act(async () => { useUIStore.setState({ monoFont: 'custom', customMonoFont: '更纱等宽 SC' }); });
    const expected = `"更纱等宽 SC", ${CODE_FONT_OPTION_MAP[DEFAULT_MONO_FONT].stack}`;
    expect(style.getPropertyValue('--font-mono')).toBe(expected);
    await act(async () => { useUIStore.setState({ uiFont: 'inter' }); });
    expect(style.getPropertyValue('--font-mono')).toBe(expected);
    expect(style.getPropertyValue('--font-family-mono')).toBe(style.getPropertyValue('--font-mono'));
  } finally {
    await act(async () => root.unmount());
    useUIStore.setState({ monoFont, customMonoFont, uiFont });
    for (const key of Object.keys(globals)) {
      const descriptor = descriptors[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    await dom.happyDOM.close();
  }
});

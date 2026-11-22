import type { SettingsSearchItem } from './search';

export const fontSearchItems: readonly SettingsSearchItem[] = [
  {
    id: 'appearance.interface-font-size',
    page: 'appearance',
    titleKey: 'settings.openchamber.visual.field.interfaceFontSize',
    keywords: ['font', 'text size', 'ui scale'],
    isAvailable: (ctx) => !ctx.isMobile,
  },
  {
    id: 'appearance.chat-font-size',
    page: 'appearance',
    titleKey: 'settings.openchamber.visual.field.chatFontSize',
    keywords: ['chat', 'font', 'text size', 'messages'],
    isAvailable: (ctx) => !ctx.isMobile,
  },
  {
    id: 'appearance.interface-font-weight',
    page: 'appearance',
    titleKey: 'settings.openchamber.visual.field.interfaceFontWeight',
    descriptionKey: 'settings.openchamber.visual.field.interfaceFontWeightInfo',
    keywords: ['font', 'weight', 'bold', 'medium', 'thickness', 'text'],
    isAvailable: (ctx) => !ctx.isMobile,
  },
  {
    id: 'appearance.font-pixel-alignment',
    page: 'appearance',
    titleKey: 'settings.openchamber.visual.field.fontPixelAlignment',
    descriptionKey: 'settings.openchamber.visual.field.fontPixelAlignmentHint',
    keywords: ['font', 'pixel', 'dpi', 'fractional', 'scaling', 'rounding'],
  },
  {
    id: 'appearance.terminal-font-size',
    page: 'appearance',
    titleKey: 'settings.openchamber.visual.field.terminalFontSize',
    keywords: ['terminal', 'font', 'text size'],
  },
];

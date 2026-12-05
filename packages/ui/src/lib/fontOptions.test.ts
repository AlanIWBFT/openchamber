import { expect, test } from 'bun:test';
import { customFontStack, literalFontFamily, getCodeFontOptions, isMonoFontOption } from './fontOptions';
import { canvasFontFamilies } from './ghostty/fonts';

const fallback = 'ui-monospace, "SFMono-Regular", monospace';

test('a single family is quoted and followed by the fallback', () => {
  expect(customFontStack('Maple Mono NF CN', fallback)).toBe(`"Maple Mono NF CN", ${fallback}`);
});

test('a comma list becomes one quoted family per entry, then the fallback', () => {
  expect(customFontStack('"Cascadia Mono", "Microsoft YaHei"', fallback))
    .toBe(`"Cascadia Mono", "Microsoft YaHei", ${fallback}`);
});

test('empty entries are dropped and characters that could end the value are stripped', () => {
  expect(customFontStack(' Inter , , Geo;rgia{} ', fallback))
    .toBe(`"Inter", "Georgia", ${fallback}`);
});

test('a value with no usable family returns the fallback alone', () => {
  expect(customFontStack('  , ; {} ', fallback)).toBe(fallback);
  expect(customFontStack('', fallback)).toBe(fallback);
});

test('local fonts are deduplicated by family and saved choices survive unavailable discovery', () => {
  const options = getCodeFontOptions([
    { family: 'Sarasa Mono SC', label: '更纱等宽 SC' },
    { family: 'sarasa mono sc', label: '更纱等宽 SC' },
    { family: 'JetBrains Mono', label: 'JetBrains Mono' },
    { family: 'Consolas', label: 'Consolas' },
  ], 'Uninstalled Font');
  expect(options.filter((option) => option.family?.toLowerCase() === 'sarasa mono sc')).toHaveLength(1);
  expect(options.filter((option) => option.label === 'JetBrains Mono')).toHaveLength(1);
  expect(options.find((option) => option.family === 'Uninstalled Font')?.label).toBe('Uninstalled Font');
  expect(getCodeFontOptions([], 'Uninstalled Font').some((option) => option.family === 'Uninstalled Font')).toBe(true);
});

test('inherited property names are not built-in font IDs', () => {
  for (const value of ['constructor', 'toString']) {
    expect(isMonoFontOption(value)).toBe(false);
  }
});

test('discovered font names remain a single family on the terminal canvas', () => {
  const stack = customFontStack(literalFontFamily('Font, "Quoted" \\ Name'), '');
  expect(stack).toBe('"Font\\2c  Quoted  Name"');
  expect(canvasFontFamilies(stack)).toBe(stack);
});

test('discovered comma names remain one family while typed lists keep separate fallbacks', () => {
  const saved = literalFontFamily('Mono, Local');
  const options = getCodeFontOptions([{ family: 'Mono, Local', label: 'Local mono' }], saved);
  expect(options.filter((option) => option.family === 'Mono, Local')).toHaveLength(1);
  expect(options.find((option) => option.family === 'Mono, Local')?.stack).toBe('"Mono\\2c  Local"');
  expect(customFontStack(`${saved}, Microsoft YaHei`, '')).toBe('"Mono\\2c  Local", "Microsoft YaHei"');
  expect(getCodeFontOptions([], 'Cascadia Mono, Microsoft YaHei').some((option) => option.family?.includes(','))).toBe(false);
});

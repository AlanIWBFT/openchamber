import { z } from 'zod';

const numberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 20 });
export const formatNumber = (value: number) => numberFormat.format(value).replace(/,/g, ' ');
export const unitSuffix = (unit?: string) => (!unit ? '' : /^[%°]/.test(unit) ? unit : ` ${unit}`);
export const unitLeads = (unit?: string) => unit === '$' || unit === '£';
export const formatWithUnit = (value: number, unit?: string) => (unitLeads(unit) ? `${unit}${formatNumber(value)}` : `${formatNumber(value)}${unitSuffix(unit)}`);
export const blockNumber = z.number();
export const display = (value: string | number) => {
  const parsed = blockNumber.safeParse(value);
  return parsed.success ? formatNumber(parsed.data) : String(value);
};

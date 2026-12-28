/** Money is added and compared in whole cents, so binary fractions never change a price. */
export const toCents = (amount: number): number => Math.round(amount * 100 + Math.sign(amount) * 1e-6);
export const fromCents = (cents: number): number => cents / 100;
/** Whole cents, dropping any fraction of a cent. */
export const truncateToCents = (amount: number): number => Math.trunc(amount * 100 + Math.sign(amount) * 1e-6);
export const formatMoney = (amount: number): string => (toCents(amount) / 100).toFixed(2);

/** Money is added and compared in whole cents, so binary fractions never change a price. */
export const toCents = (amount: number): number => Math.round(amount * 100 + Math.sign(amount) * 1e-6);
export const fromCents = (cents: number): number => cents / 100;
/** Whether it is a number of at most two decimals. */
export const hasCents = (amount: number): boolean => Number.isSafeInteger(toCents(amount)) && fromCents(toCents(amount)) === amount;
/** Whole cents, dropping any fraction of a cent. */
export const truncateToCents = (amount: number): number => Math.trunc(amount * 100 + Math.sign(amount) * 1e-6);
export const formatMoney = (amount: number): string => (toCents(amount) / 100).toFixed(2);

const amounts = new Intl.NumberFormat("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** "AUD 1,234.50", for people to read. */
export const displayMoney = (currency: string, amount: number): string => `${currency} ${amounts.format(amount)}`;

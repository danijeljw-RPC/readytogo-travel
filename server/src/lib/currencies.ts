// The currencies that prices can be in, with how many decimals we give them. A fixed list, because the one in JavaScript differs between versions:
// PKR has two decimals in some and none in others, and a stored amount must always mean the same. The table fx.currencies has the same list.
const byDigits = {
  0:
    "AFN ALL BIF CLP COP DJF GNF HUF IDR IQD IRR ISK JPY KMF KPW KRW LAK LBP MGA MMK PYG RWF SLL SOS SYP UGX VND VUV XAF XOF XPF YER",
  2:
    "AED AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CNY CRC CUC CUP CVE CZK DKK DOP " +
    "DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GTQ GYD HKD HNL HRK HTG ILS INR JMD KES KGS KHR KYD KZT LKR LRD LSL MAD MDL MKD " +
    "MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP " +
    "SLE SRD SSP STN SVC SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD UYU UZS VES WST XCD XCG XDR XSU ZAR ZMW ZWG ZWL",
  3:
    "BHD JOD KWD LYD OMR TND",
} as const;
const currencies = new Map(Object.entries(byDigits).flatMap(([digits, codes]) => codes.split(" ").map((code) => [code, Number(digits)])));
export const allCurrencies = [...currencies.keys()].sort();
export const isCurrency = (code: string): boolean => currencies.has(code);
/** How many decimals the currency has: 2 for dollars, 0 for yen, 3 for Kuwaiti dinars. */
export function digitsOf(currency: string): number {
  const digits = currencies.get(currency);
  if (digits === undefined) throw new RangeError(`Unknown currency ${currency}`);
  return digits;
}

// Points have up to three decimals. They are added and compared as whole thousandths, so binary fractions never change a balance.

/** The most points that are counted at all. Far above it a number no longer holds every thousandth. */
const mostPoints = 1_000_000_000_000;

const toThousandths = (points: number): number => {
  const thousandths = Math.round(points * 1000);
  if (!(Math.abs(points) <= mostPoints) || thousandths / 1000 !== points) throw new RangeError("not an exact number of points");
  return thousandths;
};
/** The same points, or an error when they have more than three decimals or are too many. */
export const exactPoints = (points: number): number => toThousandths(points) / 1000;
export const addPoints = (...all: number[]): number => exactPoints(all.reduce((sum, points) => sum + toThousandths(points), 0) / 1000);
/** What customers see and spend. Always down, so nobody spends more than they have and no debt looks smaller than it is. */
export const wholePoints = (points: number): number => Math.floor(toThousandths(points) / 1000);

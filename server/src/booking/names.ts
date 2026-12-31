// Whether the travellers that a supplier shows are ours. Suppliers write names in capitals and in plain letters, add titles, and drop or cut what does not fit.

export interface PersonName { givenName: string; familyName: string }

/** Letters with a plain spelling of their own, next to the one without their marks. */
const respelled: Record<string, string> = { ä: "ae", ö: "oe", ü: "ue", ø: "oe", å: "aa", đ: "dj" };
/** Letters that Unicode does not take apart. */
const plain: Record<string, string> = { ø: "o", æ: "ae", œ: "oe", đ: "d", ð: "d", ł: "l", þ: "th", ı: "i" };
const lettersOf = (name: string, spelling: Record<string, string>): string =>
  Array.from(name.normalize("NFC").toLowerCase(), (letter) => spelling[letter] ?? plain[letter] ?? letter).join("")
    .normalize("NFKD").replace(/[^\p{L}\s]/gu, "").toUpperCase().trim().replace(/\s+/g, " ");
/** A name in capitals, in each of its usual spellings. */
const spellingsOf = (name: string): string[] => [...new Set([lettersOf(name, {}), lettersOf(name, respelled)])];
const joined = (name: string): string => name.replaceAll(" ", "");

const titles = "MSTR|MASTER|MISS|MRS|MR|MS|MX|DR|PROF";
/** Names can end like a title too, so the name as it stands always counts as well. */
const withoutTitle = (name: string): string[] => [name, name.replace(new RegExp(`^(?:${titles}) `), ""), name.replace(new RegExp(` (?:${titles})$`), "")];
const withoutJoinedTitle = (name: string): string[] => [...withoutTitle(name), name.replace(new RegExp(`^(?:${titles})`), ""), name.replace(new RegExp(`(?:${titles})$`), "").trimEnd()];

const [longPart, longName] = [12, 20];
/** Only a long name is taken to be cut: "Ann" is not a short "Anna". */
const isCut = (ours: string, theirs: string, shownLetters: number): boolean =>
  theirs !== "" && ours.startsWith(theirs) && (theirs.length >= longPart || shownLetters >= longName);

const anySpaces = (word: string): string => [...word].join(" ?");
const anyLength = (word: string): string => [...word].reduceRight((rest, letter) => `${letter}(?:${rest})?`, "");
/** The first name in full. Each middle name in full, cut on its own, or left out. */
const givenPattern = (name: string): RegExp => {
  const [first = "", ...middle] = name.split(" ");
  return new RegExp(`^${anySpaces(first)}${middle.map((word) => `(?: ?${anySpaces(word)}| ${anyLength(word)}(?= |$))?`).join("")}$`);
};

const isSameGiven = (ours: string, theirs: string, shownLetters: number): boolean => spellingsOf(ours).some((mine) => {
  const pattern = givenPattern(mine);
  return spellingsOf(theirs).flatMap(withoutJoinedTitle).some((shown) => pattern.test(shown) || isCut(joined(mine), joined(shown), shownLetters));
});
const compareFamily = (ours: string, theirs: string, shownLetters: number): "same" | "unclear" | "other" => {
  const mine = spellingsOf(ours).map(joined);
  const shown = spellingsOf(theirs).flatMap(withoutTitle).map(joined);
  if (mine.some((name) => shown.some((other) => name === other || isCut(name, other, shownLetters)))) return "same";
  const parts = [...shown, ...spellingsOf(theirs).flatMap(withoutJoinedTitle).map(joined)];
  return mine.some((name) => parts.some((part) => part.length > 2 && name.startsWith(part))) ? "unclear" : "other";
};

/** Null when only the given names differ, or the family name is too short to tell. */
function isSamePerson(ours: PersonName, theirs: PersonName): boolean | null {
  const shownLetters = joined(lettersOf(theirs.givenName + theirs.familyName, {})).length;
  const ways = [theirs, { givenName: theirs.familyName, familyName: theirs.givenName }].map((shown) => {
    const family = compareFamily(ours.familyName, shown.familyName, shownLetters);
    return family === "other" ? false : (family === "same" && isSameGiven(ours.givenName, shown.givenName, shownLetters)) || null;
  });
  return ways.includes(true) ? true : ways.includes(null) ? null : false;
}

/** Whether these are the same people, each once and in any order. Null when that is not clear. */
export function areSamePeople(ours: readonly PersonName[], theirs: readonly PersonName[]): boolean | null {
  if (ours.length !== theirs.length) return false;
  const answers = ours.map((one) => theirs.map((other) => isSamePerson(one, other)));
  const fits = (isEnough: (answer: boolean | null) => boolean, index = 0, taken: readonly number[] = []): boolean => index === ours.length
    || answers[index]!.some((answer, other) => !taken.includes(other) && isEnough(answer) && fits(isEnough, index + 1, [...taken, other]));
  return fits((answer) => answer === true) ? true : fits((answer) => answer !== false) ? null : false;
}

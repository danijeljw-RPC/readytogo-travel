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
const [titleBefore, titleAfter] = [new RegExp(`^(?:${titles}) `), new RegExp(` (?:${titles})$`)];
const [joinedBefore, joinedAfter] = [new RegExp(`^(?:${titles})`), new RegExp(`(?:${titles})$`)];
/** Names can end like a title too, so the name as it stands always counts as well. */
const withoutTitle = (name: string): string[] => [name, name.replace(titleBefore, ""), name.replace(titleAfter, "")];
const withoutJoinedTitle = (name: string): string[] => [name.replace(joinedBefore, ""), name.replace(joinedAfter, "")].map(joined);

/** Pieces shorter than this say little: "Ann" is not a cut "Anna", and "Drew" is not "Dr Ew". */
const [longPiece, shortPiece, shortName, longRecord] = [12, 5, 3, 20];
const isCut = (ours: string, theirs: string, enough: number): boolean => theirs.length >= enough && ours.startsWith(theirs);

/** The first name in full. Each middle name in full, cut on its own, or left out. Spaces can be anywhere between whole names. */
function fitsGiven(ours: string, theirs: string): boolean {
  const letters = joined(theirs);
  const edges = new Set([0]);
  let end = 0;
  for (const word of theirs.split(" ")) edges.add(end += word.length);
  let reached = new Set([0]);
  for (const [index, word] of ours.split(" ").entries()) {
    const isMiddle = index > 0;
    const next = new Set(isMiddle ? reached : []);
    for (const start of reached) {
      for (let same = 1; same <= word.length && letters[start + same - 1] === word[same - 1]; same++) {
        if (same === word.length || (isMiddle && edges.has(start) && edges.has(start + same))) next.add(start + same);
      }
    }
    reached = next;
  }
  return reached.has(letters.length);
}

const isSameGiven = (ours: string, theirs: string, enough: number): boolean => spellingsOf(ours).some((mine) => {
  const whole = joined(mine);
  return spellingsOf(theirs).some((shown) => withoutTitle(shown).some((name) => fitsGiven(mine, name) || isCut(whole, joined(name), enough))
    || (whole.length >= shortName && withoutJoinedTitle(shown).includes(whole)));
});
const compareFamily = (ours: string, theirs: string, enough: number): "same" | "unclear" | "other" => {
  const mine = spellingsOf(ours);
  const shown = spellingsOf(theirs);
  const names = shown.flatMap(withoutTitle);
  if (mine.some((name) => names.some((other) => joined(name) === joined(other) || isCut(joined(name), joined(other), enough)))) return "same";
  const parts = [...names.map(joined), ...shown.flatMap(withoutJoinedTitle), ...shown.map((name) => joined(name).replace(/[JS]R$/, ""))].filter((part) => part.length >= shortName);
  // Cut, or with something after it, such as "JR" or a second family name.
  return mine.some((name) => parts.some((part) => joined(name).startsWith(part)) || names.some((other) => other.startsWith(`${name} `))) ? "unclear" : "other";
};

const isLatin = ({ givenName, familyName }: PersonName): boolean => /^\p{Script=Latin}*$/u.test((givenName + familyName).normalize("NFKD").replace(/[^\p{L}]/gu, ""));
const isIdentical = (ours: string, theirs: string): boolean => ours.normalize("NFC").trim() === theirs.normalize("NFC").trim();

/** Null when only the given names differ, or when the names are too short or in another script to tell. */
function isSamePerson(ours: PersonName, theirs: PersonName): boolean | null {
  if (!isLatin(ours) || !isLatin(theirs)) return (isIdentical(ours.givenName, theirs.givenName) && isIdentical(ours.familyName, theirs.familyName)) || null;
  // A record of limited length loses the end of the given name, which comes last.
  const isLong = joined(lettersOf(theirs.givenName + theirs.familyName, {})).length >= longRecord;
  const [given, family] = [{ name: theirs.givenName, enough: isLong ? shortPiece : longPiece }, { name: theirs.familyName, enough: longPiece }];
  const ways = [[given, family], [family, given]].map(([shownGiven, shownFamily]) => {
    const answer = compareFamily(ours.familyName, shownFamily!.name, shownFamily!.enough);
    return answer === "other" ? false : (answer === "same" && isSameGiven(ours.givenName, shownGiven!.name, shownGiven!.enough)) || null;
  });
  return ways.includes(true) ? true : ways.includes(null) ? null : false;
}

/** Whether these are the same people, each once and in any order. Null when that is not clear. */
export function areSamePeople(ours: readonly PersonName[], theirs: readonly PersonName[]): boolean | null {
  if (ours.length !== theirs.length) return false;
  const answers = ours.map((one) => theirs.map((other) => isSamePerson(one, other)));
  const fits = (isEnough: (answer: boolean | null) => boolean): boolean => {
    const holders = new Map<number, number>();
    /** Finds one of theirs for ours, and moves those who hold it to another where that is possible. */
    const place = (index: number, tried: Set<number>): boolean => answers[index]!.some((answer, other) => {
      if (!isEnough(answer) || tried.has(other)) return false;
      tried.add(other);
      const holder = holders.get(other);
      if (holder !== undefined && !place(holder, tried)) return false;
      holders.set(other, index);
      return true;
    });
    return ours.every((_, index) => place(index, new Set()));
  };
  return fits((answer) => answer === true) ? true : fits((answer) => answer !== false) ? null : false;
}

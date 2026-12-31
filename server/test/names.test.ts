import { describe, expect, it } from "vitest";
import { areSamePeople } from "../src/booking/names.ts";

const named = (name: string) => {
  const [familyName, givenName] = name.split("/") as [string, string];
  return { givenName, familyName };
};
/** Names are written as "Family/Given". */
const compare = (ours: string[], theirs: string[]) => areSamePeople(ours.map(named), theirs.map(named));

describe("the travellers that a supplier shows", () => {
  it.each([
    ["Pemberton/Robin", "PEMBERTON/ROBIN"], ["Pemberton/Robin", "PEMBERTON /ROBIN MR"], ["Pemberton/Robin", "PEMBERTON/MRS ROBIN"], ["Pemberton/Robin", "PEMBERTON/ROBINMR"],
    ["Pemberton/Robin", "PEMBERTON/ROBINMSTR"], ["Pemberton/Robin", "PEMBERTON/Dr. Robin"], ["Pemberton/Robin", "PEMBERTON MISS/ROBIN"],
    // Names that end like a title.
    ["Williams/Amr", "WILLIAMS/AMR"], ["Adams/Amr", "ADAMS/AMRMR"],
    ["Pemberton/Robin James", "PEMBERTON/ROBIN"], ["Pemberton/Robin James", "PEMBERTON/ROBIN J"], ["Pemberton/Robin James", "PEMBERTON/ROBINJAMES"], ["Pemberton/Robin James", "PEMBERTON/ROBIN J MR"],
    ["Pemberton/Robin James Lee", "PEMBERTON/ROBIN LEE"], ["Pemberton/Anne-Marie", "PEMBERTON/ANNE MARIE"], ["O'Brien/Anne Marie", "OBRIEN/ANNE-MARIE"], ["de la Cruz/Ana", "DELACRUZ/ANA"],
    ["Müller/Jörg", "MUELLER/JOERG"], ["Müller/Jörg", "MULLER/JORG"], ["Mueller/Joerg", "Müller/Jörg"], ["Bäcker/Zoë", "BAECKER/ZOE"], ["Mu\u0308ller/Zoé", "MUELLER/ZOE"],
    ["Sørensen/Bjørn", "SORENSEN/BJORN"], ["Sørensen/Bjørn", "SOERENSEN/BJOERN"], ["Wałęsa/Łucja", "WALESA/LUCJA"], ["Kjær/Åse", "KJAER/AASE"], ["Kjær/Åse", "KJAER/ASE"],
    ["Đorđević/Ana", "DORDEVIC/ANA"], ["Đorđević/Ana", "DJORDJEVIC/ANA"], ["Weiß/Ana", "WEISS/ANA"],
    ["Papadopoulos-Constantinou/Ana", "PAPADOPOULOSCONST/ANA"], ["Featherstonehaugh/Maximiliana", "FEATHERSTONEHAUGH/MAXIM"], ["Pemberton/Robin", "ROBIN/PEMBERTON"], ["Pemberton/Robin James", "ROBIN J MR/PEMBERTON"],
  ])("are the same when %s is shown as %s", (ours, theirs) => {
    expect(compare([ours], [theirs])).toBe(true);
  });

  it.each([
    ["Pemberton/Robin", "PEMBERTON/JAMIE"], ["Pemberton/Ann", "PEMBERTON/ANNA"], ["Pemberton/Anna", "PEMBERTON/ANN"], ["Lee/Ann Alison", "LEE/ANNA"], ["Pemberton/Robin", "PEMBERTON/ROBIN JAMES"],
    ["Pemberton/Robin", "JAMIE/PEMBERTON"], ["Pemberton/Christiane", "PEMBERTON/CHRISTIAN"], ["Garcia Lopez/Ana", "GARCIA/ANA"], ["Pemberton/Robin", "PEMBERTONMR/ROBIN"], ["Sim/Ana", "SIMMS/ANA"],
    // Only a whole name of some length can have a title joined to it.
    ["Smith/Ew", "SMITH/DREW"], ["Tran/Ho", "TRAN/HOMS"], ["Pemberton/Robin James", "PEMBERTON/ROBINMR"],
    // A long family name does not make a short name a cut one.
    ["Featherstonehaugh/Anna", "FEATHERSTONEHAUGH/ANN"], ["Featherstone/Maximilian Alexander", "FEATHER/MAXIMILIAN ALEXANDER"],
    ["Smith/Robin", "SMITH JR/ROBIN"], ["Smith/Robin", "SMITHJR/ROBIN"], ["Smith/Robin", "SMITH/ROBINJR"], ["Garcia/Ana", "GARCIA LOPEZ/ANA"],
    ["Pemberton/Robin", "Пембертон/Робин"], ["Wang/Fang", "王/芳"], ["राम/अन", "रम/अन"],
  ])("may be others when %s is shown as %s", (ours, theirs) => {
    expect(compare([ours], [theirs])).toBeNull();
  });

  it.each([
    ["Alee/Ann", "LEE/ANNA"], ["Pemberton/Robin", "FAIRWEATHER/ROBIN"], ["Pemberton/Robin", "FAIRWEATHER/JAMIE"], ["Muller/Ana", "MOLLER/ANA"],
  ])("are others when %s is shown as %s", (ours, theirs) => {
    expect(compare([ours], [theirs])).toBe(false);
  });

  it("are the same in another script when nothing differs", () => {
    expect(compare(["王/芳"], ["王/芳"])).toBe(true);
  });

  it("are compared at once, however many words a name has", () => {
    const words = Array(50).fill("a").join(" ");
    const startedAt = performance.now();
    expect(compare([`Lee/Al ${words}`], [`LEE/AL ${words}`])).toBe(true);
    expect(compare([`Lee/Al ${words}`], [`LEE/AL ${words} B`])).toBeNull();
    expect(compare([`Lee/Al ${words}`], [`LEE/AL${words.replaceAll(" ", "")}B`])).toBeNull();
    const alike = Array<string>(9).fill(`Lee/Al ${words}`);
    expect(compare(alike, [...alike.slice(1), "PEMBERTON/ROBIN"])).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  it("are compared one by one, in any order", () => {
    const [robin, jamie, ann] = ["Pemberton/Robin", "Pemberton/Jamie", "Lee/Ann"];
    expect(compare([robin, jamie], ["PEMBERTON/JAMIE MS", "PEMBERTON/ROBIN MR"])).toBe(true);
    expect(compare([robin, jamie], ["PEMBERTON/ROBIN", "PEMBERTON/ROBIN"])).toBeNull();
    expect(compare([robin, ann], ["PEMBERTON/ROBIN", "PEMBERTON/JAMIE"])).toBe(false);
    expect(compare([robin], ["PEMBERTON/ROBIN", "PEMBERTON/JAMIE"])).toBe(false);
    const family = Array.from("ABCDEFGHI", (letter) => `Pemberton/${letter}nna`);
    expect(compare(family, family.toReversed())).toBe(true);
    expect(compare(family, [...family.slice(1), "LEE/ANNA"])).toBe(false);
  });
});

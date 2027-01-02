// Which days to use a plan on when its data is not enough for all of them.

/** Days that are alike: how many there are, and in how many places the data for home and for roaming would help on each. */
export interface DayKind { days: number; home: number; roaming: number }
/** How many days each allowance lasts, and how many both together, of which a day that uses both counts once. */
export interface Limits { home: number; roaming: number; together: number }
/** Of the days of a kind, how many use the data for home, and how many that for roaming. Both start with the first day. */
export interface Chosen { home: number; roaming: number }

/** More than all the days of a trip, so that a preference never costs a place. */
const place = 10_000;

interface Arc { from: number; to: number; room: number; gain: number; back: number }

/**
 * The choice that helps in the most places, exactly. Every day that the plan is used on is one unit that flows through a network: in by way of the data for
 * home or past it, through its kind of day, and out by way of the data for roaming or past it. The best path is added until none helps. Of choices that are
 * otherwise equal, one that uses each kind of data on days of its own is better, so that the traveller has some data on more days.
 */
export function chooseDays(kinds: readonly DayKind[], limits: Limits): Chosen[] {
  const [source, home, noHome, roaming, noRoaming, sink] = [0, 1, 2, 3, 4, 5];
  const arcs: Arc[] = [];
  const connect = (from: number, to: number, room: number, gain = 0): Arc => {
    const arc: Arc = { from, to, room, gain, back: arcs.length + 1 };
    arcs.push(arc, { from: to, to: from, room: 0, gain: -gain, back: arcs.length });
    return arc;
  };
  connect(source, home, limits.home);
  connect(source, noHome, limits.together);
  connect(roaming, sink, limits.roaming);
  connect(noRoaming, sink, limits.together);
  const ways = kinds.map((kind, index) => {
    const [start, end] = [6 + 2 * index, 7 + 2 * index];
    const ofHome = connect(home, start, kind.home > 0 ? kind.days : 0, kind.home * place - (kind.roaming > 0 ? 1 : 0));
    connect(noHome, start, kind.days);
    connect(start, end, kind.days);
    const ofRoaming = connect(end, roaming, kind.roaming > 0 ? kind.days : 0, kind.roaming * place - (kind.home > 0 ? 1 : 0));
    connect(end, noRoaming, kind.days);
    return { ofHome, ofRoaming };
  });
  const nodes = 6 + 2 * kinds.length;
  for (let left = limits.together; left > 0;) {
    const best: number[] = Array.from({ length: nodes }, (_, node) => (node === source ? 0 : Number.NEGATIVE_INFINITY));
    const by: (Arc | undefined)[] = [];
    for (let isBetter = true; isBetter;) {
      isBetter = false;
      for (const arc of arcs) if (arc.room > 0 && best[arc.from]! + arc.gain > best[arc.to]!) { best[arc.to] = best[arc.from]! + arc.gain; by[arc.to] = arc; isBetter = true; }
    }
    if (!(best[sink]! > 0)) break;
    const path: Arc[] = [];
    for (let arc = by[sink]; arc; arc = by[arc.from]) path.push(arc);
    const units = Math.min(left, ...path.map(({ room }) => room));
    for (const arc of path) { arc.room -= units; arcs[arc.back]!.room += units; }
    left -= units;
  }
  return ways.map(({ ofHome, ofRoaming }) => ({ home: arcs[ofHome.back]!.room, roaming: arcs[ofRoaming.back]!.room }));
}

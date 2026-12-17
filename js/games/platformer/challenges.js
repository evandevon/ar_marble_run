// Platformer challenges: a design brief for the level, checked live while kids
// draw, and three stars to earn when someone plays it.
//
//   design  checks on the drawing: { label, check(lvl) -> true / false }
//           lvl = { det, start, W, H, goal: { x, y } or null, count(colour) }
//   play    the three stars: { label, check(run) -> true / false }
//           run = { won, seconds, deaths, coinsTaken, coinsTotal, bounces }
//
// Everything here is plain data, so the printable level sheet can show the
// same brief and checklist.

const goalSet = { label: 'A green goal', check: (l) => !!l.goal };
const reach = { label: 'Reach the goal', check: (r) => r.won };
const noFalls = { label: 'Don’t lose a life', check: (r) => r.won && r.deaths === 0 };
const under = (s) => ({ label: `Finish in under ${s} seconds`, check: (r) => r.won && r.seconds < s });

export const CHALLENGES = [
  {
    id: 'coins',
    icon: '🪙',
    title: 'Coin trail',
    brief: 'Lay a trail of coins to the goal. Can a player grab every one?',
    design: [
      { label: '3 or more coins', check: (l) => l.count('orange') >= 3 },
      goalSet,
    ],
    play: [reach, { label: 'Collect every coin', check: (r) => r.won && r.coinsTotal > 0 && r.coinsTaken === r.coinsTotal }, noFalls],
  },
  {
    id: 'bounce',
    icon: '🟦',
    title: 'Bounce house',
    brief: 'Put the goal up high and use trampolines to get there.',
    design: [
      { label: '2 or more trampolines', check: (l) => l.count('blue') >= 2 },
      { label: 'Goal in the top half', check: (l) => !!l.goal && l.goal.y < l.H / 2 },
    ],
    play: [reach, { label: 'Bounce 3 or more times', check: (r) => r.won && r.bounces >= 3 }, under(30)],
  },
  {
    id: 'danger',
    icon: '🔥',
    title: 'Danger zone',
    brief: 'Fill the level with danger, but make sure it can still be beaten!',
    design: [
      { label: '3 or more danger parts', check: (l) => l.count('red') >= 3 },
      goalSet,
    ],
    play: [reach, noFalls, under(20)],
  },
  {
    id: 'sky',
    icon: '⛰️',
    title: 'Sky high',
    brief: 'Start at the bottom and finish at the very top.',
    design: [
      { label: 'Start in the bottom half', check: (l) => l.start.y > l.H / 2 },
      { label: 'Goal in the top quarter', check: (l) => !!l.goal && l.goal.y < l.H / 4 },
    ],
    play: [reach, noFalls, under(25)],
  },
  {
    id: 'speed',
    icon: '⚡',
    title: 'Speed run',
    brief: 'Make a fast track from one side of the page to the other.',
    design: [
      { label: 'Start on the left side', check: (l) => l.start.x < l.W / 4 },
      { label: 'Goal on the right side', check: (l) => !!l.goal && l.goal.x > (l.W * 3) / 4 },
    ],
    play: [reach, under(10), noFalls],
  },
  {
    id: 'maze',
    icon: '🌀',
    title: 'Long way round',
    brief: 'Put the goal close to the start, but make the path to it long and tricky.',
    design: [
      { label: 'Goal close to the start', check: (l) => !!l.goal && Math.hypot(l.goal.x - l.start.x, l.goal.y - l.start.y) < l.W / 4 },
      { label: '4 or more pieces of ground', check: (l) => l.count('black') >= 4 },
    ],
    play: [reach, { label: 'Take 15 seconds or more', check: (r) => r.won && r.seconds >= 15 }, { label: 'Collect every coin', check: (r) => r.won && r.coinsTaken === r.coinsTotal }],
  },
];

// The goal is the biggest green shape.
export function findGoal(det) {
  const greens = det?.blobs?.green || [];
  let best = null;
  for (const g of greens) if (!best || g.area > best.area) best = g;
  return best ? { x: best.x, y: best.y } : null;
}

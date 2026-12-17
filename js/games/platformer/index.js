// Platformer: run and jump a stick figure across the level you drew.
import { Level, Game, setFeel } from './physics.js';
import { drawBuild, drawPlay, hudItems } from './draw.js';
import { playEvent } from './fx.js';
import { makeDemo } from './demo.js';
import { CHALLENGES, findGoal } from './challenges.js';

export default {
  id: 'platformer',
  name: 'Platformer',
  icon: '🏃',
  tagline: 'Run and jump a stick figure across the level you drew.',
  colours: { black: 'Ground', blue: 'Trampoline', red: 'Danger', green: 'Goal', orange: 'Coins' },
  buildHint: 'Draw, then press Play. Click the paper to move the start flag.',
  playHint: '← → move · Space or ↑ jump · hold Shift to run · R restart',
  // What the A and B buttons do (shown on the touch buttons).
  buttons: { a: 'Jump', b: 'Run' },
  usesStart: true,
  defaultStart: { x: 80, y: 560 },
  settings: [
    { id: 'lives', label: 'Lives', value: '3', options: [['3', '3'], ['5', '5'], ['Infinity', 'Unlimited']] },
    { id: 'feel', label: 'Feel', value: 'normal', options: [['floaty', 'Floaty'], ['normal', 'Normal'], ['snappy', 'Snappy']] },
  ],

  makeDemo,
  drawBuild,
  challenges: CHALLENGES,
  // What the challenge checks look at in a drawing.
  levelFacts(det, start, W, H) {
    return { det, start, W, H, goal: findGoal(det), count: (c) => det?.counts?.[c] || 0 };
  },

  // A level with no start flag yet: stand on the left-most piece of ground.
  guessStart(det) {
    let best = null;
    for (const o of det.outlines) {
      if (o.type !== 'black') continue;
      const minX = Math.min(...o.points.map((p) => p.x));
      if (!best || minX < best.minX) best = { o, minX };
    }
    if (!best) return { x: 70, y: 90 };
    const x = best.minX + 22;
    const tops = best.o.points.filter((p) => Math.abs(p.x - x) < 14).map((p) => p.y);
    const y = tops.length ? Math.min(...tops) - 2 : Math.min(...best.o.points.map((p) => p.y)) - 2;
    return { x: Math.max(12, x), y: Math.max(50, y) };
  },

  // Anything worth telling the players before they start.
  checkLevel(det) {
    return det.counts.green ? null : 'No green goal yet. Draw one to win!';
  },

  create({ det, start, settings, W, H }) {
    const lives = settings.lives === 'Infinity' ? Infinity : Number(settings.lives) || 3;
    setFeel(settings.feel);
    const game = new Game(new Level(det, W, H), start, lives);
    game.events.push({ type: 'spawn', x: game.player.x, y: game.player.y });
    // Where the player was before the last step, for smooth drawing between steps.
    let prev = { x: game.player.x, y: game.player.y };
    let bounces = 0;   // for challenges
    const session = {
      get state() { return game.state; },
      game,
      drawnX: game.player.x,
      update(input, fx, sfx) {
        prev = { x: game.player.x, y: game.player.y };
        // A (or up on a keyboard or controller) jumps; B runs. Up on the touch
        // D-pad doesn't jump: thumbs drift upwards while running.
        game.update({
          left: input.left,
          right: input.right,
          jumpHeld: input.upKey || input.a,
          jumpPressed: input.upKeyPressed || input.aPressed,
          run: input.b,
        });
        for (const e of game.events) {
          if (e.type === 'bounce') bounces++;
          playEvent(e, fx, sfx);
        }
        game.events.length = 0;
      },
      draw(ctx, view) {
        // Draw the player part-way between its last two positions. A big jump
        // (respawning) isn't smoothed.
        const p = game.player, a = view.alpha ?? 1;
        let shown = p;
        if (a < 1 && Math.hypot(p.x - prev.x, p.y - prev.y) < 40) {
          shown = Object.assign(Object.create(p), { x: prev.x + (p.x - prev.x) * a, y: prev.y + (p.y - prev.y) * a });
        }
        session.drawnX = shown.x;
        drawPlay(ctx, game, view, shown);
      },
      hud() { return hudItems(game); },
      // What the zoomed-in view follows.
      focus() {
        const p = game.player;
        return { x: p.x, y: p.y - 24, vx: p.vx, facing: p.facing };
      },
      restart() { game.restart(); prev = { x: game.player.x, y: game.player.y }; bounces = 0; },
      // How the run went, for challenge stars.
      runStats() {
        return {
          won: game.state === 'won', seconds: game.seconds, deaths: game.deaths,
          coinsTaken: game.coinsTaken, coinsTotal: game.coinsTotal, bounces,
        };
      },
      endCard() {
        const won = game.state === 'won';
        const stats = [];
        if (won) stats.push(`Time ${game.seconds.toFixed(1)}s`);
        if (game.coinsTotal) stats.push(`Coins ${game.coinsTaken}/${game.coinsTotal}`);
        if (won) {
          if (Number.isFinite(game.maxLives)) stats.push(game.deaths ? `${game.lives} ${game.lives === 1 ? 'life' : 'lives'} left` : 'No lives lost!');
          else stats.push(game.deaths ? `${game.deaths} ${game.deaths === 1 ? 'fall' : 'falls'}` : 'First try!');
        } else {
          stats.push('Can you find a safer way?');
        }
        return {
          won,
          title: won ? 'Level complete! 🎉' : 'Out of lives!',
          stats: stats.join(' · '),
          retry: won ? 'Play again' : 'Try again',
        };
      },
    };
    return session;
  },
};

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Shithead, allCards, beats, chooseMove, value } from '../shithead.ts';

// A repeatable stand-in for Math.random (mulberry32).
const seeded = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0;

  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);

  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

test('what beats what', () => {
  assert.ok(beats([], '3C'));
  assert.ok(beats(['9C'], '9D'));
  assert.ok(!beats(['9C'], '7D'));
  assert.ok(beats(['KC'], 'AD'));
  assert.ok(!beats(['AD'], 'KC'));
  // Twos, fours, eights, tens and jokers go on anything.
  ['2C', '4C', '8C', 'TC', 'J1'].forEach((card) => assert.ok(beats(['AD'], card)));
  // Anything goes on a two.
  assert.ok(beats(['AD', '2C'], '3C'));
  // A four and an eight are seen through.
  assert.ok(!beats(['QD', '4C'], '5C'));
  assert.ok(beats(['QD', '4C', '8D'], 'KC'));
  assert.ok(beats(['4C'], '3C'));
  // Only a joker or a ten answers a joker.
  assert.ok(!beats(['J1'], 'AC'));
  assert.ok(!beats(['J1'], '2C'));
  assert.ok(beats(['J1'], 'J2'));
  assert.ok(beats(['J1'], 'TC'));
});

test('a deal gives everyone nine cards, the best three of six face up', () => {
  const game = new Shithead(['a', 'b', 'c'], seeded(1));

  assert.equal(game.deck.length, 54 - 27);

  game.players.forEach(({ hand, faceUp, faceDown }) => {
    assert.deepEqual([hand.length, faceUp.length, faceDown.length], [3, 3, 3]);
    assert.ok(
      Math.max(...hand.map(value)) <= Math.min(...faceUp.map(value))
    );
  });
});

test('only the player whose go it is plays, and only cards of one value from their hand', () => {
  const game = new Shithead(['a', 'b'], seeded(2)),
    [first, second] = game.players;

  assert.deepEqual(game.play(1, [second.hand[0]]), {
    ok: false,
    reason: "It isn't your go.",
  });
  assert.equal(game.play(0, []).ok, false);
  assert.equal(game.play(0, [second.hand[0]]).ok, false);
  assert.equal(game.play(0, [first.hand[0], first.hand[0]]).ok, false);
  assert.equal(game.version, 0);
});

test('special cards do what they say', () => {
  const game = new Shithead(['a', 'b', 'c'], seeded(3)),
    give = (seat: number, cards: string[]): void => {
      game.players[seat].hand = cards;
    };

  // An eight skips the next player.
  give(0, ['8C', '3C', '3D']);
  assert.deepEqual(game.play(0, ['8C']), { ok: true, outcome: 'played' });
  assert.equal(game.current, 2);

  // A card that doesn't beat the pile picks it up, and the same player goes again.
  game.discard = ['KC'];
  give(2, ['5C', '6C', '7C']);
  assert.deepEqual(game.play(2, ['5C']), { ok: true, outcome: 'picked-up' });
  assert.equal(game.current, 2);
  assert.deepEqual(game.discard, []);
  assert.ok(['KC', '5C'].every((card) => game.players[2].hand.includes(card)));

  // A ten burns the pile.
  game.discard = ['KC'];
  give(2, ['TC', '6C', '7C']);
  game.play(2, ['TC']);
  assert.deepEqual(game.discard, []);
  assert.ok(game.burnt.includes('KC') && game.burnt.includes('TC'));
  assert.equal(game.current, 0);

  // Four of a kind burn it too.
  game.discard = ['9C', '9D'];
  give(0, ['9H', '9S', '3C']);
  game.play(0, ['9H', '9S']);
  assert.deepEqual(game.discard, []);

  // A joker gives the next go to whoever is named, and is burnt once it has been answered.
  give(1, ['J1', '3D', '3H']);
  game.play(1, ['J1'], 0);
  assert.equal(game.current, 0);
  give(0, ['AC', '3S', '5D']);
  assert.deepEqual(game.play(0, ['AC']), { ok: true, outcome: 'picked-up' });
  assert.ok(game.burnt.includes('J1'));
  assert.ok(!game.players[0].hand.includes('J1'));
});

test('a view shows a seat nothing that is hidden from it, all through games the computer plays', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const players = 2 + (seed % 4),
      game = new Shithead(
        new Array(players).fill(0).map((value, index) => `p${index}`),
        seeded(seed)
      );

    let moves = 0;

    while (game.winner === null) {
      for (let seat = 0; seat < players; seat++) {
        const view = game.viewFor(seat),
          shown = new Set([
            ...view.hand,
            ...view.discard,
            ...view.players.flatMap(({ faceUp }) => faceUp),
          ]),
          text = JSON.stringify({ ...view, last: null });

        game.hiddenFrom(seat).forEach((card) => {
          assert.ok(!shown.has(card));
          assert.ok(!text.includes(`"${card}"`), `${card} leaked to seat ${seat}`);
        });
      }

      const { cards, target } = chooseMove(game.viewFor(game.current));

      assert.equal(game.play(game.current, cards, target).ok, true);

      // Every card is always in exactly one place.
      assert.equal(
        [
          ...game.deck,
          ...game.discard,
          ...game.burnt,
          ...game.players.flatMap(({ hand, faceUp, faceDown }) => [
            ...hand,
            ...faceUp,
            ...faceDown,
          ]),
        ].sort().join(),
        [...allCards].sort().join()
      );

      assert.ok(++moves < 5000, `seed ${seed} never ends`);
    }

    const winner = game.players[game.winner];

    assert.equal(
      winner.hand.length + winner.faceUp.length + winner.faceDown.length,
      0
    );
  }
});

test('eights and jokers with two players, and jokers played together or given to nobody', () => {
  const two = new Shithead(['a', 'b'], seeded(5));

  // With two players an eight comes straight back round.
  two.players[0].hand = ['8C', '3C', '3D'];
  two.play(0, ['8C']);
  assert.equal(two.current, 0);

  const three = new Shithead(['a', 'b', 'c'], seeded(6));

  // Two jokers together still go to the one player named.
  three.players[0].hand = ['J1', 'J2', '3C'];
  assert.deepEqual(three.play(0, ['J1', 'J2'], 2), { ok: true, outcome: 'played' });
  assert.equal(three.current, 2);

  // A joker given to nobody, to oneself or to nobody who is playing goes to the next player.
  for (const target of [undefined, 2, 7, -1, 1.5]) {
    const game = new Shithead(['a', 'b', 'c'], seeded(7));

    game.current = 2;
    game.players[2].hand = ['J1', '3C', '3D'];
    game.play(2, ['J1'], target);

    assert.equal(game.current, 0);
  }
});

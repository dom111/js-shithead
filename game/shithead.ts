// The rules of Shithead as js/shithead.js plays them, with nothing of the page in them: no DOM, no prompts, no
// globals. One `Shithead` holds a whole game, hidden cards and all, and belongs on the host. What a seat may see of
// it comes from `viewFor`, and a seat changes it only through `play`.

export type CardId = string;

const SUITS = ['C', 'D', 'H', 'S'],
  RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K'];

export const JOKERS: CardId[] = ['J1', 'J2'];

export const allCards: CardId[] = [
  ...SUITS.flatMap((suit) => RANKS.map((rank) => rank + suit)),
  ...JOKERS,
];

export const isJoker = (card: CardId): boolean => JOKERS.includes(card);

export type Special = 'reset' | 'see-through' | 'miss-a-go' | 'burn' | 'joker';

/** What a card does beyond its value: twos reset, fours are seen through, eights skip, tens burn, jokers are given. */
export const special = (card: CardId): Special | null =>
  isJoker(card)
    ? 'joker'
    : (
        {
          '2': 'reset',
          '4': 'see-through',
          '8': 'miss-a-go',
          T: 'burn',
        } as { [rank: string]: Special }
      )[card[0]] ?? null;

const VALUES: { [rank: string]: number } = {
  A: 15,
  '2': 14,
  '3': 3,
  '4': 18,
  '5': 5,
  '6': 6,
  '7': 7,
  '8': 17,
  '9': 9,
  T: 21,
  J: 11,
  Q: 12,
  K: 13,
};

/** A card's value: aces are high, and the special cards sort above them. Cards played together share one. */
export const value = (card: CardId): number =>
  isJoker(card) ? 20 : VALUES[card[0]];

/** Whether `played` may go on a pile, whose top is its last card. */
export const beats = (
  pile: CardId[],
  played: CardId,
  index: number = pile.length - 1
): boolean => {
  if (index < 0) {
    return true;
  }

  const top = pile[index],
    kind = special(top);

  if (kind === 'reset') {
    return true;
  }

  // A four or an eight is played against as whatever lies under it.
  if (kind === 'see-through' || kind === 'miss-a-go') {
    return beats(pile, played, index - 1);
  }

  // Only another joker, or a ten to burn it, answers a joker.
  if (kind === 'joker') {
    return isJoker(played) || special(played) === 'burn';
  }

  if (special(played)) {
    return true;
  }

  return value(top) <= value(played);
};

export type PlayerState = {
  name: string;
  hand: CardId[];
  faceUp: CardId[];
  faceDown: CardId[];
};

export type Outcome = 'played' | 'picked-up' | 'won';

export type PlayResult =
  | { ok: true; outcome: Outcome }
  | { ok: false; reason: string };

export type LastPlay = {
  seat: number;
  cards: CardId[];
  outcome: Outcome;
};

/** A game as one seat sees it: its own hand, and of everything else only what is face up or a count. */
export type View = {
  version: number;
  seat: number;
  current: number;
  winner: number | null;
  deck: number;
  discard: CardId[];
  burnt: number;
  hand: CardId[];
  players: {
    name: string;
    hand: number;
    faceUp: CardId[];
    faceDown: number;
  }[];
  last: LastPlay | null;
};

export type Random = () => number;

const shuffle = <T>(items: T[], random: Random): T[] => {
  for (let index = items.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));

    [items[index], items[other]] = [items[other], items[index]];
  }

  return items;
};

export const minimumPlayers = 2,
  maximumPlayers = 5;

export class Shithead {
  readonly players: PlayerState[];
  deck: CardId[];
  discard: CardId[] = [];
  burnt: CardId[] = [];
  current = 0;
  winner: number | null = null;
  last: LastPlay | null = null;
  version = 0;
  #random: Random;

  constructor(names: string[], random: Random = Math.random) {
    if (names.length < minimumPlayers || names.length > maximumPlayers) {
      throw new RangeError(
        `Shithead is for ${minimumPlayers} to ${maximumPlayers} players.`
      );
    }

    this.#random = random;
    this.deck = shuffle([...allCards], random);

    this.players = names.map((name) => ({
      name,
      hand: [],
      faceUp: [],
      faceDown: [],
    }));

    (['faceDown', 'faceUp', 'hand'] as const).forEach((pile) => {
      for (let card = 0; card < 3; card++) {
        this.players.forEach((player) => player[pile].push(this.deck.pop()!));
      }
    });

    // Each player's best three of the six they can see go face up, for the end of the game.
    this.players.forEach((player) => {
      const six = [...player.faceUp, ...player.hand].sort(
        (a, b) => value(a) - value(b)
      );

      player.faceUp = six.splice(3);
      player.hand = six;
    });
  }

  /**
   * `seat` plays `cards` from its hand, all of one value. Cards that don't beat the pile are still played: the
   * player picks the pile up with them, and plays again. A joker gives the next go to `target`.
   */
  play(seat: number, cards: CardId[], target?: number): PlayResult {
    const player = this.players[seat];

    if (this.winner !== null) {
      return { ok: false, reason: 'The game is over.' };
    }

    if (seat !== this.current || !player) {
      return { ok: false, reason: "It isn't your go." };
    }

    if (
      cards.length === 0 ||
      new Set(cards).size !== cards.length ||
      !cards.every((card) => player.hand.includes(card)) ||
      !cards.every((card) => value(card) === value(cards[0]))
    ) {
      return {
        ok: false,
        reason: 'Play one or more cards of the same value from your hand.',
      };
    }

    const succeeds = cards.every((card) => beats(this.discard, card)),
      top = this.discard[this.discard.length - 1];

    player.hand = player.hand.filter((card) => !cards.includes(card));

    // A joker is answered once, whatever the answer was.
    if (top !== undefined && isJoker(top)) {
      this.burnt.push(this.discard.pop()!);
    }

    this.version++;

    if (!succeeds) {
      player.hand.push(...this.discard.splice(0), ...cards);
      this.last = { seat, cards, outcome: 'picked-up' };

      return { ok: true, outcome: 'picked-up' };
    }

    const kind = special(cards[0]);

    this.discard.push(...cards);

    if (
      kind === 'burn' ||
      (this.discard.length >= 4 &&
        this.discard
          .slice(-4)
          .every((card) => value(card) === value(cards[0])))
    ) {
      this.burnt.push(...this.discard.splice(0));
    }

    if (player.hand.length < 3 && this.deck.length > 0) {
      player.hand.push(
        ...this.deck.splice(-Math.min(3 - player.hand.length, this.deck.length))
      );
    } else if (player.hand.length === 0) {
      if (player.faceUp.length > 0) {
        player.hand.push(...player.faceUp.splice(0));
      } else if (player.faceDown.length > 0) {
        player.hand.push(
          ...player.faceDown.splice(
            Math.floor(this.#random() * player.faceDown.length),
            1
          )
        );
      } else {
        this.winner = seat;
        this.last = { seat, cards, outcome: 'won' };

        return { ok: true, outcome: 'won' };
      }
    }

    const count = this.players.length;

    if (kind === 'joker') {
      this.current =
        target !== undefined &&
        Number.isInteger(target) &&
        target >= 0 &&
        target < count &&
        target !== seat
          ? target
          : (seat + 1) % count;
    } else {
      this.current =
        (seat + 1 + (kind === 'miss-a-go' ? cards.length : 0)) % count;
    }

    this.last = { seat, cards, outcome: 'played' };

    return { ok: true, outcome: 'played' };
  }

  viewFor(seat: number): View {
    return {
      version: this.version,
      seat,
      current: this.current,
      winner: this.winner,
      deck: this.deck.length,
      discard: [...this.discard],
      burnt: this.burnt.length,
      hand: [...this.players[seat].hand],
      players: this.players.map(({ name, hand, faceUp, faceDown }) => ({
        name,
        hand: hand.length,
        faceUp: [...faceUp],
        faceDown: faceDown.length,
      })),
      last: this.last && { ...this.last, cards: [...this.last.cards] },
    };
  }

  /** The cards `seat` must not be shown: everyone else's hands, every face-down card, the deck and what is burnt. */
  hiddenFrom(seat: number): CardId[] {
    return [
      ...this.deck,
      ...this.burnt,
      ...this.players.flatMap(({ hand, faceDown }, index) => [
        ...(index === seat ? [] : hand),
        ...faceDown,
      ]),
    ];
  }
}

export type Move = { cards: CardId[]; target?: number };

/**
 * The move the computer makes, from what one seat can see: the lowest cards that beat the pile, all of that value
 * together unless they are high ones, and a joker to whoever holds the most cards. With nothing that beats the pile
 * it plays its lowest card, and picks the pile up.
 */
export const chooseMove = (view: View): Move => {
  const hand = [...view.hand].sort((a, b) => value(a) - value(b)),
    playing = value(hand.find((card) => beats(view.discard, card)) ?? hand[0]),
    cards = hand.filter((card) => value(card) === playing),
    others = view.players
      .map((player, seat) => ({
        seat,
        held: player.hand + player.faceUp.length + player.faceDown,
      }))
      .filter(({ seat }) => seat !== view.seat)
      .sort((a, b) => b.held - a.held);

  return {
    cards: playing > 12 ? cards.slice(0, 1) : cards,
    target: others[0]?.seat,
  };
};

export default Shithead;

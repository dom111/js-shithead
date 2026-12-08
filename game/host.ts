import { Transport } from '../packages/link-room/src/transport.ts';
import type { MessagePipe } from '../packages/link-room/src/index.ts';
import type { HostProtocol, Lobby, SeatKind } from './protocol.ts';
import { Shithead, chooseMove, maximumPlayers, minimumPlayers } from './shithead.ts';
import type { Random } from './shithead.ts';

// The one place a game is held. Every player, the one on the host's own page included, is a seat on a pipe, and a
// seat is only ever sent its own view: what it mustn't see never leaves here, so there is nothing for the page at
// the other end to filter, or to be trusted with. A seat nobody sits in, or whose player has gone, is played by
// the computer.

type Seat = {
  name: string;
  kind: SeatKind;
  transport?: Transport<HostProtocol>;
};

const COMPUTERS = ['Ada', 'Babbage', 'Hopper', 'Turing', 'Lovelace'];

export type GameHostOptions = {
  seats: number;
  /** How long the computer takes over a move, in milliseconds. */
  thinking?: number;
  random?: Random;
};

export class GameHost {
  #seats: Seat[];
  #game: Shithead | null = null;
  #thinking: number;
  #random: Random;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor({ seats, thinking = 700, random = Math.random }: GameHostOptions) {
    if (seats < minimumPlayers || seats > maximumPlayers) {
      throw new RangeError(
        `A game has ${minimumPlayers} to ${maximumPlayers} seats.`
      );
    }

    this.#thinking = thinking;
    this.#random = random;
    this.#seats = new Array(seats)
      .fill(0)
      .map((): Seat => ({ name: '', kind: 'open' }));
  }

  get game(): Shithead | null {
    return this.#game;
  }

  get started(): boolean {
    return this.#game !== null;
  }

  /** Gives whoever is at the far end of `pipe` the chance to sit down: they ask with `hello`. */
  attach(pipe: MessagePipe): void {
    const transport = new Transport<HostProtocol>(pipe);

    let seat = -1;

    transport.answer('hello', (data) => {
      const name = (data as { name?: unknown } | null)?.name;

      if (seat !== -1) {
        throw new Error('You already have a seat.');
      }

      if (this.started) {
        throw new Error('The game has already started.');
      }

      const free = this.#seats.findIndex(({ kind }) => kind === 'open');

      if (free === -1) {
        throw new Error('Every seat is taken.');
      }

      seat = free;

      this.#seats[seat] = {
        name: String(name ?? '').trim().slice(0, 24) || `Player ${seat + 1}`,
        kind: 'human',
        transport,
      };

      // Once this has returned and the seat is the caller's. The lobby may reach it before this reply does.
      queueMicrotask(() => this.#sendLobby());

      return { seat };
    });

    transport.answer('play', (data) => {
      const { cards, target } = (data ?? {}) as { cards?: unknown; target?: number };

      if (seat === -1 || !this.#game) {
        throw new Error('There is no game to play in yet.');
      }

      const result = this.#game.play(
        seat,
        Array.isArray(cards) ? cards.map(String) : [],
        target
      );

      if (result.ok) {
        queueMicrotask(() => this.#changed());
      }

      return result;
    });

    pipe.onClose(() => {
      transport.dispose();

      if (seat === -1 || this.#closed) {
        return;
      }

      // Before the game a seat that empties is open again. Once it has started, the computer plays it out.
      this.#seats[seat] = this.started
        ? { name: this.#seats[seat].name, kind: 'computer' }
        : { name: '', kind: 'open' };

      this.#sendLobby();

      if (this.started) {
        this.#changed();
      }
    });
  }

  /** Deals a game: the seats nobody took are the computer's. Called again once a game is won, it deals another. */
  start(): void {
    if (this.#game && this.#game.winner === null) {
      throw new Error('A game is being played.');
    }

    let computers = 0;

    this.#seats.forEach((seat, index) => {
      if (seat.kind === 'open') {
        this.#seats[index] = {
          name: COMPUTERS[computers++ % COMPUTERS.length],
          kind: 'computer',
        };
      }
    });

    this.#game = new Shithead(
      this.#seats.map(({ name }) => name),
      this.#random
    );

    this.#sendLobby();
    this.#changed();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);

    this.#seats.forEach(({ transport }) => transport?.pipe.close());
  }

  #sendLobby(): void {
    const seats = this.#seats.map(({ name, kind }) => ({ name, kind }));

    this.#seats.forEach(({ transport }, you) => {
      if (transport && !transport.pipe.closed) {
        transport.send('lobby', {
          you,
          started: this.started,
          seats,
        } satisfies Lobby);
      }
    });
  }

  // Each seat is sent its own view, and the computer is given its go when it is its turn.
  #changed(): void {
    const game = this.#game;

    if (!game || this.#closed) {
      return;
    }

    this.#seats.forEach(({ transport }, seat) => {
      if (transport && !transport.pipe.closed) {
        transport.send('view', game.viewFor(seat));
      }
    });

    clearTimeout(this.#timer);

    if (game.winner !== null || this.#seats[game.current].kind !== 'computer') {
      return;
    }

    this.#timer = setTimeout(() => {
      const { cards, target } = chooseMove(game.viewFor(game.current));

      game.play(game.current, cards, target);

      this.#changed();
    }, this.#thinking);
  }
}

export default GameHost;

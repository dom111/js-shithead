import type { ChannelData } from '../packages/link-room/src/transport.ts';
import type { CardId, PlayResult, View } from './shithead.ts';

export type SeatKind = 'human' | 'computer' | 'open';

export type Lobby = {
  // The seat this was sent to.
  you: number;
  started: boolean;
  seats: { name: string; kind: SeatKind }[];
};

/** What crosses between the host and one seat, as the host has it. A seat's side is `Flip<HostProtocol>`. */
export type HostProtocol = {
  // A seat asks to sit down, and is told which seat it has.
  hello: ChannelData<{ seat: number }, { name: string }>;
  lobby: ChannelData<Lobby, never>;
  // The game as that seat may see it, each time it changes.
  view: ChannelData<View, never>;
  play: ChannelData<PlayResult, { cards: CardId[]; target?: number }>;
};

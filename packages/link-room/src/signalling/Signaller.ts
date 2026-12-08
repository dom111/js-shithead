// How two browsers that can't yet reach each other pass the offer and the answer that let them connect. WebRTC
// leaves this to the application (RFC 9429 §3.1), so it is the part that can be swapped: a tracker, a relay of one's
// own, another tab, or two people pasting text.
//
// Offers and answers are opaque here. The room seals them before they reach a signaller, so one neither reads them
// nor needs to be trusted with them.

export type SignallingSession = {
  close(): void;
};

export type SignallerEvents = {
  /** Something went wrong that the signaller carries on from: a rendezvous that can't be reached, say. */
  onWarning?: (error: Error) => void;
};

export interface Signaller {
  /**
   * The host's side: stay findable under `topic` until closed. `onOffer` is called for each offer that arrives and
   * resolves with the answer to send back, or `null` to send none.
   */
  listen(
    topic: Uint8Array,
    onOffer: (offer: string) => Promise<string | null>,
    events?: SignallerEvents
  ): SignallingSession;

  /**
   * The joining side: get `offer` to whoever listens under `topic`, and keep trying until closed. `onAnswer` is
   * called for each answer that comes back, and there may be several, not all of them from the host.
   */
  offer(
    topic: Uint8Array,
    offer: string,
    onAnswer: (answer: string) => void,
    events?: SignallerEvents
  ): SignallingSession;
}

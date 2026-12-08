# js-shithead
A JavaScript implementation of shithead

The page plays two ways. **Play against the computer** needs nothing but the page: nothing is connected to anything.
**Play with friends** is the same game between browsers, with no server: one player hosts and sends the others a link.
That part is built on [link-room](https://github.com/dom111/link-room), which does the connecting and knows nothing
about cards.

```bash
npm install
```

```bash
npm run build && npm run serve
```

Open the address it prints, host a game, and open the link in another browser or profile. Seats nobody takes are played
by the computer, as is anyone who leaves. A player whose connection goes is put back in their seat when their page
finds the host again, which it tries by itself.

- `game/` holds the rules (`shithead.ts`) and the host (`host.ts`), which sends each seat only what it may see.
- `p2p/main.ts` is the page: one client for the host and for everyone who joins.
- `npm test` runs the unit tests, and `npm run e2e` plays whole games in real browsers (`npx playwright install
  chromium` first, or set `CHROMIUM` to a Chromium you have).
- `node tools/live-check.ts` hosts and joins through the public meeting places and STUN servers and says what happened.
- `node tools/node-peer.ts` (no browser) and `node tools/browser-peer.ts` (the page, headless) each host a game or
  join one from its link and play it out, for trying a connection between two machines.

The computer plays as it did on the original single-player page, which this one replaces: its lowest card that beats
the pile, and every card of that value.

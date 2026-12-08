import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
// @ts-ignore: the reference tracker has no types.
import { Server } from 'bittorrent-tracker';
import { serve } from '../tools/serve.ts';
import type { View } from '../game/shithead.ts';

// Real browsers, real `RTCPeerConnection`s and data channels, and the reference tracker for the rendezvous, all on
// this machine. Each player is a browser context of its own, so nothing is shared between them but the link. No STUN
// server is used (`ice=none`): on one machine the host candidates are enough, so this shows the link, the sealed
// signalling, the channel and the game, and says nothing of getting through a NAT.

let browser: Browser, tracker: any, site: { port: number; close(): void }, base: string, query: string;

before(async () => {
  tracker = new Server({ udp: false, http: false, ws: true, stats: false });

  await new Promise<void>((resolve) => tracker.listen(0, '127.0.0.1', resolve));

  site = await serve(0);
  base = `http://127.0.0.1:${site.port}/?ice=none&rendezvous=ws://127.0.0.1:${
    tracker.ws.address().port
  }`;
  query = '?ice=none';

  browser = await chromium.launch(
    process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}
  );
});

after(async () => {
  await browser?.close();
  site?.close();
  tracker?.close();
});

// A link as a guest opens it, with what these tests need of the page added: no STUN, and perhaps the computer's hand.
const guest = (link: string, extra = ''): string =>
  link.replace('#', `${query}${extra}#`);

const open = async (url: string, name: string): Promise<Page> => {
    const page = await (await browser.newContext()).newPage();

    page.on('pageerror', (error) => {
      throw error;
    });

    await page.goto(url);
    await page.fill('#name', name);
    await page.click('#go');

    return page;
  },
  host = async (seats: number, extra = ''): Promise<{ page: Page; link: string }> => {
    const page = await open(`${base}&seats=${seats}${extra}`, 'Hattie');

    await page.waitForSelector('#link');

    return { page, link: await page.inputValue('#link') };
  },
  views = (page: Page): Promise<View[]> =>
    page.evaluate(() => (globalThis as any).__shithead.views),
  won = (page: Page): Promise<unknown> =>
    page.waitForFunction(
      () => (globalThis as any).__shithead.views.at(-1)?.winner != null,
      undefined,
      { timeout: 60_000 }
    );

test('three browsers play a game to its end through one link, none of them sent another\'s hand', async () => {
  const { page: hattie, link } = await host(3, '&auto'),
    url = new URL(link);

  // The secret is in the fragment and nowhere else, and the link says where to meet, as it isn't the default.
  assert.match(url.hash, /room=[\w-]{22}\.[\w-]{22}/);
  assert.ok(url.hash.includes('via='));
  assert.equal(url.search, '');

  const joiners = await Promise.all([
    open(guest(link, '&auto'), 'Jo'),
    open(guest(link, '&auto'), 'Kit'),
  ]);

  await hattie.waitForFunction(
    () =>
      (globalThis as any).__shithead.lobby?.seats.every(
        ({ kind }: { kind: string }) => kind === 'human'
      )
  );

  // Each joiner really is on a data channel straight to the host.
  for (const page of joiners) {
    assert.equal(
      await page.evaluate(
        () => (globalThis as any).__shithead.connection.connectionState
      ),
      'connected'
    );
  }

  await hattie.click('#start');
  await Promise.all([hattie, ...joiners].map(won));

  const all = await Promise.all([hattie, ...joiners].map(views)),
    winner = all[0].at(-1)!.winner;

  all.forEach((seen) => {
    assert.equal(seen.at(-1)!.winner, winner);
    assert.ok(seen.every((view) => view.seat === seen[0].seat));
    assert.ok(seen.length > 5);
  });

  // The host has the first seat, and the two who joined together have the other two, in whichever order they arrived.
  assert.equal(all[0][0].seat, 0);
  assert.deepEqual(all.map((seen) => seen[0].seat).sort(), [0, 1, 2]);

  // Nothing a seat was sent names a card that, at that version of the game, was in another seat's hand: each seat's
  //  own views say what it held then.
  const held: Map<number, Set<string>>[] = all.map(
    (seen) => new Map(seen.map((view) => [view.version, new Set(view.hand)]))
  );

  all.forEach((seen, seat) =>
    seen.forEach((view) => {
      const shown = JSON.stringify({ ...view, last: null });

      held.forEach((versions, other) => {
        if (other !== seat) {
          versions
            .get(view.version)
            ?.forEach((card) =>
              assert.ok(
                !shown.includes(`"${card}"`),
                `seat ${seat} was shown ${card} from seat ${other}'s hand`
              )
            );
        }
      });
    })
  );
});

test('a seat nobody takes and a player who leaves are both played by the computer', async () => {
  const { page: hattie, link } = await host(3, '&auto'),
    jo = await open(guest(link), 'Jo');

  await jo.waitForFunction(() => (globalThis as any).__shithead.lobby);
  await hattie.click('#start');
  await jo.waitForFunction(() => (globalThis as any).__shithead.views.length > 0);

  await jo.context().close();

  await hattie.waitForFunction(
    () =>
      (globalThis as any).__shithead.lobby.seats.filter(
        ({ kind }: { kind: string }) => kind === 'computer'
      ).length === 2,
    undefined,
    { timeout: 30_000 }
  );

  await won(hattie);
});

test('a full room turns a player away, and a host that goes is noticed', async () => {
  const { page: hattie, link } = await host(2),
    jo = await open(guest(link), 'Jo');

  await jo.waitForFunction(() => (globalThis as any).__shithead.lobby);

  const late = await open(guest(link), 'Late');

  await late.waitForFunction(
    () => document.getElementById('status')!.textContent === 'That game is full.'
  );

  await hattie.context().close();

  await jo.waitForFunction(() =>
    document.getElementById('status')!.textContent!.includes('has gone')
  );
});

test('a game against the computer is played to its end with nothing connected to anything', async () => {
  const page = await (await browser.newContext()).newPage(),
    asked: string[] = [],
    sockets: string[] = [];

  page.on('pageerror', (error) => {
    throw error;
  });
  page.on('websocket', (socket) => sockets.push(socket.url()));
  page.on('request', (request) => asked.push(request.url()));

  // A rendezvous that isn't there: against the computer it is never asked for.
  await page.goto(
    `http://127.0.0.1:${site.port}/?rendezvous=ws://127.0.0.1:1&seats=2&auto`
  );
  await page.fill('#name', 'Solo');
  await page.click('#solo');
  await won(page);

  const seen = await views(page);

  assert.ok(seen.length > 5);
  assert.equal(seen[0].players.length, 2);
  assert.equal(await page.locator('#link').count(), 0);
  assert.deepEqual(sockets, []);
  assert.ok(asked.every((url) => url.startsWith(`http://127.0.0.1:${site.port}/`)));
  assert.equal(
    await page.evaluate(() => (globalThis as any).__shithead.connection ?? null),
    null
  );

  await page.context().close();
});

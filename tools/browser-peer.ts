// The page itself as one end of a game between two machines, in a headless Chromium: hosts and prints the link, or
// joins from one, plays the computer's moves, and says which kinds of address the connection used.
//
//   node tools/browser-peer.ts host [seats]
//   node tools/browser-peer.ts join '<link>'
import { chromium } from 'playwright';
import { serve } from './serve.ts';

const [role, argument] = process.argv.slice(2),
  site = await serve(0),
  page_ = `http://127.0.0.1:${site.port}/p2p.html`,
  browser = await chromium.launch(
    process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}
  ),
  page = await (await browser.newContext()).newPage(),
  started = Date.now(),
  log = (...parts: unknown[]): void =>
    console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s]`, ...parts),
  state = <T>(read: string): Promise<T> =>
    page.evaluate(`(() => { const s = globalThis.__shithead; return ${read}; })()`) as Promise<T>;

try {
  if (role === 'host') {
    await page.goto(`${page_}?auto&seats=${argument ?? 2}`);
    await page.fill('#name', 'Browser host');
    await page.click('#go');
    await page.waitForSelector('#link');

    console.log(await page.inputValue('#link'));
    log('hosting; waiting for a guest');

    await page.waitForFunction(
      () => (globalThis as any).__shithead.lobby?.seats.filter((seat: any) => seat.kind === 'human').length > 1,
      undefined,
      { timeout: 120_000 }
    );
    log('a guest is in:', await state('s.lobby.seats.map((seat) => seat.name)'));
    await page.click('#start');
  } else {
    await page.goto(`${page_}?auto#${new URL(argument).hash.slice(1)}`);
    await page.fill('#name', 'Browser guest');
    await page.click('#go');
    await page.waitForFunction(() => (globalThis as any).__shithead.lobby, undefined, { timeout: 120_000 }).catch(
      async (error) => {
        log('did not get in:', await page.textContent('#status'), '|', await page.textContent('#warnings'));

        throw error;
      }
    );
    log('in:', await page.textContent('#status'));
    log(
      'route:',
      await page.evaluate(async () => {
        const stats = [...(await (globalThis as any).__shithead.connection.getStats()).values()],
          pair = stats.find((s: any) => s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded'),
          by = (id: string) => stats.find((s: any) => s.id === id);

        return {
          gathered: [...new Set(stats.filter((s: any) => s.type === 'local-candidate').map((s: any) => s.candidateType))],
          used: pair && { local: by(pair.localCandidateId)?.candidateType, remote: by(pair.remoteCandidateId)?.candidateType },
          roundTripMs: pair && Math.round(pair.currentRoundTripTime * 1000),
        };
      })
    );
  }

  await page.waitForFunction(() => (globalThis as any).__shithead.views.at(-1)?.winner != null, undefined, {
    timeout: 180_000,
  });
  log(
    'game over:',
    await state('({ views: s.views.length, winner: s.views.at(-1).winner, me: s.views.at(-1).seat, version: s.views.at(-1).version })')
  );
} finally {
  await browser.close();
  site.close();
}

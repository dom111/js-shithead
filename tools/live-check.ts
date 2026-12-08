// A host and a joiner in two separate browser contexts, with the page's defaults: the public trackers and public
// STUN servers. Says how long joining took and what kinds of ICE candidate were gathered and used. Both browsers are
// on this machine, so it shows the public rendezvous and STUN working, not a NAT being crossed.
import { chromium } from 'playwright';
import { serve } from './serve.ts';

const site = await serve(0),
  browser = await chromium.launch(
    process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}
  ),
  open = async (url: string, name: string) => {
    const page = await (await browser.newContext()).newPage();

    await page.goto(url);
    await page.fill('#name', name);
    await page.click('#go');

    return page;
  };

try {
  const host = await open(`http://127.0.0.1:${site.port}/p2p.html?seats=2`, 'Host');

  await host.waitForSelector('#link');

  const link = await host.inputValue('#link'),
    started = Date.now(),
    joiner = await open(link, 'Joiner');

  console.log('link:', link.replace(/room=[\w-]+/, 'room=…'));

  await joiner.waitForFunction(() => (globalThis as any).__shithead.lobby, undefined, { timeout: 60_000 });

  console.log(`joined in ${Date.now() - started} ms`);
  console.log(
    await joiner.evaluate(async () => {
      const connection: RTCPeerConnection = (globalThis as any).__shithead.connection,
        stats = [...(await connection.getStats()).values()],
        pair = stats.find((s) => s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded'),
        by = (id: string) => stats.find((s) => s.id === id);

      return {
        gathered: [...new Set(stats.filter((s) => s.type === 'local-candidate').map((s) => s.candidateType))],
        used: pair && { local: by(pair.localCandidateId)?.candidateType, remote: by(pair.remoteCandidateId)?.candidateType },
        sctpMaxMessageSize: connection.sctp?.maxMessageSize,
      };
    })
  );
  console.log('warnings:', await joiner.textContent('#warnings'), '|', await host.textContent('#warnings'));
} finally {
  await browser.close();
  site.close();
}

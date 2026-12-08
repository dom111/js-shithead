// Tries the signaller against the public trackers: an offer out and an answer back through each, with no WebRTC.
import { TrackerSignaller, publicTrackers, deriveRoomKeys, createRoomSecret } from '../packages/peer-room/src/index.ts';

const urls = process.argv.slice(2).length ? process.argv.slice(2) : publicTrackers;

for (const url of urls) {
  const { topic } = await deriveRoomKeys('peer-room-check', createRoomSecret()),
    signaller = new TrackerSignaller([url], { retry: 2000 }),
    started = Date.now(),
    host = signaller.listen(topic, async (offer) => `re ${offer}`, { onWarning: (e) => console.log('  host warning:', e.message) }),
    result = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => { session.close(); resolve('no answer in 12 s'); }, 12_000),
        session = signaller.offer(topic, 'ping', (answer) => { clearTimeout(timer); session.close(); resolve(`${answer} in ${Date.now() - started} ms`); });
    });

  host.close();
  console.log(url, '→', result);
}
process.exit(0);

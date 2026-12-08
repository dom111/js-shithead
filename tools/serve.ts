// Serves the repository's files on localhost, for the P2P page and its tests.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url)),
  types: { [extension: string]: string } = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.map': 'application/json',
  };

export const serve = (port: number): Promise<{ port: number; close(): void }> =>
  new Promise((resolve) => {
    const server = createServer(async (request, response) => {
      const path = normalize(
          decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname)
        ),
        file = join(root, path.endsWith(sep) ? join(path, 'index.html') : path);

      try {
        if (!file.startsWith(root)) {
          throw new Error('outside');
        }

        const body = await readFile(file);

        response.writeHead(200, {
          'Content-Type': types[extname(file)] ?? 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        response.end(body);
      } catch {
        response.writeHead(404).end('Not found');
      }
    });

    server.listen(port, '127.0.0.1', () =>
      resolve({
        port: (server.address() as { port: number }).port,
        close: () => {
          server.closeAllConnections();
          server.close();
        },
      })
    );
  });

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { port } = await serve(Number(process.env.PORT ?? 8081));

  console.log(`http://127.0.0.1:${port}/p2p.html`);
}

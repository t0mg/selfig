import { defineConfig } from 'vite';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

export default defineConfig({
  base: process.env.NODE_ENV === 'production' ? '/selfig/' : '/',
  publicDir: 'public',
  server: {
    port: 3000,
  },
  plugins: [
    {
      name: 'serve-data',
      configureServer(server) {
        // Serve data/ directory files & local CORS proxy for LEGO part thumbnails in dev
        server.middlewares.use(async (req, res, next) => {
          const partMatch = req.url?.match(/^\/api\/part-image\/(\d{3,10})$/);
          if (partMatch) {
            const id = partMatch[1];
            res.setHeader('Access-Control-Allow-Origin', '*');
            const localPath = join(process.cwd(), 'data', 'images', `${id}.webp`);
            if (existsSync(localPath)) {
              res.setHeader('Content-Type', 'image/webp');
              res.end(readFileSync(localPath));
              return;
            }
            try {
              const upstream = await fetch(
                `https://www.lego.com/cdn/mff/optimised/thumbnails/${id}_0.webp`,
              );
              if (upstream.ok) {
                res.setHeader(
                  'Content-Type',
                  upstream.headers.get('content-type') || 'image/webp',
                );
                res.end(Buffer.from(await upstream.arrayBuffer()));
                return;
              }
            } catch {
              // Fall through to 502
            }
            res.statusCode = 502;
            res.end('Image fetch failed');
            return;
          }

          if (req.url?.startsWith('/data/')) {
            const filePath = join(process.cwd(), req.url);
            if (existsSync(filePath)) {
              const content = readFileSync(filePath);
              if (filePath.endsWith('.json')) {
                res.setHeader('Content-Type', 'application/json');
              } else if (filePath.endsWith('.webp')) {
                res.setHeader('Content-Type', 'image/webp');
              }
              res.end(content);
              return;
            }
          }
          next();
        });
      },
    },
  ],
});

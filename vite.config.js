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
          const parsedUrl = new URL(req.url || '/', 'http://localhost');
          const partMatch = parsedUrl.pathname.match(/^\/api\/part-image\/(\d{3,10})$/);
          if (partMatch) {
            const id = partMatch[1];
            const source = parsedUrl.searchParams.get('source') === 'pab' ? 'pab' : 'bam';
            res.setHeader('Access-Control-Allow-Origin', '*');
            const urls =
              source === 'pab'
                ? [`https://www.lego.com/cdn/product-assets/element.img.photoreal.192x192/${id}.jpg`]
                : [
                    `https://www.lego.com/cdn/mff/optimised/thumbnails/${id}_0.webp`,
                    `https://www.lego.com/cdn/product-assets/element.img.photoreal.192x192/${id}.jpg`,
                  ];
            for (const imageUrl of urls) {
              try {
                const upstream = await fetch(imageUrl);
                if (upstream.ok) {
                  res.setHeader(
                    'Content-Type',
                    upstream.headers.get('content-type') ||
                      (imageUrl.endsWith('.jpg') ? 'image/jpeg' : 'image/webp'),
                  );
                  res.end(Buffer.from(await upstream.arrayBuffer()));
                  return;
                }
              } catch {
                // Try next fallback URL
              }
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

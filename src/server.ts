import {
  AngularNodeAppEngine,
  createNodeRequestHandler,
  isMainModule,
  writeResponseToNodeResponse,
} from '@angular/ssr/node';
import express from 'express';
import {join} from 'node:path';

const browserDistFolder = join(import.meta.dirname, '../browser');

const app = express();
const angularApp = new AngularNodeAppEngine();

/**
 * Example Express Rest API endpoints can be defined here.
 * Uncomment and define endpoints as necessary.
 *
 * Example:
 * ```ts
 * app.get('/api/{*splat}', (req, res) => {
 *   // Handle API request
 * });
 * ```
 */

/**
 * Proxy API endpoint for data saving browser
 */
app.get('/api/proxy', async (req, res): Promise<void> => {
  const target = req.query['url'] as string;
  if (!target) {
    res.status(400).send('No url');
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(target);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      res.status(400).send('Invalid protocol');
      return;
    }
  } catch {
    res.status(400).send('Invalid url');
    return;
  }

  try {
    const r = await fetch(parsed.toString(), { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const text = await r.text();
    const rawBytes = Buffer.byteLength(text, 'utf8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'X-DataSlim-Raw-Bytes');
    res.setHeader('X-DataSlim-Raw-Bytes', String(rawBytes));
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(text);
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    res.status(500).send('Failed: ' + message);
  }
});

/**
 * Serve static files from /browser
 */
app.use(
  express.static(browserDistFolder, {
    maxAge: '1y',
    index: false,
    redirect: false,
  }),
);

/**
 * Handle all other requests by rendering the Angular application.
 */
app.use((req, res, next) => {
  angularApp
    .handle(req)
    .then((response) =>
      response ? writeResponseToNodeResponse(response, res) : next(),
    )
    .catch(next);
});

/**
 * Start the server if this module is the main entry point, or it is ran via PM2.
 * The server listens on the port defined by the `PORT` environment variable, or defaults to 4000.
 */
if (isMainModule(import.meta.url) || process.env['pm_id']) {
  const port = process.env['PORT'] || 4000;
  app.listen(port, (error) => {
    if (error) {
      throw error;
    }

    console.log(`Node Express server listening on http://localhost:${port}`);
  });
}

/**
 * Request handler used by the Angular CLI (for dev-server and during build) or Firebase Cloud Functions.
 */
export const reqHandler = createNodeRequestHandler(app);

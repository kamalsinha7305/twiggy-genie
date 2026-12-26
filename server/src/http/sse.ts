import type { Request, Response } from 'express';

/** Opens a Server-Sent Events response and returns a sender. Comments keep proxies from closing an idle stream. */
export function openSse(req: Request, res: Response) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
  const stop = () => clearInterval(ping);
  req.on('close', stop);
  res.on('close', stop);
  return (event: object) => {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
}

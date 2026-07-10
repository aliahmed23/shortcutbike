import type { VercelRequest, VercelResponse } from '@vercel/node';

// Temporary endpoint to inspect what Apple Shortcuts actually sends.
// Point the Shortcut here first, check the response (or `vercel logs`),
// then delete this file once dock-status.ts's parseLocation is updated to match.
export default function handler(req: VercelRequest, res: VercelResponse) {
  const payload = {
    method: req.method,
    headers: req.headers,
    query: req.query,
    body: req.body,
  };

  console.log('DEBUG REQUEST:', JSON.stringify(payload, null, 2));

  res.status(200).json(payload);
}

import type { NextApiRequest, NextApiResponse } from 'next';

export default function handler(req: NextApiRequest, _res: NextApiResponse) {
  throw new Error(`pages api boom ${String(req.query.case)}`);
}

import { MockUpstream } from './mock-upstream.js';

const port = Number(process.env.MOCK_UPSTREAM_PORT ?? 8790);
const upstream = new MockUpstream();
const base = await upstream.start(port);
console.log(`[mock-upstream] listening at ${base}`);

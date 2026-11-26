/**
 * Compare a contract that is deployed on Base with the same contract built
 * from this repository.
 *
 * It deploys nothing: the code of the local build and the code on the chain
 * are compared byte by byte. Identical means the repository and the chain
 * run the same contract.
 *
 *   node tools/compare-code.mjs <local address on anvil>
 */
const RPC = process.env.BASE_RPC_URL;
const LOCAL = process.argv[2];
const ONCHAIN = '0xa08F40D8B7Be8f23A9c21e616c4E88a2ACd71B7B';

async function code(rpc, addr) {
  const r = await fetch(rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [addr, 'latest'] })
  });
  const j = await r.json();
  return (j.result || '0x').slice(2).toLowerCase();
}

const a = await code('http://127.0.0.1:8599', LOCAL);
const b = await code(RPC, ONCHAIN);
console.log('local build  ', a.length / 2, 'bytes');
console.log('on-chain     ', b.length / 2, 'bytes');
console.log('identical    ', a === b);
if (a !== b) {
  let diff = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) diff++;
  console.log('different hex chars:', diff);
}

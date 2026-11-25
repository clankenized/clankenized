const PAT = process.env.CLANKENIZED_VERCEL_PAT;
const TEAM = 'team_G6zVf51cuABnNs7pHW3svMmc';
const PROJECT = 'prj_ITSpeZKgj0uDfOwuCJmmrgmsYLsP';

const api = async (method, path, body) => {
  const res = await fetch('https://api.vercel.com' + path, {
    method,
    headers: { Authorization: `Bearer ${PAT}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text.slice(0, 400) };
};

const id = process.argv[2];
const r = await api('POST', `/v13/deployments?teamId=${TEAM}&forceNew=1`, {
  name: 'clankenized',
  deploymentId: id,
  target: 'production',
  project: PROJECT,
});
console.log('redeploy', r.status, r.body);

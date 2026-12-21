// What Cloudflare counted for Realtime (all apps of the account) in a time window, from the GraphQL Analytics API
// (dataset callsUsageAdaptiveGroups): egress (billed; 1,000 GB a month free) and ingress (free), per hour.
//
//   CF_API_TOKEN=… CF_ACCOUNT_ID=… node usage.ts [--from 2026-12-01T00:00:00Z] [--to <now>]
//   With wrangler logged in: CF_API_TOKEN="$(npx wrangler auth token)"; the account id from `npx wrangler whoami`.
//   Neither value is ever printed. Default window: the current month so far.

import { parseArgs } from 'node:util';

const now = new Date();
const { values } = parseArgs({
  options: {
    from: {
      type: 'string',
      default: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(),
    },
    to: { type: 'string', default: now.toISOString() },
  },
});
const token = process.env['CF_API_TOKEN'];
const account = process.env['CF_ACCOUNT_ID'];
if (!token || !account) {
  console.log('error: needs CF_API_TOKEN and CF_ACCOUNT_ID');
  process.exit(1);
}

interface Row {
  dimensions: { datetimeHour: string };
  sum: { egressBytes: number; ingressBytes: number };
}

const query = `query($a: String!, $f: Time!, $t: Time!) { viewer { accounts(filter: { accountTag: $a }) {
  callsUsageAdaptiveGroups(limit: 1000, filter: { datetimeMinute_geq: $f, datetimeMinute_lt: $t },
    orderBy: [datetimeHour_ASC]) { sum { egressBytes ingressBytes } dimensions { datetimeHour } } } } }`;
const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ query, variables: { a: account, f: values.from, t: values.to } }),
});
const body = (await res.json()) as {
  data?: { viewer: { accounts: { callsUsageAdaptiveGroups: Row[] }[] } };
  errors?: { message: string }[];
};
if (body.errors?.length || !body.data) {
  console.log('error: ' + (body.errors?.map((e) => e.message).join('; ') ?? res.status));
  process.exit(1);
}
const rows = body.data.viewer.accounts[0]?.callsUsageAdaptiveGroups ?? [];
const gb = (b: number): string => (b / 1e9).toFixed(3) + ' GB';
let egress = 0;
let ingress = 0;
for (const r of rows) {
  egress += r.sum.egressBytes;
  ingress += r.sum.ingressBytes;
  console.log(
    `${r.dimensions.datetimeHour}  egress ${gb(r.sum.egressBytes)}  ingress ${gb(r.sum.ingressBytes)}`,
  );
}
console.log(
  `total ${values.from} .. ${values.to}: egress ${gb(egress)} (of 1,000 GB free a month), ingress ${gb(ingress)}`,
);

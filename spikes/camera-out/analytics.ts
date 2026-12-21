// Reads what Cloudflare counted for the spike's Worker and Durable Object in a time window, from the GraphQL
// Analytics API: requests (the Worker's and the Durable Object's), the Durable Object's duration (GB-s), active and
// CPU time, WebSocket messages in and out, connections and memory. Prints totals and one line per minute.
//
//   CF_API_TOKEN=… CF_ACCOUNT_ID=… node analytics.ts --from 2026-12-21T13:40:00Z --to 2026-12-21T13:50:00Z
//   With wrangler logged in: CF_API_TOKEN="$(npx wrangler auth token)"; the account id from `npx wrangler whoami`.
//   Neither value is ever printed.

import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    from: { type: 'string' },
    to: { type: 'string' },
    script: { type: 'string', default: 'bruno-camera-spike' },
    minutes: { type: 'boolean', default: false },
    namespace: { type: 'string' },
  },
});
const token = process.env.CF_API_TOKEN;
const account = process.env.CF_ACCOUNT_ID;
if (!token || !account || !values.from || !values.to) {
  console.log('error: needs CF_API_TOKEN, CF_ACCOUNT_ID, --from and --to');
  process.exit(1);
}

async function query(q: string, variables: object): Promise<any> {
  const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query: q, variables }),
  });
  const body = (await res.json()) as { data?: any; errors?: { message: string }[] };
  if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join('; '));
  return body.data.viewer.accounts[0];
}

const vars = { account, from: values.from, to: values.to, script: values.script };
// The Durable Object datasets name the script "__unknown__" (seen 2026-12-21), so they are grouped by namespace;
// --namespace picks one (the spike's is the only one with traffic in its windows).
const data = await query(
  `query ($account: string!, $from: Time!, $to: Time!, $script: string!) {
    viewer { accounts(filter: { accountTag: $account }) {
      workersInvocationsAdaptive(limit: 100, filter: { datetime_geq: $from, datetime_lt: $to, scriptName: $script }) {
        sum { requests errors }
      }
      durableObjectsInvocationsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $from, datetime_lt: $to }) {
        sum { requests errors wallTime } dimensions { namespaceId type }
      }
      durableObjectsPeriodicGroups(limit: 1000, orderBy: [datetimeMinute_ASC],
        filter: { datetimeMinute_geq: $from, datetimeMinute_lt: $to }) {
        sum { activeTime cpuTime duration inboundWebsocketMsgCount outboundWebsocketMsgCount }
        max { activeWebsocketConnections memoryUsageBytes }
        dimensions { namespaceId datetimeMinute }
      }
    } } }`,
  vars,
);

type Invocation = {
  sum: { requests: number; errors: number };
  dimensions: { namespaceId: string; type: string };
};
type Periodic = {
  sum: {
    activeTime: number;
    cpuTime: number;
    duration: number;
    inboundWebsocketMsgCount: number;
    outboundWebsocketMsgCount: number;
  };
  max: { activeWebsocketConnections: number; memoryUsageBytes: number };
  dimensions: { namespaceId: string; datetimeMinute: string };
};
const worker = data.workersInvocationsAdaptive as { sum: { requests: number } }[];
const invocations = data.durableObjectsInvocationsAdaptiveGroups as Invocation[];
const periodic = data.durableObjectsPeriodicGroups as Periodic[];

console.log(`window ${values.from} – ${values.to}`);
console.log(`Worker ${values.script}: ${worker.reduce((n, g) => n + g.sum.requests, 0)} requests`);
const namespaces = [...new Set([...invocations, ...periodic].map((g) => g.dimensions.namespaceId))].filter(
  (ns) => !values.namespace || ns === values.namespace,
);
for (const ns of namespaces) {
  // Only a prefix of the namespace id is printed: enough to tell them apart.
  console.log(`Durable Object namespace ${ns.slice(0, 6)}…`);
  for (const g of invocations.filter((g) => g.dimensions.namespaceId === ns)) {
    console.log(`  requests (${g.dimensions.type}): ${g.sum.requests}, errors ${g.sum.errors}`);
  }
  const total = { activeTime: 0, cpuTime: 0, duration: 0, inbound: 0, outbound: 0, maxConn: 0, maxMem: 0 };
  for (const r of periodic.filter((g) => g.dimensions.namespaceId === ns)) {
    total.activeTime += r.sum.activeTime;
    total.cpuTime += r.sum.cpuTime;
    total.duration += r.sum.duration;
    total.inbound += r.sum.inboundWebsocketMsgCount;
    total.outbound += r.sum.outboundWebsocketMsgCount;
    total.maxConn = Math.max(total.maxConn, r.max.activeWebsocketConnections);
    total.maxMem = Math.max(total.maxMem, r.max.memoryUsageBytes);
    if (values.minutes) {
      console.log(
        `  ${r.dimensions.datetimeMinute} active ${(r.sum.activeTime / 1e6).toFixed(1)} s,` +
          ` duration ${r.sum.duration.toFixed(2)} GB-s, in ${r.sum.inboundWebsocketMsgCount},` +
          ` out ${r.sum.outboundWebsocketMsgCount}, connections ${r.max.activeWebsocketConnections},` +
          ` memory ${(r.max.memoryUsageBytes / 1e6).toFixed(1)} MB`,
      );
    }
  }
  console.log(
    `  active ${(total.activeTime / 1e6).toFixed(2)} s, CPU ${(total.cpuTime / 1e6).toFixed(2)} s,` +
      ` duration ${total.duration.toFixed(3)} GB-s, WebSocket messages in ${total.inbound}` +
      ` (${Math.ceil(total.inbound / 20)} requests at 20:1), out ${total.outbound},` +
      ` max connections ${total.maxConn}, max memory ${(total.maxMem / 1e6).toFixed(1)} MB`,
  );
}

// A small proxy between the bridge and the app: it can hold back single calls and cut the control channel, so that
// the short moments between two steps last long enough to act in them.
import http from 'node:http';
import net from 'node:net';

export async function startProxy({ port, target }) {
  const { hostname, port: targetPort } = new URL(target);
  const sockets = new Set();
  const gates = new Set();
  const proxy = {
    url: `http://127.0.0.1:${port}`,
    /** Milliseconds to hold back a call before it goes to the app. */
    delay: (_method, _path) => 0,
    /** `false`: the control channel is refused. */
    channel: true,
    /** `true`: nothing gets through. */
    offline: false,
    calls: [],
    /** Holds back the calls that `match` until `open()`; `reached` is met when the first one is there. */
    gate(match) {
      let reach;
      let open;
      const gate = {
        match,
        reached: new Promise((done) => (reach = done)),
        opened: new Promise((done) => (open = done)),
      };
      gate.reach = reach;
      gate.open = () => {
        gates.delete(gate);
        open();
      };
      gates.add(gate);
      return gate;
    },
    openAll: () => [...gates].forEach((gate) => gate.open()),
    /** Cuts the control channel; with `stay` it stays cut until `channel` is `true` again. */
    cut(stay = false) {
      if (stay) proxy.channel = false;
      for (const socket of sockets) socket.destroy();
    },
    stop: () => {
      proxy.cut(true);
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    },
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const wait = proxy.delay(req.method, req.url);
    for (const gate of [...gates].filter((one) => one.match(req.method, req.url))) {
      gate.reach();
      await gate.opened;
    }
    if (wait) await new Promise((done) => setTimeout(done, wait));
    if (proxy.offline) return void req.socket.destroy();
    const out = http.request(
      {
        hostname,
        port: targetPort,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: `${hostname}:${targetPort}` },
      },
      (answer) => {
        proxy.calls.push({ at: Date.now(), method: req.method, path: req.url, status: answer.statusCode });
        res.writeHead(answer.statusCode, answer.headers);
        answer.pipe(res);
      },
    );
    out.on('error', () => res.destroy());
    out.end(Buffer.concat(chunks));
  });
  server.on('upgrade', (req, socket, head) => {
    if (!proxy.channel || proxy.offline) return void socket.destroy();
    const out = net.connect(Number(targetPort), hostname, () => {
      const headers = Object.entries({ ...req.headers, host: `${hostname}:${targetPort}` });
      out.write(`GET ${req.url} HTTP/1.1\r\n${headers.map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
      if (head.length) out.write(head);
      socket.pipe(out);
      out.pipe(socket);
    });
    for (const one of [socket, out]) {
      sockets.add(one);
      one.on('error', () => {});
      one.on('close', () => {
        sockets.delete(one);
        socket.destroy();
        out.destroy();
      });
    }
  });
  await new Promise((done) => server.listen(port, '127.0.0.1', done));
  return proxy;
}

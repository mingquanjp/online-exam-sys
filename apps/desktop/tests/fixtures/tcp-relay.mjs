import { createServer, createConnection } from 'node:net';

/**
 * @brief Relay chỉ dùng loopback test: giữ một ACK thật hoặc cắt TCP để tái hiện mất phản hồi.
 * @note Không tạo response nghiệp vụ; server C/Node/SQLite vẫn quyết định kết quả.
 */
export async function createTcpRelay(port) {
  const sockets = new Set();
  let connections = 0;
  let paused = false;
  let held = null;
  let holdType = null;
  const server = createServer((client) => {
    connections++;
    if (paused) {
      client.destroy();
      return;
    }
    const upstream = createConnection({ host: '127.0.0.1', port });
    sockets.add(client);
    sockets.add(upstream);
    for (const socket of [client, upstream]) {
      socket.on('error', () => {
        client.destroy();
        upstream.destroy();
      });
      socket.on('close', () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream);
    let bytes = Buffer.alloc(0);
    upstream.on('data', (chunk) => {
      bytes = Buffer.concat([bytes, chunk]);
      while (bytes.length >= 4 && bytes.length >= bytes.readUInt32BE() + 4) {
        const end = bytes.readUInt32BE() + 4;
        const frame = bytes.subarray(0, end);
        bytes = bytes.subarray(end);
        const row = JSON.parse(frame.subarray(4));
        if (row.kind === 'response' && row.type === holdType) {
          holdType = null;
          held = { client, frame };
        } else {
          client.write(frame);
        }
      }
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    port: server.address().port,
    get connections() { return connections; },
    get hasHeldReply() { return held !== null; },
    hold(type) { holdType = type; },
    release() {
      const reply = held;
      held = null;
      if (reply !== null && !reply.client.destroyed) {
        reply.client.write(reply.frame);
      }
    },
    /** @brief paused chặn cả lần nối mới; bỏ giữ ACK khi chủ động cắt stream. */
    disconnect(pause = false) {
      paused = pause;
      held = null;
      for (const socket of sockets) {
        socket.destroy();
      }
    },
    resume() { paused = false; },
    async close() {
      this.disconnect(true);
      await new Promise((done) => server.close(done));
    },
  };
}

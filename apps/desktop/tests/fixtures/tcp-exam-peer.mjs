/** @file Peer NET thử nhận client C qua loopback và trả phản hồi theo kịch bản test. */

import { createServer } from 'node:net';

/** @brief Peer TCP loopback dùng chung cho Node/Electron test; không mô phỏng DB/quyền server thật. */
export async function createExamPeer({ holdAnswers = false, dropSubmitAck = false, role = 'USER' } = {}) {
  const sockets = new Set();
  let connections = 0;
  let submission;
  const user = { user_id: '9223372036854775807', username: 'student_a', display_name: 'Test', role };
  const server = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let bytes = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      bytes = Buffer.concat([bytes, chunk]);
      while (bytes.length >= 4 && bytes.length >= bytes.readUInt32BE() + 4) {
        const end = bytes.readUInt32BE() + 4;
        const r = JSON.parse(bytes.subarray(4, end));
        bytes = bytes.subarray(end);
        let body;
        let effect = 'NONE';
        if (r.type === 'sys.hello') {
          body = { server_instance_id: 'b'.repeat(32), protocol_version: 1, max_payload_bytes: 65536,
            heartbeat_interval_ms: 10000, idle_timeout_ms: 35000 };
        } else if (r.type === 'auth.login') {
          body = { user, resume_token: 'c'.repeat(64), idle_ttl_ms: 86400000 };
          effect = 'APPLIED';
        } else if (r.type === 'auth.resume') {
          body = { user, idle_ttl_ms: 86400000 };
          effect = 'APPLIED';
        } else if (r.type === 'answer.save') {
          if (holdAnswers) {
            continue;
          }
          body = { attempt_id: r.body.attempt_id, position: r.body.position,
            selected_option: r.body.selected_option, revision: r.body.expected_revision + 1, saved_at: 10 };
          effect = 'APPLIED';
        } else if (r.type === 'auth.logout') {
          body = { logged_out: true };
          effect = 'APPLIED';
        } else if (r.type === 'attempt.submit') {
          body = { attempt_id: r.body.attempt_id, state: 'FINALIZED', finalized_at: 10, finalize_reason: 'EARLY_SUBMIT' };
          submission = { id: r.operation_id, receipt: { type: r.type, body } };
          if (dropSubmitAck) {
            socket.end();
            return;
          }
          effect = 'APPLIED';
        } else if (r.type === 'operation.get') {
          body = { found: false, receipt: null };
          if (submission && submission.id === r.body.operation_id) {
            body = { found: true, receipt: submission.receipt };
          }
        } else if (r.type === 'state.get') {
          body = { user, activity: { kind: 'NONE', room_id: null, attempt_id: null }, server_time_ms: 10 };
        } else if (r.type === 'room.list') {
          body = { items: [], next_after: null, has_more: false };
        } else if (r.type === 'catalog.list') {
          const available = { easy: 0, medium: 1, hard: 0 };
          const items = [];
          if (role === 'ADMIN') {
            items.push({ topic_id: '2', name: 'Mạng máy tính', available });
          }
          body = { items, next_after: null, has_more: false, all_available: available };
        } else if (r.type === 'admin.question.list') {
          body = { items: [{ question_id: '10', topic_id: '2', prompt: 'TCP truyền dữ liệu theo mô hình nào?',
            difficulty: 'MEDIUM', active: false, options: { A: 'A', B: 'B', C: 'C', D: 'D' },
            correct_option: 'A', version: 1 }], has_more: false, next_after: null };
        } else if (r.type === 'attempt.get') {
          body = { attempt: { attempt_id: r.body.attempt_id, room_id: '1', total_count: 1, writable: true,
            remaining_ms: 50000, kind: 'EXAM', state: 'OPEN', started_at: 10, deadline_at: 60010,
            finalized_at: null, finalize_reason: null, config: {}, result_available: false, server_time_ms: 10010 },
          answers: [] };
        } else if (r.type === 'attempt.items') {
          body = { attempt_id: r.body.attempt_id, items: [{ position: 1, topic_name: 'TCP', difficulty: 'EASY',
            prompt: 'Câu hỏi thử', options: { A: 'a', B: 'b', C: 'c', D: 'd' } }],
          has_more: false, next_after_position: null };
        } else {
          body = { nonce: r.body.nonce, server_time_ms: 10 };
        }
        const payload = Buffer.from(JSON.stringify({ v: 1, kind: 'response', type: r.type, request_id: r.request_id,
          operation_id: r.operation_id, ok: true, effect, replayed: false, body, error: null }));
        const buffer = Buffer.alloc(4 + payload.length);
        buffer.writeUInt32BE(payload.length);
        payload.copy(buffer, 4);
        socket.write(buffer);
      }
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    port: server.address().port,
    get connections() { return connections; },
    /** @brief Đóng đúng sockets của peer test, không để server.close chờ client vô hạn. */
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((done) => server.close(done));
    },
  };
}

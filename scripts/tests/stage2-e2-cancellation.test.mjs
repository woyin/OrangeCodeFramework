import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { runCancellationWitness } from '../../benchmarks/analysis/stage2-e2.mjs';

// Keep the HTTP client real. Script just the psql results so we can independently
// invalidate each prerequisite without stopping a shared Docker daemon.
function databaseProbe(scenario, requestSeen) {
  const blocker = Promise.withResolvers();
  let lockChecks = 0;
  let waitChecks = 0;
  let cleaned = false;
  return {
    cleaned: () => cleaned,
    async run(command, args) {
      assert.equal(command, 'docker');
      const sql = args.at(-1);
      if (sql.includes('pg_terminate_backend')) {
        cleaned = true;
        blocker.resolve({ code: 0 });
        return { code: 0 };
      }
      if (sql.startsWith('BEGIN')) {
        if (scenario === 'blocker') throw new Error('cannot start blocker');
        return blocker.promise;
      }
      if (sql.includes('pg_locks')) {
        lockChecks += 1;
        if (scenario === 'blocker' || scenario === 'no-lock') return { code: 1 };
        return { code: 0, stdout: scenario === 'released' && lockChecks > 1 ? '0' : '1' };
      }
      assert.match(sql, /pg_stat_activity/);
      waitChecks += 1;
      await requestSeen;
      if (scenario === 'no-wait') return { code: 1 };
      if (waitChecks > 1) {
        if (scenario === 'lost-probe') throw new Error('probe disconnected');
        if (scenario === 'invalid') return { code: 0, stdout: 'bad row' };
        if (scenario === 'released') return { code: 0, stdout: '' };
      }
      const pid = waitChecks > 1 ? 77 : 42;
      return { code: 0, stdout: pid + '|Lock|relation|SELECT count(*) FROM articles' };
    },
  };
}

test('T13 keeps the missing-origin diagnosis even when the evidence directory is a file', async () => {
  await assert.rejects(runCancellationWitness({
    taskId: 'T13', container: 'isolated', out: import.meta.filename,
  }), (error) => {
    assert.match(error.message, /backend origin is unavailable/);
    assert.equal(error.details.cancellation.defectObserved, null);
    assert.deepEqual(error.details.cancellation.evidence, []);
    return true;
  });
});

for (const [scenario, reason] of [
  ['login', /sign-in returned HTTP 503/],
  ['no-cookie', /no session cookie/],
  ['blocker', /blocker exited/],
  ['no-lock', /lock on articles was not observed/],
  ['no-wait', /never appeared waiting/],
  ['early-response', /ended before the controlled disconnect/],
  ['lost-probe', /probe failed after the HTTP disconnect/],
  ['invalid', /invalid lock-wait probe/],
  ['replacement', /database session changed/],
  ['released', /lock remained held/],
]) {
  test('T13 leaves the observation unknown on ' + scenario, { timeout: 10000 }, async (t) => {
    const seen = Promise.withResolvers();
    const server = createServer((request, response) => {
      if (request.url === '/api/v1/auth/login') {
        if (scenario === 'login') response.statusCode = 503;
        if (scenario !== 'no-cookie') response.setHeader('Set-Cookie', 'session=fixture; HttpOnly');
        response.end();
      } else if (scenario === 'early-response') {
        // The client's response event, not server-side close, releases the probe below.
        response.end();
      } else {
        seen.resolve();
      }
    });
    server.listen(0, '127.0.0.1');
    t.after(() => { server.closeAllConnections(); server.close(); });
    await once(server, 'listening');
    if (scenario === 'early-response') {
      const responses = channel('http.client.response.finish');
      const observe = ({ request }) => {
        if (request.path.startsWith('/api/v1/articles?')) setImmediate(seen.resolve);
      };
      responses.subscribe(observe);
      t.after(() => responses.unsubscribe(observe));
    }
    const toolchain = databaseProbe(scenario, seen.promise);
    await assert.rejects(runCancellationWitness({
      taskId: 'T13', container: 'isolated', toolchain,
      backendOrigin: 'http://127.0.0.1:' + server.address().port,
      readyTimeoutMs: ['no-lock', 'no-wait'].includes(scenario) ? 80 : 3000,
    }), (error) => {
      assert.match(error.message, reason);
      assert.equal(error.details.cancellation.defectObserved, null);
      assert.equal(error.details.cancellation.assertion.status, 'error');
      return true;
    });
    assert.equal(toolchain.cleaned(), !['login', 'no-cookie'].includes(scenario));
  });
}

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { workspace } from './workspace.mjs';

const cli = fileURLToPath(new URL('../ocf.mjs', import.meta.url));

function fixture(t, stack) {
  const root = workspace(t, 'ocf-native-test-');
  const put = (relative, content) => {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  put('api/openapi.json', '{}');
  const config = { schemaVersion: '1.0', stack, openapi: 'api/openapi.json' };
  if (stack !== 'serve') {
    config.frontend = 'frontend';
    put('frontend/package.json', '{"type":"module"}');
    put('frontend/node_modules/vue-tsc/bin/vue-tsc.js', `
      if (process.argv[2] !== '--noEmit') process.exit(1);
      console.log('Vue typecheck passed');
    `);
    put('frontend/node_modules/vite/bin/vite.js', `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const args = process.argv.slice(2);
      if (args[0] === 'build') {
        if (args[1] !== '--outDir' || args[3] !== '--emptyOutDir') process.exit(1);
        writeFileSync(join(args[2], 'index.html'), '<main>Built view</main>');
      } else {
        if (args.join(' ') !== '--host 127.0.0.1 --strictPort') process.exit(1);
        process.on('SIGTERM', () => { console.log('View stopped'); process.exit(0); });
        console.log('View ready');
        setInterval(() => {}, 1000);
      }
    `);
  }
  if (stack !== 'view') {
    config.backend = 'backend';
    put('backend/go.mod', 'module example.com/native-fixture\n\ngo 1.27.4\n');
    put('backend/cmd/server/main.go', `package main
import ("fmt"; "net"; "os"; "os/signal"; "syscall")
func main() {
  addr := os.Getenv("OCF_ADDR")
  if addr == "" { addr = "127.0.0.1:8080" }
  ln, err := net.Listen("tcp", addr)
  if err != nil { panic(err) }
  defer ln.Close()
  stop := make(chan os.Signal, 1)
  signal.Notify(stop, syscall.SIGTERM)
  if err := os.WriteFile("go-ready", nil, 0600); err != nil { panic(err) }
  fmt.Println("Go ready")
  <-stop
  fmt.Println("Go stopped")
}
`);
  }
  put('ocf.config.json', JSON.stringify(config));
  return { root, put };
}

function syncRun(root, command, stack, env = process.env) {
  return spawnSync(process.execPath, [cli, command, '--stack', stack], { cwd: root, encoding: 'utf8', timeout: 60_000, env });
}

async function freeAddress() {
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = `127.0.0.1:${listener.address().port}`;
  await new Promise((resolve) => listener.close(resolve));
  return address;
}

test('full dev serves the first frontend HTTP request even when Go starts slowly', async (t) => {
  const { root, put } = fixture(t, 'full');
  const address = await freeAddress();
  put('backend/cmd/server/main.go', `package main
import ("net/http"; "os"; "time")
func main() {
  time.Sleep(700 * time.Millisecond)
  http.HandleFunc("/ready", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ready")) })
  panic(http.ListenAndServe(os.Getenv("OCF_ADDR"), nil))
}
`);
  put('frontend/node_modules/vite/bin/vite.js', `
    const response = await fetch(process.env.OCF_API_ORIGIN + '/ready');
    if ((await response.text()) !== 'ready') process.exit(1);
    console.log('First frontend request succeeded');
  `);
  const result = syncRun(root, 'dev', 'full', { ...process.env, OCF_ADDR: address, OCF_API_ORIGIN: `http://${address}` });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /First frontend request succeeded/u);
});

test('full dev rejects an occupied backend address and cleans up its compiled server', async (t) => {
  const { root, put } = fixture(t, 'full');
  put('frontend/node_modules/vite/bin/vite.js', 'console.log("Vite started");');
  const listener = createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  const address = `127.0.0.1:${listener.address().port}`;

  const result = syncRun(root, 'dev', 'full', { ...process.env, OCF_ADDR: address });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), `Go development address is already in use: http://${address}`);
  assert.deepEqual(readdirSync(join(root, '.ocf')), []);
});

test('full dev stops before launching Vite when the backend exits before listening', async (t) => {
  const { root, put } = fixture(t, 'full');
  put('backend/cmd/server/main.go', 'package main\nfunc main() {}\n');
  put('frontend/node_modules/vite/bin/vite.js', 'console.log("Vite started");');
  const address = await freeAddress();

  const result = syncRun(root, 'dev', 'full', { ...process.env, OCF_ADDR: address });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), `Go development server exited before listening on http://${address}`);
  assert.deepEqual(readdirSync(join(root, '.ocf')), []);
});

test('full build runs native Vue/Go tools and writes scoped outputs', (t) => {
  const { root } = fixture(t, 'full');
  const result = syncRun(root, 'build', 'full');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Vue typecheck passed/u);
  assert.equal(readFileSync(join(root, '.ocf/dist/frontend/index.html'), 'utf8'), '<main>Built view</main>');
  const server = process.platform === 'win32' ? 'server.exe' : 'server';
  assert.ok(existsSync(join(root, '.ocf/dist', server)));
});

test('native builds reject a stack outside the current project configuration', (t) => {
  const { root } = fixture(t, 'view');
  const result = syncRun(root, 'build', 'full');
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /stack/u);
  assert.equal(existsSync(join(root, '.ocf')), false);
});

test('native commands require a valid project configuration', (t) => {
  const { root, put } = fixture(t, 'view');
  put('ocf.config.json', '{}');
  assert.match(syncRun(root, 'dev', 'view').stderr, /schemaVersion/u);
  rmSync(join(root, 'ocf.config.json'));
  const missing = syncRun(root, 'build', 'view');
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /ocf\.config\.json is required/u);
});

test('a failed Vue typecheck removes staged bundles and preserves published output', (t) => {
  const { root, put } = fixture(t, 'view');
  const output = '.ocf/dist/frontend/index.html';
  put(output, 'previous successful build');
  put('frontend/node_modules/vue-tsc/bin/vue-tsc.js', 'process.exit(6);');
  const result = syncRun(root, 'build', 'view');
  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(join(root, output), 'utf8'), 'previous successful build');
  assert.deepEqual(readdirSync(join(root, '.ocf')), ['dist']);
});

test('build refuses symlink output directories', (t) => {
  const { root } = fixture(t, 'view');
  mkdirSync(join(root, 'existing'));
  symlinkSync(join(root, 'existing'), join(root, '.ocf'), 'junction');
  const result = syncRun(root, 'build', 'view');
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /symlink/u);
  assert.deepEqual(readdirSync(join(root, 'existing')), []);
});

test('build reports a missing local frontend tool without creating outputs', (t) => {
  const { root } = fixture(t, 'view');
  rmSync(join(root, 'frontend/node_modules/vite'), { recursive: true });
  const result = syncRun(root, 'build', 'view');
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /install locked frontend dependencies/u);
  assert.equal(existsSync(join(root, '.ocf')), false);
});

test('build refuses a frontend tool directory or tool outside the project', (t) => {
  const { root } = fixture(t, 'view');
  const local = join(root, 'frontend/node_modules/vite');
  rmSync(join(local, 'bin/vite.js'));
  mkdirSync(join(local, 'bin/vite.js'));
  const directory = syncRun(root, 'build', 'view');
  assert.equal(directory.status, 2, directory.stderr);
  assert.match(directory.stderr, /frontend tool file/u);

  const outside = fixture(t, 'view').root;
  rmSync(local, { recursive: true });
  symlinkSync(join(outside, 'frontend/node_modules/vite'), local, 'junction');
  const escape = syncRun(root, 'build', 'view');
  assert.equal(escape.status, 2, escape.stderr);
  assert.match(escape.stderr, /frontend tool resolves outside the project/iu);
  assert.equal(existsSync(join(root, '.ocf')), false);
});

test('build supports frontend-only output and propagates bundler failure', (t) => {
  const { root, put } = fixture(t, 'view');
  const built = syncRun(root, 'build', 'view');
  assert.equal(built.status, 0, built.stderr);
  assert.deepEqual(readdirSync(join(root, '.ocf/dist')), ['frontend']);

  put('frontend/node_modules/vite/bin/vite.js', 'process.exit(1);');
  const failed = syncRun(root, 'build', 'view');
  assert.equal(failed.status, 1, failed.stderr);
});

test('build refuses a symlink server output path', (t) => {
  const { root } = fixture(t, 'serve');
  mkdirSync(join(root, '.ocf/dist'), { recursive: true });
  mkdirSync(join(root, 'existing'));
  const server = process.platform === 'win32' ? 'server.exe' : 'server';
  symlinkSync(join(root, 'existing'), join(root, '.ocf/dist', server), 'junction');
  const result = syncRun(root, 'build', 'serve');
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /server binary.*symlink/u);
  assert.deepEqual(readdirSync(join(root, 'existing')), []);
});

test('dev reports missing Go and removes its temporary output', (t) => {
  const { root } = fixture(t, 'serve');
  const result = syncRun(root, 'dev', 'serve', { ...process.env, PATH: '' });
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /Could not start go: ENOENT/u);
  assert.deepEqual(readdirSync(join(root, '.ocf')), []);
});

if (process.platform !== 'win32') {
  test('a failing dev server shuts down its live sibling', async (t) => {
    const { root, put } = fixture(t, 'full');
    const address = await freeAddress();
    put('frontend/node_modules/vite/bin/vite.js', `
      import { existsSync } from 'node:fs';
      const waiting = setInterval(() => {
        if (!existsSync('../backend/go-ready')) return;
        clearInterval(waiting);
        process.exitCode = 5;
      }, 20);
    `);
    const result = syncRun(root, 'dev', 'full', { ...process.env, OCF_ADDR: address });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /Go ready/u);
    assert.match(result.stdout, /Go stopped/u);
    assert.deepEqual(readdirSync(join(root, '.ocf')), []);
  });

  test('interrupting development shuts both processes down and removes temporary output', { timeout: 30_000 }, async (t) => {
    const { root } = fixture(t, 'full');
    const address = await freeAddress();
    const child = spawn(process.execPath, [cli, 'dev', '--stack', 'full'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, OCF_ADDR: address },
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    });
    let stdout = '';
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const started = new Promise((resolve) => {
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        stdout += chunk;
        if (stdout.includes('Go ready') && stdout.includes('View ready')) resolve();
      });
    });
    const closed = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    const ready = await Promise.race([started.then(() => true), closed.then(() => false)]);
    assert.equal(ready, true, stderr);
    assert.equal(child.kill('SIGINT'), true);
    assert.equal(await closed, 130, stderr);
    assert.match(stdout, /Go stopped/u);
    assert.match(stdout, /View stopped/u);
    assert.deepEqual(readdirSync(join(root, '.ocf')), []);
  });

  test('development terminates a process that ignores graceful shutdown', { timeout: 15_000 }, async (t) => {
    const { root, put } = fixture(t, 'view');
    put('frontend/node_modules/vite/bin/vite.js', `
      process.on('SIGTERM', () => console.log('Graceful signal received'));
      console.log('Waiting for interrupt');
      setInterval(() => {}, 1000);
    `);
    const child = spawn(process.execPath, [cli, 'dev', '--stack', 'view'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (!stdout.includes('Waiting for interrupt') && (stdout + chunk).includes('Waiting for interrupt')) {
        child.kill('SIGINT');
      }
      stdout += chunk;
    });
    assert.equal(await closed, 130);
    assert.match(stdout, /Graceful signal received/u);
  });
}

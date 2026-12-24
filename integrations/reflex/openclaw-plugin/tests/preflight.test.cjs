const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function run(env) {
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'preflight.cjs')], {
    env: {...process.env, ...env}, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(result.status, 2, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.liveGateway, 'not_checked');
  assert.notEqual(report.status, 'host_verified');
  return report;
}

test('preflight: no host is not a successful hook test', () => {
  const result = run({TMF_OPENCLAW_ROOT: ''});
  assert.equal(result.status, 'host_not_checked');
  assert.match(result.next, /TMF_OPENCLAW_ROOT/);
});
test('preflight: unsupported host is not loaded', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmf-preflight-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"openclaw","version":"0.0.1"}');
  assert.equal(run({TMF_OPENCLAW_ROOT: dir}).status, 'host_unsupported');
  assert.deepEqual(fs.readdirSync(dir), ['package.json']);
});
test('preflight: a missing configured interpreter is explicit', () => {
  const result = run({PYTHON: path.join(__dirname, 'missing-python'), TMF_OPENCLAW_ROOT: ''});
  assert.equal(result.status, 'python_unavailable');
});

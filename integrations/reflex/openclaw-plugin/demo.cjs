// Run the actual OpenClaw plugin callbacks with scripted tool calls in a
// disposable repository. No gateway, model, or existing project is touched.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createJiti } = require('jiti');

const tmf = createJiti(__filename, { fsCache: false })(path.join(__dirname, 'index.ts'));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tmf-two-agents-'));
const repoRoot = path.join(temp, 'shop');
const config = { enabled: true, mode: 'block', repos: [{ repoRoot }] };
let sequence = 0;

function call(sessionKey, toolName, params) {
  const id = ++sequence;
  const ctx = { sessionKey, runId: 'run-' + id, toolCallId: 'tool-' + id };
  const event = { ...ctx, toolName, params };
  const decision = tmf.runPreToolUse(event, repoRoot, config, ctx);
  if (decision?.block) return decision.blockReason;
  assert.ok(!decision?.requireApproval);
  const target = path.join(repoRoot, params.path);
  if (toolName === 'write') fs.writeFileSync(target, params.content);
  const text = toolName === 'read' ? fs.readFileSync(target, 'utf8') : 'OK';
  const result = { content: [{ type: 'text', text }] };
  tmf.runAfterToolCall({ ...event, result }, repoRoot, config, ctx);
  return null;
}

try {
  execFileSync('git', ['init', '-q', repoRoot]);
  const price = path.join(repoRoot, 'price.ts');
  const cart = path.join(repoRoot, 'cart.ts');
  fs.writeFileSync(price, 'export const price = 12; // dollars\n');
  const read = () => call('cart-agent', 'read', { path: 'price.ts' });
  const write = content => call('cart-agent', 'write', { path: 'cart.ts', content });
  const draft = "import { price } from './price.js';\nexport const dollars = price;\n";

  assert.equal(read(), null);
  console.log('A  READ         price.ts exports dollars');
  assert.equal(call('price-agent', 'write', {
    path: 'price.ts', content: 'export const price = 1200; // cents\n'
  }), null);
  console.log('B  CHANGED      price.ts now uses cents');
  assert.match(write(draft), /need_read[\s\S]*price\.ts/);
  assert.ok(!fs.existsSync(cart));
  console.log('A  BLOCKED      cart.ts depends on changed price.ts (need_read)');
  assert.equal(read(), null);
  console.log('A  REREAD       current price.ts');
  assert.match(write(draft), /stale_retry/);
  assert.ok(!fs.existsSync(cart));
  console.log('A  BLOCKED      same draft after reread (stale_retry)');
  const revised = draft.replace('dollars = price;', 'dollars = price / 100;');
  assert.equal(write(revised), null);
  assert.equal(fs.readFileSync(cart, 'utf8'), revised);
  console.log('A  ALLOWED      revised cart.ts writes dollars = price / 100');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

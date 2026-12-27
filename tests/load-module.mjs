import { AsyncLocalStorage } from 'node:async_hooks'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readdirSync, readFileSync, rmSync } from 'node:fs'

// The real paths module saves the login environment: never into the owner's own ~/.jarvis.
if (!process.env.JARVIS_HOME) {
  const home = process.env.JARVIS_HOME = join(tmpdir(), `jarvis-tests-${process.pid}`)
  process.on('exit', () => rmSync(home, { recursive: true, force: true }))
}

const require = createRequire(import.meta.url)
let serial = 0
let actionLogModule
export async function loadModule(file, mocks = {}) {
  const key = `__jarvis_test_${++serial}`
  // Only dedicated receipt tests should append to disk.
  if (file !== 'src/main/action-log.ts') {
    const actionLog = await (actionLogModule ??= loadModule('src/main/action-log.ts'))
    const sink = { ...actionLog, actionContext: new AsyncLocalStorage(), recordAction() {}, recordSend: (_target, _text, send) => send(), didSend: () => 'No matching receipt.' }
    mocks = { './action-log': sink, '../action-log': sink, ...mocks }
  }
  // Older gateway fixtures do not use durable delivery. Keep any unexpected DB call loud.
  const deliveryStubs = Object.fromEntries(['audit', 'getDb', 'getRun', 'replyPayload', 'replyTransition', 'replyTransaction', 'claimReplyNote', 'ownedReplyDestination', 'hasInboundReplyReceipt', 'rememberInboundReplyReceipts'].map(name =>
    [name, () => { throw new Error(`Unexpected DB call: ${name}`) }]))
  const hasJobDb = !!mocks['./db']?.getDb
  for (const path of ['./db', '../db']) {
    if (Object.hasOwn(mocks, path)) mocks = { ...mocks, [path]: {
      ...deliveryStubs, activeConversationKeys: undefined, kvGetPrefix: undefined, kvSetBatch: undefined, IMESSAGE_OUTBOX: 'imessage:outbox', ...mocks[path]
    } }
  }
  if (file === 'src/main/scheduler.ts' && !hasJobDb) {
    // Recurring-only scheduler fixtures still poll an empty durable queue.
    mocks = { './durable-jobs': { runnableJobs: () => [], nextJobRunAt: () => null, MAX_JOB_ATTEMPTS: 3, ...Object.fromEntries(['abandonJobs', 'claimJob', 'deferJob', 'ensureJob', 'finishJob', 'releaseJob'].map(name => [name, () => { throw new Error(`Unexpected durable job call: ${name}`) }])) }, ...mocks }
  }
  if (mocks['../runs']) mocks = { ...mocks, '../runs': { instantReply() { throw new Error('Unexpected instantReply') }, ...mocks['../runs'] } }
  const env = {}
  for (const path of ['./paths', '../paths']) if (mocks[path]) mocks = { ...mocks, [path]: { loadLoginEnv: async () => {}, lastGoodLoginEnv: async () => {}, loginEnv: () => env, clearWhichCache: () => {}, ...mocks[path] } }
  globalThis[key] = mocks
  try {
    const result = await build({
      entryPoints: [resolve(file)], bundle: true, platform: 'node', format: 'cjs', write: false,
      // Lazy mock modules can initialize after loadModule returns. Capture the
      // table in the bundle instead of looking up a deleted global at that time.
      banner: { js: `const __jarvisMocks = globalThis[${JSON.stringify(key)}];` },
      packages: 'external', define: { 'import.meta.dirname': JSON.stringify(resolve('src/main')) },
      plugins: [{ name: 'test-mocks', setup(build) {
        // Images resolve to an empty URL: renderer code imports them for <img src>, which tests never load.
        build.onResolve({ filter: /\.(png|svg)$/ }, ({ path }) => ({ path, namespace: 'asset' }))
        build.onLoad({ filter: /.*/, namespace: 'asset' }, () => ({ contents: "export default ''" }))
        build.onResolve({ filter: /.*/ }, ({ path }) => Object.hasOwn(mocks, path) ? { path, namespace: 'mock' } : undefined)
        build.onLoad({ filter: /.*/, namespace: 'mock' }, ({ path }) => ({ contents: Object.keys(mocks[path]).map((name) =>
          name === 'default' ? `export default __jarvisMocks[${JSON.stringify(path)}].default;` :
          `export const ${name} = __jarvisMocks[${JSON.stringify(path)}][${JSON.stringify(name)}];`).join('\n') }))
      } }]
    })
    const module = { exports: {} }
    new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, module, module.exports)
    return module.exports
  } finally { delete globalThis[key] }
}

export const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
export const tick = () => new Promise((resolve) => setImmediate(resolve))

export const OPS = 'src/main/ops/index.ts'

/**
 * Every harness module the ops registry imports, keyed './name' as other tests write them, with each export throwing:
 * a test opts real behaviour back in. Pass the result through bothPaths() before loadModule(OPS, …).
 */
export function opsMocks() {
  const out = {}
  for (const file of readdirSync('src/main/ops').filter((f) => f.endsWith('-ops.ts'))) {
    for (const [, names, path] of readFileSync(`src/main/ops/${file}`, 'utf8').matchAll(/import \{ ([^}]+) \} from '\.\.\/([^']+)'/g)) {
      const key = `./${path}`
      out[key] ??= {}
      for (const name of names.split(',').map((n) => n.trim().replace(/^type /, ''))) out[key][name] = () => { throw new Error(`Unexpected call to ${key}:${name}`) }
    }
  }
  return out
}

/** Ops modules import '../name' while the rest of src/main imports './name': mock both spellings of each module. */
export const bothPaths = (mocks) => Object.fromEntries(Object.entries(mocks).flatMap(([k, v]) => (k.startsWith('./') ? [[k, v], [`.${k}`, v]] : [[k, v]])))

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import Database from 'better-sqlite3'
import { loadModule } from './load-module.mjs'

const LINK = /\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g
const NAV = ['index.md', 'SCHEMA.md']
const SNAPSHOTS = ['PROFILE.md', 'NOW.md', 'TASKS.md']
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Seeded PRNG (mulberry32) so randomized parity tests are deterministic and reproducible.
function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Reference (pre-optimization) implementations for exact parity verification.
function refEffectiveStatus(r) {
  return r.expires && Date.parse(r.expires) <= Date.now() && r.status !== 'forgotten' ? 'historical' : r.status || 'current'
}

function refResolveRecord(ref, all) {
  const q = ref.toLowerCase()
  return (
    all.find(r => r.id.toLowerCase() === q) ??
    all.find(r => r.path === ref || r.path.endsWith(`/${ref}`) || r.path.endsWith(`/${ref}.md`)) ??
    all.find(r => basename(r.path, '.md').toLowerCase() === q) ??
    all.find(r => r.aliases.some(a => a.toLowerCase() === q)) ??
    null
  )
}

function refRelatedRecords(record, all) {
  const live = all.filter(r => r !== record && r.root === record.root && refEffectiveStatus(r) === 'current' && ![...NAV, ...SNAPSHOTS].includes(basename(r.path)))
  const keys = new Set([record.id, basename(record.path, '.md'), ...record.aliases].map(k => k.toLowerCase()))
  const outgoing = new Set(record.links.map(link => refResolveRecord(link, live)))
  return live.filter(r => outgoing.has(r) || r.links.some(link => keys.has(link.toLowerCase())))
    .sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? '') || a.id.localeCompare(b.id))
}

function refContextTrace(ref, all, depth = 2, limit = 8) {
  const start = refResolveRecord(ref, all)
  if (!start || refEffectiveStatus(start) !== 'current' || [...NAV, ...SNAPSHOTS].includes(basename(start.path))) {
    throw new Error('Trace requires a current record')
  }
  const live = all.filter(r => r.root === start.root && refEffectiveStatus(r) === 'current' && ![...NAV, ...SNAPSHOTS].includes(basename(r.path)))
  const edges = []
  for (const from of live) {
    const targets = new Set()
    for (const line of from.body.split('\n')) for (const match of line.matchAll(LINK)) {
      const to = refResolveRecord(match[1].trim(), live)
      if (!to || to === from || targets.has(to)) continue
      targets.add(to)
      const at = match.index ?? 0
      edges.push({ from, to, evidence: line.slice(Math.max(0, at - 80), Math.max(0, at - 80) + 240) })
    }
  }
  const queue = [{ record: start, via: [], hops: 0 }]
  const seen = new Set([start])
  const connections = []
  let truncated = false
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i]
    if (item.hops >= depth) continue
    for (const edge of edges.filter(e => e.from === item.record || e.to === item.record)) {
      const next = edge.from === item.record ? edge.to : edge.from
      if (!seen.has(next)) {
        if (queue.length >= limit || connections.length >= 24) { truncated = true; continue }
        seen.add(next)
        queue.push({ record: next, hops: item.hops + 1, via: [...item.via, item.record.id] })
      }
      if (!connections.includes(edge)) {
        if (connections.length >= 24) { truncated = true; continue }
        connections.push(edge)
      }
    }
  }
  return {
    root: start.id, depth, truncated,
    records: queue.map(({ record: r, via, hops }) => ({ id: r.id, type: r.type, path: r.path, status: refEffectiveStatus(r), updated: r.updated, sources: r.sources, hops, via, snippet: r.body.trim().slice(0, 400) })),
    connections: connections.map(e => ({ from: e.from.id, to: e.to.id, evidence: e.evidence, sources: e.from.sources, updated: e.from.updated })),
    note: 'Connections are stored link evidence, not inferred causation or authority. Read relevant records in full before acting; check live sources for changing facts.'
  }
}

function refEditDistance(a, b, max) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    let best = i
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      best = Math.min(best, row[j])
    }
    if (best > max) return max + 1
    prev = row
  }
  return prev[b.length]
}

function refNearNames(term, all) {
  if (term.length < 4) return []
  const names = new Set(all.flatMap(r => [r.id, basename(r.path, '.md'), ...r.aliases].flatMap(k => k.toLowerCase().split(/[^\p{L}\p{N}]+/u))).filter(w => w.length > 2))
  if (names.has(term) || [...names].some(n => n.startsWith(term))) return []
  const max = term.length >= 8 ? 2 : 1
  return [...names].filter(n => Math.abs(n.length - term.length) <= max && refEditDistance(term, n, max) <= max).slice(0, 3)
}

function refContextSearch(query, all, db, limit = 12, includeHistorical = false) {
  const q = query.toLowerCase().trim()
  const typed = [...new Set(q.split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 1))]
  if (!typed.length) return []
  const terms = [...typed, ...typed.flatMap(t => refNearNames(t, all))]
  let candidates = all
  if (db) {
    const byPath = new Map(all.map(r => [r.path, r]))
    const hits = db.prepare('SELECT path FROM context_fts WHERE context_fts MATCH ?').all(terms.map(t => `"${t}"*`).join(' OR '))
    candidates = hits.flatMap(h => byPath.get(h.path) ?? [])
  }
  const scored = candidates.filter(r => !NAV.includes(basename(r.path)) && r.status !== 'forgotten' && (includeHistorical || refEffectiveStatus(r) !== 'historical')).map(r => {
    const id = r.id.toLowerCase()
    const file = basename(r.path, '.md').toLowerCase()
    const aliases = r.aliases.map(a => a.toLowerCase())
    const body = r.body.toLowerCase()
    let score = 0, named = false
    if (id === q || file === q) score += 100
    if (aliases.includes(q)) score += 80
    for (const t of terms) {
      if (id.includes(t) || file.includes(t)) { score += 25; named = true }
      if (aliases.some(a => a.includes(t))) { score += 20; named = true }
      let hits = 0, from = 0
      while (hits < 10) { const at = body.indexOf(t, from); if (at < 0) break; hits++; from = at + t.length }
      score += hits * 2
    }
    if (refEffectiveStatus(r) === 'historical') score *= 0.7
    const i = terms.reduce((best, t) => { const at = r.body.search(new RegExp(escapeRegExp(t), 'iu')); return at >= 0 && (best < 0 || at < best) ? at : best }, -1)
    const snippet = i >= 0 ? r.body.slice(Math.max(0, i - 120), i + 220).replace(/\s+/g, ' ').trim() : r.body.slice(0, 200).replace(/\s+/g, ' ').trim()
    return { id: r.id, type: r.type, path: r.path, aliases: r.aliases, status: refEffectiveStatus(r), updated: r.updated, sources: r.sources, score, named: named || score >= 80, snippet }
  })
  return scored
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map(hit => ({ ...hit, related: refRelatedRecords(candidates.find(r => r.path === hit.path), all).slice(0, 3).map(r => ({ id: r.id, type: r.type })) }))
}

function makeMocks(dir, contextRoots, db) {
  const config = {
    memory: {
      memoriesDir: dir,
      contextRoots,
      soulFile: join(dir, 'SOUL.md'),
      limits: {},
      inject: [],
      durableMaxChars: 3600
    }
  }
  return {
    './rsi-metrics': { recordRsiMetric() {} },
    './config': { cfg: () => config },
    './paths': { paths: { home: dir }, expandHome: x => x },
    './db': {
      getDb: () => {
        if (!db) throw new Error('db unavailable')
        return db
      },
      kvGet: () => undefined,
      kvSet() {},
      listRuns: () => []
    }
  }
}

test('randomized parity: resolveRecord, contextTrace, and contextSearch match reference implementation across FTS and no-db modes', async () => {
  const rand = mulberry32(424242)
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-parity-'))
  const rootA = join(dir, 'RootA')
  const rootB = join(dir, 'RootB')
  const folders = ['entities/people', 'knowledge/facts', 'knowledge/decisions']
  for (const r of [rootA, rootB]) {
    for (const f of folders) mkdirSync(join(r, f), { recursive: true })
  }

  const vocab = ['alpha', 'beta', 'gamma', 'delta', 'roadmap', 'budget', 'launch', 'istanbul', 'samantha', 'jonathan', 'meeting', 'common']
  const types = ['person', 'fact', 'decision', 'topic', 'organization']
  const ids = []
  const fileInfo = []

  // Create NAV and SNAPSHOT files in rootA to ensure they are skipped consistently.
  writeFileSync(join(rootA, 'index.md'), '---\nid: index\n---\nLinks: [[rec-0]] [[rec-1]] [[rec-2]]\n')
  writeFileSync(join(rootA, 'PROFILE.md'), '---\nid: profile\n---\nOwner profile referencing [[rec-0]].\n')

  const total = 100
  for (let i = 0; i < total; i++) {
    const root = i < 75 ? rootA : rootB
    const folder = folders[i % folders.length]
    const id = `rec-${i}`
    const fileBase = i % 7 === 0 ? `file-${i}` : id
    ids.push(id)
    fileInfo.push({ id, fileBase, folder, root, path: join(root, folder, `${fileBase}.md`) })
  }

  for (let i = 0; i < total; i++) {
    const info = fileInfo[i]
    const r = rand()
    const status = r < 0.72 ? 'current' : r < 0.85 ? 'historical' : r < 0.93 ? 'forgotten' : 'disputed'
    const expires = i % 19 === 0 ? '2020-01-01' : i % 23 === 0 ? '2099-01-01' : null
    const sharedAlias = `shared-group-${i % 15}`
    const uniqueAlias = `alias-${i}`
    const type = types[i % types.length]
    const updated = `2026-0${1 + (i % 9)}-${String(1 + (i % 28)).padStart(2, '0')}`

    // Generate varied links: id, filename, relative path, alias, #section, |label, self-link, broken link.
    const linkCount = i === 0 ? 30 : 2 + Math.floor(rand() * 5) // rec-0 is a dense hub (>24 edges)
    const links = []
    for (let k = 0; k < linkCount; k++) {
      const targetIdx = Math.floor(rand() * total)
      const t = fileInfo[targetIdx]
      const style = k % 7
      if (style === 0) links.push(`[[${t.id}]]`)
      else if (style === 1) links.push(`[[alias-${targetIdx}|display label]]`)
      else if (style === 2) links.push(`[[${t.fileBase}#section]]`)
      else if (style === 3) links.push(`[[${t.folder}/${t.fileBase}]]`)
      else if (style === 4) links.push(`[[shared-group-${targetIdx % 15}]]`)
      else if (style === 5) links.push(`[[${info.id}]]`) // self-link
      else links.push(`[[nonexistent-${k}]]`)
    }

    const words = Array.from({ length: 10 }, () => vocab[Math.floor(rand() * vocab.length)]).join(' ')
    const unicodePrefix = i % 11 === 0 ? 'İSTANBUL note: ' : ''
    const body = `${unicodePrefix}Common ${words} about ${uniqueAlias} and ${sharedAlias}.\nContext line: ${links.slice(0, Math.ceil(links.length / 2)).join(' and ')}\nMore links: ${links.slice(Math.ceil(links.length / 2)).join(', ')}\n`
    const fm = [
      '---',
      `id: ${info.id}`,
      `type: ${type}`,
      'aliases:',
      `  - ${uniqueAlias}`,
      `  - ${sharedAlias}`,
      `status: ${status}`,
      `updated: ${updated}`,
      ...(expires ? [`expires: ${expires}`] : []),
      'sources:',
      `  - event:${i}`,
      '---',
      ''
    ].join('\n')
    writeFileSync(info.path, `${fm}\n${body}`)
  }

  // Wait past SETTLED_MS so post-restart restores SavedRecord instances.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2100)

  const db = new Database(join(dir, 'jarvis.db'))
  db.pragma('journal_mode = WAL')

  try {
    // Seed FTS + context_stamps.
    {
      const seeder = await loadModule('src/main/context.ts', makeMocks(dir, [rootA, rootB], db))
      assert.ok(seeder.records().length >= total)
    }

    // Load fresh post-restart module with FTS enabled (lazy SavedRecords).
    const ctxFts = await loadModule('src/main/context.ts', makeMocks(dir, [rootA, rootB], db))
    const allFts = ctxFts.records()
    assert.equal(allFts[0].constructor.name, 'SavedRecord')

    // 1. resolveRecord parity across ids, basenames, aliases, relative paths, full paths, misses.
    const refsToTest = [
      ...fileInfo.slice(0, 20).map(f => f.id),
      ...fileInfo.slice(0, 20).map(f => f.id.toUpperCase()),
      ...fileInfo.slice(0, 20).map(f => f.fileBase),
      ...fileInfo.slice(0, 20).map(f => `${f.folder}/${f.fileBase}`),
      ...fileInfo.slice(0, 10).map(f => `${f.folder}/${f.fileBase}.md`),
      ...fileInfo.slice(0, 10).map(f => f.path),
      ...Array.from({ length: 15 }, (_, i) => `shared-group-${i}`),
      ...Array.from({ length: 15 }, (_, i) => `alias-${i}`),
      'does-not-exist',
      'entities/people/nope'
    ]
    for (const ref of refsToTest) {
      const actual = ctxFts.resolveRecord(ref, allFts)
      const expected = refResolveRecord(ref, allFts)
      assert.equal(actual?.path ?? null, expected?.path ?? null, `resolveRecord mismatch for ref=${ref}`)
    }

    // 2. contextTrace parity across 35 randomized valid current records + varied depth/limit/ref styles.
    const currentRecords = allFts.filter(r => refEffectiveStatus(r) === 'current' && ![...NAV, ...SNAPSHOTS].includes(basename(r.path)))
    for (let t = 0; t < 35; t++) {
      const pick = t === 0 ? currentRecords[0] : currentRecords[Math.floor(rand() * currentRecords.length)]
      const depth = 1 + (t % 3)
      const limit = 1 + (t % 12)
      const ref = t % 3 === 0 ? pick.id : t % 3 === 1 ? pick.path : pick.aliases[0] ?? pick.id
      const actual = ctxFts.contextTrace(ref, depth, limit)
      const expected = refContextTrace(ref, allFts, depth, limit)
      assert.deepStrictEqual(actual, expected, `contextTrace mismatch on trial ${t} (ref=${ref}, depth=${depth}, limit=${limit})`)
    }

    // 3. contextSearch parity in FTS mode (including common tied terms, typos, unicode, historical, limits).
    const queries = [
      'common',
      'common roadmap',
      'alpha beta',
      'istanbul',
      'samanth', // typo -> nearNames('samantha')
      'jonathn', // typo -> nearNames('jonathan')
      'rec-0',
      'alias-12',
      'shared-group-3',
      'delta budget launch',
      'unknownwordxyz',
      'gamma',
      'meeting common'
    ]
    for (const query of queries) {
      for (const includeHistorical of [false, true]) {
        for (const limit of [1, 5, 12]) {
          const actual = ctxFts.contextSearch(query, limit, includeHistorical)
          const expected = refContextSearch(query, allFts, db, limit, includeHistorical)
          assert.deepStrictEqual(actual, expected, `contextSearch FTS mismatch for query="${query}" limit=${limit} hist=${includeHistorical}`)
        }
      }
    }

    // 4. contextSearch + contextTrace parity in no-db fallback mode.
    const ctxNoDb = await loadModule('src/main/context.ts', makeMocks(dir, [rootA, rootB], null))
    const allNoDb = ctxNoDb.records()
    for (const query of ['common', 'common roadmap', 'istanbul', 'samanth', 'alias-5']) {
      for (const includeHistorical of [false, true]) {
        const actual = ctxNoDb.contextSearch(query, 8, includeHistorical)
        const expected = refContextSearch(query, allNoDb, null, 8, includeHistorical)
        assert.deepStrictEqual(actual, expected, `contextSearch no-db mismatch for query="${query}" hist=${includeHistorical}`)
      }
    }
    const startNoDb = allNoDb.find(r => refEffectiveStatus(r) === 'current' && ![...NAV, ...SNAPSHOTS].includes(basename(r.path)))
    assert.deepStrictEqual(
      ctxNoDb.contextTrace(startNoDb.id, 2, 8),
      refContextTrace(startNoDb.id, allNoDb, 2, 8)
    )
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('contextTrace does not hydrate untouched SavedRecord bodies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-lazy-body-'))
  const root = join(dir, 'Context')
  mkdirSync(join(root, 'facts'), { recursive: true })

  // Isolated 3-node chain (rec-0 -> rec-1 -> rec-2) plus 197 unrelated records.
  writeFileSync(join(root, 'facts', 'rec-0.md'), '---\nid: rec-0\ntype: fact\nstatus: current\n---\nLinks to [[rec-1]].\n')
  writeFileSync(join(root, 'facts', 'rec-1.md'), '---\nid: rec-1\ntype: fact\nstatus: current\n---\nLinks to [[rec-2]].\n')
  writeFileSync(join(root, 'facts', 'rec-2.md'), '---\nid: rec-2\ntype: fact\nstatus: current\n---\nEnd of chain.\n')
  for (let i = 3; i < 200; i++) {
    writeFileSync(join(root, 'facts', `rec-${i}.md`), `---\nid: rec-${i}\ntype: fact\nstatus: current\n---\nUnrelated [[rec-${(i + 1) % 197 + 3}]].\n`)
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2100)

  const db = new Database(join(dir, 'jarvis.db'))
  db.pragma('journal_mode = WAL')

  try {
    {
      const seeder = await loadModule('src/main/context.ts', makeMocks(dir, [root], db))
      assert.equal(seeder.records().length, 200)
    }

    let bodyReads = 0
    const countedDb = {
      exec: sql => db.exec(sql),
      prepare(sql) {
        const stmt = db.prepare(sql)
        if (!sql.includes('SELECT body FROM context_fts WHERE rowid')) return stmt
        return {
          get: (...args) => { bodyReads++; return stmt.get(...args) },
          all: (...args) => stmt.all(...args),
          run: (...args) => stmt.run(...args)
        }
      }
    }

    const ctx = await loadModule('src/main/context.ts', makeMocks(dir, [root], countedDb))
    const recs = ctx.records()
    assert.equal(recs.length, 200)
    assert.equal(recs[0].constructor.name, 'SavedRecord')
    assert.equal(bodyReads, 0)

    const trace1 = ctx.contextTrace('rec-0', 2, 8)
    assert.deepEqual(trace1.records.map(r => r.id), ['rec-0', 'rec-1', 'rec-2'])
    assert.equal(trace1.connections.length, 2)
    // Only the 3 visited records should have had their body read (NOT all 200).
    assert.ok(bodyReads <= 3, `expected <= 3 body reads, got ${bodyReads}`)

    const readsAfterCold = bodyReads
    const trace2 = ctx.contextTrace('rec-0', 2, 8)
    assert.deepStrictEqual(trace2, trace1)
    assert.equal(bodyReads, readsAfterCold, 'warm trace should perform 0 additional body reads')
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('graph index invalidates automatically when a record expires within LIST_TTL and on invalidateContext()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-expiry-'))
  const root = join(dir, 'Context')
  mkdirSync(join(root, 'facts'), { recursive: true })

  const soon = new Date(Date.now() + 120).toISOString()
  writeFileSync(join(root, 'facts', 'a.md'), '---\nid: a\ntype: fact\nstatus: current\n---\nLinks to [[b]].\n')
  writeFileSync(join(root, 'facts', 'b.md'), `---\nid: b\ntype: fact\nstatus: current\nexpires: ${soon}\n---\nTemporary bridge to [[c]].\n`)
  writeFileSync(join(root, 'facts', 'c.md'), '---\nid: c\ntype: fact\nstatus: current\n---\nDestination.\n')

  const db = new Database(join(dir, 'jarvis.db'))
  try {
    const ctx = await loadModule('src/main/context.ts', makeMocks(dir, [root], db))
    const before = ctx.contextTrace('a', 2, 8)
    assert.deepEqual(before.records.map(r => r.id), ['a', 'b', 'c'])

    // Wait past b's expiry without calling invalidateContext() (same cached records() array).
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 160)
    const afterExpiry = ctx.contextTrace('a', 2, 8)
    assert.deepEqual(afterExpiry.records.map(r => r.id), ['a'])

    // Now edit a.md to link directly to c and call invalidateContext().
    writeFileSync(join(root, 'facts', 'a.md'), '---\nid: a\ntype: fact\nstatus: current\n---\nDirect link to [[c|label\nwrapping line]].\n')
    ctx.invalidateContext()
    const afterEdit = ctx.contextTrace('a', 2, 8)
    assert.deepEqual(afterEdit.records.map(r => r.id), ['a', 'c'])
    assert.equal(afterEdit.connections.length, 1)
    assert.ok(afterEdit.connections[0].evidence.includes('Direct link to [[c|label'))
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

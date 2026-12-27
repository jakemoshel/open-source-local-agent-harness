/** Local sparse-vector retrieval; no API, model or database. */
const STOP_WORDS = new Set('a an and are as at be been but by can could do does for from get has have help how i in into is it its me my of on or our please run should some that the their them then there these they this to use using was we what when where which will with would you your task skill skills tool tools operation operations'.split(' '))
export function words(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 2 && !STOP_WORDS.has(w)).map(w => w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w))]
}
export interface RetrievalDocument<T> {
  id: string
  value: T
  fields: { terms: Iterable<string>; weight: number }[]
}
export type RankedResult<T> = T & {
  score: number
  similarity: number
  matched: number
  exactName: boolean
  id: string
}
export interface RetrievalIndex<T> {
  rank(query: string): RankedResult<T>[]
}
const normalizeName = (id: string) => id.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')
/** Precomputes postings, IDF and L2 norms once so repeated queries score only matching documents. */
export function createRetrievalIndex<T>(documents: RetrievalDocument<T>[]): RetrievalIndex<T> {
  if (!documents.length) return { rank: () => [] }
  const postings = new Map<string, Map<number, number>>()
  const entries = documents.map((doc, index) => {
    for (const field of doc.fields) for (const term of new Set(field.terms)) {
      let hits = postings.get(term)
      if (!hits) { hits = new Map(); postings.set(term, hits) }
      hits.set(index, (hits.get(index) ?? 0) + field.weight)
    }
    return {
      id: doc.id,
      value: doc.value,
      exactNeedle: words(doc.id).length > 0 ? ` ${normalizeName(doc.id)} ` : ''
    }
  })
  const idf = new Map<string, number>(), norms = new Float64Array(documents.length)
  for (const [term, hits] of postings) {
    const weight = Math.log(1 + documents.length / hits.size)
    idf.set(term, weight)
    for (const [index, value] of hits) norms[index] += (value * weight) ** 2
  }
  const sqrtNorms = new Float64Array(documents.length)
  for (let i = 0; i < norms.length; i++) sqrtNorms[i] = Math.sqrt(norms[i])
  return {
    rank(query: string): RankedResult<T>[] {
      const terms = words(query)
      if (!terms.length) return []
      const q = terms.filter(t => postings.has(t))
      if (!q.length) return []
      const qNorm = Math.sqrt(q.reduce((sum, t) => sum + idf.get(t)! ** 2, 0))
      const scores = new Map<number, { dot: number; matched: number }>()
      for (const term of q) {
        const w = idf.get(term)! ** 2
        for (const [i, weight] of postings.get(term)!) {
          const score = scores.get(i)
          if (score) { score.dot += weight * w; score.matched++ }
          else scores.set(i, { dot: weight * w, matched: 1 })
        }
      }
      const normalizedQuery = ` ${normalizeName(query)} `
      return [...scores].map(([i, hit]) => {
        const entry = entries[i]
        const cosine = hit.dot / (qNorm * sqrtNorms[i] || 1)
        const exactName = entry.exactNeedle.length > 0 && normalizedQuery.includes(entry.exactNeedle)
        return { ...entry.value as T & object, score: cosine + (exactName ? 1 : 0), similarity: cosine, matched: hit.matched, exactName, id: entry.id }
      }).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    }
  }
}
/** Sparse TF-IDF cosine over an inverted index; only documents sharing a query term are scored. */
export function rankDocuments<T>(query: string, documents: RetrievalDocument<T>[]) {
  if (!documents.length || !words(query).length) return []
  return createRetrievalIndex(documents).rank(query)
}

import {
	createOllamaEmbedder,
	extractOllamaVectors,
	OLLAMA_EMBED_PATH,
	OLLAMA_TAGS_PATH,
	OllamaEmbedder,
	readOllamaRevision,
	readOllamaTagDigest,
} from '@src/core'
import { describe, expect, it } from 'vitest'
import {
	buildEmbedJsonResponse,
	createEmbedDeferred,
	createEmbedRecorder,
	readSyncVectorErrorCode,
	readVectorErrorCode,
	waitForEmbedAbort,
} from '../../setup.js'

const DIGEST_A = '0a109f422b47e3a30ba2b10eca18548e944e8a23073ee3f3e947efcf3c45e59f'
const DIGEST_B = '1b209f422b47e3a30ba2b10eca18548e944e8a23073ee3f3e947efcf3c45e59e'

describe('readOllamaTagDigest and extractOllamaVectors', () => {
	it('matches exact tags first and falls back to :latest only without a tag separator', () => {
		expect(
			readOllamaTagDigest({ models: [{ name: 'nomic:latest', digest: DIGEST_A }] }, 'nomic'),
		).toBe(DIGEST_A)
		expect(
			readOllamaTagDigest(
				{
					models: [
						{ name: 'nomic', digest: DIGEST_A },
						{ name: 'nomic:latest', digest: DIGEST_B },
					],
				},
				'nomic',
			),
		).toBe(DIGEST_A)
		expect(
			readSyncVectorErrorCode(() =>
				readOllamaTagDigest({ models: [{ name: 'nomic:latest', digest: DIGEST_A }] }, 'nomic:v1'),
			),
		).toBe('MISMATCH')
		expect(
			readSyncVectorErrorCode(() =>
				readOllamaTagDigest(
					{
						models: [
							{ name: 'nomic', digest: DIGEST_A },
							{ name: 'nomic', digest: DIGEST_B },
						],
					},
					'nomic',
				),
			),
		).toBe('MISMATCH')
		expect(
			readSyncVectorErrorCode(() =>
				readOllamaTagDigest({ models: [{ name: 'nomic', digest: '' }] }, 'nomic'),
			),
		).toBe('MISMATCH')
		expect(readSyncVectorErrorCode(() => readOllamaTagDigest({ models: 'bad' }, 'nomic'))).toBe(
			'EMBED',
		)
	})

	it('narrows to float32 before checking finiteness and canonicalizing negative zero', () => {
		const vectors = extractOllamaVectors(
			{ model: 'nomic:latest', embeddings: [[0.5, -0, -1e-300]] },
			'nomic',
			1,
			3,
		)
		expect(vectors).toHaveLength(1)
		expect(vectors[0]).toBeInstanceOf(Float32Array)
		expect(vectors[0]?.[0]).toBe(0.5)
		expect(Object.is(vectors[0]?.[1], 0)).toBe(true)
		expect(Object.is(vectors[0]?.[2], 0)).toBe(true)
		expect(
			readSyncVectorErrorCode(() =>
				extractOllamaVectors({ model: 'nomic', embeddings: [[1e300]] }, 'nomic', 1, 1),
			),
		).toBe('EMBED')
		expect(
			readSyncVectorErrorCode(() =>
				extractOllamaVectors({ model: 'nomic', embeddings: [[Number.NaN]] }, 'nomic', 1, 1),
			),
		).toBe('EMBED')
		expect(
			readSyncVectorErrorCode(() =>
				extractOllamaVectors({ model: 'nomic', embeddings: [['0.5']] }, 'nomic', 1, 1),
			),
		).toBe('EMBED')
		expect(
			readSyncVectorErrorCode(() =>
				extractOllamaVectors({ model: 'other', embeddings: [[0.5]] }, 'nomic', 1, 1),
			),
		).toBe('MISMATCH')
		expect(
			readSyncVectorErrorCode(() =>
				extractOllamaVectors({ model: 'nomic', error: 'runner crashed' }, 'nomic', 1, 1),
			),
		).toBe('EMBED')
		expect(
			readSyncVectorErrorCode(() =>
				extractOllamaVectors({ model: 'nomic', embeddings: [[0.5], [0.25]] }, 'nomic', 1, 1),
			),
		).toBe('EMBED')
		expect(
			readSyncVectorErrorCode(() =>
				extractOllamaVectors({ model: 'nomic', embeddings: [[0.5, 0.25]] }, 'nomic', 1, 1),
			),
		).toBe('EMBED')
	})

	it('reads digests over GET /api/tags and respects pre-aborted signals and invalid options', async () => {
		const recorder = createEmbedRecorder(async (call) => {
			if (call.url.endsWith(OLLAMA_TAGS_PATH)) {
				return buildEmbedJsonResponse({ models: [{ name: 'nomic:latest', digest: DIGEST_A }] })
			}
			return buildEmbedJsonResponse({ error: 'unexpected path' }, 404)
		})
		const digest = await readOllamaRevision('nomic', {
			url: 'http://daemon.local///',
			fetch: recorder.fetch,
			headers: () => ({ authorization: 'Bearer test-key' }),
		})
		expect(digest).toBe(DIGEST_A)
		expect(recorder.calls[0]?.method).toBe('GET')
		expect(recorder.calls[0]?.url).toBe(`http://daemon.local${OLLAMA_TAGS_PATH}`)
		expect(recorder.calls[0]?.headers.authorization).toBe('Bearer test-key')
		const aborted = new AbortController()
		aborted.abort(new Error('stopped early'))
		expect(
			await readVectorErrorCode(() =>
				readOllamaRevision('nomic', { fetch: recorder.fetch, signal: aborted.signal }),
			),
		).toBe('ABORT')
		expect(await readVectorErrorCode(() => readOllamaRevision('', { fetch: recorder.fetch }))).toBe(
			'ARGUMENT',
		)
		expect(
			await readVectorErrorCode(() =>
				readOllamaRevision('nomic', { fetch: recorder.fetch, url: 'not a url' }),
			),
		).toBe('ARGUMENT')
		expect(recorder.calls).toHaveLength(1)
	})
})

describe('OllamaEmbedder', () => {
	it('validates constructor options with VectorError ARGUMENT and builds a sorted canonical revision', () => {
		expect(
			readSyncVectorErrorCode(
				() => new OllamaEmbedder({ model: '', revision: DIGEST_A, dimension: 2 }),
			),
		).toBe('ARGUMENT')
		expect(
			readSyncVectorErrorCode(
				() => new OllamaEmbedder({ model: 'nomic', revision: '', dimension: 2 }),
			),
		).toBe('ARGUMENT')
		expect(
			readSyncVectorErrorCode(
				() => new OllamaEmbedder({ model: 'nomic', revision: DIGEST_A, dimension: 0 }),
			),
		).toBe('ARGUMENT')
		expect(
			readSyncVectorErrorCode(
				() =>
					new OllamaEmbedder({ model: 'nomic', revision: DIGEST_A, dimension: 2, dimensions: 4 }),
			),
		).toBe('ARGUMENT')
		expect(
			readSyncVectorErrorCode(
				() =>
					new OllamaEmbedder({ model: 'nomic', revision: DIGEST_A, dimension: 2, url: 'bad url' }),
			),
		).toBe('ARGUMENT')
		expect(
			readSyncVectorErrorCode(
				() => new OllamaEmbedder({ model: 'nomic', revision: DIGEST_A, dimension: 2, timeout: 0 }),
			),
		).toBe('ARGUMENT')
		const first = createOllamaEmbedder({
			model: 'nomic',
			revision: DIGEST_A,
			dimension: 2,
			options: { num_ctx: 2048, f16_kv: true },
		})
		const second = new OllamaEmbedder({
			model: 'nomic',
			revision: DIGEST_A,
			dimension: 2,
			options: { f16_kv: true, num_ctx: 2048 },
		})
		const truncated = new OllamaEmbedder({
			model: 'nomic',
			revision: DIGEST_A,
			dimension: 2,
			truncate: true,
			options: { f16_kv: true, num_ctx: 2048 },
		})
		const dimensioned = new OllamaEmbedder({
			model: 'nomic',
			revision: DIGEST_A,
			dimension: 2,
			dimensions: 2,
			options: { f16_kv: true, num_ctx: 2048 },
		})
		expect(first.model.revision).toBe(second.model.revision)
		expect(first.model.revision).not.toBe(DIGEST_A)
		expect(first.model.revision).not.toBe(truncated.model.revision)
		expect(first.model.revision).not.toBe(dimensioned.model.revision)
		expect(first.model.provider).toBe('ollama')
		expect(first.model.precision).toBe('float32')
	})

	it('short-circuits empty inputs without network traffic and honors purpose and headers on wire', async () => {
		const recorder = createEmbedRecorder(async (call) => {
			if (call.url.endsWith(OLLAMA_TAGS_PATH)) {
				return buildEmbedJsonResponse({ models: [{ name: 'nomic:latest', digest: DIGEST_A }] })
			}
			return buildEmbedJsonResponse({ model: 'nomic:latest', embeddings: [[0.25, 0.75]] })
		})
		const embedder = createOllamaEmbedder({
			model: 'nomic',
			revision: DIGEST_A,
			dimension: 2,
			url: 'http://ollama.test/',
			keepAlive: '10m',
			truncate: true,
			dimensions: 2,
			options: { num_ctx: 4096 },
			fetch: recorder.fetch,
			headers: () => ({ authorization: 'Bearer embed-token' }),
		})
		expect(await embedder.embed([], { purpose: 'query' })).toEqual([])
		expect(recorder.calls).toHaveLength(0)

		const vectors = await embedder.embed(['hello'], { purpose: 'document' })
		expect(vectors).toHaveLength(1)
		expect(Array.from(vectors[0] ?? [])).toEqual([0.25, 0.75])
		expect(recorder.calls).toHaveLength(2)
		expect(recorder.calls[0]?.url).toBe(`http://ollama.test${OLLAMA_TAGS_PATH}`)
		expect(recorder.calls[0]?.headers.authorization).toBe('Bearer embed-token')
		expect(recorder.calls[1]?.url).toBe(`http://ollama.test${OLLAMA_EMBED_PATH}`)
		expect(recorder.calls[1]?.headers.authorization).toBe('Bearer embed-token')
		expect(recorder.calls[1]?.headers['content-type']).toBe('application/json')
		const sent: unknown = JSON.parse(recorder.calls[1]?.body ?? '{}')
		expect(sent).toEqual({
			model: 'nomic',
			input: ['hello'],
			truncate: true,
			keep_alive: '10m',
			dimensions: 2,
			options: { num_ctx: 4096 },
		})
	})

	it('deduplicates concurrent tags verification and isolates one caller abort', async () => {
		const gate = createEmbedDeferred()
		const state = { tagsCalls: 0, embedCalls: 0 }
		const recorder = createEmbedRecorder(async (call) => {
			if (call.url.endsWith(OLLAMA_TAGS_PATH)) {
				state.tagsCalls += 1
				await gate.promise
				return buildEmbedJsonResponse({ models: [{ name: 'nomic:latest', digest: DIGEST_A }] })
			}
			state.embedCalls += 1
			return buildEmbedJsonResponse({ model: 'nomic:latest', embeddings: [[1, 0]] })
		})
		const embedder = new OllamaEmbedder({
			model: 'nomic',
			revision: DIGEST_A,
			dimension: 2,
			fetch: recorder.fetch,
		})
		const abortOne = new AbortController()
		const first = embedder.embed(['first'], { signal: abortOne.signal })
		const second = embedder.embed(['second'])
		abortOne.abort(new Error('first cancelled'))
		expect(await readVectorErrorCode(() => first)).toBe('ABORT')
		gate.resolve()
		const secondVectors = await second
		expect(Array.from(secondVectors[0] ?? [])).toEqual([1, 0])
		expect(state.tagsCalls).toBe(1)
		expect(state.embedCalls).toBe(1)
	})

	it('retries transient tags failure and re-verifies after reply model drift', async () => {
		const state = { tagsCalls: 0, embedCalls: 0 }
		const recorder = createEmbedRecorder(async (call) => {
			if (call.url.endsWith(OLLAMA_TAGS_PATH)) {
				state.tagsCalls += 1
				if (state.tagsCalls === 1) return buildEmbedJsonResponse({ error: 'temporary' }, 503)
				return buildEmbedJsonResponse({ models: [{ name: 'nomic:latest', digest: DIGEST_A }] })
			}
			state.embedCalls += 1
			if (state.embedCalls === 1) {
				return buildEmbedJsonResponse({ model: 'wrong-model:latest', embeddings: [[0, 1]] })
			}
			return buildEmbedJsonResponse({ model: 'nomic:latest', embeddings: [[0.5, 0.5]] })
		})
		const embedder = new OllamaEmbedder({
			model: 'nomic',
			revision: DIGEST_A,
			dimension: 2,
			fetch: recorder.fetch,
		})
		expect(await readVectorErrorCode(() => embedder.embed(['a']))).toBe('EMBED')
		expect(await readVectorErrorCode(() => embedder.embed(['a']))).toBe('MISMATCH')
		const recovered = await embedder.embed(['a'])
		expect(Array.from(recovered[0] ?? [])).toEqual([0.5, 0.5])
		expect(state.tagsCalls).toBe(3)
		expect(state.embedCalls).toBe(2)
	})

	it('distinguishes caller abort from internal timeout on POST /api/embed', async () => {
		const recorder = createEmbedRecorder(async (call) => {
			if (call.url.endsWith(OLLAMA_TAGS_PATH)) {
				return buildEmbedJsonResponse({ models: [{ name: 'nomic:latest', digest: DIGEST_A }] })
			}
			if (call.signal === undefined) return buildEmbedJsonResponse({ error: 'missing signal' }, 500)
			return waitForEmbedAbort(call.signal)
		})
		const embedder = new OllamaEmbedder({
			model: 'nomic',
			revision: DIGEST_A,
			dimension: 2,
			timeout: 50,
			fetch: recorder.fetch,
		})
		const controller = new AbortController()
		setTimeout(() => controller.abort(new Error('caller stopped')), 10)
		expect(
			await readVectorErrorCode(() => embedder.embed(['slow'], { signal: controller.signal })),
		).toBe('ABORT')
		expect(await readVectorErrorCode(() => embedder.embed(['slow']))).toBe('EMBED')
	})

	it('refuses mismatched digest on GET /api/tags without caching the failure', async () => {
		const state = { tagsCalls: 0 }
		const recorder = createEmbedRecorder(async (call) => {
			if (call.url.endsWith(OLLAMA_TAGS_PATH)) {
				state.tagsCalls += 1
				const digest = state.tagsCalls === 1 ? DIGEST_B : DIGEST_A
				return buildEmbedJsonResponse({ models: [{ name: 'nomic:latest', digest }] })
			}
			return buildEmbedJsonResponse({ model: 'nomic:latest', embeddings: [[0.125, 0.25]] })
		})
		const embedder = new OllamaEmbedder({
			model: 'nomic',
			revision: DIGEST_A,
			dimension: 2,
			fetch: recorder.fetch,
		})
		expect(await readVectorErrorCode(() => embedder.embed(['x']))).toBe('MISMATCH')
		const vectors = await embedder.embed(['x'])
		expect(Array.from(vectors[0] ?? [])).toEqual([0.125, 0.25])
		expect(state.tagsCalls).toBe(2)
	})
})

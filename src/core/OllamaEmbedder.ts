import type { EmbedderInterface, EmbedderModel, EmbedOptions } from '@orkestrel/vector'
import type { OllamaEmbedderOptions, WireEmbedRequest } from './types.js'
import { DEFAULT_PROVIDER_TIMEOUT, MAX_ERROR_BODY_LENGTH } from '@orkestrel/agent'
import {
	createContract,
	describeFaults,
	integerShape,
	isArray,
	isRecord,
	isString,
	objectShape,
	optionalShape,
	stringShape,
} from '@orkestrel/contract'
import { isVectorError, VectorError } from '@orkestrel/vector'
import { DEFAULT_KEEP_ALIVE, DEFAULT_OLLAMA_URL, OLLAMA_EMBED_PATH } from './constants.js'
import { extractOllamaVectors, readOllamaRevision, scanOptionFaults } from './helpers.js'
import { ollamaOptionsShape } from './shapers.js'

/**
 * Produces float32 embeddings over Ollama's `POST /api/embed` endpoint with single-flight `GET /api/tags` digest verification.
 *
 * @remarks
 * `model.revision` binds the configured model tag, bare digest, sorted `options`, `truncate`, and
 * optional `dimensions` in a canonical JSON tuple modeled on `renderJudgeIdentity`. Only verified
 * digest successes are cached; transient errors, timeouts, aborts, and mismatches retry on the next
 * non-empty call. Each caller races the shared tags request against its own `AbortSignal`, so one
 * cancelled caller never cancels another waiter. A silent mid-lifetime re-pull preserving the model
 * name is not detected until reply `model` drift occurs or a fresh embedder is constructed.
 *
 * @example
 * ```ts
 * import { OllamaEmbedder } from '@orkestrel/ollama'
 *
 * const embedder = new OllamaEmbedder({
 * 	model: 'nomic-embed-text',
 * 	revision: '0a109f422b47e3a30ba2b10eca18548e944e8a23073ee3f3e947efcf3c45e59f',
 * 	dimension: 768,
 * })
 * const vectors = await embedder.embed(['hello world'])
 * ```
 */
export class OllamaEmbedder implements EmbedderInterface<string> {
	readonly model: EmbedderModel
	readonly #tag: string
	readonly #bareRevision: string
	readonly #dimension: number
	readonly #url: string
	readonly #keepAlive: string | number
	readonly #truncate: boolean
	readonly #dimensions: number | undefined
	readonly #options: Readonly<Record<string, unknown>> | undefined
	readonly #timeout: number
	readonly #fetch: typeof globalThis.fetch | undefined
	readonly #headers: OllamaEmbedderOptions['headers']
	#verified = false
	#verifying: Promise<void> | undefined

	constructor(options: OllamaEmbedderOptions) {
		const optionsValue: unknown = options
		if (!isRecord(optionsValue))
			throw new VectorError('Ollama embedder options must be a record', { code: 'ARGUMENT' })
		const contract = createContract(
			objectShape({
				model: ollamaOptionsShape.properties.model,
				revision: stringShape({ min: 1 }),
				dimension: integerShape({ min: 1, max: Number.MAX_SAFE_INTEGER }),
				url: ollamaOptionsShape.properties.url,
				keepAlive: ollamaOptionsShape.properties.keepAlive,
				truncate: ollamaOptionsShape.properties.truncate,
				dimensions: optionalShape(integerShape({ min: 1, max: Number.MAX_SAFE_INTEGER })),
				options: ollamaOptionsShape.properties.options,
				timeout: ollamaOptionsShape.properties.timeout,
			}),
		)
		const faults = scanOptionFaults(contract, options, ['fetch', 'headers'])
		if (faults.length > 0)
			throw new VectorError(
				`Refused Ollama embedder options\n${describeFaults(faults, contract.schema)}`,
				{ code: 'ARGUMENT', context: { faults } },
			)
		const fetchValue: unknown = options.fetch
		const headersValue: unknown = options.headers
		if (fetchValue !== undefined && typeof fetchValue !== 'function')
			throw new VectorError('Ollama embedder fetch option must be a function', { code: 'ARGUMENT' })
		if (headersValue !== undefined && typeof headersValue !== 'function')
			throw new VectorError('Ollama embedder headers option must be a function', {
				code: 'ARGUMENT',
			})
		if (options.dimensions !== undefined && options.dimensions !== options.dimension)
			throw new VectorError('Ollama embedder dimensions must equal dimension', {
				code: 'ARGUMENT',
				context: { dimension: options.dimension, dimensions: options.dimensions },
			})
		this.#tag = options.model
		this.#bareRevision = options.revision
		this.#dimension = options.dimension
		this.#url = options.url ?? DEFAULT_OLLAMA_URL
		this.#keepAlive = options.keepAlive ?? DEFAULT_KEEP_ALIVE
		this.#truncate = options.truncate ?? false
		this.#dimensions = options.dimensions
		this.#options = options.options
		this.#timeout = options.timeout ?? DEFAULT_PROVIDER_TIMEOUT
		this.#fetch = options.fetch
		this.#headers = options.headers
		this.model = Object.freeze({
			provider: 'ollama',
			id: options.model,
			revision: this.#renderRevision(options),
			dimension: options.dimension,
			precision: 'float32',
		})
	}

	/**
	 * Embeds ordered texts over `POST /api/embed`, verifying the daemon tag digest once before the first non-empty call and again after reply model drift.
	 * @param inputs - Ordered texts to embed; an empty array returns `[]` with zero network I/O
	 * @param options - Optional abort signal and caller intent hint (validated and ignored on the wire)
	 * @returns One detached `Float32Array` per input in input order
	 * @throws VectorError Thrown with code `ARGUMENT`, `ABORT`, `EMBED`, or `MISMATCH`
	 */
	async embed(inputs: readonly string[], options?: EmbedOptions): Promise<readonly Float32Array[]> {
		if (!isArray(inputs) || !inputs.every(isString))
			throw new VectorError('Ollama embed inputs must be an array of strings', {
				code: 'ARGUMENT',
			})
		const optionsValue: unknown = options
		if (optionsValue !== undefined && !isRecord(optionsValue))
			throw new VectorError('Ollama embed options must be a record', { code: 'ARGUMENT' })
		if (
			options?.purpose !== undefined &&
			options.purpose !== 'document' &&
			options.purpose !== 'query'
		)
			throw new VectorError('Ollama embed purpose must be document or query', { code: 'ARGUMENT' })
		const signalValue: unknown = options?.signal
		if (signalValue !== undefined && !(signalValue instanceof AbortSignal))
			throw new VectorError('Ollama embed signal must be an AbortSignal', { code: 'ARGUMENT' })
		const callerSignal = options?.signal
		if (this.#isAborted(callerSignal))
			throw new VectorError('Embedding aborted', { code: 'ABORT', cause: callerSignal?.reason })
		if (inputs.length === 0) return []
		await this.#verify(callerSignal)
		if (this.#isAborted(callerSignal))
			throw new VectorError('Embedding aborted', { code: 'ABORT', cause: callerSignal?.reason })
		const timeoutSignal = AbortSignal.timeout(this.#timeout)
		const combinedSignal =
			callerSignal === undefined ? timeoutSignal : AbortSignal.any([callerSignal, timeoutSignal])
		const fetcher = this.#fetch ?? globalThis.fetch
		const payload: WireEmbedRequest = {
			model: this.#tag,
			input: inputs,
			truncate: this.#truncate,
			keep_alive: this.#keepAlive,
			...(this.#dimensions === undefined ? {} : { dimensions: this.#dimensions }),
			...(this.#options === undefined ? {} : { options: this.#options }),
		}
		try {
			const requestHeaders = await this.#resolveHeaders(combinedSignal)
			const response = await fetcher(`${this.#url.replace(/\/+$/u, '')}${OLLAMA_EMBED_PATH}`, {
				method: 'POST',
				headers: requestHeaders,
				body: JSON.stringify(payload),
				signal: combinedSignal,
			})
			if (!response.ok) {
				const excerpt = (await response.text()).slice(0, MAX_ERROR_BODY_LENGTH)
				throw new VectorError(
					`Ollama embed request failed with HTTP ${response.status}${excerpt.length > 0 ? `: ${excerpt}` : ''}`,
					{ code: 'EMBED', context: { status: response.status } },
				)
			}
			const body: unknown = await response.json()
			if (this.#isAborted(callerSignal))
				throw new VectorError('Embedding aborted', { code: 'ABORT', cause: callerSignal?.reason })
			return extractOllamaVectors(body, this.#tag, inputs.length, this.#dimension)
		} catch (error) {
			if (isVectorError(error) && error.code === 'MISMATCH') this.#verified = false
			if (this.#isAborted(callerSignal))
				throw new VectorError('Embedding aborted', { code: 'ABORT', cause: error })
			if (isVectorError(error)) throw error
			throw new VectorError('Ollama embed request failed', { code: 'EMBED', cause: error })
		}
	}

	#isAborted(signal: AbortSignal | undefined): boolean {
		return signal?.aborted === true
	}

	#renderRevision(options: OllamaEmbedderOptions): string {
		const sorted = Object.fromEntries(
			Object.entries(options.options ?? {}).sort(([left], [right]) =>
				left < right ? -1 : left > right ? 1 : 0,
			),
		)
		return JSON.stringify([
			options.model,
			options.revision,
			sorted,
			options.truncate ?? false,
			...(options.dimensions === undefined ? [] : [{ dimensions: options.dimensions }]),
		])
	}

	async #resolveHeaders(signal: AbortSignal): Promise<Readonly<Record<string, string>>> {
		const base = { 'content-type': 'application/json' }
		if (this.#headers === undefined) return base
		const extra = await this.#headers(signal)
		if (!isRecord(extra))
			throw new VectorError('Ollama headers hook returned a non-record value', { code: 'EMBED' })
		return { ...base, ...extra }
	}

	async #awaitWithSignal(promise: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
		if (signal === undefined) return promise
		if (signal.aborted)
			throw new VectorError('Embedding aborted', { code: 'ABORT', cause: signal.reason })
		const cleanup = new AbortController()
		try {
			await new Promise<void>((resolve, reject) => {
				signal.addEventListener(
					'abort',
					() => {
						reject(new VectorError('Embedding aborted', { code: 'ABORT', cause: signal.reason }))
					},
					{ once: true, signal: cleanup.signal },
				)
				promise.then(resolve, reject)
			})
		} finally {
			cleanup.abort()
		}
	}

	async #verify(signal: AbortSignal | undefined): Promise<void> {
		if (this.#verified) return
		if (this.#verifying === undefined) {
			const task = this.#runVerify()
			task.catch(() => undefined)
			this.#verifying = task
		}
		await this.#awaitWithSignal(this.#verifying, signal)
	}

	async #runVerify(): Promise<void> {
		try {
			const digest = await readOllamaRevision(this.#tag, {
				url: this.#url,
				timeout: this.#timeout,
				...(this.#fetch === undefined ? {} : { fetch: this.#fetch }),
				...(this.#headers === undefined ? {} : { headers: this.#headers }),
			})
			if (digest !== this.#bareRevision)
				throw new VectorError(
					`Ollama digest mismatch for ${this.#tag}: expected ${this.#bareRevision}, received ${digest}`,
					{
						code: 'MISMATCH',
						context: { model: this.#tag, expected: this.#bareRevision, received: digest },
					},
				)
			this.#verified = true
		} finally {
			this.#verifying = undefined
		}
	}
}

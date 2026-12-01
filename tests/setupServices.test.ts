// The hermetic half of `tests/setupService.ts`. That module is the `service` project's
// setup file: it reads the selected daemon and model from the environment, gates the
// project on the daemon answering with that model installed, warms the model, and then
// hands the suites their live provider and sampling tables.
//
// The LIVE half — that a real Ollama daemon generates usable content, that the warmed
// model answers within these prediction caps, that a live retry fits RETRY_BUDGET — is
// proven by the `service` project itself, driving a real daemon. The `setup` project has
// no daemon, so what is proven here is everything that does not need one: the
// environment normalization, the readiness verdict, the warmup recipe, the wire options
// each factory carries, and the tables' invariants.
//
// The daemon those contracts are driven against is the protocol-faithful Ollama fixture under the
// `DaemonPolicy` `tests/setupServer.ts` declares, which this file starts on a loopback ephemeral
// port; it is not a stand-in for anything this workspace owns.
// It must be listening before `tests/setupService.ts` is evaluated, because that module
// runs its readiness gate at import; that is why the import is deferred until the
// environment points at the fixture.

import type * as SetupServices from './setupServices.js'
import { isRecord } from '@orkestrel/contract'
import { requireValue } from '@orkestrel/test'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { serviceOllama } from '../vite.config.js'
import { createUserMessage } from './setup.js'
import {
	createDaemonFixture,
	DAEMON_MODEL,
	DaemonPolicy,
	FIXTURE_CONTENT,
	FIXTURE_MODEL,
	isPositiveInteger,
	readChats,
	readLatestChat,
	readPreflights,
} from './setupServer.js'

// The cases share one fixture daemon and one evaluation of the service module, and the last group takes
// the daemon down, so the order of the cases is part of what this file proves. The suite names that order
// by turning shuffling off for itself; every other file keeps the runner's order.
describe('the service setup against a fixture daemon', { shuffle: false }, () => {
	const policy = new DaemonPolicy()
	const state: {
		daemon?: Awaited<ReturnType<typeof createDaemonFixture>>
		/** The host the environment selects, written without a scheme so the module must add one. */
		fixtureHost?: string
		services?: typeof SetupServices
	} = {}

	beforeAll(async () => {
		const daemon = await createDaemonFixture({
			policy,
			models: [{ name: FIXTURE_MODEL, digest: DAEMON_MODEL.digest }],
		})
		const { port } = new URL(daemon.url)
		const fixtureHost = `127.0.0.1:${port}`
		process.env.OLLAMA_HOST = fixtureHost
		process.env.OLLAMA_MODEL = FIXTURE_MODEL
		state.daemon = daemon
		state.fixtureHost = fixtureHost
		state.services = await import('./setupServices.js')
	})

	afterAll(async () => {
		await state.daemon?.destroy()
	})

	describe('the module load gate', () => {
		it('lists the daemon and then warms the selected model, before any suite runs', () => {
			const daemon = requireValue(state.daemon, 'fixture daemon not started')
			expect(daemon.requests.slice(0, 2).map(({ path }) => path)).toEqual([
				'/api/tags',
				'/api/chat',
			])

			const warmup = readChats(daemon)[0]
			if (warmup === undefined) throw new Error('the fixture recorded no warmup call')
			expect(warmup.model).toBe(FIXTURE_MODEL)
			expect(warmup.stream).toBe(false)
			expect(warmup.think).toBe(false)
			expect(warmup.keep_alive).toBe('30m')
			expect(warmup.options).toEqual({ num_predict: 1 })
			expect(warmup.messages).toEqual([{ role: 'user', content: 'hi' }])
		})
	})

	describe('service configuration (OLLAMA_CONFIG)', () => {
		it('normalizes a scheme-less host to an absolute HTTP URL and is frozen', () => {
			const fixtureHost = requireValue(state.fixtureHost, 'fixture host not set')
			const services = requireValue(state.services, 'setupServices not loaded')
			expect(services.OLLAMA_CONFIG.host).toBe(`http://${fixtureHost}`)
			expect(services.OLLAMA_CONFIG.model).toBe(FIXTURE_MODEL)
			expect(Object.isFrozen(services.OLLAMA_CONFIG)).toBe(true)
			expect(Object.isFrozen(services.OLLAMA_JUDGE_CONFIG)).toBe(true)
		})
	})

	describe('isOllamaReady', () => {
		it('reports ready when the listing names the model, under either wire field', async () => {
			const services = requireValue(state.services, 'setupServices not loaded')
			policy.tags({ status: 200, models: [{ model: FIXTURE_MODEL }] })
			expect(await services.isOllamaReady()).toBe(true)

			policy.tags({ status: 200, models: [{ name: FIXTURE_MODEL }] })
			expect(await services.isOllamaReady()).toBe(true)

			policy.clear()
		})

		it('reports not ready when the listing omits the model', async () => {
			const services = requireValue(state.services, 'setupServices not loaded')
			policy.tags({ status: 200, models: [{ model: 'some-other-model:latest' }] })
			try {
				expect(await services.isOllamaReady()).toBe(false)
			} finally {
				policy.clear()
			}
		})

		it('reports not ready when the listing answers a non-OK status', async () => {
			const services = requireValue(state.services, 'setupServices not loaded')
			policy.tags({ status: 503, models: [{ model: FIXTURE_MODEL }] })
			try {
				expect(await services.isOllamaReady()).toBe(false)
			} finally {
				policy.clear()
			}
		})
	})

	describe('fetchDaemon', () => {
		it('answers the daemon response of a reachable route, whatever its status', async () => {
			const daemon = requireValue(state.daemon, 'fixture daemon not started')
			const services = requireValue(state.services, 'setupServices not loaded')
			policy.tags({ status: 503, models: [] })
			try {
				const response = await services.fetchDaemon(
					`${daemon.url}/api/tags`,
					{},
					5000,
					(reason) => reason,
				)

				expect(response.status).toBe(503)
				expect(await response.json()).toEqual({ models: [] })
			} finally {
				policy.clear()
			}
		})

		it('reports a deadline it cannot arm as the built message, carrying the failure as its cause', async () => {
			const daemon = requireValue(state.daemon, 'fixture daemon not started')
			const services = requireValue(state.services, 'setupServices not loaded')
			const failure = await services
				.fetchDaemon(`${daemon.url}/api/tags`, {}, -1, (reason) => `could not arm (${reason})`)
				.then(
					() => undefined,
					(error: unknown) => error,
				)

			if (!(failure instanceof Error)) throw new Error('fetchDaemon did not reject with an Error')
			expect(failure.message).toMatch(/^could not arm \(RangeError.*"delay" is out of range/)
			expect(failure.cause).toBeInstanceOf(RangeError)
		})
	})

	describe('warmOllama', () => {
		it('posts a one-token non-streaming turn that pins the model resident', async () => {
			const daemon = requireValue(state.daemon, 'fixture daemon not started')
			const services = requireValue(state.services, 'setupServices not loaded')
			await services.warmOllama()

			const warmup = readLatestChat(daemon)
			expect(warmup.model).toBe(FIXTURE_MODEL)
			expect(warmup.stream).toBe(false)
			expect(warmup.options).toEqual({ num_predict: 1 })
			expect(warmup.keep_alive).toBe('30m')
		})

		it('throws naming the status, the model, and the host when the daemon rejects it', async () => {
			const fixtureHost = requireValue(state.fixtureHost, 'fixture host not set')
			const services = requireValue(state.services, 'setupServices not loaded')
			policy.chat({ status: 503, content: FIXTURE_CONTENT, park: false })
			try {
				await expect(services.warmOllama()).rejects.toThrow(
					`Ollama warmup failed (503) for model ${FIXTURE_MODEL} at http://${fixtureHost}`,
				)
			} finally {
				policy.clear()
			}
		})
	})

	describe('createLiveOllama', () => {
		it('targets the selected daemon and model, capping prediction at 32 with temperature 0', async () => {
			const daemon = requireValue(state.daemon, 'fixture daemon not started')
			const services = requireValue(state.services, 'setupServices not loaded')
			const provider = services.createLiveOllama()

			await provider.generate([createUserMessage('hi')], AbortSignal.timeout(5000))

			const body = readLatestChat(daemon)
			expect(body.model).toBe(FIXTURE_MODEL)
			expect(body.options).toEqual({ num_predict: 32, temperature: 0 })
		})

		it('carries a requested prediction cap and temperature to the wire', async () => {
			const daemon = requireValue(state.daemon, 'fixture daemon not started')
			const services = requireValue(state.services, 'setupServices not loaded')
			const provider = services.createLiveOllama({ predict: 7, temperature: 0.5 })

			await provider.generate([createUserMessage('hi')], AbortSignal.timeout(5000))

			expect(readLatestChat(daemon).options).toEqual({ num_predict: 7, temperature: 0.5 })
		})

		it('carries a requested context window to the wire as num_ctx', async () => {
			const daemon = requireValue(state.daemon, 'fixture daemon not started')
			const services = requireValue(state.services, 'setupServices not loaded')
			const provider = services.createLiveOllama({ predict: 7, context: 16_384 })

			await provider.generate([createUserMessage('hi')], AbortSignal.timeout(5000))

			expect(readLatestChat(daemon).options).toEqual({
				num_predict: 7,
				temperature: 0,
				num_ctx: 16_384,
			})
		})

		it('carries a requested think flag to the wire and sends the provider default without one', async () => {
			const daemon = requireValue(state.daemon, 'fixture daemon not started')
			const services = requireValue(state.services, 'setupServices not loaded')
			await services
				.createLiveOllama({ think: true })
				.generate([createUserMessage('hi')], AbortSignal.timeout(5000))
			expect(readLatestChat(daemon).think).toBe(true)

			await services
				.createLiveOllama()
				.generate([createUserMessage('hi')], AbortSignal.timeout(5000))
			expect(readLatestChat(daemon).think).toBe(false)
		})

		it('ends a turn the daemon never answers at the requested deadline, before the caller signal', async () => {
			const services = requireValue(state.services, 'setupServices not loaded')
			policy.chat({ status: 200, content: FIXTURE_CONTENT, park: true })
			try {
				const provider = services.createLiveOllama({ turn: 30 })
				const started = performance.now()

				await expect(
					provider.generate([createUserMessage('hi')], AbortSignal.timeout(3000)),
				).rejects.toThrow(Error)

				expect(performance.now() - started).toBeLessThan(1500)
			} finally {
				policy.clear()
			}
		})
	})

	describe('the sampling tables', () => {
		it('lists every table under its own export name, each entry holding that export itself', () => {
			const services = requireValue(state.services, 'setupServices not loaded')
			// Identity, not equality: FAST_OPTIONS and THINK_OPTIONS hold equal values, so only the
			// reference tells a swapped entry from the right one.
			expect(
				services.SAMPLING_TABLES.map(([name, table], index) => [
					name,
					table === services.SAMPLING_EXPORTS[index]?.[1],
				]),
			).toEqual(services.SAMPLING_EXPORTS.map(([name]) => [name, true]))
			expect(services.SAMPLING_TABLES.map(([name]) => name)).toEqual(
				services.SAMPLING_EXPORTS.map(([name]) => name),
			)
			expect(Object.isFrozen(services.SAMPLING_TABLES)).toBe(true)
			expect(Object.isFrozen(services.SAMPLING_EXPORTS)).toBe(true)
		})

		it('freezes a positive prediction cap at temperature 0, seeding only the seeded recipe', () => {
			const services = requireValue(state.services, 'setupServices not loaded')
			if (services.SAMPLING_TABLES.length === 0)
				throw new Error('the sampling table population is empty')

			const read = services.SAMPLING_TABLES.map(([name, table]) => ({
				name,
				frozen: Object.isFrozen(table),
				temperature: table.temperature,
				capped: isPositiveInteger(table.num_predict),
			}))

			expect(read).toEqual(
				services.SAMPLING_TABLES.map(([name]) => ({
					name,
					frozen: true,
					temperature: 0,
					capped: true,
				})),
			)

			const seeded = services.SAMPLING_TABLES.filter(([, table]) =>
				Object.hasOwn(table, 'seed'),
			).map(([name]) => name)
			expect(seeded).toEqual(['SEED_OPTIONS'])
			expect(services.SEED_OPTIONS.seed).toBe(42)
		})

		it('bounds a live retry by the same deadline the service project gives a test', () => {
			const services = requireValue(state.services, 'setupServices not loaded')
			const declared: unknown = serviceOllama().test
			if (!isRecord(declared)) throw new Error('the service project declares no test configuration')

			expect(services.RETRY_BUDGET).toBe(declared.testTimeout)
		})
	})

	// The live page proof's daemon gate. It resolves on call, so the hermetic half asserted here
	// is its refusal against the fixture; the live half — the real daemon's answer — is the
	// `service:ollama` project's. The gates that need no daemon are proved in `tests/setupServer.test.ts`.

	describe('requireDaemonOrigin', () => {
		it('accepts an origin the daemon permits and throws naming OLLAMA_ORIGINS for one it refuses', async () => {
			const daemon = requireValue(state.daemon, 'fixture daemon not started')
			const services = requireValue(state.services, 'setupServices not loaded')
			const permitted = 'http://127.0.0.1:54321'
			const refused = 'http://refused.example.com'
			policy.origins([permitted])
			const seen = readPreflights(daemon).length

			await expect(services.requireDaemonOrigin(permitted)).resolves.toBeUndefined()
			await expect(services.requireDaemonOrigin(refused)).rejects.toThrow(
				`refuses the page origin ${refused}`,
			)
			await expect(services.requireDaemonOrigin(refused)).rejects.toThrow(
				'set OLLAMA_ORIGINS to include that origin',
			)

			expect(readPreflights(daemon).slice(seen)).toEqual([permitted, refused, refused])
		})
	})

	// Last, because it takes the fixture daemon down and nothing can reach it afterwards.
	describe('warmOllama (daemon down)', () => {
		it('throws naming the host and the model when the daemon cannot be reached', async () => {
			const daemon = requireValue(state.daemon, 'fixture daemon not started')
			const fixtureHost = requireValue(state.fixtureHost, 'fixture host not set')
			const services = requireValue(state.services, 'setupServices not loaded')
			await daemon.destroy()

			await expect(services.warmOllama()).rejects.toThrow(
				`Ollama warmup could not reach http://${fixtureHost} for model ${FIXTURE_MODEL}`,
			)
		})

		it('reports an unreachable daemon as the built message, carrying the failure as its cause', async () => {
			const fixtureHost = requireValue(state.fixtureHost, 'fixture host not set')
			const services = requireValue(state.services, 'setupServices not loaded')
			const failure = await services
				.fetchDaemon(
					`http://${fixtureHost}/api/tags`,
					{},
					5000,
					(reason) => `no daemon (${reason})`,
				)
				.then(
					() => undefined,
					(error: unknown) => error,
				)

			if (!(failure instanceof Error)) throw new Error('fetchDaemon did not reject with an Error')
			expect(failure.message).toMatch(/^no daemon \(TypeError: fetch failed\)$/)
			expect(failure.cause).toBeInstanceOf(TypeError)
		})
	})
})

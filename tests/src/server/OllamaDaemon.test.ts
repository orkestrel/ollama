import { appendFileSync, copyFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { createHash } from 'node:crypto'
import { createLoopback, createScratch, isRunning } from '@orkestrel/test/server'
import { createRecorder, waitForCondition, waitForDelay } from '@orkestrel/test'
import { createDuplex } from '@orkestrel/process/server'
import { buildOllamaInventory, OllamaDaemon } from '@src/server'
import {
	applyDaemonEnding,
	bindDaemonMode,
	rejectReplacedOllamaFetch,
	createRechunkingTransport,
	DAEMON_ENDINGS,
	DAEMON_LIFECYCLE_BUDGET,
	DAEMON_LIFECYCLE_FAILURES,
	DAEMON_MODEL,
	DAEMON_MODELS,
	DAEMON_NEXT_VERSION,
	DAEMON_REFUSED_PATHS,
	DAEMON_SENDERS,
	DAEMON_UNLOAD_REPLY,
	DAEMON_VERSION,
	readNodeDigest,
	runWithFetch,
} from '../../setupServer.js'
import { beforeAll, describe, expect, it } from 'vitest'

describe('OllamaDaemon lifecycle', () => {
	const node: { digest: string | undefined } = { digest: undefined }
	const buildMode = bindDaemonMode(node)

	beforeAll(() => {
		node.digest = readNodeDigest()
	})

	it.each(DAEMON_SENDERS)(
		'routes every request through the %s sender and retains re-chunked maintenance bytes',
		async (sender) => {
			const requests = createRecorder<readonly [Request]>()
			const globals = createRecorder<readonly [string]>()
			const original = globalThis.fetch.bind(globalThis)
			const transport = createRechunkingTransport(original, requests.handler)
			const options = {
				...(await buildMode('normal', {
					models: DAEMON_MODELS,
					environment: { FIXTURE_MODELS: JSON.stringify(DAEMON_MODELS) },
				})),
				...(sender === 'collaborator' ? { fetch: transport } : {}),
			}
			const daemon = new OllamaDaemon(options)
			options.fetch = rejectReplacedOllamaFetch
			try {
				await runWithFetch(
					(input, init) => {
						globals.handler(new Request(input, init).url)
						if (sender === 'collaborator')
							throw new Error('global fetch reached despite collaborator')
						return transport(input, init)
					},
					async () => {
						const identity = await daemon.start()
						await daemon.unload()
						await daemon.unload()
						const bodies = await Promise.all(
							requests.calls.map(async ([request]) => Buffer.from(await request.arrayBuffer())),
						)
						expect(requests.calls.map(([request]) => [request.method, request.url])).toEqual([
							['GET', `${options.url}/api/version`],
							['GET', `${options.url}/api/tags`],
							['POST', `${options.url}/api/generate`],
							['POST', `${options.url}/api/generate`],
							['POST', `${options.url}/api/generate`],
							['POST', `${options.url}/api/generate`],
						])
						const unload = Buffer.from('{"model":"fixture:雪","keep_alive":0}')
						const cedar = Buffer.from('{"model":"fixture:cedar","keep_alive":0}')
						expect(bodies).toEqual([Buffer.alloc(0), Buffer.alloc(0), unload, cedar, unload, cedar])
						expect(requests.calls.every(([request]) => request.redirect === 'manual')).toBe(true)
						expect(requests.calls.every(([request]) => !request.signal.aborted)).toBe(true)
						expect(requests.calls[2]?.[0].headers.get('content-type')).toBe('application/json')
						expect(daemon.maintenance.map((record) => record.sequence)).toEqual([0, 1, 2, 3])
						for (const record of daemon.maintenance) {
							const expected = record.model.name === DAEMON_MODEL.name ? unload : cedar
							const response = Buffer.from(
								record.model.name === DAEMON_MODEL.name
									? DAEMON_UNLOAD_REPLY
									: DAEMON_UNLOAD_REPLY.replace('fixture:雪', 'fixture:cedar'),
							)
							expect(record.request).toEqual({
								content: expected.toString('base64'),
								size: expected.byteLength,
								digest: createHash('sha256').update(expected).digest('hex'),
								complete: true,
							})
							expect(record.response).toEqual({
								content: response.toString('base64'),
								size: response.byteLength,
								digest: createHash('sha256').update(response).digest('hex'),
								complete: true,
							})
							expect(record.status).toBe(200)
							expect(record.error).toBeUndefined()
							expect(record.metrics?.counts.decode).toBeUndefined()
							expect(record.metrics?.invalid).toEqual([])
						}
						expect(globals.calls).toEqual(
							sender === 'collaborator' ? [] : requests.calls.map(([request]) => [request.url]),
						)
						expect(await daemon.stop()).toBe(true)
						expect(isRunning(identity.pid)).toBe(false)
					},
				)
			} finally {
				await daemon.destroy()
			}
		},
		DAEMON_LIFECYCLE_BUDGET,
	)

	it.each(DAEMON_REFUSED_PATHS)(
		'preserves a collaborator rejection at %s and joins the owned child on stop',
		async (path) => {
			const scratch = createScratch()
			const pid = join(scratch.path, 'pid')
			const original = globalThis.fetch.bind(globalThis)
			const refused = new Error('consumer transport refused')
			const requests = createRecorder<readonly [string]>()
			const stopped = createRecorder<readonly [boolean]>()
			const daemon = new OllamaDaemon(
				await buildMode('normal', {
					environment: { FIXTURE_PID: pid },
					on: { stop: stopped.handler },
					fetch: (input, init) => {
						const request = new Request(input, init)
						requests.handler(new URL(request.url).pathname)
						return new URL(request.url).pathname === path
							? Promise.reject(refused)
							: original(input, init)
					},
				}),
			)
			try {
				const pending =
					path === '/api/generate' ? daemon.start().then(() => daemon.unload()) : daemon.start()
				await expect(pending).rejects.toMatchObject({ code: 'metadata', cause: refused })
				expect(daemon.identity?.models).toEqual(
					path === '/api/generate' ? [DAEMON_MODEL] : undefined,
				)
				expect(isRunning(Number(readFileSync(pid, 'utf8')))).toBe(path === '/api/generate')
				const record = expect.objectContaining({
					request: expect.objectContaining({ complete: true }),
					error: expect.objectContaining({ code: 'metadata', cause: refused }),
				})
				expect(daemon.maintenance).toEqual(path === '/api/generate' ? [record] : [])
				expect(daemon.maintenance[0]?.response).toBeUndefined()
				expect(requests.calls).toEqual(
					DAEMON_REFUSED_PATHS.slice(0, DAEMON_REFUSED_PATHS.indexOf(path) + 1).map((route) => [
						route,
					]),
				)
				expect(stopped.calls).toEqual(path === '/api/generate' ? [] : [[true]])
				expect(await daemon.stop()).toBe(true)
				expect(isRunning(Number(readFileSync(pid, 'utf8')))).toBe(false)
				expect(stopped.calls).toEqual([[true]])
			} finally {
				await daemon.destroy()
				scratch.destroy()
			}
		},
		DAEMON_LIFECYCLE_BUDGET,
	)

	it(
		'shares startup, verifies identity before maintenance, retains receipts, and refuses restart',
		async () => {
			const scratch = createScratch()
			const requests = scratch.write('requests.log', '')
			const options = await buildMode('delayed', {
				environment: {
					FIXTURE_REQUESTS: requests,
					FIXTURE_UNLOAD: join(scratch.path, 'unload-control'),
				},
			})
			const started = createRecorder<readonly [unknown]>()
			const daemon = new OllamaDaemon({ ...options, on: { start: started.handler } })
			try {
				await expect(daemon.unload()).rejects.toMatchObject({ code: 'state' })
				const first = daemon.start()
				expect(daemon.start()).toBe(first)
				const identity = await first
				expect(daemon.start()).toBe(first)
				expect(started.calls).toEqual([[identity]])
				expect(identity.models).toEqual([DAEMON_MODEL])
				expect(identity.version).toBe(DAEMON_VERSION)
				expect(isRunning(identity.pid)).toBe(true)
				expect(Object.isFrozen(identity)).toBe(true)
				expect(readFileSync(requests, 'utf8')).toContain('/api/tags')
				expect(readFileSync(requests, 'utf8')).not.toContain('/api/generate')
				const unloading = daemon.unload()
				await expect(daemon.unload()).rejects.toMatchObject({ code: 'state' })
				const maintenance = await unloading
				expect(maintenance).toHaveLength(1)
				expect(maintenance[0]?.model).toEqual(DAEMON_MODEL)
				expect(Buffer.from(maintenance[0]?.request.content ?? '', 'base64').toString()).toBe(
					JSON.stringify({ model: DAEMON_MODEL.name, keep_alive: 0 }),
				)
				expect(maintenance[0]?.response?.complete).toBe(true)
				expect(daemon.maintenance).toEqual(maintenance)
				scratch.write('unload-control', 'another-model')
				await expect(daemon.unload()).rejects.toMatchObject({ code: 'unload' })
				expect(daemon.maintenance[1]?.sequence).toBe(1)
				expect(daemon.maintenance[1]?.model).toEqual(DAEMON_MODEL)
				expect(daemon.maintenance[1]?.response?.complete).toBe(true)
				expect(daemon.maintenance[1]?.error).toEqual(expect.objectContaining({ code: 'unload' }))
				const stop = daemon.stop()
				expect(daemon.stop()).toBe(stop)
				expect(await stop).toBe(true)
				expect(isRunning(identity.pid)).toBe(false)
				expect(daemon.identity).toBe(identity)
				await expect(daemon.start()).rejects.toMatchObject({ code: 'state' })
			} finally {
				await daemon.destroy()
				scratch.destroy()
			}
		},
		DAEMON_LIFECYCLE_BUDGET,
	)

	it(
		'refuses a mismatched inventory digest and joins its child before rejecting startup',
		async () => {
			const scratch = createScratch()
			const pid = join(scratch.path, 'pid')
			const requests = scratch.write('requests.log', '')
			const started = createRecorder<readonly [unknown]>()
			const stopped = createRecorder<readonly [boolean]>()
			const daemon = new OllamaDaemon(
				await buildMode('digest', {
					environment: { FIXTURE_PID: pid, FIXTURE_REQUESTS: requests },
					on: { start: started.handler, stop: stopped.handler },
				}),
			)
			try {
				await expect(daemon.start()).rejects.toMatchObject({ code: 'model' })
				expect(daemon.identity).toBeUndefined()
				expect(daemon.maintenance).toEqual([])
				expect(started.calls).toEqual([])
				expect(readFileSync(requests, 'utf8')).toBe(
					'{"path":"/api/version","body":""}\n{"path":"/api/tags","body":""}\n',
				)
				expect(existsSync(pid)).toBe(true)
				expect(isRunning(Number(readFileSync(pid, 'utf8')))).toBe(false)
				expect(stopped.calls).toEqual([[true]])
				expect(await daemon.stop()).toBe(true)
				expect(stopped.calls).toEqual([[true]])
			} finally {
				await daemon.destroy()
				scratch.destroy()
			}
		},
		DAEMON_LIFECYCLE_BUDGET,
	)

	it(
		'starts across a version the declaration never named and records the reported version',
		async () => {
			const scratch = createScratch()
			const requests = scratch.write('requests.log', '')
			const daemon = new OllamaDaemon(
				await buildMode('version', { environment: { FIXTURE_REQUESTS: requests } }),
			)
			try {
				const identity = await daemon.start()
				expect(identity.version).toBe(DAEMON_NEXT_VERSION)
				expect(daemon.identity?.version).toBe(DAEMON_NEXT_VERSION)
				expect(Object.keys(identity.executable).toSorted()).toEqual(['arguments', 'digest', 'path'])
				expect(readFileSync(requests, 'utf8')).toBe(
					'{"path":"/api/version","body":""}\n{"path":"/api/tags","body":""}\n',
				)
				expect(await daemon.stop()).toBe(true)
				expect(isRunning(identity.pid)).toBe(false)
			} finally {
				await daemon.destroy()
				scratch.destroy()
			}
		},
		DAEMON_LIFECYCLE_BUDGET,
	)

	it('refuses a stale executable digest before creating a child', async () => {
		const scratch = createScratch()
		const pid = join(scratch.path, 'pid')
		const options = await buildMode('normal', { environment: { FIXTURE_PID: pid } })
		const daemon = new OllamaDaemon({
			...options,
			executable: { ...options.executable, digest: '0'.repeat(64) },
		})
		try {
			await expect(daemon.start()).rejects.toMatchObject({ code: 'digest' })
			expect(existsSync(pid)).toBe(false)
			expect(await daemon.stop()).toBe(true)
		} finally {
			await daemon.destroy()
			scratch.destroy()
		}
	})

	it('refuses an occupied dedicated port before creating a child and preserves its occupant', async () => {
		const occupant = await createLoopback(createServer())
		const scratch = createScratch()
		const pid = join(scratch.path, 'pid')
		const daemon = new OllamaDaemon(
			await buildMode('normal', { url: occupant.url, environment: { FIXTURE_PID: pid } }),
		)
		try {
			await expect(daemon.start()).rejects.toMatchObject({ code: 'occupied' })
			expect(existsSync(pid)).toBe(false)
			expect(await daemon.stop()).toBe(true)
		} finally {
			await daemon.destroy()
			await occupant.destroy()
			scratch.destroy()
		}
	})

	it.each(DAEMON_LIFECYCLE_FAILURES)(
		'refuses %s and joins its owned child before rejection',
		async (mode, code) => {
			const scratch = createScratch()
			const pid = join(scratch.path, 'pid')
			const requests = scratch.write('requests.log', '')
			const daemon = new OllamaDaemon(
				await buildMode(mode, {
					readiness: 3000,
					environment: { FIXTURE_PID: pid, FIXTURE_REQUESTS: requests },
				}),
			)
			try {
				await expect(daemon.start()).rejects.toMatchObject({
					code: expect.stringMatching(new RegExp(`^(?:${code})$`)),
				})
				expect(await daemon.stop()).toBe(true)
				expect(existsSync(pid)).toBe(true)
				expect(isRunning(Number(readFileSync(pid, 'utf8')))).toBe(false)
				expect(readFileSync(requests, 'utf8')).not.toContain('/api/generate')
			} finally {
				await daemon.destroy()
				scratch.destroy()
			}
		},
		DAEMON_LIFECYCLE_BUDGET,
	)

	it(
		'detects executable bytes replaced through its declared path during use and keeps identity',
		async () => {
			const scratch = createScratch()
			const original = scratch.ensure('original')
			const replacement = scratch.ensure('replacement')
			copyFileSync(process.execPath, join(original, 'node.exe'))
			copyFileSync(process.execPath, join(replacement, 'node.exe'))
			appendFileSync(join(replacement, 'node.exe'), 'changed-image')
			const active = scratch.link('active', original)
			const options = await buildMode('normal')
			const errors = createRecorder<readonly [unknown]>()
			const daemon = new OllamaDaemon({
				...options,
				executable: { ...options.executable, path: join(active, 'node.exe') },
				on: { error: errors.handler },
			})
			try {
				const identity = await daemon.start()
				scratch.remove('active')
				scratch.link('active', replacement)
				expect(await daemon.stop()).toBe(false)
				expect(errors.calls).toContainEqual([expect.objectContaining({ code: 'digest' })])
				expect(daemon.identity).toBe(identity)
				expect(isRunning(identity.pid)).toBe(false)
			} finally {
				await daemon.destroy()
				scratch.destroy()
			}
		},
		DAEMON_LIFECYCLE_BUDGET,
	)

	it.each(DAEMON_ENDINGS)(
		'ends the owned daemon and runner on %s while an unrelated sentinel survives',
		async (ending) => {
			const scratch = createScratch()
			const runner = join(scratch.path, 'runner')
			const controller = new AbortController()
			const options = await buildMode('tree', {
				signal: controller.signal,
				environment: { FIXTURE_RUNNER: runner },
			})
			const sentinel = createDuplex({
				command: {
					file: process.execPath,
					arguments: [
						join(options.workspace, 'tests', 'src', 'server', 'fixtures', 'daemon.mjs'),
						'sentinel',
					],
					environment: { OLLAMA_HOST: new URL(options.url).host },
				},
				workspace: options.workspace,
				grace: 20,
			})
			const daemon = new OllamaDaemon(options)
			try {
				const identity = await daemon.start()
				await waitForCondition('runner PID file', () => existsSync(runner), { budget: 5000 })
				const pid = Number(readFileSync(runner, 'utf8'))
				expect(isRunning(pid)).toBe(true)
				applyDaemonEnding(ending, controller)
				expect(await daemon.stop()).toBe(true)
				expect(isRunning(identity.pid)).toBe(false)
				await waitForCondition('runner exit', () => !isRunning(pid), { budget: 5000 })
				expect(sentinel.pid).toBeDefined()
				expect(sentinel.code).toBeNull()
				expect(sentinel.signal).toBeNull()
			} finally {
				controller.abort()
				await daemon.destroy()
				await sentinel.destroy()
				scratch.destroy()
			}
		},
		DAEMON_LIFECYCLE_BUDGET,
	)

	it(
		'aborts startup synchronously when stop races a resolving tags reply in the same turn',
		async () => {
			const original = globalThis.fetch.bind(globalThis)
			const tagsGate = Promise.withResolvers<Response>()
			const tagsSeen = Promise.withResolvers<void>()
			const tagsSignals: Array<AbortSignal | null | undefined> = []
			const startedEvents = createRecorder<readonly [unknown]>()
			const options = await buildMode('normal', {
				on: { start: startedEvents.handler },
				fetch: (input, init) => {
					const request = new Request(input, init)
					if (new URL(request.url).pathname === '/api/tags') {
						tagsSignals.push(init?.signal)
						tagsSeen.resolve()
						return tagsGate.promise
					}
					return original(input, init)
				},
			})
			const daemon = new OllamaDaemon(options)
			try {
				const started = daemon.start()
				await tagsSeen.promise
				const tagsResponse = new Response(buildOllamaInventory([DAEMON_MODEL]), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				})
				const stopped = daemon.stop()
				const abortedSynchronously = tagsSignals[0]?.aborted
				tagsGate.resolve(tagsResponse)

				expect(abortedSynchronously).toBe(true)
				await expect(started).rejects.toMatchObject({ code: 'aborted' })
				expect(await stopped).toBe(true)
				expect(daemon.identity).toBeUndefined()
				expect(startedEvents.calls).toEqual([])
			} finally {
				tagsGate.resolve(new Response('{}', { status: 500 }))
				await daemon.destroy()
			}
		},
		DAEMON_LIFECYCLE_BUDGET,
	)

	it(
		'aborts unload synchronously before the second model when stop races the first reply in the same turn',
		async () => {
			const original = globalThis.fetch.bind(globalThis)
			const genGate = Promise.withResolvers<Response>()
			const genSeen = Promise.withResolvers<void>()
			const generateCalls: Array<AbortSignal | null | undefined> = []
			const options = await buildMode('normal', {
				models: DAEMON_MODELS,
				environment: { FIXTURE_MODELS: JSON.stringify(DAEMON_MODELS) },
				fetch: (input, init) => {
					const request = new Request(input, init)
					if (new URL(request.url).pathname === '/api/generate') {
						generateCalls.push(init?.signal)
						if (generateCalls.length === 1) {
							genSeen.resolve()
							return genGate.promise
						}
					}
					return original(input, init)
				},
			})
			const daemon = new OllamaDaemon(options)
			try {
				await daemon.start()
				const unloading = daemon.unload()
				await genSeen.promise
				const firstUnloadOk = new Response(DAEMON_UNLOAD_REPLY, {
					status: 200,
					headers: { 'content-type': 'application/json' },
				})
				const stopped = daemon.stop()
				const abortedSynchronously = generateCalls[0]?.aborted
				genGate.resolve(firstUnloadOk)

				expect(abortedSynchronously).toBe(true)
				await expect(unloading).rejects.toMatchObject({ code: 'aborted' })
				expect(await stopped).toBe(true)
				expect(generateCalls).toHaveLength(1)
				expect(daemon.maintenance).toHaveLength(1)
				expect(daemon.maintenance[0]?.error).toMatchObject({ code: 'aborted' })
			} finally {
				genGate.resolve(new Response('{}', { status: 500 }))
				await daemon.destroy()
			}
		},
		DAEMON_LIFECYCLE_BUDGET,
	)

	it(
		'cancels a stalling unload body and retains partial bytes when stop runs',
		async () => {
			const original = globalThis.fetch.bind(globalThis)
			const genSeen = Promise.withResolvers<void>()
			const cancelled = createRecorder<readonly []>()
			const stallControllers: Array<ReadableStreamDefaultController<Uint8Array>> = []
			const timedOut = Symbol('timed-out')
			const options = await buildMode('normal', {
				fetch: (input, init) => {
					const request = new Request(input, init)
					if (new URL(request.url).pathname === '/api/generate') {
						genSeen.resolve()
						return Promise.resolve(
							new Response(
								new ReadableStream<Uint8Array>({
									start: (controller) => {
										stallControllers.push(controller)
										controller.enqueue(Buffer.from('{"model":"fixture:雪"'))
									},
									cancel: () => {
										cancelled.handler()
									},
								}),
								{ status: 200, headers: { 'content-type': 'application/json' } },
							),
						)
					}
					return original(input, init)
				},
			})
			const daemon = new OllamaDaemon(options)
			try {
				await daemon.start()
				const unloading = daemon.unload().then(
					() => 'resolved',
					(error: unknown) => error,
				)
				await genSeen.promise
				await waitForDelay(20)
				const stopped = daemon.stop()
				const outcome = await Promise.race([
					Promise.all([unloading, stopped]).then(([rejection, ok]) => ({ rejection, ok })),
					waitForDelay(2000).then(() => timedOut),
				])
				expect(outcome).not.toBe(timedOut)
				if (typeof outcome === 'symbol')
					throw new Error('Expected daemon stop to cancel stalling unload body')
				expect(outcome.rejection).toMatchObject({ code: 'aborted' })
				expect(outcome.ok).toBe(true)
				expect(daemon.maintenance).toHaveLength(1)
				expect(daemon.maintenance[0]?.response?.complete).toBe(false)
				expect(
					Buffer.from(daemon.maintenance[0]?.response?.content ?? '', 'base64').toString('utf8'),
				).toBe('{"model":"fixture:雪"')
				expect(cancelled.calls).toHaveLength(1)
			} finally {
				void (cancelled.calls.length === 0 ? stallControllers[0]?.close() : undefined)
				await daemon.destroy()
			}
		},
		DAEMON_LIFECYCLE_BUDGET,
	)
})

import type { TLACase } from '@orkestrel/test'
import * as tla from 'tla'
import { fileURLToPath } from 'node:url'
import {
	appendMatrixConflict,
	buildMatrixSubjects,
	collectMatrixOwed,
	dropMatrixRow,
	executeScenarios,
	filterMatrixDistinct,
	renderTLAFindings,
	replaceMatrixOutcome,
	replaceMatrixWhy,
	scanMatrix,
	scanMatrixCases,
	scanMatrixIdle,
	scanMatrixSilent,
	scanMatrixSpoken,
	scanMatrixTransitions,
	scanMatrixUnlisted,
} from '@orkestrel/test'
import {
	listMatrices,
	listTLASpecs,
	readMatrix,
	readTLASpec,
	scanTLA,
	scanTLACitations,
} from '@orkestrel/test/server'
import { describe, expect, it } from 'vitest'
import {
	buildDaemonLifecycleScenarios,
	createDaemonMatrixContext,
	DAEMON_TRANSITION_OPTIONS,
	MATRIX_DIR,
	MATRIX_SCOPES,
	MATRIX_SPOKEN_PATTERNS,
	observeDaemonLifecycleCases,
	observeJudgeWireCase,
	observeProviderWireCase,
	OLLAMA_TLA_CASES,
	OLLAMA_TLA_DIRECTORY,
	WORKSPACE_ROOT,
} from './setupServer.js'

const ROOT = fileURLToPath(WORKSPACE_ROOT)

describe('matrix structural soundness and catalogs', () => {
	it('lists every proved matrix scope in the fixtures directory', () => {
		expect(listMatrices(MATRIX_DIR)).toEqual([...MATRIX_SCOPES].sort())
	})

	it.each(MATRIX_SCOPES)('passes structural and pairwise conflict checks for %s', (scope) => {
		const matrix = readMatrix(MATRIX_DIR, scope)

		expect(matrix.rows.length).toBeGreaterThan(0)
		expect(scanMatrix(matrix)).toEqual([])
	})

	it.each(MATRIX_SCOPES)('carries zero owed rows in %s', (scope) => {
		const matrix = readMatrix(MATRIX_DIR, scope)

		expect(collectMatrixOwed([matrix])).toEqual([])
	})

	it.each(MATRIX_SCOPES)('keeps rationale prose tied to checked condition axes in %s', (scope) => {
		const matrix = readMatrix(MATRIX_DIR, scope)

		expect(scanMatrixSpoken(matrix, MATRIX_SPOKEN_PATTERNS[scope])).toEqual([])
	})
})

describe('daemon-lifecycle transition matrix', () => {
	const matrix = readMatrix(MATRIX_DIR, 'daemon-lifecycle')
	const subjects = [
		{ from: 'idle', event: 'start', signal: 'clear' },
		{ from: 'idle', event: 'start', signal: 'aborted' },
		{ from: 'idle', event: 'unload', signal: 'clear' },
		{ from: 'idle', event: 'stop', signal: 'clear' },
		{ from: 'idle', event: 'destroy', signal: 'clear' },
		{ from: 'running', event: 'start', signal: 'clear' },
		{ from: 'running', event: 'unload', signal: 'clear' },
		{ from: 'running', event: 'stop', signal: 'clear' },
		{ from: 'running', event: 'destroy', signal: 'clear' },
		{ from: 'stopped', event: 'start', signal: 'clear' },
		{ from: 'stopped', event: 'unload', signal: 'clear' },
		{ from: 'stopped', event: 'stop', signal: 'clear' },
		{ from: 'stopped', event: 'destroy', signal: 'clear' },
		{ from: 'destroyed', event: 'start', signal: 'clear' },
		{ from: 'destroyed', event: 'unload', signal: 'clear' },
		{ from: 'destroyed', event: 'stop', signal: 'clear' },
		{ from: 'destroyed', event: 'destroy', signal: 'clear' },
	] as const

	it('passes finite-state transition completeness, determinism, reachability, and sink checks', () => {
		expect(scanMatrixTransitions(matrix, DAEMON_TRANSITION_OPTIONS)).toEqual([])
	})

	it('covers every declared state, caller event, and signal guard value', () => {
		expect(scanMatrixUnlisted(matrix, 'from', ['idle', 'running', 'stopped', 'destroyed'])).toEqual(
			[],
		)
		expect(scanMatrixUnlisted(matrix, 'event', ['start', 'unload', 'stop', 'destroy'])).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'signal', ['clear', 'aborted'])).toEqual([])
	})

	it('leaves zero idle rows and zero silent subjects across lifecycle cases', () => {
		expect(scanMatrixIdle(matrix, subjects, 'today')).toEqual([])
		expect(scanMatrixSilent(matrix, subjects, 'to', 'today')).toEqual([])
		expect(scanMatrixSilent(matrix, subjects, 'outcome', 'today')).toEqual([])
	})

	it('matches real OllamaDaemon behavior for every lifecycle transition', async () => {
		const cases = filterMatrixDistinct(await observeDaemonLifecycleCases(subjects))

		expect(cases).toHaveLength(17)
		expect(scanMatrixCases(matrix, cases, 'today')).toEqual([])
	}, 30_000)

	it('drives all 17 statechart scenarios sequentially via executeScenarios', async () => {
		await expect(
			executeScenarios(buildDaemonLifecycleScenarios(), createDaemonMatrixContext),
		).resolves.toBeUndefined()
	}, 30_000)
})

describe('provider-wire decision matrix', () => {
	const matrix = readMatrix(MATRIX_DIR, 'provider-wire')
	const subjects = buildMatrixSubjects({
		error: ['present', 'absent'],
		model: ['match', 'mismatch', 'absent'],
		done: [true, false],
		reason: ['load', 'length', 'stop', 'absent'],
	})

	it('covers every declared error, model, done, and reason value', () => {
		expect(scanMatrixUnlisted(matrix, 'error', ['present', 'absent'])).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'model', ['match', 'mismatch', 'absent'])).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'done', [true, false])).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'reason', ['load', 'length', 'stop', 'absent'])).toEqual([])
	})

	it('leaves zero idle rows, zero silent subjects, and matches OllamaProvider.read across 48 cases', () => {
		const cases = filterMatrixDistinct(subjects.map(observeProviderWireCase))

		expect(cases).toHaveLength(48)
		expect(scanMatrixIdle(matrix, subjects, 'today')).toEqual([])
		expect(scanMatrixSilent(matrix, subjects, 'verdict', 'today')).toEqual([])
		expect(scanMatrixSilent(matrix, subjects, 'disposition', 'today')).toEqual([])
		expect(scanMatrixCases(matrix, cases, 'today')).toEqual([])
	})
})

describe('judge-wire decision matrix', () => {
	const matrix = readMatrix(MATRIX_DIR, 'judge-wire')
	const subjects = buildMatrixSubjects({
		questions: ['one', 'many'],
		done: [true, false],
		model: ['match', 'mismatch', 'absent'],
		logprobs: ['valid', 'malformed'],
		tokens: ['unique', 'repeated'],
		labels: ['complete', 'missing'],
	})

	it('covers every declared question, done, model, logprobs, tokens, and labels value', () => {
		expect(scanMatrixUnlisted(matrix, 'questions', ['one', 'many'])).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'done', [true, false])).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'model', ['match', 'mismatch', 'absent'])).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'logprobs', ['valid', 'malformed'])).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'tokens', ['unique', 'repeated'])).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'labels', ['complete', 'missing'])).toEqual([])
	})

	it('leaves zero idle rows, zero silent subjects, and matches OllamaJudge.read across 96 cases', () => {
		const cases = filterMatrixDistinct(subjects.map(observeJudgeWireCase))

		expect(cases).toHaveLength(96)
		expect(scanMatrixIdle(matrix, subjects, 'today')).toEqual([])
		expect(scanMatrixSilent(matrix, subjects, 'outcome', 'today')).toEqual([])
		expect(scanMatrixSilent(matrix, subjects, 'code', 'today')).toEqual([])
		expect(scanMatrixCases(matrix, cases, 'today')).toEqual([])
	})
})

describe('planted negative controls for matrix checks', () => {
	it('reports missing transitions when a lifecycle row is dropped', () => {
		const matrix = readMatrix(MATRIX_DIR, 'daemon-lifecycle')
		const mutated = dropMatrixRow(matrix, 'daemon-lifecycle-3')

		expect(scanMatrixTransitions(mutated, DAEMON_TRANSITION_OPTIONS).length).toBeGreaterThan(0)
	})

	it('reports conflicts when a conflicting duplicate row is appended', () => {
		const matrix = readMatrix(MATRIX_DIR, 'provider-wire')
		const mutated = appendMatrixConflict(matrix, 'provider-wire-4', 'verdict', 'refuse')

		expect(scanMatrix(mutated).length).toBeGreaterThan(0)
	})

	it('reports case mismatches when a row conclusion is mutated away from live behavior', () => {
		const matrix = readMatrix(MATRIX_DIR, 'provider-wire')
		const mutated = replaceMatrixOutcome(matrix, 'provider-wire-1', 'verdict', 'accept')
		const cases = [
			observeProviderWireCase({
				error: 'present',
				model: 'match',
				done: true,
				reason: 'stop',
			}),
		]

		expect(scanMatrixCases(mutated, cases, 'today').length).toBeGreaterThan(0)
	})

	it('reports ungrounded prose when why mentions an unchecked axis', () => {
		const matrix = readMatrix(MATRIX_DIR, 'provider-wire')
		const mutated = replaceMatrixWhy(matrix, 'provider-wire-1', 'A foreign model tag fails.')

		expect(
			scanMatrixSpoken(mutated, MATRIX_SPOKEN_PATTERNS['provider-wire']).length,
		).toBeGreaterThan(0)
	})

	it('reports idle rows, silent subjects, and unlisted axis values when gaps are planted', () => {
		const matrix = readMatrix(MATRIX_DIR, 'provider-wire')
		const subject = { error: 'present', model: 'match', done: true, reason: 'stop' }

		expect(scanMatrixIdle(matrix, [], 'today').length).toBeGreaterThan(0)
		expect(scanMatrixSilent(matrix, [subject], 'missingOutcome', 'today').length).toBeGreaterThan(0)
		expect(
			scanMatrixUnlisted(matrix, 'error', ['present', 'absent', 'extra']).length,
		).toBeGreaterThan(0)
	})
})

describe('TLA-ts concurrency models', () => {
	it('lists every tracked TLA-ts specification 1:1 with OLLAMA_TLA_CASES', () => {
		const names = OLLAMA_TLA_CASES.map((entry: TLACase) => entry.name)
		expect(listTLASpecs(OLLAMA_TLA_DIRECTORY)).toStrictEqual(
			names.toSorted((left, right) => left.localeCompare(right, 'en')),
		)
	})

	it.for(OLLAMA_TLA_CASES)(
		'verifies $name TLA-ts model and negative controls',
		{ timeout: 60_000 },
		async (entry) => {
			const source = readTLASpec(OLLAMA_TLA_DIRECTORY, entry.name)
			expect(renderTLAFindings(scanTLACitations(ROOT, entry, source))).toBe('')
			const result = await scanTLA(tla, entry, source)
			expect(renderTLAFindings(result.findings)).toBe('')
			expect(result.distinct).toBeGreaterThan(0)
			expect(result.tier).toBe('native')
		},
	)
})

// Traces: src/server/OllamaFixture.ts:82-111
// Traces: src/server/OllamaFixture.ts:165-216

interface OllamaFixtureWriteCleanupState {
	phase: 'idle' | 'writing' | 'completed' | 'errored' | 'aborted'
	signalAborted: 'no' | 'yes'
	listenerBound: 'no' | 'yes'
	readerLocked: 'no' | 'yes'
	leakedListener: 'no' | 'yes'
	leakedReader: 'no' | 'yes'
}

const state: OllamaFixtureWriteCleanupState = {
	phase: 'idle',
	signalAborted: 'no',
	listenerBound: 'no',
	readerLocked: 'no',
	leakedListener: 'no',
	leakedReader: 'no',
}

export function beginWrite(): void {
	if (state.phase !== 'idle') return
	state.phase = 'writing'
	state.listenerBound = 'yes'
	state.readerLocked = 'yes'
}

export function abortWrite(): void {
	if (state.phase !== 'writing' || state.signalAborted === 'yes') return
	state.signalAborted = 'yes'
}

export function finishWrite(): void {
	if (state.phase !== 'writing' || state.signalAborted === 'yes') return
	state.listenerBound = 'no'
	state.readerLocked = 'no'
	state.leakedListener = state.listenerBound
	state.leakedReader = state.readerLocked
	state.phase = 'completed'
}

export function errorWrite(): void {
	if (state.phase !== 'writing') return
	state.listenerBound = 'no'
	state.readerLocked = 'no'
	state.leakedListener = state.listenerBound
	state.leakedReader = state.readerLocked
	state.phase = 'errored'
}

export function cancelWrite(): void {
	if (state.phase !== 'writing' || state.signalAborted !== 'yes') return
	state.listenerBound = 'no'
	state.readerLocked = 'no'
	state.leakedListener = state.listenerBound
	state.leakedReader = state.readerLocked
	state.phase = 'aborted'
}

export function noLeakedAbortListener(): boolean {
	return state.leakedListener !== 'yes'
}

export function noLeakedStreamReader(): boolean {
	return state.leakedReader !== 'yes'
}

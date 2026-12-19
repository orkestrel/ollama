// Traces: src/server/helpers.ts:229-285
// Traces: src/server/helpers.ts:301-407

interface OllamaReplyAbortState {
	phase: 'idle' | 'fetching' | 'streaming' | 'completed' | 'aborted'
	signalState: 'clear' | 'aborted' | 'timedout'
	readerLocked: 'no' | 'yes'
	completedAfterAbort: 'no' | 'yes'
	leakedLock: 'no' | 'yes'
}

const state: OllamaReplyAbortState = {
	phase: 'idle',
	signalState: 'clear',
	readerLocked: 'no',
	completedAfterAbort: 'no',
	leakedLock: 'no',
}

export function startFetch(): void {
	if (state.phase !== 'idle') return
	state.phase = 'fetching'
}

export function triggerAbort(): void {
	if ((state.phase !== 'fetching' && state.phase !== 'streaming') || state.signalState !== 'clear')
		return
	state.signalState = 'aborted'
}

export function triggerTimeout(): void {
	if ((state.phase !== 'fetching' && state.phase !== 'streaming') || state.signalState !== 'clear')
		return
	state.signalState = 'timedout'
}

export function receiveResponse(): void {
	if (state.phase !== 'fetching' || state.signalState !== 'clear') return
	state.phase = 'streaming'
	state.readerLocked = 'yes'
}

export function abortFetch(): void {
	if (state.phase !== 'fetching' || state.signalState === 'clear') return
	state.phase = 'aborted'
}

export function completeBody(): void {
	if (state.phase !== 'streaming') return
	if (state.signalState !== 'clear') return
	state.phase = 'completed'
	state.readerLocked = 'no'
	state.completedAfterAbort = state.signalState === 'clear' ? 'no' : 'yes'
}

export function abortStream(): void {
	if (state.phase !== 'streaming' || state.signalState === 'clear') return
	state.readerLocked = 'no'
	state.leakedLock = state.readerLocked
	state.phase = 'aborted'
}

export function noCompleteAfterAbort(): boolean {
	return state.completedAfterAbort !== 'yes'
}

export function noLeakedReaderLock(): boolean {
	return state.leakedLock !== 'yes'
}

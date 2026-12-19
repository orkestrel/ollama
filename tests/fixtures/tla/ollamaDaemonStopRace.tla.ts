// Traces: src/server/OllamaDaemon.ts:128-175
// Traces: src/server/OllamaDaemon.ts:304-476

interface OllamaDaemonStopRaceState {
	phase: 'idle' | 'starting' | 'running' | 'unloading' | 'stopped' | 'destroyed'
	stopping: 'no' | 'yes'
	lifetimeAborted: 'no' | 'yes'
	identityAfterStop: 'no' | 'yes'
	unloadAfterStop: 'no' | 'yes'
	destroyedBeforeStop: 'no' | 'yes'
}

const state: OllamaDaemonStopRaceState = {
	phase: 'idle',
	stopping: 'no',
	lifetimeAborted: 'no',
	identityAfterStop: 'no',
	unloadAfterStop: 'no',
	destroyedBeforeStop: 'no',
}

export function beginStart(): void {
	if (state.phase !== 'idle' || state.stopping === 'yes') return
	state.phase = 'starting'
}

export function requestStop(): void {
	if (state.stopping === 'yes' || state.phase === 'destroyed') return
	state.stopping = 'yes'
	state.lifetimeAborted = 'yes'
}

export function commitIdentity(): void {
	if (state.phase !== 'starting') return
	if (state.lifetimeAborted === 'yes') return
	state.phase = 'running'
	state.identityAfterStop = state.stopping
}

export function beginUnload(): void {
	if (state.phase !== 'running' || state.stopping === 'yes') return
	state.phase = 'unloading'
}

export function commitUnload(): void {
	if (state.phase !== 'unloading') return
	if (state.lifetimeAborted === 'yes') return
	state.phase = 'running'
	state.unloadAfterStop = state.stopping
}

export function finishStop(): void {
	if (state.stopping !== 'yes' || state.phase === 'stopped' || state.phase === 'destroyed') return
	state.phase = 'stopped'
}

export function destroyEmitter(): void {
	if (state.phase === 'destroyed') return
	if (state.phase !== 'stopped') return
	state.destroyedBeforeStop = state.phase === 'stopped' ? 'no' : 'yes'
	state.phase = 'destroyed'
}

export function noIdentityAfterStop(): boolean {
	return state.identityAfterStop !== 'yes'
}

export function noUnloadCommitAfterStop(): boolean {
	return state.unloadAfterStop !== 'yes'
}

export function noDestroyBeforeStop(): boolean {
	return state.destroyedBeforeStop !== 'yes'
}

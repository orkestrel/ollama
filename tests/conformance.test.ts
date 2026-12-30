// Conformance: where this package's wire types drift from the official `ollama` client
// they are written against. The subject is this package, not the daemon — nothing here
// starts a service or opens a socket, so this project stays in the default `npm test`.
// The live daemon proofs are the `service:ollama` project; the hermetic provider proofs are
// `tests/src/core/`.
//
// A red here means the Ollama wire contract moved — do NOT loosen these assertions
// to make it pass. The failing gate is `npm run check` (root tsc); the vitest
// runtime pass is incidental — `expectTypeOf` is a no-op at runtime.

import type {
	ChatRequest,
	ChatResponse,
	EmbedRequest,
	EmbedResponse,
	Message,
	Tool,
	ToolCall,
} from 'ollama'
import type { WireChatRequest, WireEmbedRequest, WireEmbedResponse } from '@src/core'
import { describe, expectTypeOf, it } from 'vitest'

describe('official ollama type parity (compile-time gate)', () => {
	// --- Request-send parity ---------------------------------------------------
	// We assert the SUBSET we SEND is compatible with the official ChatRequest's
	// corresponding field — not full equality, so official additions we ignore
	// don't false-fail. If an official key we rely on is renamed/removed, the
	// index access itself fails tsc, which is the intended drift signal.

	it('sends a model field accepted by the official ChatRequest type', () => {
		expectTypeOf<WireChatRequest['model']>().toExtend<ChatRequest['model']>()
	})

	// Compared field-by-field (rather than whole-object assignability) because our
	// `messages` elements use `readonly`/`ReadonlyArray` throughout while the
	// official `Message`'s array fields are mutable — a readonly array is never
	// assignable to a mutable one, which is a variance artifact, not real drift.
	type WireMessage = WireChatRequest['messages'][number]

	it('sends a message shape accepted by the official Message type', () => {
		expectTypeOf<WireMessage['role']>().toExtend<Message['role']>()
		expectTypeOf<WireMessage['content']>().toExtend<Message['content']>()
	})

	it('sends a tool_calls shape accepted by the official Message type', () => {
		expectTypeOf<NonNullable<WireMessage['tool_calls']>[number]['function']['name']>().toExtend<
			NonNullable<Message['tool_calls']>[number]['function']['name']
		>()
		expectTypeOf<
			NonNullable<WireMessage['tool_calls']>[number]['function']['arguments']
		>().toExtend<NonNullable<Message['tool_calls']>[number]['function']['arguments']>()
	})

	it('sends an image shape accepted by the official Message type', () => {
		expectTypeOf<NonNullable<WireMessage['images']>[number]>().toExtend<
			NonNullable<Message['images']>[number]
		>()
	})

	it('sends a stream flag accepted by the official ChatRequest type', () => {
		expectTypeOf<WireChatRequest['stream']>().toExtend<Required<ChatRequest>['stream']>()
	})

	it('sends a keep_alive accepted by the official ChatRequest type', () => {
		expectTypeOf<WireChatRequest['keep_alive']>().toExtend<Required<ChatRequest>['keep_alive']>()
	})

	it('sends a boolean think flag matching the official contract', () => {
		expectTypeOf<WireChatRequest['think']>().toExtend<boolean>()
	})

	// `options` is an intentionally opaque passthrough bag (see types.ts) — a
	// nominal `Options` interface can never structurally satisfy a
	// `Record<string, unknown>` target, so the meaningful direction here is that
	// whatever the official `Partial<Options>` shape allows still fits our opaque
	// bag; the index access on `ChatRequest['options']` still gates a
	// renamed/removed official field.
	it('accepts whatever the official ChatRequest options allow in its options bag', () => {
		expectTypeOf<Required<ChatRequest>['options']>().toExtend<Readonly<Record<string, unknown>>>()
	})

	it('sends tools accepted by the official Tool type', () => {
		expectTypeOf<Required<WireChatRequest>['tools'][number]>().toExtend<Tool>()
	})

	it('sends a structured-output format schema accepted by the official ChatRequest type', () => {
		expectTypeOf<WireChatRequest['format']>().toExtend<ChatRequest['format']>()
	})

	// --- Response-read parity ---------------------------------------------------
	// Every field our provider READS through @orkestrel/contract guards on `unknown`,
	// declared locally here (there is no src type for it) and checked against the
	// official ChatResponse/Message/ToolCall shapes as installed.

	interface ReadChatResponse {
		readonly message: {
			readonly content: string
			readonly thinking?: string
			readonly tool_calls?: ReadonlyArray<{
				readonly function: { readonly name: string; readonly arguments: unknown }
				readonly id?: string
			}>
		}
		readonly done: boolean
		readonly prompt_eval_count: number
		readonly eval_count: number
	}

	// Read-side direction throughout: the runtime value actually IS the official
	// shape, so the gate is that the official field is assignable INTO our
	// declared read type (a renamed/removed/incompatible official field fails the
	// index access or the assignability check).

	it('accepts official response content in our declared read type', () => {
		expectTypeOf<ChatResponse['message']['content']>().toExtend<
			ReadChatResponse['message']['content']
		>()
	})

	it('accepts official response thinking field in our declared read type', () => {
		expectTypeOf<Required<Message>['thinking']>().toExtend<
			Required<ReadChatResponse['message']>['thinking']
		>()
	})

	it('accepts official response tool_call name in our declared read type', () => {
		expectTypeOf<ToolCall['function']['name']>().toExtend<
			Required<ReadChatResponse['message']>['tool_calls'][number]['function']['name']
		>()
	})

	// The provider reads `arguments` as `unknown` and narrows it through
	// `@orkestrel/contract` guards at runtime — the safe compile-time direction is
	// that whatever the official (loosely-typed) response actually contains is
	// assignable into our conservative `unknown` read type, not the reverse.
	it('accepts official response tool_call arguments in our declared read type', () => {
		expectTypeOf<ToolCall['function']['arguments']>().toExtend<
			Required<ReadChatResponse['message']>['tool_calls'][number]['function']['arguments']
		>()
	})

	it('accepts official response done flag in our declared read type', () => {
		expectTypeOf<ChatResponse['done']>().toExtend<ReadChatResponse['done']>()
	})

	it('accepts official response prompt_eval_count in our declared read type', () => {
		expectTypeOf<ChatResponse['prompt_eval_count']>().toExtend<
			ReadChatResponse['prompt_eval_count']
		>()
	})

	it('accepts official response eval_count in our declared read type', () => {
		expectTypeOf<ChatResponse['eval_count']>().toExtend<ReadChatResponse['eval_count']>()
	})

	// --- Embed request/response parity (key sets + field-by-field variance) -----

	it('matches the official EmbedRequest key set and field types', () => {
		expectTypeOf<keyof WireEmbedRequest>().toEqualTypeOf<keyof EmbedRequest>()
		expectTypeOf<WireEmbedRequest['model']>().toExtend<EmbedRequest['model']>()
		expectTypeOf<WireEmbedRequest['input'][number]>().toExtend<
			Extract<EmbedRequest['input'], string>
		>()
		expectTypeOf<WireEmbedRequest['truncate']>().toExtend<NonNullable<EmbedRequest['truncate']>>()
		expectTypeOf<WireEmbedRequest['keep_alive']>().toExtend<
			NonNullable<EmbedRequest['keep_alive']>
		>()
		expectTypeOf<WireEmbedRequest['dimensions']>().toExtend<EmbedRequest['dimensions']>()
		expectTypeOf<NonNullable<EmbedRequest['options']>>().toExtend<
			Readonly<Record<string, unknown>>
		>()
	})

	it('matches the official EmbedResponse key set and field types', () => {
		expectTypeOf<keyof WireEmbedResponse>().toEqualTypeOf<keyof EmbedResponse>()
		expectTypeOf<EmbedResponse['model']>().toExtend<WireEmbedResponse['model']>()
		expectTypeOf<EmbedResponse['embeddings'][number][number]>().toExtend<
			WireEmbedResponse['embeddings'][number][number]
		>()
		expectTypeOf<EmbedResponse['total_duration']>().toExtend<
			NonNullable<WireEmbedResponse['total_duration']>
		>()
		expectTypeOf<EmbedResponse['load_duration']>().toExtend<
			NonNullable<WireEmbedResponse['load_duration']>
		>()
		expectTypeOf<EmbedResponse['prompt_eval_count']>().toExtend<
			NonNullable<WireEmbedResponse['prompt_eval_count']>
		>()
	})
})

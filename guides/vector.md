# Vector

> Persistent, deterministic, contiguous-slab vector store with BM25F hybrid search over `@orkestrel/*` contracts (`@orkestrel/codec`, `@orkestrel/contract`, `@orkestrel/database`, `@orkestrel/emitter`, and `@orkestrel/intake`).

`@orkestrel/vector` stores fixed-dimension `Float32Array` or symmetric `Int8Array` (`[-127, 127]` + `Float64` `scale`) embeddings on a contiguous Struct-of-Arrays slab backed by any atomic `@orkestrel/database` driver implementing `batch()` or `transaction()`. Source: [`src/core`](../src/core).

## Architecture

- **Host-independent L3 core (`src/core`):** Reuses `@orkestrel/contract` option validation and `comparePrimitives`, `@orkestrel/codec` Base64/hex coding, `@orkestrel/database` `DriverInterface` / `Condition` filtering / `InMemoryDriver`, `@orkestrel/emitter` `Emitter`, and `@orkestrel/intake` `tokenizeSearchText` / `computeBM25FScore` / `computeSearchCoverage`. Private `#tail: Promise<void>` serializes async store operations without `@orkestrel/queue`.
- **Precision and performance trade-offs:** `'float32'` is the default for float embedders; `'int8'` is the default for `Int8Array` embedders and opt-in for float embedders (`int8` embedders are refused on `'float32'` stores, and `dimension > 133_144` is refused to preserve signed `Int32` dot accumulation). On the synthetic `64`-d anisotropic cluster test (`VectorStore.test.ts`), symmetric `int8` measured `meanRecall10 = 0.985` and `meanSpearman = 0.999931` at `4×` smaller memory; re-measure recall on real neural embedders before switching defaults.
- **Zero-ML lexical latency:** For zero-ML stores without a neural embedder, `LexicalIndex` (`mode: 'lexical'`) avoids dense embedding and slab-scan work while producing `0/12` out-of-vocabulary false positives on the `@orkestrel/scaffold` guide corpus fixture.
- **Shared kernels:** Both exported pairwise helpers and `VectorStore` slab scans invoke the exact same `computeFloat32SlabDot` (4-way unrolled `Float32 → Float64`, `((s0 + s1) + (s2 + s3))`), `computeInt8SlabDot` (8-way unrolled `Int8` `Int32`, `(dot * rowScale) * queryScale`), and private zero-alloc TypedArray binary min-heap breaking exact `(score, coverage)` ties by UTF-16 `comparePrimitives(left.id, right.id)`.
- **Atomic commits and recovery:** `open()` refuses hookless injected drivers with `VectorError('DRIVER')` (`batch? -> transaction? -> DRIVER`), validates `vector_meta` strictly with zero mismatch bypass, and deletes orphan staged-generation rows. `reindex()` refuses `CONTENT` before embedding if any record lacks `content`, stages rows under `generation + 1`, and flips `vector_meta` plus deletes old keys in one atomic driver commit. Once a mutation's driver commit resolves durably, `VectorStore` completes the in-memory slab, lexical, and `#generation` update even if a late abort or concurrent `destroy()` arrived mid-commit, while suppressing event emissions once `#destroyed` is latched. `destroy()` latches synchronously, aborts active work, drains `#tail`, closes the driver only when owned, zeroes the slab, and destroys `#emitter` last.

## Examples

### Pure vector helpers and binary coding

```ts
import {
	compareVectorMatches,
	computeCosineSimilarity,
	computeDotSimilarity,
	computeEuclideanDistance,
	computeEuclideanSimilarity,
	computeFloat32SlabDot,
	computeInt8SlabDot,
	computeReciprocalRank,
	computeVectorNorm,
	decodeVectorBytes,
	dequantizeVectorInt8,
	encodeVectorBytes,
	extractSearchTokens,
	isVectorError,
	normalizeVector,
	quantizeVectorInt8,
} from '@orkestrel/vector'

const tokens = extractSearchTokens('createVectorStore HTTPServer')
tokens.includes('vector') // true

const left = new Float32Array([3, 4])
const right = new Float32Array([0, 4])
computeVectorNorm(left) // 5
normalizeVector(left).length // 2
computeFloat32SlabDot(left, 0, right, 0, 2) // 16
computeInt8SlabDot(new Int8Array([3, 4]), 0, new Int8Array([0, 4]), 0, 2) // 16
computeDotSimilarity(left, right) // 16
computeCosineSimilarity(left, right) // 0.8
computeEuclideanDistance(left, right) // 3
computeEuclideanSimilarity(left, right) // 0.25

const quantized = quantizeVectorInt8(left)
const restored = dequantizeVectorInt8(quantized.vector, quantized.scale)
const encoded = encodeVectorBytes(quantized.vector)
decodeVectorBytes(encoded, 2, 'int8').length // 2
restored.length // 2

computeReciprocalRank([1, 1], 60) // 1
compareVectorMatches({ id: 'a', score: 0.5 }, { id: 'b', score: 0.5 }) // -1
isVectorError(new Error('plain')) // false
```

### Runtime guards

```ts
import { createInMemoryDriver } from '@orkestrel/database'
import {
	isEmbedderModel,
	isVectorArray,
	isVectorConditionList,
	isVectorDocument,
	isVectorDriver,
	isVectorFusion,
	isVectorHeader,
	isVectorMetric,
	isVectorPrecision,
	isVectorSearchMode,
	isVectorSnapshot,
	isVectorSnapshotRecord,
} from '@orkestrel/vector'

const model = {
	provider: 'test',
	id: 'm',
	revision: 'r1',
	dimension: 2,
	precision: 'float32' as const,
}
const header = { version: 1, model, metric: 'cosine' as const, precision: 'float32' as const }
isVectorMetric('cosine') // true
isVectorPrecision('float32') // true
isVectorFusion('calibrated') // true
isVectorSearchMode('hybrid') // true
isVectorArray(new Float32Array([1, 0])) // true
isEmbedderModel(model) // true
isVectorHeader(header) // true
isVectorDocument({ id: 'a', content: 'text' }) // true
isVectorSnapshotRecord({ id: 'a', digest: 'aa', vector: 'AAAA', scale: 1 }) // true
isVectorSnapshot({ header, records: [] }) // true
isVectorDriver(createInMemoryDriver()) // true
isVectorConditionList([{ column: 'ok', operator: 'equals', values: [true] }]) // true
```

### Lexical index, embedders, and vector store

```ts
import { computeCharHashSketch } from '@orkestrel/intake'
import {
	computeCenterBasis,
	computeCenteredVector,
	createCachedEmbedder,
	createCenteredEmbedder,
	createLexicalIndex,
	createVectorStore,
	createVectorizerEmbedder,
	isCenterBasis,
	VECTOR_CENTER_REVISION_TAG,
	VECTOR_CENTER_SWEEPS,
	VECTOR_CENTER_TOLERANCE,
} from '@orkestrel/vector'

const lexical = createLexicalIndex()
lexical.set('doc1', 'createVectorStore contiguous slab index')
lexical.search('vector store', 5)
lexical.remove('doc1')
lexical.clear()

const vectorizer = createVectorizerEmbedder(
	{
		dimension: 32,
		encode: (text: string) => computeCharHashSketch(text, 32),
		coverage: (text: string) => (text.includes('valve') ? 1 : 0),
	},
	{ id: 'sketch', revision: 'v1' },
)
const cached = createCachedEmbedder(vectorizer, { capacity: 16 })
await cached.embed(['pressure valve'], { purpose: 'document' })
cached.coverage?.('pressure valve')

const sampleVectors = await cached.embed(['pressure valve', 'invoice ledger'])
const basis = await computeCenterBasis(sampleVectors, { rank: 1 })
isCenterBasis(basis) // true
computeCenteredVector(sampleVectors[0] ?? new Int8Array(32), basis)
const centered = createCenteredEmbedder(cached, { basis })
await centered.embed(['pressure valve'], { purpose: 'query' })
void [VECTOR_CENTER_SWEEPS, VECTOR_CENTER_TOLERANCE, VECTOR_CENTER_REVISION_TAG]

const reranker = { rerank: async () => [1] }
await reranker.rerank('valve', [{ id: 'a', score: 0.5 }])

const store = createVectorStore(cached, { metric: 'cosine' })
await store.open()
await store.set({ id: 'a', content: 'pressure valve' })
await store.get('a')
await store.has('a')
await store.all()
await store.count()
await store.update('a', { team: 'core' })
await store.search({ text: 'valve' }, { limit: 5 })
await store.reindex()
const snapshot = await store.export()
await store.import(snapshot, { replace: true })
await store.remove('a')
await store.clear()
await store.destroy()
```

## Surface

### Classes

| Name                 | Kind  | Signature                                                                                                                       | Summary                                                                                         |
| -------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `CachedEmbedder`     | class | `new <TInput = string>(inner: EmbedderInterface<TInput>, options?: CachedEmbedderOptions<TInput>) => EmbedderInterface<TInput>` | Wraps an `EmbedderInterface` with an LRU cache and single-flight coalescing.                    |
| `CenteredEmbedder`   | class | `new <TInput = string>(inner: EmbedderInterface<TInput>, options: CenteredEmbedderOptions) => EmbedderInterface<TInput>`        | Wraps an `EmbedderInterface` with frozen mean subtraction and principal-direction removal.      |
| `LexicalIndex`       | class | `new () => LexicalIndexInterface`                                                                                               | Maintains an exact derived in-memory BM25F inverted index over single-field `content` text.     |
| `VectorError`        | class | `new (message: string, options: VectorErrorOptions) => VectorError`                                                             | Represents a structured error thrown by `@orkestrel/vector`.                                    |
| `VectorStore`        | class | `new (embedder: EmbedderInterface<string>, options?: VectorStoreOptions) => VectorStoreInterface`                               | Provides a persistent, deterministic, contiguous-slab vector store with hybrid BM25F retrieval. |
| `VectorizerEmbedder` | class | `new (vectorizer: TextVectorizerInterface, options: VectorizerEmbedderOptions) => EmbedderInterface<string>`                    | Adapts an `@orkestrel/intake` `TextVectorizerInterface` into an `EmbedderInterface`.            |

### Functions

| Name                         | Kind     | Signature                                                                                                                   | Summary                                                                                                                                                                                                            |
| ---------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `compareVectorMatches`       | function | `(left: VectorMatch, right: VectorMatch) => number`                                                                         | Orders two `VectorMatch` values deterministically without relying on insertion order.                                                                                                                              |
| `computeCenterBasis`         | function | `(vectors: readonly VectorArray[], options?: CenterBasisOptions) => Promise<CenterBasis>`                                   | Computes a frozen mean-centering and principal-direction removal basis (`All-but-the-Top`) using deterministic `Float64` power iteration and a WebCrypto SHA-256 digest over the pinned little-endian wire layout. |
| `computeCenteredVector`      | function | `(vector: VectorArray, basis: CenterBasis) => Float32Array`                                                                 | Subtracts `basis.mean` and removes every direction in `basis.directions` in `Float64`, returning a fresh canonical `Float32Array`.                                                                                 |
| `computeCosineSimilarity`    | function | `(left: VectorArray, right: VectorArray) => number`                                                                         | Computes pairwise cosine similarity in `[-1, 1]`, returning `0` for empty or zero-norm vectors.                                                                                                                    |
| `computeDotSimilarity`       | function | `(left: VectorArray, right: VectorArray) => number`                                                                         | Computes pairwise dot product similarity, returning `0` for empty or zero-norm vectors.                                                                                                                            |
| `computeEuclideanDistance`   | function | `(left: VectorArray, right: VectorArray) => number`                                                                         | Computes pairwise Euclidean L2 distance in `[0, ∞)`.                                                                                                                                                               |
| `computeEuclideanSimilarity` | function | `(left: VectorArray, right: VectorArray) => number`                                                                         | Computes bounded Euclidean similarity `1 / (1 + \|\|left - right\|\|_2)` in `(0, 1]`.                                                                                                                              |
| `computeFloat32SlabDot`      | function | `(left: Float32Array, leftOffset: number, right: Float32Array, rightOffset: number, dimension: number) => number`           | Computes the `Float32 -> Float64` dot product with 4-way unrolling and pinned combine order.                                                                                                                       |
| `computeInt8SlabDot`         | function | `(left: Int8Array, leftOffset: number, right: Int8Array, rightOffset: number, dimension: number) => number`                 | Computes the symmetric `int8` dot product accumulated in `Int32` with 8-way unrolling.                                                                                                                             |
| `computeReciprocalRank`      | function | `(ranks: readonly number[], k?: number) => number`                                                                          | Computes `(k + 1)`-normalized reciprocal-rank fusion across 1-based arm ranks.                                                                                                                                     |
| `computeVectorNorm`          | function | `(vector: VectorArray) => number`                                                                                           | Computes the Euclidean L2 norm of a validated dense or symmetric int8 vector.                                                                                                                                      |
| `createCachedEmbedder`       | function | `<TInput = string>(inner: EmbedderInterface<TInput>, options?: CachedEmbedderOptions<TInput>) => EmbedderInterface<TInput>` | Creates a single-flight LRU `CachedEmbedder` decorator over an embedder.                                                                                                                                           |
| `createCenteredEmbedder`     | function | `<TInput = string>(inner: EmbedderInterface<TInput>, options: CenteredEmbedderOptions) => EmbedderInterface<TInput>`        | Creates a frozen mean-centering and principal-direction removal `CenteredEmbedder` decorator.                                                                                                                      |
| `createLexicalIndex`         | function | `() => LexicalIndexInterface`                                                                                               | Creates a derived in-memory BM25F inverted `LexicalIndexInterface`.                                                                                                                                                |
| `createVectorStore`          | function | `(embedder: EmbedderInterface<string>, options?: VectorStoreOptions) => VectorStoreInterface`                               | Creates a persistent, deterministic, contiguous-slab `VectorStoreInterface`.                                                                                                                                       |
| `createVectorizerEmbedder`   | function | `(vectorizer: TextVectorizerInterface, options: VectorizerEmbedderOptions) => EmbedderInterface<string>`                    | Adapts an `@orkestrel/intake` `TextVectorizerInterface` into an `EmbedderInterface`.                                                                                                                               |
| `decodeVectorBytes`          | function | `(bytes: Uint8Array, dimension: number, precision: VectorPrecision) => VectorArray`                                         | Decodes headerless little-endian raw bytes into a `Float32Array` or symmetric `Int8Array`.                                                                                                                         |
| `dequantizeVectorInt8`       | function | `(vector: Int8Array, scale: number) => Float32Array`                                                                        | Reconstructs a `Float32Array` from a symmetric `Int8Array` and its `Float64` scale factor.                                                                                                                         |
| `encodeVectorBytes`          | function | `(vector: VectorArray) => Uint8Array<ArrayBuffer>`                                                                          | Encodes a vector into headerless little-endian raw bytes (`4 * D` for `float32`, `D` for `int8`).                                                                                                                  |
| `extractSearchTokens`        | function | `(text: string) => readonly string[]`                                                                                       | Splits Unicode `camelCase` and `ACRONYMWord` boundaries while preserving compound tokens.                                                                                                                          |
| `isCenterBasis`              | function | `(value: unknown) => value is CenterBasis`                                                                                  | Tests whether a value matches `CenterBasis` with finite canonical typed arrays and a 64-character lowercase hex SHA-256 digest.                                                                                    |
| `isEmbedderModel`            | function | `(value: unknown) => value is EmbedderModel`                                                                                | Tests whether a value matches `EmbedderModel`.                                                                                                                                                                     |
| `isVectorArray`              | function | `(value: unknown) => value is VectorArray`                                                                                  | Tests whether a value is a dense `Float32Array` or symmetric `Int8Array`.                                                                                                                                          |
| `isVectorConditionList`      | function | `(value: unknown) => value is readonly Condition[]`                                                                         | Tests whether a value is a valid list of `@orkestrel/database` `Condition` records.                                                                                                                                |
| `isVectorDocument`           | function | `(value: unknown) => value is VectorDocument`                                                                               | Tests whether a value matches `VectorDocument` with content, vector, or both.                                                                                                                                      |
| `isVectorDriver`             | function | `(value: unknown) => value is DriverInterface`                                                                              | Tests whether a value looks like a `@orkestrel/database` `DriverInterface`.                                                                                                                                        |
| `isVectorError`              | function | `(value: unknown) => value is VectorError`                                                                                  | Narrows an unknown caught value to a `VectorError`.                                                                                                                                                                |
| `isVectorFusion`             | function | `(value: unknown) => value is VectorFusion`                                                                                 | Tests whether a value is a supported `VectorFusion`.                                                                                                                                                               |
| `isVectorHeader`             | function | `(value: unknown) => value is VectorHeader`                                                                                 | Tests whether a value matches `VectorHeader`.                                                                                                                                                                      |
| `isVectorMetric`             | function | `(value: unknown) => value is VectorMetric`                                                                                 | Tests whether a value is a supported `VectorMetric`.                                                                                                                                                               |
| `isVectorPrecision`          | function | `(value: unknown) => value is VectorPrecision`                                                                              | Tests whether a value is a supported `VectorPrecision`.                                                                                                                                                            |
| `isVectorSearchMode`         | function | `(value: unknown) => value is VectorSearchMode`                                                                             | Tests whether a value is a supported `VectorSearchMode`.                                                                                                                                                           |
| `isVectorSnapshot`           | function | `(value: unknown) => value is VectorSnapshot`                                                                               | Tests whether a value matches `VectorSnapshot`.                                                                                                                                                                    |
| `isVectorSnapshotRecord`     | function | `(value: unknown) => value is VectorSnapshotRecord`                                                                         | Tests whether a value matches `VectorSnapshotRecord`.                                                                                                                                                              |
| `normalizeVector`            | function | `(vector: VectorArray) => Float32Array`                                                                                     | Returns a fresh unit-length `Float32Array` copy, or a zero-filled array for zero-norm inputs.                                                                                                                      |
| `quantizeVectorInt8`         | function | `(vector: VectorArray) => { readonly vector: Int8Array; readonly scale: number; }`                                          | Quantizes a vector symmetrically into `Int8Array` (`[-127, 127]`) with a `Float64` scale factor.                                                                                                                   |

### Constants

| Name                         | Kind  | Signature                     | Summary                                                                                             |
| ---------------------------- | ----- | ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `VECTOR_CACHE_CAPACITY`      | const | `1024`                        | Holds the default maximum entries retained by a cached embedder.                                    |
| `VECTOR_CALIBRATED_FLOOR`    | const | `0.35`                        | Holds the base gate floor applied when calibrated fusion sees positive term coverage.               |
| `VECTOR_CALIBRATED_WEIGHT`   | const | `0.45`                        | Holds the default vector arm weight used by calibrated hybrid fusion.                               |
| `VECTOR_CENTER_REVISION_TAG` | const | `"+center-"`                  | Holds the revision suffix delimiter appended by `CenteredEmbedder` to `model.revision`.             |
| `VECTOR_CENTER_SWEEPS`       | const | `64`                          | Holds the default power-iteration sweep limit for `computeCenterBasis`.                             |
| `VECTOR_CENTER_TOLERANCE`    | const | `1e-7`                        | Holds the default unit-vector convergence tolerance for `computeCenterBasis`.                       |
| `VECTOR_CHUNK_LIMIT`         | const | `64`                          | Holds the default embedder batch limit used during ingestion and reindex.                           |
| `VECTOR_COVERAGE_FLOOR`      | const | `0.65`                        | Holds the minimum query vocabulary coverage required before enabling the vector arm.                |
| `VECTOR_DEFAULT_METRIC`      | const | `VectorMetric`                | Holds the default store metric when omitted from options.                                           |
| `VECTOR_FUSE_DEPTH`          | const | `256`                         | Holds the per-arm candidate depth admitted before hybrid rank fusion.                               |
| `VECTOR_FUSE_RANK`           | const | `60`                          | Holds the RRF damping constant `k` used by `(k + 1)`-normalized reciprocal-rank fusion.             |
| `VECTOR_FUSIONS`             | const | `readonly VectorFusion[]`     | Lists supported hybrid fusion strategies.                                                           |
| `VECTOR_INT8_MAX`            | const | `127`                         | Holds the symmetric quantized integer bound excluding `-128`.                                       |
| `VECTOR_MAX_INT8_DIMENSION`  | const | `133144`                      | Holds the maximum vector dimension permitted for `Int32`-accumulated symmetric `int8` dot products. |
| `VECTOR_META_HEADER_KEY`     | const | `"header"`                    | Holds the primary key string of the single header row inside `vector_meta`.                         |
| `VECTOR_META_TABLE`          | const | `"vector_meta"`               | Holds the table name storing vector store header metadata.                                          |
| `VECTOR_METRICS`             | const | `readonly VectorMetric[]`     | Lists supported pairwise similarity metrics.                                                        |
| `VECTOR_PRECISIONS`          | const | `readonly VectorPrecision[]`  | Lists supported contiguous slab precisions.                                                         |
| `VECTOR_RECORDS_TABLE`       | const | `"vector_records"`            | Holds the table name storing generation-scoped vector records keyed as `${generation}:${id}`.       |
| `VECTOR_SCHEMA`              | const | `readonly TableSchema[]`      | Declares the explicit `TableSchema` list passed to `DriverInterface.open()`.                        |
| `VECTOR_SEARCH_LIMIT`        | const | `10`                          | Holds the default maximum results returned by `search()`.                                           |
| `VECTOR_SEARCH_MODES`        | const | `readonly VectorSearchMode[]` | Lists supported retrieval arm modes.                                                                |
| `VECTOR_SEMANTIC_FLOOR`      | const | `0.35`                        | Holds the minimum vector similarity admitted when the lexical arm is empty under coverage gating.   |
| `VECTOR_SNAPSHOT_VERSION`    | const | `1`                           | Holds the persisted format version stamped into `vector_meta` and snapshots.                        |

### Types

| Name                        | Kind      | Signature                                                                                                                                                                               | Summary                                                                                  |
| --------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `CachedEmbedderOptions`     | interface | `{ capacity?, serialize? }`                                                                                                                                                             | Configures construction of a `CachedEmbedder` decorator.                                 |
| `CenterBasis`               | interface | `{ dimension, count, mean, directions, digest }`                                                                                                                                        | Holds a frozen mean vector and orthonormal principal directions for one embedding space. |
| `CenterBasisOptions`        | interface | `{ rank?, sweeps?, tolerance? }`                                                                                                                                                        | Configures deterministic power-iteration computation of a `CenterBasis`.                 |
| `CenteredEmbedderOptions`   | interface | `{ basis }`                                                                                                                                                                             | Configures construction of a `CenteredEmbedder` decorator.                               |
| `EmbedOptions`              | interface | `{ purpose? }`                                                                                                                                                                          | Configures one abortable embedder call.                                                  |
| `EmbedderInterface`         | interface | `{ model, embed(), coverage?() }`                                                                                                                                                       | Produces fixed-dimension vectors for homogeneous inputs of type `TInput`.                |
| `EmbedderModel`             | interface | `{ provider, id, revision, dimension, precision }`                                                                                                                                      | Identifies the exact model space and revision governing stored vectors.                  |
| `LexicalIndexInterface`     | interface | `{ count, set(), remove(), search(), clear() }`                                                                                                                                         | Represents the derived in-memory BM25F inverted index contract.                          |
| `LexicalMatch`              | interface | `{ id, score, coverage }`                                                                                                                                                               | Reports one BM25F match emitted by `LexicalIndexInterface.search`.                       |
| `RerankerInterface`         | interface | `{ rerank() }`                                                                                                                                                                          | Scores candidate search matches against raw query text without owning model state.       |
| `VectorArray`               | type      | `Float32Array \| Int8Array`                                                                                                                                                             | Holds one dense float32 or symmetric int8 vector view.                                   |
| `VectorDocument`            | interface | `{ id, content?, vector?, metadata? }`                                                                                                                                                  | Supplies one caller document for ingestion into a `VectorStoreInterface`.                |
| `VectorErrorCode`           | type      | `'ABORT' \| 'ARGUMENT' \| 'CONTENT' \| 'DESTROYED' \| 'DRIVER' \| 'EMBED' \| 'MISMATCH' \| 'RERANK'`                                                                                    | Names every closed error code thrown by `@orkestrel/vector`.                             |
| `VectorErrorOptions`        | interface | `{ code, context?, cause? }`                                                                                                                                                            | Configures construction of a `VectorError`.                                              |
| `VectorFusion`              | type      | `'rrf' \| 'calibrated'`                                                                                                                                                                 | Names the hybrid score fusion strategy combining lexical and vector arms.                |
| `VectorHeader`              | interface | `{ version, model, metric, precision }`                                                                                                                                                 | Describes the persisted store identity verified strictly on `open` and `import`.         |
| `VectorImportOptions`       | interface | `{ replace? }`                                                                                                                                                                          | Configures a strict `VectorStoreInterface.import` call.                                  |
| `VectorMatch`               | interface | `{ id, score, coverage?, content?, metadata?, vector?, prior?, rerank? }`                                                                                                               | Reports one ranked match returned by `VectorStoreInterface.search`.                      |
| `VectorMetric`              | type      | `'cosine' \| 'dot' \| 'euclidean'`                                                                                                                                                      | Names the pairwise similarity metric configured on a vector store.                       |
| `VectorPrecision`           | type      | `'float32' \| 'int8'`                                                                                                                                                                   | Names the contiguous slab storage precision for stored and query vectors.                |
| `VectorPurpose`             | type      | `'document' \| 'query'`                                                                                                                                                                 | Names the caller intent hint forwarded to an embedder.                                   |
| `VectorQuery`               | interface | `{ text?, vector? }`                                                                                                                                                                    | Supplies query text, a precomputed vector, or both for one search call.                  |
| `VectorRecord`              | interface | `{ id, digest, content?, metadata?, vector? }`                                                                                                                                          | Represents one stored record returned from a `VectorStoreInterface`.                     |
| `VectorReindexOptions`      | interface | `{ embedder? }`                                                                                                                                                                         | Configures a generation-swapped `VectorStoreInterface.reindex` call.                     |
| `VectorSearchMode`          | type      | `'vector' \| 'lexical' \| 'hybrid'`                                                                                                                                                     | Names the active retrieval arms for one search call.                                     |
| `VectorSearchOptions`       | interface | `{ limit?, mode?, fusion?, alpha?, threshold?, floor?, filter?, window?, vectors? }`                                                                                                    | Configures one search call across vector, lexical, or hybrid arms.                       |
| `VectorSnapshot`            | interface | `{ header, records }`                                                                                                                                                                   | Represents a complete portable export of one vector store.                               |
| `VectorSnapshotRecord`      | interface | `{ id, digest, vector, scale, content?, metadata? }`                                                                                                                                    | Represents one portable record serialized inside a `VectorSnapshot`.                     |
| `VectorStoreEventMap`       | type      | `{ readonly add: readonly [id: string]; readonly update: readonly [id: string]; readonly remove: readonly [id: string]; readonly clear: readonly []; }`                                 | Maps store lifecycle mutation events to their observable argument tuples.                |
| `VectorStoreInterface`      | interface | `{ emitter, model, metric, precision, destroyed, usage, open(), set(), get(), has(), all(), count(), update(), remove(), clear(), search(), reindex(), export(), import(), destroy() }` | Represents the persistent, deterministic, contiguous-slab vector store contract.         |
| `VectorStoreOptions`        | interface | `{ on?, error?, driver?, reranker?, metric?, precision?, chunk? }`                                                                                                                      | Configures construction of a `VectorStore`.                                              |
| `VectorUsage`               | interface | `{ count, zeros, bytes, capacity }`                                                                                                                                                     | Reports synchronous slab occupancy and zero-norm counts on a store.                      |
| `VectorizerEmbedderOptions` | interface | `{ id, revision, provider? }`                                                                                                                                                           | Configures construction of a `VectorizerEmbedder`.                                       |

## Methods

The public methods of each behavioral interface and implementing class.

#### `CachedEmbedder`

| Method  | Summary                                                                                     |
| ------- | ------------------------------------------------------------------------------------------- |
| `embed` | Embeds inputs while serving cached hits and coalescing concurrent misses per canonical key. |

#### `CenteredEmbedder`

| Method  | Summary                                                                                                                 |
| ------- | ----------------------------------------------------------------------------------------------------------------------- |
| `embed` | Embeds inputs through the wrapped embedder, verifies basis integrity once, and returns centered `Float32Array` vectors. |

#### `EmbedderInterface`

| Method     | Summary                                                                    |
| ---------- | -------------------------------------------------------------------------- |
| `embed`    | Embeds ordered inputs and returns one vector per input in input order.     |
| `coverage` | Returns the query vocabulary coverage fraction in `[0, 1]` when supported. |

#### `LexicalIndex`

| Method   | Summary                                                                                    |
| -------- | ------------------------------------------------------------------------------------------ |
| `set`    | Indexes or replaces text associated with one record id.                                    |
| `remove` | Removes one record id and updates postings and document-length totals.                     |
| `search` | Ranks up to `limit` records matching query text by BM25F score and deterministic id order. |
| `clear`  | Drops all postings and indexed records without destroying the index.                       |

#### `LexicalIndexInterface`

| Method   | Summary                                                                        |
| -------- | ------------------------------------------------------------------------------ |
| `set`    | Indexes or replaces the text associated with one record id.                    |
| `remove` | Removes one record id from the index, returning `false` when absent.           |
| `search` | Ranks up to `limit` matching records against raw query text.                   |
| `clear`  | Drops all indexed postings and record statistics without destroying the index. |

#### `RerankerInterface`

| Method   | Summary                                                       |
| -------- | ------------------------------------------------------------- |
| `rerank` | Returns one finite rerank score per candidate in input order. |

#### `VectorStore`

| Method    | Summary                                                                                                                |
| --------- | ---------------------------------------------------------------------------------------------------------------------- |
| `open`    | Opens the driver, verifies commit hooks, header, and persisted rows, and rebuilds indexes.                             |
| `set`     | Inserts or replaces one document or ordered document batch atomically.                                                 |
| `get`     | Reads one record or an ordered list of records by id.                                                                  |
| `has`     | Reports whether a record id is present in the store.                                                                   |
| `all`     | Returns all stored records sorted deterministically by `id`.                                                           |
| `count`   | Counts stored records.                                                                                                 |
| `update`  | Updates metadata on an incumbent record, returning `false` when absent.                                                |
| `remove`  | Removes one id or every listed id that exists (`true` only when every entry existed; `false` on duplicates or misses). |
| `clear`   | Removes every stored record without destroying the store.                                                              |
| `search`  | Executes vector, lexical, or hybrid retrieval with deterministic tie-breaking.                                         |
| `reindex` | Re-embeds all stored content into a staged generation and commits swap atomically in one batch.                        |
| `export`  | Exports the verified header and all stored records sorted by `id`.                                                     |
| `import`  | Validates and imports a portable snapshot strictly with zero mismatch bypass.                                          |
| `destroy` | Latches destroyed synchronously, aborts active work, drains `#tail`, releases owned driver, and destroys emitter last. |

#### `VectorStoreInterface`

| Method    | Summary                                                                                                    |
| --------- | ---------------------------------------------------------------------------------------------------------- |
| `open`    | Opens the driver, validates or stamps `vector_meta`, and rebuilds in-memory indexes.                       |
| `set`     | Inserts or replaces one document (or an ordered batch through the array overload).                         |
| `get`     | Reads one record by id (or ordered records through the array overload), returning `undefined` when absent. |
| `has`     | Reports whether a record id is stored.                                                                     |
| `all`     | Returns all stored records in deterministic order.                                                         |
| `count`   | Counts stored records.                                                                                     |
| `update`  | Updates metadata on an incumbent record, returning `false` when absent.                                    |
| `remove`  | Removes one record by id (or every listed id through the array overload), returning `false` when absent.   |
| `clear`   | Removes every stored record without destroying the store.                                                  |
| `search`  | Executes vector, lexical, or hybrid retrieval with deterministic tie-breaking.                             |
| `reindex` | Re-embeds stored content into a staged generation and flips `vector_meta`.                                 |
| `export`  | Exports the verified header and all stored records as a portable snapshot.                                 |
| `import`  | Validates and imports a portable snapshot into the store.                                                  |
| `destroy` | Aborts active work, drains the FIFO queue, releases owned resources, and latches closed.                   |

#### `VectorizerEmbedder`

| Method  | Summary                                                                   |
| ------- | ------------------------------------------------------------------------- |
| `embed` | Encodes ordered text inputs synchronously through the wrapped vectorizer. |

## Tests

- Unit and 3-driver persistence suites live under [`tests/src/core`](../tests/src/core) (`InMemoryDriver`, `JSONDriver` canonical base64 `'blob'` round-trip, and `SQLiteDriver`), covering hostile-getter guards, real `@orkestrel/scaffold` guide corpus lexical regression (`Recall@10`, `MRR`, `NDCG@10`, `0/12` OOV FP), all 8 `VectorErrorCode` values, all 8 Fable upstream catches, `5/5` random insertion-permutation bit-equality, swap-remove tie determinism, `CachedEmbedder` coalescing/retry/abort isolation/LRU/copy-on-return, atomic `reindex` rollback & persistence, and orphan staged-generation cleanup.
- Formal proofs live under [`tests/tree.test.ts`](../tests/tree.test.ts): 4 bounded TLA-ts specs (`vectorStoreMutate`, `vectorStoreDestroy`, `vectorStoreReindex`, `cachedEmbedder` with pure-deletion controls and tight `1.5×` budgets) and 3 `scanMatrixReason` decision matrices (`vectorAdmission.md`, `hybridFusion.md`, `centeredEmbedder.md`).

## Opt-in centering, semantic floor, sparse metadata, and deterministic reranking

- `CenteredEmbedder` is strictly opt-in. It collapses embedding anisotropy (measured `0.8163 -> -0.0157` mean pairwise cosine on the 64-doc `refine2-d16` probe, and `+0.022..+0.024` out-of-domain) and always emits `float32` vectors with `+center-<sha256>` appended to `model.revision`.
- On the 64-doc `StaticVectorizer` arm, `rank: 1` lifted all-query `R@5` (`0.7381 -> 0.7857`) and `MRR` (`0.6286 -> 0.6524`) with `int8` store `R@5` unchanged (`0.7381`). On the 21-query `refine2-d16` split, selecting `rank` strictly on the 10-query tune split selected raw (`k = -1`, `tuneMrr = 0.6283` vs `0.5500..0.5950`). Measure on each target corpus before enabling centering.
- Under `mode: 'hybrid'`, `fusion: 'rrf'`, zero lexical hits, and a coverage-bearing embedder, an omitted `threshold` keeps `VECTOR_SEMANTIC_FLOOR` (`0.35`), while an explicit `threshold` replaces `0.35` directly. Pass an explicit `threshold` when searching a centered space whose positive cosines sit below `0.35`.
- `@orkestrel/database` evaluates range filters (`below`, `to`) and `not` under a total order where absent keys and `null` precede numbers. When filtering sparse metadata, pair `{ column, operator: 'present', values: [], connector: 'and' }` with `below`, `to`, or `not`.
- `computeCenteredVector` short-circuits exact zero-norm inputs (`±0` across every coordinate) to a fresh zero-filled `Float32Array`, preventing sparse out-of-vocabulary zero vectors from collapsing onto `−mean`. Exclude zero-norm vectors when fitting a basis over sparse embedders, and supply comparable inner norms across inputs.
- Deterministic reranking stays outside runtime dependencies: inject a thin `RerankerInterface` wrapping `@orkestrel/reason` `QuantitativeReasoner` (proved in [`tests/src/core/embedders/CenteredEmbedder.test.ts`](../tests/src/core/embedders/CenteredEmbedder.test.ts)).

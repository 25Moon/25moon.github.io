/*
Adapted from vlapky/pocket-tts-js for on-device English playback.
MIT License

Copyright (c) 2026 vlapky

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

-----------------------------------------------------------------------

THIRD-PARTY NOTICE (not part of the MIT license above)

The MIT license covers ONLY the source code of this npm package
(pocket-tts-js). It does NOT cover the machine-learning model.

The Pocket TTS model weights and the bundled built-in voice assets that this
library downloads at runtime are the work of Kyutai and are licensed under the
Creative Commons Attribution 4.0 International License (CC-BY-4.0):

    Model:   https://huggingface.co/kyutai/pocket-tts
    License: https://creativecommons.org/licenses/by/4.0/

Your use of those model and voice assets is subject to the CC-BY-4.0 terms,
including its attribution requirement, independently of this package's license.

*/
// Parsers for the auxiliary binary assets shipped alongside each bundle:
//   - .npy  (the bos_before_voice tensor)
//   - voices.bin (compact built-in voice states, "PTVB1" format)

function parseNpyFloat32(buffer) {
    const view = new DataView(buffer);
    const magic = new Uint8Array(buffer, 0, 6);
    const expected = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59];
    for (let i = 0; i < expected.length; i++) {
        if (magic[i] !== expected[i]) throw new Error("Invalid NPY file");
    }

    const major = view.getUint8(6);
    const headerLen = major === 1 ? view.getUint16(8, true) : view.getUint32(8, true);
    const headerOffset = major === 1 ? 10 : 12;
    const headerText = new TextDecoder().decode(new Uint8Array(buffer, headerOffset, headerLen));
    const shapeMatch = headerText.match(/\(\s*([0-9,\s]+)\)/);
    if (!shapeMatch) throw new Error("Could not parse NPY shape");
    const shape = shapeMatch[1]
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => Number.parseInt(p, 10));
    const dataOffset = headerOffset + headerLen;
    return { data: new Float32Array(buffer.slice(dataOffset)), shape };
}

// Minimal pure-JS SentencePiece Unigram tokenizer with byte fallback.
//
// Pocket TTS ships a `tokenizer.model` that is a Unigram model
// (trainer.model_type = 1), byte_fallback = true, and an "identity"
// normalizer (no precompiled charsmap, add_dummy_prefix = true,
// remove_extra_whitespaces = false). That means we only need to:
//   - escape every space as U+2581 (▁) and prepend one dummy ▁,
//   - run Viterbi over the vocabulary scores,
//   - fall back to <0xXX> byte pieces for anything not in the vocab.
//
// This replaces the ~4 MB WASM SentencePiece build with a few KB of JS.

const SPACE = "▁"; // ▁ meta-space
const UNK_PENALTY = 10.0;
const BYTE_RE = /^<0x([0-9A-Fa-f]{2})>$/;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const utf8Encoder = new TextEncoder();

function readVarint(bytes, pos) {
    let shift = 0;
    let result = 0;
    let i = pos;
    for (;;) {
        const b = bytes[i++];
        result += (b & 0x7f) * Math.pow(2, shift);
        if ((b & 0x80) === 0) break;
        shift += 7;
    }
    return [result, i];
}

// Parse the SentencePiece ModelProto `pieces` (field 1). Each piece is a
// sub-message holding the piece string (field 1) and a float score (field 2).
function parseModelProto(bytes) {
    const pieces = [];
    let i = 0;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    while (i < bytes.length) {
        let tag;
        [tag, i] = readVarint(bytes, i);
        const field = tag >>> 3;
        const wire = tag & 7;

        if (wire === 2) {
            let len;
            [len, i] = readVarint(bytes, i);
            const end = i + len;
            if (field === 1) {
                let j = i;
                let piece = null;
                let score = 0;
                while (j < end) {
                    let ptag;
                    [ptag, j] = readVarint(bytes, j);
                    const pf = ptag >>> 3;
                    const pw = ptag & 7;
                    if (pw === 2) {
                        let plen;
                        [plen, j] = readVarint(bytes, j);
                        if (pf === 1) piece = bytes.subarray(j, j + plen);
                        j += plen;
                    } else if (pw === 5) {
                        if (pf === 2) score = view.getFloat32(j, true);
                        j += 4;
                    } else if (pw === 1) {
                        j += 8;
                    } else if (pw === 0) {
                        [, j] = readVarint(bytes, j);
                    }
                }
                pieces.push({ piece, score });
            }
            i = end;
        } else if (wire === 0) {
            [, i] = readVarint(bytes, i);
        } else if (wire === 5) {
            i += 4;
        } else if (wire === 1) {
            i += 8;
        }
    }
    return pieces;
}

class SentencePieceTokenizer {
    constructor() {
        this.pieceToId = new Map();
        this.idToPiece = [];
        this.scores = [];
        this.byteTokenId = new Int32Array(256).fill(-1);
        this.minScore = 0;
        this.maxPieceChars = 1;
    }

    static async fromUrl(url, fetchImpl = fetch) {
        const res = await fetchImpl(url);
        if (!res.ok) throw new Error(`Failed to fetch tokenizer: ${res.status}`);
        const buf = new Uint8Array(await res.arrayBuffer());
        return SentencePieceTokenizer.fromBytes(buf);
    }

    static fromBytes(bytes) {
        const tok = new SentencePieceTokenizer();
        tok.load(bytes);
        return tok;
    }

    load(modelBytes) {
        const pieces = parseModelProto(modelBytes);
        for (let id = 0; id < pieces.length; id++) {
            const { piece, score } = pieces[id];
            const text = utf8Decoder.decode(piece);
            this.idToPiece.push(text);
            this.scores.push(score);
            this.pieceToId.set(text, id);
            if (score < this.minScore) this.minScore = score;
            const m = BYTE_RE.exec(text);
            if (m) this.byteTokenId[parseInt(m[1], 16)] = id;
            const codepoints = Array.from(text).length;
            if (codepoints > this.maxPieceChars) this.maxPieceChars = codepoints;
        }
    }

    // Identity normalizer + add_dummy_prefix, whitespace escaped as ▁.
    _normalize(text) {
        return SPACE + text.replace(/ /g, SPACE);
    }

    encodeIds(text) {
        if (!text) return [];
        const chars = Array.from(this._normalize(text)); // Unicode code points
        const n = chars.length;
        const unkScore = this.minScore - UNK_PENALTY;

        const best = new Float64Array(n + 1).fill(-Infinity);
        const backId = new Int32Array(n + 1).fill(-1); // piece id, or -1 = byte fallback
        const backStart = new Int32Array(n + 1).fill(-1);
        best[0] = 0;

        for (let i = 0; i < n; i++) {
            if (best[i] === -Infinity) continue;
            const maxLen = Math.min(this.maxPieceChars, n - i);
            let acc = "";
            for (let len = 1; len <= maxLen; len++) {
                acc += chars[i + len - 1];
                const id = this.pieceToId.get(acc);
                if (id === undefined) continue;
                const score = best[i] + this.scores[id];
                if (score > best[i + len]) {
                    best[i + len] = score;
                    backId[i + len] = id;
                    backStart[i + len] = i;
                }
            }
            // Single-char unknown step keeps the lattice connected.
            const uScore = best[i] + unkScore;
            if (uScore > best[i + 1]) {
                best[i + 1] = uScore;
                backId[i + 1] = -1;
                backStart[i + 1] = i;
            }
        }

        const segments = [];
        let pos = n;
        while (pos > 0) {
            const start = backStart[pos];
            segments.push({ id: backId[pos], start, end: pos });
            pos = start;
        }
        segments.reverse();

        const ids = [];
        for (const seg of segments) {
            if (seg.id >= 0) {
                ids.push(seg.id);
            } else {
                const chunk = chars.slice(seg.start, seg.end).join("");
                for (const b of utf8Encoder.encode(chunk)) {
                    const bid = this.byteTokenId[b];
                    if (bid >= 0) ids.push(bid);
                }
            }
        }
        return ids;
    }

    decodeIds(ids) {
        // Concatenate raw bytes so multibyte byte-fallback chars decode together.
        const out = [];
        for (const id of ids) {
            const piece = this.idToPiece[id];
            if (piece === undefined) continue;
            const m = BYTE_RE.exec(piece);
            if (m) {
                out.push(parseInt(m[1], 16));
            } else {
                for (const x of utf8Encoder.encode(piece)) out.push(x);
            }
        }
        let text = utf8Decoder.decode(new Uint8Array(out));
        text = text.split(SPACE).join(" ");
        if (text.startsWith(" ")) text = text.slice(1); // drop dummy prefix
        return text;
    }
}

let ort = null;

const MODEL_STEMS = ["mimi_encoder", "text_conditioner", "flow_lm_main", "flow_lm_flow", "mimi_decoder"];

// Bump the version suffix to invalidate previously cached assets.
const CACHE_NAME = "pocket-tts-js-v1";

const CHUNK_GAP_SEC = 0.25;
const MAX_FRAMES = 190;
const LSD_STEPS = 1;
const TEMPERATURE = 0.45;
const EOS_THRESHOLD = -4.0;

// ----- configurable state (set at init) -----
let config = null;
let bundleMetadata = null;
let tokenizer = null;
let bosBeforeVoice = null;


let textConditionerSession = null;
let flowLmMainSession = null;
let flowLmFlowSession = null;
let mimiDecoderSession = null;

let sampleRate = 24000;
let samplesPerFrame = 1920;
let latentDim = 32;
let conditioningDim = 1024;
let maxTokenPerChunk = 50;

let predefinedVoiceRecords = null; // lazily loaded from voices.bin
let voiceStateCache = new Map(); // voiceRef -> conditioned flow_lm state
let customEmbeddings = new Map(); // voiceRef -> mimi embedding for cloned voices

let stTensors = [];
let isGenerating = false;

function modelUrl(language, filename) {
    return `${config.modelBaseUrl}/${language}/${filename}`;
}

function stem(name) {
    return config.quantized ? `${name}_int8.onnx` : `${name}.onnx`;
}

function post(msg, transfer) {
    self.postMessage(msg, transfer || []);
}

// ----- tensor helpers (ported from the reference implementation) -----

function makeFilledArray(shape, dtype, fill) {
    const size = shape.reduce((a, b) => a * b, 1);
    if (dtype === "int64") return new BigInt64Array(size);
    if (dtype === "bool") return new Uint8Array(size);
    const data = new Float32Array(size);
    if (fill === "nan") data.fill(NaN);
    else if (fill === "ones") data.fill(1);
    return data;
}

function createTensor(dtype, data, dims) {
    return new ort.Tensor(dtype, data, dims);
}

function initStateFromManifest(manifest) {
    const state = {};
    for (const entry of manifest) {
        state[entry.input_name] = createTensor(
            entry.dtype,
            makeFilledArray(entry.shape, entry.dtype, entry.fill),
            entry.shape
        );
    }
    return state;
}

function updateStateFromManifestOutputs(state, result, manifest) {
    for (const entry of manifest) {
        state[entry.input_name] = result[entry.output_name];
    }
}

function prepareVoiceEmbeddingData(voiceEmb) {
    let data = voiceEmb.data;
    let dims = voiceEmb.shape.slice();
    if (bundleMetadata.insert_bos_before_voice && bosBeforeVoice) {
        const bosData = bosBeforeVoice.data;
        const combined = new Float32Array(bosData.length + data.length);
        combined.set(bosData, 0);
        combined.set(data, bosData.length);
        data = combined;
        dims = [1, dims[1] + bosBeforeVoice.shape[1], dims[2]];
    }
    return createTensor("float32", data, dims);
}

async function buildVoiceConditionedState(voiceEmb) {
    const flowLmState = initStateFromManifest(bundleMetadata.flow_lm_state_manifest);
    const emptySeq = createTensor("float32", new Float32Array(0), [1, 0, latentDim]);
    const voiceTensor = prepareVoiceEmbeddingData(voiceEmb);
    const result = await flowLmMainSession.run({
        sequence: emptySeq,
        text_embeddings: voiceTensor,
        ...flowLmState,
    });
    updateStateFromManifestOutputs(flowLmState, result, bundleMetadata.flow_lm_state_manifest);
    return flowLmState;
}

// ----- text chunking -----

function prepareTextPrompt(text) {
    let prompt = text.trim();
    if (!prompt) return { text: "", framesAfterEos: 1 };
    prompt = prompt.replace(/\r/g, " ").replace(/\n/g, " ").replace(/\s+/g, " ");
    if (bundleMetadata.remove_semicolons) prompt = prompt.replace(/;/g, ",");

    const wordCount = prompt.split(/\s+/).filter(Boolean).length;
    let framesAfterEos = wordCount <= 4 ? 3 : 1;
    if (bundleMetadata.model_recommended_frames_after_eos != null) {
        framesAfterEos = Number(bundleMetadata.model_recommended_frames_after_eos);
    }
    if (prompt && !/[A-ZÀ-Þ]/.test(prompt[0])) prompt = prompt[0].toUpperCase() + prompt.slice(1);
    if (prompt && /[0-9A-Za-zÀ-ÿ]/.test(prompt[prompt.length - 1])) prompt += ".";
    if (bundleMetadata.pad_with_spaces_for_short_inputs && wordCount < 5) prompt = "        " + prompt;
    return { text: prompt, framesAfterEos };
}

const SENTENCE_SPLIT_RE = /[^.!?]+[.!?]+|[^.!?]+$/g;

function splitTextIntoSentences(text) {
    const matches = text.match(SENTENCE_SPLIT_RE);
    if (!matches) return [];
    return matches.map((s) => s.trim()).filter(Boolean);
}

function splitTokenIdsIntoChunks(tokenIds, maxTokens) {
    const chunks = [];
    for (let i = 0; i < tokenIds.length; i += maxTokens) {
        const chunkText = tokenizer.decodeIds(tokenIds.slice(i, i + maxTokens)).trim();
        if (chunkText) chunks.push(chunkText);
    }
    return chunks;
}

function splitIntoBestSentences(text) {
    const prepared = prepareTextPrompt(text);
    if (!prepared.text) return { chunks: [], framesAfterEos: prepared.framesAfterEos };

    const sentences = splitTextIntoSentences(prepared.text);
    if (!sentences.length) return { chunks: [prepared.text], framesAfterEos: prepared.framesAfterEos };

    const chunks = [];
    let currentChunk = "";
    for (const sentenceText of sentences) {
        const sentenceTokenIds = tokenizer.encodeIds(sentenceText);
        if (sentenceTokenIds.length > maxTokenPerChunk) {
            if (currentChunk) {
                chunks.push(currentChunk.trim());
                currentChunk = "";
            }
            for (const splitChunk of splitTokenIdsIntoChunks(sentenceTokenIds, maxTokenPerChunk)) {
                if (splitChunk) chunks.push(splitChunk.trim());
            }
            continue;
        }
        if (!currentChunk) {
            currentChunk = sentenceText;
            continue;
        }
        const combined = `${currentChunk} ${sentenceText}`;
        if (tokenizer.encodeIds(combined).length > maxTokenPerChunk) {
            chunks.push(currentChunk.trim());
            currentChunk = sentenceText;
        } else {
            currentChunk = combined;
        }
    }
    if (currentChunk) chunks.push(currentChunk.trim());
    return { chunks, framesAfterEos: prepared.framesAfterEos };
}

function precomputeFlowBuffers() {
    stTensors = [];
    const dt = 1.0 / LSD_STEPS;
    for (let step = 0; step < LSD_STEPS; step++) {
        const s = step / LSD_STEPS;
        const t = s + dt;
        stTensors.push({
            s: createTensor("float32", new Float32Array([s]), [1, 1]),
            t: createTensor("float32", new Float32Array([t]), [1, 1]),
        });
    }
}

// ----- loading -----

async function openCache() {
    if (!config.cache) return null;
    try {
        if (typeof caches === "undefined") return null; // needs a secure context
        return await caches.open(config.cacheName || CACHE_NAME);
    } catch {
        return null;
    }
}

async function readBodyWithProgress(response, label, onProgress, fromCache) {
    const total = Number(response.headers.get("content-length")) || 0;
    if (!response.body || !total) {
        const buf = await response.arrayBuffer();
        if (onProgress) onProgress({ label, loaded: buf.byteLength, total: buf.byteLength, fromCache });
        return new Uint8Array(buf);
    }
    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        if (onProgress) onProgress({ label, loaded, total, fromCache });
    }
    const out = new Uint8Array(loaded);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}

// Fetch a binary asset, persisting it in Cache Storage so subsequent page
// loads read from disk instead of re-downloading (~100s of MB).
async function fetchWithProgress(url, label, onProgress) {
    const cache = await openCache();
    if (cache) {
        try {
            const hit = await cache.match(url);
            if (hit) return readBodyWithProgress(hit, label, onProgress, true);
        } catch {
            /* fall through to network */
        }
    }
    if(!url.startsWith(config.modelBaseUrl+'/'+config.language+'/'))throw Error('Unexpected model path');
    const res = await fetch(url,{credentials:'omit',referrerPolicy:'no-referrer'});
    if (!res.ok) throw new Error(`Failed to fetch ${label}: ${res.status}`);
    // Tee so we can both stream progress and store the original response.
    const forCache = cache ? res.clone() : null;
    const bytes = await readBodyWithProgress(res, label, onProgress, false);
    if (cache && forCache) {
        try {
            await cache.put(url, forCache);
        } catch {
            /* quota exceeded or storage unavailable — proceed without caching */
        }
    }
    return bytes;
}

async function loadOrt() {
    if (ort) return;
    post({ type: "status", status: "loading-runtime" });
    const base = config.ortBaseUrl;
    const ortModule = await import(/* @vite-ignore */ `${base}ort.min.mjs`);
    ort = ortModule.default || ortModule;
    ort.env.wasm.wasmPaths = base;
    ort.env.wasm.simd = true;
    ort.env.wasm.numThreads = self.crossOriginIsolated
        ? Math.min(navigator.hardwareConcurrency || 4, config.maxThreads || 8)
        : 1;
    precomputeFlowBuffers();
}

async function createSession(language, name, onProgress) {
    const bytes = await fetchWithProgress(modelUrl(language, stem(name)), name, onProgress);
    return ort.InferenceSession.create(bytes, {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all",
    });
}

async function init(cfg) {
    config = cfg;
    const language = config.language;
    await loadOrt();

    post({ type: "status", status: "loading-bundle" });
    const metaBytes = await fetchWithProgress(modelUrl(language, "bundle.json"), "bundle");
    bundleMetadata = JSON.parse(new TextDecoder().decode(metaBytes));

    sampleRate = Number(bundleMetadata.sample_rate);
    samplesPerFrame = Number(bundleMetadata.samples_per_frame);
    latentDim = Number(bundleMetadata.latent_dim);
    conditioningDim = Number(bundleMetadata.conditioning_dim);
    maxTokenPerChunk = Math.min(30, Number(bundleMetadata.max_token_per_chunk || 50));

    // Tokenizer (tiny pure-JS, no WASM).
    const tokBytes = await fetchWithProgress(
        modelUrl(language, bundleMetadata.tokenizer_file),
        "tokenizer",
        (p) => post({ type: "progress", ...p })
    );
    tokenizer = SentencePieceTokenizer.fromBytes(tokBytes);

    // Decide which models to download. The encoder is only needed for cloning.
    const needed = ["text_conditioner", "flow_lm_main", "flow_lm_flow", "mimi_decoder"];
    

    const onProgress = (p) => post({ type: "progress", ...p });
    const sessions = {};
    // Sequential downloads keep peak memory low and give clean progress events.
    for (const name of needed) {
        sessions[name] = await createSession(language, name, onProgress);
    }
    
    textConditionerSession = sessions.text_conditioner;
    flowLmMainSession = sessions.flow_lm_main;
    flowLmFlowSession = sessions.flow_lm_flow;
    mimiDecoderSession = sessions.mimi_decoder;

    bosBeforeVoice = null;
    if (bundleMetadata.bos_before_voice_file) {
        try {
            const bosBytes = await fetchWithProgress(
                modelUrl(language, bundleMetadata.bos_before_voice_file),
                "bos"
            );
            bosBeforeVoice = parseNpyFloat32(bosBytes.buffer);
        } catch {
            /* optional asset */
        }
    }

    voiceStateCache = new Map();
    customEmbeddings = new Map();
    predefinedVoiceRecords = null;

    post({
        type: "ready",
        bundle: {
            language,
            sampleRate,
            samplesPerFrame,
            predefinedVoices: bundleMetadata.predefined_voices || [],
        },
    });
}

// ----- generation -----

function cloneState(state) {
    return { ...state };
}

async function generate(text, voiceRef) {
    if (!voiceStateCache.has(voiceRef)) {
        throw new Error(`Voice '${voiceRef}' is not prepared.`);
    }
    isGenerating = true;
    const { chunks, framesAfterEos } = splitIntoBestSentences(text);
    if (!chunks.length) throw new Error("No text to generate.");

    const baseFlowState = voiceStateCache.get(voiceRef);
    let mimiState = initStateFromManifest(bundleMetadata.mimi_state_manifest);
    const emptySeq = createTensor("float32", new Float32Array(0), [1, 0, latentDim]);
    const emptyTextEmb = createTensor("float32", new Float32Array(0), [1, 0, conditioningDim]);
    let flowLmState = cloneState(baseFlowState);

    const firstChunkFrames = 3;
    const normalChunkFrames = 12;
    let isFirstAudioChunk = true;
    let totalFlowLmTime = 0;
    let totalDecodeTime = 0;
    let totalFrames = 0;

    for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
        if (!isGenerating) break;
        // Each text chunk runs from the clean voice-conditioned state.
        flowLmState = cloneState(baseFlowState);
        mimiState = initStateFromManifest(bundleMetadata.mimi_state_manifest);

        const chunkText = chunks[chunkIdx];
        let isFirstAudioChunkOfTextChunk = true;
        const tokenIds = tokenizer.encodeIds(chunkText);
        const textInput = createTensor(
            "int64",
            BigInt64Array.from(tokenIds.map((t) => BigInt(t))),
            [1, tokenIds.length]
        );

        let textEmb = (await textConditionerSession.run({ token_ids: textInput }))[
            textConditionerSession.outputNames[0]
        ];
        if (textEmb.dims.length === 2) {
            textEmb = createTensor("float32", new Float32Array(textEmb.data), [1, textEmb.dims[0], textEmb.dims[1]]);
        }

        const condResult = await flowLmMainSession.run({
            sequence: emptySeq,
            text_embeddings: textEmb,
            ...flowLmState,
        });
        updateStateFromManifestOutputs(flowLmState, condResult, bundleMetadata.flow_lm_state_manifest);

        const chunkLatents = [];
        let chunkDecodedFrames = 0;
        let currentLatent = createTensor("float32", new Float32Array(latentDim).fill(NaN), [1, 1, latentDim]);
        let eosStep = null;
        let chunkEnded = false;
        let chunkGenTimeMs = 0;

        for (let step = 0; step < MAX_FRAMES; step++) {
            if (!isGenerating) break;
            if (step > 0 && step % 4 === 0) await new Promise((r) => setTimeout(r, 0));

            const stepStart = performance.now();
            const arResult = await flowLmMainSession.run({
                sequence: currentLatent,
                text_embeddings: emptyTextEmb,
                ...flowLmState,
            });
            const stepElapsed = performance.now() - stepStart;
            chunkGenTimeMs += stepElapsed;
            totalFlowLmTime += stepElapsed;

            const conditioning = arResult.conditioning;
            const eosLogit = arResult.eos_logit.data[0];
            if (eosLogit > EOS_THRESHOLD && eosStep == null) eosStep = step;
            const shouldStop = eosStep != null && step >= eosStep + framesAfterEos;

            const std = Math.sqrt(TEMPERATURE);
            const latentData = new Float32Array(latentDim);
            for (let i = 0; i < latentDim; i++) {
                let u = 0;
                let v = 0;
                while (u === 0) u = Math.random();
                while (v === 0) v = Math.random();
                latentData[i] = Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v) * std;
            }

            const dt = 1.0 / LSD_STEPS;
            for (let lsdIndex = 0; lsdIndex < LSD_STEPS; lsdIndex++) {
                const flowResult = await flowLmFlowSession.run({
                    c: conditioning,
                    s: stTensors[lsdIndex].s,
                    t: stTensors[lsdIndex].t,
                    x: createTensor("float32", latentData, [1, latentDim]),
                });
                const flowDir = flowResult.flow_dir.data;
                for (let i = 0; i < latentDim; i++) latentData[i] += flowDir[i] * dt;
            }

            chunkLatents.push(new Float32Array(latentData));
            totalFrames++;
            currentLatent = createTensor("float32", latentData, [1, 1, latentDim]);
            updateStateFromManifestOutputs(flowLmState, arResult, bundleMetadata.flow_lm_state_manifest);

            const pending = chunkLatents.length - chunkDecodedFrames;
            let decodeSize = 0;
            if (shouldStop) decodeSize = pending;
            else if (isFirstAudioChunk && pending >= firstChunkFrames) decodeSize = firstChunkFrames;
            else if (pending >= normalChunkFrames) decodeSize = normalChunkFrames;

            if (decodeSize > 0) {
                const decodeLatents = new Float32Array(decodeSize * latentDim);
                for (let frame = 0; frame < decodeSize; frame++) {
                    decodeLatents.set(chunkLatents[chunkDecodedFrames + frame], frame * latentDim);
                }
                const decoderStart = performance.now();
                const decodeResult = await mimiDecoderSession.run({
                    latent: createTensor("float32", decodeLatents, [1, decodeSize, latentDim]),
                    ...mimiState,
                });
                const decoderElapsed = performance.now() - decoderStart;
                chunkGenTimeMs += decoderElapsed;
                totalDecodeTime += decoderElapsed;

                for (const entry of bundleMetadata.mimi_state_manifest) {
                    mimiState[entry.input_name] = decodeResult[entry.output_name];
                }
                chunkDecodedFrames += decodeSize;

                const audioFloat32 = new Float32Array(decodeResult[mimiDecoderSession.outputNames[0]].data);
                const isLastChunk = shouldStop && chunkIdx === chunks.length - 1;
                post(
                    {
                        type: "chunk", job: request,
                        audio: audioFloat32,
                        meta: {
                            chunkDuration: audioFloat32.length / sampleRate,
                            genTimeSec: chunkGenTimeMs / 1000,
                            isFirst: isFirstAudioChunk,
                            isLast: isLastChunk,
                            chunkStart: isFirstAudioChunkOfTextChunk,
                            isSilence: false,
                        },
                    },
                    [audioFloat32.buffer]
                );
                isFirstAudioChunk = false;
                isFirstAudioChunkOfTextChunk = false;
                chunkGenTimeMs = 0;
            }

            if (shouldStop) {
                chunkEnded = true;
                break;
            }
        }

        if (!chunkEnded && isGenerating) throw new Error("Speech too long");
        if (chunkEnded && isGenerating && chunkIdx < chunks.length - 1) {
            const gapSamples = Math.max(1, Math.floor(CHUNK_GAP_SEC * sampleRate));
            const silence = new Float32Array(gapSamples);
            post(
                {
                    type: "chunk", job: request,
                    audio: silence,
                    meta: {
                        chunkDuration: gapSamples / sampleRate,
                        isFirst: false,
                        isLast: false,
                        isSilence: true,
                    },
                },
                [silence.buffer]
            );
        }
    }

    const audioSeconds = (totalFrames * samplesPerFrame) / sampleRate;
    const genTime = (totalFlowLmTime + totalDecodeTime) / 1000;
    const rtfx = genTime > 0 ? audioSeconds / genTime : 0;
    isGenerating = false;
    return { rtfx, genTime, audioDuration: audioSeconds, stopped: false };
}

// Two Touch only accepts precomputed English voice profiles. Model downloads
// complete before the board passes the worker any profile or typed text.
const options={
    language:'english_2026-04', quantized:true, voiceCloning:false,
    modelBaseUrl:'https://huggingface.co/vlapky/pocket-tts-onnx/resolve/main/onnx',
    ortBaseUrl:'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.0/dist/',
    cache:true,maxThreads:1
};
let phase='idle',running=false,request=0;
self.onmessage=async({data:m})=>{
    try{
        if(m.type==='open'&&phase==='idle'){
            phase='loading';
            await init(options);
            self.fetch=()=>Promise.reject(new Error('Downloads are complete'));
            phase='loaded';
            post({type:'loaded'});
        }else if(m.type==='profile'&&phase==='loaded'){
            phase='preparing';
            const data=m.data;
            if(!(data instanceof Float32Array)||!data.length||data.length%conditioningDim||
               data.length>160*conditioningDim||!data.every(Number.isFinite))throw Error('Voice profile');
            const emb={data,shape:[1,data.length/conditioningDim,conditioningDim]};
            voiceStateCache.set('local',await buildVoiceConditionedState(emb));
            phase='ready';
            post({type:'prepared'});
        }else if(m.type==='stop'){
            isGenerating=false;
        }else if(m.type==='say'&&phase==='ready'){
            if(running){post({type:'busy',job:m.job});return}
            running=true;request=m.job;
            try{
                await generate(m.text,'local');
                post({type:'done',job:m.job});
            }finally{running=false;isGenerating=false}
        }
    }catch{post({type:'failed',job:m.job})}
};

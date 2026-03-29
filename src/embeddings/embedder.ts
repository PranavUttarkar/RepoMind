/**
 * Local embeddings via Transformers.js (ONNX, no separate Python).
 * First run downloads the model to the Hugging Face cache (~90MB for MiniLM).
 */
let pipelinePromise: Promise<(text: string, opts?: object) => Promise<unknown>> | null = null;

async function loadPipeline(): Promise<(text: string, opts?: object) => Promise<unknown>> {
  if (!pipelinePromise) {
    pipelinePromise = (async () => {
      const { pipeline } = await import("@xenova/transformers");
      const p = await pipeline(
        "feature-extraction",
        process.env.REPOMIND_EMBEDDING_MODEL ?? "Xenova/all-MiniLM-L6-v2"
      );
      return p as (text: string, opts?: object) => Promise<unknown>;
    })();
  }
  return pipelinePromise;
}

/** Normalize whitespace; cap length to keep inference fast. */
function trimForEmbedding(text: string, maxChars = 2000): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= maxChars ? t : t.slice(0, maxChars);
}

/**
 * Returns a L2-normalized embedding (384 dims for all-MiniLM-L6-v2) so cosine
 * similarity equals dot product.
 */
function toFloat32Array(out: unknown): Float32Array {
  if (out instanceof Float32Array) return out;
  const o = out as { data?: Float32Array | Float64Array | number[] };
  if (o?.data) {
    const d = o.data;
    if (d instanceof Float32Array) return d;
    return new Float32Array(d as ArrayLike<number>);
  }
  if (Array.isArray(out)) {
    return new Float32Array(out);
  }
  throw new Error("Unexpected embedding output from @xenova/transformers");
}

export async function embedText(text: string): Promise<Float32Array> {
  const extractor = await loadPipeline();
  const input = trimForEmbedding(text);
  const output = await extractor(input, {
    pooling: "mean" as const,
    normalize: true,
  });
  return toFloat32Array(output);
}

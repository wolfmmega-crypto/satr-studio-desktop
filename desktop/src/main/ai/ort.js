"use strict";

/**
 * Provider order. The prebuilt onnxruntime-node for Windows ships DirectML (any DX12 GPU, NVIDIA included)
 * but not CUDA, so Windows tries DirectML and falls back to the CPU.
 */
function defaultProviders(platform = process.platform) {
  return platform === "win32" ? ["dml", "cpu"] : ["cpu"];
}

function loadOrt() {
  return require("onnxruntime-node");
}

/** Opens a model with the first execution provider that works. */
async function createSession(modelPath, { providers = defaultProviders(), ort = loadOrt(), log = () => {} } = {}) {
  const errors = [];
  for (const provider of providers) {
    try {
      const session = await ort.InferenceSession.create(modelPath, {
        executionProviders: [provider],
        graphOptimizationLevel: "all",
      });
      log(`model ${modelPath} on ${provider}`);
      return { session, provider, ort };
    } catch (e) {
      errors.push(`${provider}: ${e.message}`);
      log(`provider ${provider} failed: ${e.message}`);
    }
  }
  throw new Error(`could not open ${modelPath} on any provider (${errors.join(" | ")})`);
}

/** Static spatial size of an NCHW input, or null when H and W are symbolic. */
function staticSize(meta) {
  const s = meta && meta.isTensor ? meta.shape : null;
  if (!s || s.length !== 4) return null;
  return typeof s[2] === "number" && typeof s[3] === "number" && s[2] > 0 && s[3] > 0 ? { h: s[2], w: s[3] } : null;
}

function tensorType(meta) {
  return meta && meta.isTensor && meta.type === "float16" ? "float16" : "float32";
}

module.exports = { defaultProviders, createSession, staticSize, tensorType };

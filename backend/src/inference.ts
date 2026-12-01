import type { InferenceEngine } from './types.js';
import { createPythonEngine } from './python-inference.js';
import { fileURLToPath } from 'node:url';
import { InferenceRuntime } from './inference-runtime.js';

export function createClassroomRuntime() {
  const models = fileURLToPath(new URL('../models/classroom/', import.meta.url));
  return new InferenceRuntime(signal => createInferenceEngine(models, signal));
}

export async function createInferenceEngine(modelDirectory: string, signal?: AbortSignal): Promise<InferenceEngine> {
  signal?.throwIfAborted();
  return createPythonEngine(modelDirectory, signal);
}

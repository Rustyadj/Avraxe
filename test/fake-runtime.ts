import { RuntimeRegistry, type Runtime, type RuntimeRequest, type RuntimeResult } from "../src/runtimes/runtime.ts";

/** Test double: records every request and answers with `behaviour`. Never touches the network. */
export function fakeRuntime(
  options: { id?: string; atMostOnce?: boolean; defaultModel?: string | null } = {},
  behaviour: (request: RuntimeRequest, call: number, signal: AbortSignal) => Promise<RuntimeResult> = async () => ({
    text: "ok",
    actualModel: "fake-model-2026",
  }),
) {
  const requests: RuntimeRequest[] = [];
  const runtime: Runtime = {
    id: options.id ?? "openai-compatible",
    atMostOnce: options.atMostOnce ?? false,
    defaultModel: options.defaultModel === undefined ? "fake-model" : options.defaultModel,
    async execute(request, signal) {
      requests.push(request);
      return behaviour(request, requests.length, signal);
    },
  };
  return { runtime, requests, registry: new RuntimeRegistry().register(runtime) };
}

export const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

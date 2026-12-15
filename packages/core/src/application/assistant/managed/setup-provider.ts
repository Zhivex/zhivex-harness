import { providerSchema, type Profile } from "./setup-state.js";
import { z } from "zod";
import { createAssistantProvider, parseAssistantProvider } from "../providers/provider.js";

export const providerConfig = (provider: z.input<typeof providerSchema>) => {
  if ('kind' in provider) {
    const { apiKey: _, ...config } = provider;
    return parseAssistantProvider({ ...config, apiKeyEnv: 'ASSISTANT_WEB_MODEL_KEY' });
  }
  return parseAssistantProvider({
    kind: 'openai-compatible',
    baseURL: provider.baseURL,
    model: provider.model,
    apiMode: provider.apiMode,
    apiKeyEnv: 'ASSISTANT_WEB_MODEL_KEY',
    allowInsecureLocalhost: provider.allowInsecureLocalhost,
    ...(provider.webSearch ? { webSearch: true } : {}),
    capabilities: { streaming: true, tools: true },
  });
};
export const webSearchEnabled = (config: ReturnType<typeof providerConfig>) =>
  config.kind === 'openai-compatible' && Boolean(config.webSearch);
export const providerSummary = (provider: Profile['provider']) => {
  if (!provider) return null;
  const config = providerConfig(provider);
  return {
    kind: config.kind,
    model: config.model,
    webSearch: webSearchEnabled(config),
    canEnableWebSearch:
      config.kind === 'openai-compatible' && config.baseURL === 'https://api.openai.com/v1',
  };
};
/** A tiny real generation validates access, not just presence of an environment variable. */
export async function testProvider(
  provider: z.input<typeof providerSchema>,
  fetcher: typeof fetch = fetch,
) {
  const config = providerConfig(provider);
  if (config.kind !== 'openai-compatible') {
    try {
      const { model } = createAssistantProvider(config, {
        env: { ASSISTANT_WEB_MODEL_KEY: provider.apiKey },
      });
      const result = await model.generate({
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'Reply only OK.' }] }],
        maxTokens: 64,
        timeoutMs: 30000,
        maxRetries: 0,
      });
      if (!result.text?.trim()) throw new Error('SETUP_PROVIDER_RESPONSE');
      return;
    } catch (error) {
      if (error instanceof Error && error.message === 'SETUP_PROVIDER_RESPONSE') throw error;
      const status =
        (
          error as {
            status?: number;
            statusCode?: number;
          }
        )?.status ??
        (
          error as {
            statusCode?: number;
          }
        )?.statusCode;
      throw new Error(
        status === 401 || status === 403
          ? 'SETUP_PROVIDER_AUTH'
          : status === 429
            ? 'SETUP_PROVIDER_QUOTA'
            : status
              ? 'SETUP_PROVIDER_MODEL'
              : 'SETUP_PROVIDER_UNREACHABLE',
      );
    }
  }
  const responses = config.apiMode === 'responses';
  let response: Response;
  try {
    response = await fetcher(config.baseURL + (responses ? '/responses' : '/chat/completions'), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: { authorization: `Bearer ${provider.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: config.model,
        ...(responses
          ? {
              input: 'Reply only OK.',
              max_output_tokens: 64,
              ...(config.webSearch ? { tools: [{ type: 'web_search' }] } : {}),
            }
          : { messages: [{ role: 'user', content: 'Reply only OK.' }], max_completion_tokens: 16 }),
      }),
    });
  } catch {
    throw new Error('SETUP_PROVIDER_UNREACHABLE');
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      response.status === 401 || response.status === 403
        ? 'SETUP_PROVIDER_AUTH'
        : response.status === 429
          ? 'SETUP_PROVIDER_QUOTA'
          : config.webSearch
            ? 'SETUP_WEB_SEARCH_UNSUPPORTED'
            : 'SETUP_PROVIDER_MODEL',
    );
  }
  if (!response.body) throw new Error('SETUP_PROVIDER_RESPONSE');
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 1000000) {
        await reader.cancel();
        throw new Error('SETUP_PROVIDER_RESPONSE');
      }
      chunks.push(part.value);
    }
  } catch {
    throw new Error('SETUP_PROVIDER_RESPONSE');
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('SETUP_PROVIDER_RESPONSE');
  }
  if (
    !(responses
      ? Array.isArray(data.output)
      : Array.isArray(data.choices) && data.choices.length > 0)
  )
    throw new Error('SETUP_PROVIDER_RESPONSE');
}

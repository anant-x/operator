// OpenAI-compatible providers. Each is included only when its key is in the environment or the OS
// credential store (Ollama: when it is enabled in providers.json or OLLAMA_HOST is set). Default
// models are starting points; providers.json overrides them ({"deepseek": {"model": "…"}}).
// Prices are left unknown unless configured, so their costs are reported as unknown, not guessed.
export const COMPATIBLE = {
  deepseek: { label: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat', env: ['DEEPSEEK_API_KEY'], images: false, maxTokensField: 'max_tokens', trust: 'public' },
  xai: { label: 'Grok (xAI)', baseURL: 'https://api.x.ai/v1', model: 'grok-4', env: ['XAI_API_KEY', 'GROK_API_KEY'], images: true, maxTokensField: 'max_tokens', trust: 'public' },
  openrouter: { label: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1', model: 'openrouter/auto', env: ['OPENROUTER_API_KEY'], images: true, maxTokensField: 'max_tokens', trust: 'public' },
  perplexity: { label: 'Perplexity', baseURL: 'https://api.perplexity.ai', model: 'sonar-pro', env: ['PERPLEXITY_API_KEY'], images: false, maxTokensField: 'max_tokens', trust: 'public', tools: false },
  mistral: { label: 'Mistral', baseURL: 'https://api.mistral.ai/v1', model: 'mistral-large-latest', env: ['MISTRAL_API_KEY'], images: true, maxTokensField: 'max_tokens', trust: 'public' },
};

export const OLLAMA = { label: 'Ollama (on this computer)', baseURL: 'http://127.0.0.1:11434/v1', model: 'llama3.1' };

/** Every provider Operator can use, for the Connections view. */
export const PROVIDER_LABELS = {
  anthropic: 'Claude (Anthropic)', openai: 'OpenAI', gemini: 'Gemini (Google)',
  ...Object.fromEntries(Object.entries(COMPATIBLE).map(([k, v]) => [k, v.label])),
  local: 'Local model (Ollama, LM Studio…)',
};

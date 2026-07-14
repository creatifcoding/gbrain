import { describe, expect, test } from 'bun:test';

import { makeAiProviderAdapter } from '../../src/core/ai/provider-adapter.ts';

describe('native provider base URL resolution', () => {
  test('routes Anthropic requests to the normalized /v1 provider endpoint', async () => {
    let requestPath = '';
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        requestPath = new URL(request.url).pathname;
        return Response.json({
          id: 'msg-test',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          model: 'claude-sonnet-4-6',
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    });
    try {
      const adapter = makeAiProviderAdapter({
        chat_model: 'anthropic:claude-sonnet-4-6',
        env: {
          ANTHROPIC_API_KEY: 'test-key',
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
        },
      });
      const result = await adapter.chat({ messages: [{ role: 'user', content: 'hello' }] });
      expect(result.text).toBe('ok');
      expect(requestPath).toBe('/v1/messages');
    } finally {
      server.stop(true);
    }
  });
});

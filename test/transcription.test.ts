import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { transcribe } from '../src/core/transcription.ts';
import { withEnv } from './helpers/with-env.ts';

type FetchHandler = (url: string, init: RequestInit) => Promise<Response>;

const originalFetch = globalThis.fetch;
const audioBytes = Buffer.from('synthetic mp3 bytes');
let audioDirectory: string;
let audioPath: string;
let fetchHandler: FetchHandler | null = null;

beforeEach(() => {
  audioDirectory = mkdtempSync(join(tmpdir(), 'gbrain-transcription-'));
  audioPath = join(audioDirectory, 'clip.mp3');
  writeFileSync(audioPath, audioBytes);
  fetchHandler = null;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!fetchHandler) {
      throw new Error('transcription requested a provider without a test transport');
    }
    return fetchHandler(
      typeof url === 'string' ? url : url.toString(),
      init ?? {},
    );
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  rmSync(audioDirectory, { recursive: true, force: true });
});

function openAiCompatibleResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      text,
      segments: [{ start: 0, end: 1, text }],
      language: 'en',
      duration: 1,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('transcription', () => {
  test('rejects a non-audio file before it can reach a configured provider', async () => {
    const textPath = join(audioDirectory, 'not-audio.txt');
    writeFileSync(textPath, 'not audio');

    await expect(
      Effect.runPromise(transcribe(textPath, { provider: 'openai', apiKey: 'openai-test-key' })),
    ).rejects.toThrow('Unsupported audio format');
  });

  test.each([
    {
      name: 'OpenAI',
      provider: 'openai' as const,
      envKey: 'OPENAI_API_KEY',
      apiKey: 'openai-isolation-key',
      endpoint: 'https://api.openai.com/v1/audio/transcriptions',
      transcript: 'OpenAI isolated transcript',
    },
    {
      name: 'Groq',
      provider: 'groq' as const,
      envKey: 'GROQ_API_KEY',
      apiKey: 'groq-isolation-key',
      endpoint: 'https://api.groq.com/openai/v1/audio/transcriptions',
      transcript: 'Groq isolated transcript',
    },
  ])('$name credential is sent only to its configured host', async ({
    provider,
    envKey,
    apiKey,
    endpoint,
    transcript,
  }) => {
    const requests: Array<{ url: string; authorization: string | null }> = [];
    fetchHandler = async (url, init) => {
      requests.push({
        url,
        authorization: new Headers(init.headers).get('Authorization'),
      });
      return openAiCompatibleResponse(transcript);
    };

    const result = await withEnv(
      {
        GROQ_API_KEY: undefined,
        OPENAI_API_KEY: undefined,
        DEEPGRAM_API_KEY: undefined,
        [envKey]: apiKey,
      },
      () => Effect.runPromise(transcribe(audioPath, { provider })),
    );

    expect(requests).toEqual([
      { url: endpoint, authorization: `Bearer ${apiKey}` },
    ]);
    expect(result).toMatchObject({ text: transcript, provider });
  });

  test('Deepgram URL-encodes per-call model/language and returns its detected language', async () => {
    let request:
      | {
          url: string;
          method: string;
          authorization: string | null;
          contentType: string | null;
          body: Buffer;
        }
      | undefined;
    fetchHandler = async (url, init) => {
      request = {
        url,
        method: init.method ?? 'GET',
        authorization: new Headers(init.headers).get('Authorization'),
        contentType: new Headers(init.headers).get('Content-Type'),
        body: Buffer.from(await new Response(init.body).arrayBuffer()),
      };
      return new Response(
        JSON.stringify({
          metadata: { duration: 1.25 },
          results: {
            channels: [
              {
                detected_language: 'fr-CA',
                alternatives: [{ transcript: 'Deepgram isolated transcript' }],
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const model = 'nova-2';
    const language = 'pt-BR';
    const result = await withEnv(
      {
        GROQ_API_KEY: undefined,
        OPENAI_API_KEY: undefined,
        DEEPGRAM_API_KEY: 'deepgram-isolation-key',
      },
      () => Effect.runPromise(transcribe(audioPath, { provider: 'deepgram', model, language })),
    );

    expect(request).toEqual({
      url: `https://api.deepgram.com/v1/listen?${new URLSearchParams({
        model,
        language,
        smart_format: 'true',
      }).toString()}`,
      method: 'POST',
      authorization: 'Token deepgram-isolation-key',
      contentType: 'audio/mpeg',
      body: audioBytes,
    });
    expect(result).toMatchObject({
      text: 'Deepgram isolated transcript',
      language: 'fr-CA',
      duration: 1.25,
      provider: 'deepgram',
    });
  });
});

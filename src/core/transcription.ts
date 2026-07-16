/**
 * Audio transcription service.
 *
 * Default provider: Groq Whisper (fast, cheap, OpenAI-compatible API format).
 * Fallback: OpenAI Whisper if Groq unavailable.
 * For files >25MB: ffmpeg segmentation into <25MB chunks, transcribe each, concatenate.
 */

import { Data, Effect } from 'effect';

export class TranscriptionError extends Data.TaggedError('TranscriptionError')<{
  readonly message: string;
  readonly cause: unknown;
}> {}

import { statSync, readFileSync, rmSync } from 'fs';
import { basename, extname, join } from 'path';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TranscriptionSegment {
  start: number;
  end: number;
  text: string;
  speaker?: string;
}

export interface TranscriptionResult {
  text: string;
  segments: TranscriptionSegment[];
  language: string;
  duration: number;
  provider: string;
}

export interface TranscriptionConfig {
  provider?: 'groq' | 'openai' | 'deepgram';
  apiKey?: string;
  model?: string;
  language?: string;
  diarize?: boolean;
  /** Cancels the provider request without replacing the caller's abort reason. */
  signal?: AbortSignal;
}

/** Provider response failure that never carries request headers or secrets. */
export class TranscriptionProviderError extends Error {
  readonly provider: string;
  readonly status: number;

  constructor(provider: string, status: number) {
    super(`Transcription failed (${provider} ${status})`);
    this.name = 'TranscriptionProviderError';
    this.provider = provider;
    this.status = status;
  }
}

const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25MB

// Supported audio formats
const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.mp4', '.mpeg', '.mpga', '.m4a', '.wav', '.webm', '.ogg', '.flac',
]);

// ---------------------------------------------------------------------------
// Main function
// ---------------------------------------------------------------------------

/**
 * Transcribe an audio file using Groq Whisper (default) or OpenAI Whisper.
 * Files >25MB are segmented with ffmpeg before transcription.
 */
async function transcribeUnsafe(
  audioPath: string,
  config: TranscriptionConfig = {},
): Promise<TranscriptionResult> {
  // Validate file exists and is audio
  const stat = statSync(audioPath);
  const ext = extname(audioPath).toLowerCase();
  if (!AUDIO_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported audio format: ${ext}. Supported: ${[...AUDIO_EXTENSIONS].join(', ')}`);
  }

  // Determine provider and API key
  const provider = config.provider || detectProvider();
  const apiKey = config.apiKey || getApiKey(provider);
  if (!apiKey) {
    const envVar = provider === 'groq'
      ? 'GROQ_API_KEY'
      : provider === 'deepgram'
        ? 'DEEPGRAM_API_KEY'
        : 'OPENAI_API_KEY';
    throw new Error(
      `${provider} API key not set. Set ${envVar} environment variable. ` +
      (provider === 'groq' ? 'Or set OPENAI_API_KEY to use OpenAI Whisper as fallback.' : '')
    );
  }

  // Handle large files via segmentation
  if (stat.size > MAX_FILE_SIZE) {
    return transcribeLargeFile(audioPath, provider, apiKey, config);
  }

  // Single file transcription
  return transcribeFile(audioPath, provider, apiKey, config);
}

// ---------------------------------------------------------------------------
// Provider detection
// ---------------------------------------------------------------------------

function detectProvider(): 'groq' | 'openai' {
  if (process.env.GROQ_API_KEY) return 'groq';
  if (process.env.OPENAI_API_KEY) return 'openai';
  return 'groq'; // default, will fail with clear error if no key
}

function getApiKey(provider: string): string | undefined {
  switch (provider) {
    case 'groq': return process.env.GROQ_API_KEY;
    case 'openai': return process.env.OPENAI_API_KEY;
    case 'deepgram': return process.env.DEEPGRAM_API_KEY;
    default: return undefined;
  }
}

// ---------------------------------------------------------------------------
// Single file transcription
// ---------------------------------------------------------------------------

function audioMimeType(audioPath: string): string {
  switch (extname(audioPath).toLowerCase()) {
    case '.mp3':
    case '.mpeg':
    case '.mpga':
      return 'audio/mpeg';
    case '.mp4':
    case '.m4a':
      return 'audio/mp4';
    case '.wav':
      return 'audio/wav';
    case '.webm':
      return 'audio/webm';
    case '.ogg':
      return 'audio/ogg';
    case '.flac':
      return 'audio/flac';
    default:
      throw new Error(`Unsupported audio format: ${extname(audioPath)}`);
  }
}

async function transcribeDeepgram(
  audioPath: string,
  apiKey: string,
  config: TranscriptionConfig,
): Promise<TranscriptionResult> {
  const query = new URLSearchParams({
    model: config.model || 'nova-3',
    ...(config.language ? { language: config.language } : {}),
    smart_format: 'true',
  });
  // Keep the credential-bearing request pinned to Deepgram's exact HTTPS host.
  // User-controlled model/language values are query components, never URL text.
  const response = await fetch(
    `https://api.deepgram.com/v1/listen?${query.toString()}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Token ${apiKey}`,
        'Content-Type': audioMimeType(audioPath),
      },
      body: readFileSync(audioPath),
      signal: config.signal,
    },
  );
  if (!response.ok) {
    throw new TranscriptionProviderError('deepgram', response.status);
  }

  const data = await response.json() as {
    metadata?: { duration?: unknown };
    results?: {
      channels?: Array<{
        detected_language?: unknown;
        alternatives?: Array<{ transcript?: unknown }>;
      }>;
    };
  };
  const channel = data.results?.channels?.[0];
  const transcript = channel?.alternatives?.[0]?.transcript;
  const detectedLanguage = channel?.detected_language;
  const duration = data.metadata?.duration;
  return {
    text: typeof transcript === 'string' ? transcript : '',
    segments: [],
    language: typeof detectedLanguage === 'string'
      ? detectedLanguage
      : config.language || 'unknown',
    duration: typeof duration === 'number' ? duration : 0,
    provider: 'deepgram',
  };
}

async function transcribeFile(
  audioPath: string,
  provider: string,
  apiKey: string,
  config: TranscriptionConfig,
): Promise<TranscriptionResult> {
  if (provider === 'deepgram') {
    return transcribeDeepgram(audioPath, apiKey, config);
  }

  const model = config.model || (provider === 'groq' ? 'whisper-large-v3' : 'whisper-1');
  const baseUrl = provider === 'groq'
    ? 'https://api.groq.com/openai/v1'
    : 'https://api.openai.com/v1';

  // Groq and OpenAI use the same multipart API format.
  const fileData = readFileSync(audioPath);
  const formData = new FormData();
  formData.append('file', new Blob([fileData]), basename(audioPath));
  formData.append('model', model);
  formData.append('response_format', 'verbose_json');
  if (config.language) formData.append('language', config.language);

  const response = await fetch(`${baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}` },
    body: formData,
    signal: config.signal,
  });

  if (!response.ok) {
    throw new TranscriptionProviderError(provider, response.status);
  }

  const data = await response.json() as {
    text?: unknown;
    segments?: Array<{ start?: unknown; end?: unknown; text?: unknown }>;
    language?: unknown;
    duration?: unknown;
  };

  return {
    text: typeof data.text === 'string' ? data.text : '',
    segments: (data.segments || []).map((segment) => ({
      start: typeof segment.start === 'number' ? segment.start : 0,
      end: typeof segment.end === 'number' ? segment.end : 0,
      text: typeof segment.text === 'string' ? segment.text : '',
    })),
    language: typeof data.language === 'string' ? data.language : config.language || 'unknown',
    duration: typeof data.duration === 'number' ? data.duration : 0,
    provider,
  };
}

// ---------------------------------------------------------------------------
// Large file segmentation
// ---------------------------------------------------------------------------

async function transcribeLargeFile(
  audioPath: string,
  provider: string,
  apiKey: string,
  config: TranscriptionConfig,
): Promise<TranscriptionResult> {
  // Check ffmpeg availability
  const ffmpegAvailable = await checkFfmpeg();
  if (!ffmpegAvailable) {
    throw new Error(
      'File exceeds 25MB and ffmpeg is required for segmentation. ' +
      'Install ffmpeg: brew install ffmpeg (macOS) or apt install ffmpeg (Linux)'
    );
  }

  // Segment into ~20MB chunks (with some overlap for better joining).
  //
  // SECURITY (#245): use execFileSync with argument arrays — never a shell
  // command string. audioPath is interpolated here, and a path containing
  // shell metacharacters (`;`, `$()`, backticks, quotes) would be a command
  // injection if passed through a shell. Argument arrays bypass the shell
  // entirely, so audioPath is always a single literal argv element.
  const { execFileSync } = await import('child_process');
  const tmpDir = execFileSync('mktemp', ['-d']).toString().trim();

  try {
    // Get audio duration
    const durationStr = execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration',
       '-of', 'default=noprint_wrappers=1:nokey=1', audioPath],
      { encoding: 'utf-8' }
    ).trim();
    const totalDuration = parseFloat(durationStr) || 0;

    // Calculate segment length (~20MB per segment, estimate from file size)
    const stat = statSync(audioPath);
    const bytesPerSecond = stat.size / Math.max(totalDuration, 1);
    const segmentSeconds = Math.floor((20 * 1024 * 1024) / bytesPerSecond);

    // Split audio
    const ext = extname(audioPath);
    execFileSync(
      'ffmpeg',
      ['-i', audioPath, '-f', 'segment', '-segment_time', String(segmentSeconds),
       '-c', 'copy', join(tmpDir, `segment_%03d${ext}`)],
      { stdio: 'pipe' }
    );

    // Transcribe each segment
    const { readdirSync } = await import('fs');
    const segments = readdirSync(tmpDir).filter(f => f.startsWith('segment_')).sort();
    const results: TranscriptionResult[] = [];
    let timeOffset = 0;

    for (const seg of segments) {
      const segPath = join(tmpDir, seg);
      const result = await transcribeFile(segPath, provider, apiKey, config);
      // Offset timestamps
      result.segments = result.segments.map(s => ({
        ...s,
        start: s.start + timeOffset,
        end: s.end + timeOffset,
      }));
      results.push(result);
      timeOffset += result.duration;
    }

    // Concatenate results
    return {
      text: results.map(r => r.text).join(' '),
      segments: results.flatMap(r => r.segments),
      language: results[0]?.language || 'unknown',
      duration: timeOffset,
      provider,
    };
  } finally {
    // Cleanup temp directory via fs.rmSync — never a shell remove command (#245).
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

async function checkFfmpeg(): Promise<boolean> {
  try {
    const { execFileSync } = await import('child_process');
    execFileSync('ffmpeg', ['-version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

export const transcribe = Effect.fn('GbrainTranscription.transcribe')(
  function* (audioPath: string, config: TranscriptionConfig = {}) {
    return yield* Effect.tryPromise({
      try: (signal) =>
        transcribeUnsafe(audioPath, {
          ...config,
          signal: config.signal ? AbortSignal.any([config.signal, signal]) : signal,
        }),
      catch: (cause) => new TranscriptionError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
    });
  },
);

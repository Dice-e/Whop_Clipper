import type { MediaProcessorAdapter, TranscriberAdapter } from './interfaces.ts';
import { LocalCliMediaProcessorAdapter, LocalCliTranscriberAdapter } from './localCliAdapter.ts';
import { MockMediaProcessorAdapter, MockTranscriberAdapter } from './mockAdapter.ts';

export function getMediaServices(): {
  mediaProcessor: MediaProcessorAdapter;
  transcriber: TranscriberAdapter;
} {
  const isLocalMode = process.env.WHOP_CLIPPER_MEDIA_MODE === 'local';

  if (isLocalMode) {
    return {
      mediaProcessor: new LocalCliMediaProcessorAdapter(),
      transcriber: new LocalCliTranscriberAdapter(),
    };
  }

  return {
    mediaProcessor: new MockMediaProcessorAdapter(),
    transcriber: new MockTranscriberAdapter(),
  };
}

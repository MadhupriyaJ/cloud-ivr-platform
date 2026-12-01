import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIST = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist')).href;
const {
  buildAzureRealtimeConnection,
  buildSessionUpdate,
  buildResponseCreate,
  classifyRealtimeEvent,
  turnDetectionFor,
  AssistantPlayback,
  RealtimeToolRunner,
} = await import(`${DIST}/modules/realtime/azure-realtime.js`);

const saved = { ...process.env };
function withEnv(env, fn) {
  Object.assign(process.env, env);
  try {
    return fn();
  } finally {
    for (const key of Object.keys(env)) {
      if (key in saved) process.env[key] = saved[key];
      else delete process.env[key];
    }
  }
}

// GA endpoint: /openai/v1/realtime?model=..., api-key header, no preview header or api-version.
withEnv(
  {
    AZURE_OPENAI_ENDPOINT: 'https://my-res.openai.azure.com/',
    AZURE_OPENAI_API_KEY: 'k',
    AZURE_OPENAI_DEPLOYMENT: 'gpt-realtime-mini',
    AZURE_OPENAI_API_VERSION: '2024-10-01-preview',
  },
  () => {
    const { url, headers } = buildAzureRealtimeConnection();
    assert.equal(url, 'wss://my-res.openai.azure.com/openai/v1/realtime?model=gpt-realtime-mini');
    assert.ok(!url.includes('api-version'));
    assert.deepEqual(headers, { 'api-key': 'k' });
  },
);
withEnv({ AZURE_OPENAI_ENDPOINT: '', AZURE_OPENAI_API_KEY: '', AZURE_OPENAI_DEPLOYMENT: '' }, () => {
  assert.throws(() => buildAzureRealtimeConnection(), /configuration missing/);
});
console.log('OK GA realtime URL and headers');

// GA session.update shape.
const phone = buildSessionUpdate({
  codec: 'g711_ulaw',
  voice: 'alloy',
  instructions: 'be brief',
  turnDetection: { type: 'server_vad', threshold: 0.5, silenceDurationMs: 300, prefixPaddingMs: 200 },
  transcriptionPrompt: 'Doctors: Dr. Arunachalam.',
  tools: [{ type: 'function', name: 'escalate_to_human', description: 'x', parameters: { type: 'object' } }],
}).session;
assert.equal(phone.type, 'realtime');
assert.deepEqual(phone.output_modalities, ['audio']);
assert.deepEqual(phone.audio.input.format, { type: 'audio/pcmu' });
assert.deepEqual(phone.audio.output.format, { type: 'audio/pcmu' });
assert.equal(phone.audio.output.voice, 'alloy');
assert.equal(phone.audio.input.turn_detection.type, 'server_vad');
assert.equal(phone.audio.input.turn_detection.silence_duration_ms, 300);
assert.equal(phone.audio.input.turn_detection.interrupt_response, true, 'barge-in on');
assert.equal(phone.audio.input.turn_detection.create_response, true);
assert.equal(phone.audio.input.transcription.prompt, 'Doctors: Dr. Arunachalam.');
assert.deepEqual(phone.audio.input.noise_reduction, { type: 'near_field' });
assert.equal(phone.tool_choice, 'auto');
for (const legacy of ['modalities', 'temperature', 'input_audio_format', 'voice', 'turn_detection']) {
  assert.ok(!(legacy in phone), `preview-only field "${legacy}" must not be sent`);
}
const web = buildSessionUpdate({
  codec: 'pcm16',
  instructions: 'x',
  turnDetection: { type: 'semantic_vad', eagerness: 'auto' },
}).session;
assert.deepEqual(web.audio.input.format, { type: 'audio/pcm', rate: 24000 });
assert.ok(!('tools' in web));
assert.deepEqual(web.audio.input.turn_detection, {
  type: 'semantic_vad',
  eagerness: 'auto',
  create_response: true,
  interrupt_response: true,
});
assert.ok(!('prompt' in web.audio.input.transcription));
withEnv({ IVR_NOISE_REDUCTION: 'off' }, () => {
  const quiet = buildSessionUpdate({ codec: 'pcm16', instructions: 'x', turnDetection: turnDetectionFor('browser') });
  assert.ok(!('noise_reduction' in quiet.session.audio.input));
});
assert.deepEqual(buildResponseCreate('hi'), { type: 'response.create', response: { instructions: 'hi' } });
console.log('OK GA session.update shape');

// Both GA and preview event names are understood.
assert.equal(classifyRealtimeEvent('response.output_audio.delta'), 'assistant_audio');
assert.equal(classifyRealtimeEvent('response.audio.delta'), 'assistant_audio');
assert.equal(classifyRealtimeEvent('response.output_audio_transcript.delta'), 'assistant_text');
assert.equal(classifyRealtimeEvent('response.audio_transcript.delta'), 'assistant_text');
assert.equal(classifyRealtimeEvent('conversation.item.input_audio_transcription.completed'), 'caller_transcript');
assert.equal(classifyRealtimeEvent('response.function_call_arguments.done'), 'function_call');
assert.equal(classifyRealtimeEvent('session.created'), 'other');
assert.equal(classifyRealtimeEvent(undefined), 'other');
assert.equal(classifyRealtimeEvent('conversation.item.input_audio_transcription.delta'), 'caller_transcript_delta');
assert.equal(classifyRealtimeEvent('conversation.item.input_audio_transcription.failed'), 'caller_transcript_failed');
assert.equal(classifyRealtimeEvent('input_audio_buffer.speech_started'), 'caller_speech_started');
console.log('OK realtime event classification');

// Turn detection: semantic by default, server_vad on request, per channel.
withEnv({ IVR_TURN_DETECTION: '', IVR_VAD_EAGERNESS: '' }, () => {
  assert.deepEqual(turnDetectionFor('browser'), { type: 'semantic_vad', eagerness: 'auto' });
});
withEnv({ IVR_VAD_EAGERNESS: 'low' }, () => assert.equal(turnDetectionFor('phone').eagerness, 'low'));
withEnv({ IVR_VAD_EAGERNESS: 'nonsense' }, () => assert.equal(turnDetectionFor('phone').eagerness, 'auto'));
withEnv({ IVR_TURN_DETECTION: 'server_vad' }, () => {
  const turn = turnDetectionFor('phone');
  assert.equal(turn.type, 'server_vad');
  assert.ok(turn.silenceDurationMs >= 500, 'long enough not to cut callers off mid-number');
});
console.log('OK turn detection settings');

// Barge-in: the reply is cut at what the caller heard, never beyond what was sent.
{
  const playback = new AssistantPlayback(48); // 24 kHz PCM16
  const oneSecond = Buffer.alloc(48000).toString('base64');
  assert.equal(playback.onAudioDelta('item_A', oneSecond), true, 'first delta starts the item');
  assert.equal(playback.onAudioDelta('item_A', oneSecond), false);
  assert.deepEqual(playback.interrupt(1200, 'item_A'), {
    type: 'conversation.item.truncate',
    item_id: 'item_A',
    content_index: 0,
    audio_end_ms: 1200,
  });
  assert.equal(playback.currentItemId, null, 'cleared after interruption');

  playback.onAudioDelta('item_B', oneSecond);
  assert.equal(playback.interrupt(5000, 'item_B'), null, 'fully heard: nothing to cut');
  playback.onAudioDelta('item_C', oneSecond);
  assert.equal(playback.interrupt(300, 'item_OLD'), null, 'report for another item is ignored');
  assert.equal(playback.currentItemId, 'item_C');

  const phonePlayback = new AssistantPlayback(8); // 8 kHz μ-law
  phonePlayback.onAudioDelta('item_P', Buffer.alloc(8000).toString('base64'));
  assert.equal(phonePlayback.interrupt(250).audio_end_ms, 250);
}
console.log('OK barge-in truncation');

// A tool call that finishes after the caller interrupted gets no follow-up:
// the caller's new turn already has its own response.
{
  const sent = [];
  let release;
  const runner = new RealtimeToolRunner(
    (event) => sent.push(event.type === 'response.create' ? 'response.create' : 'output'),
    () => new Promise((done) => (release = () => done({ ok: true }))),
  );
  runner.onResponseCreated();
  const call = runner.onFunctionCall({ name: 'find_doctors', call_id: 'c1', arguments: '{}' });
  runner.onCallerInterrupted();
  runner.onResponseDone(); // the interrupted response ends
  release();
  await call;
  assert.deepEqual(sent, ['output'], 'result delivered, no extra response.create');

  // Calls made after the interruption follow up normally.
  runner.onResponseCreated();
  const next = runner.onFunctionCall({ name: 'find_doctors', call_id: 'c2', arguments: '{}' });
  runner.onResponseDone();
  release();
  await next;
  assert.deepEqual(sent, ['output', 'output', 'response.create']);
}
console.log('OK tool follow-up after barge-in');

console.log('All Azure realtime protocol checks passed.');

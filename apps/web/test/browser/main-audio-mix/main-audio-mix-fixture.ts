import { AudioGraph } from '../../../src/features/audio/runtime/audioGraph';

const result = document.querySelector<HTMLPreElement>('#result')!;
const start = document.querySelector<HTMLButtonElement>('#start')!;
const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function measure(
  [leftAnalyser, rightAnalyser, monoAnalyser]: readonly [AnalyserNode, AnalyserNode, AnalyserNode],
  settlingMs = 450,
) {
  function channel(analyser: AnalyserNode) {
    return {
      analyser,
      samples: new Float32Array(analyser.fftSize),
      peak: 0,
      clipped: 0,
      sumSquares: 0,
    };
  }
  const channels = [channel(leftAnalyser), channel(rightAnalyser), channel(monoAnalyser)] as const;
  const [left, right, mono] = channels;
  await wait(settlingMs);
  // Overlap successive sample windows at the expected polling cadence.
  const windows = 12;
  for (let index = 0; index < windows; index++) {
    for (const entry of channels) {
      entry.analyser.getFloatTimeDomainData(entry.samples);
      for (const sample of entry.samples) {
        const amplitude = Math.abs(sample);
        entry.peak = Math.max(entry.peak, amplitude);
        if (amplitude >= 1) entry.clipped++;
        entry.sumSquares += sample * sample;
      }
    }
    await wait(20);
  }
  const meanSquare =
    (left.sumSquares + right.sumSquares) / (windows * (left.samples.length + right.samples.length));
  return {
    rmsDbFS: Number((10 * Math.log10(meanSquare)).toFixed(2)),
    peak: Math.max(left.peak, right.peak),
    left: { peak: left.peak, clipped: left.clipped },
    right: { peak: right.peak, clipped: right.clipped },
    monoPeak: mono.peak,
  };
}

async function run() {
  const context = new AudioContext({ sampleRate: 48_000 });
  const stereoTap = new GainNode(context, { channelCount: 2, channelCountMode: 'explicit' });
  const splitter = context.createChannelSplitter(2);
  const left = new AnalyserNode(context, { fftSize: 4096 });
  const right = new AnalyserNode(context, { fftSize: 4096 });
  // A direct analyser downmixes to mono. Keep it only as the cancellation control.
  const mono = new AnalyserNode(context, { fftSize: 4096 });
  const analysers = [left, right, mono] as const;
  const silentOutput = context.createGain();
  silentOutput.gain.value = 0;
  stereoTap.connect(splitter);
  splitter.connect(left, 0);
  splitter.connect(right, 1);
  stereoTap.connect(mono);
  for (const analyser of analysers) analyser.connect(silentOutput);
  silentOutput.connect(context.destination);
  // Intercept the actual production graph's final output once for measurement.
  // No sound is sent to physical hardware by this fixture.
  Object.defineProperty(context, 'destination', { value: stereoTap });
  const graph = new AudioGraph(
    () => {},
    () => context,
  );
  function createSource(frequency: number) {
    const tone = context.createOscillator();
    const level = context.createGain();
    const rightChannel = context.createGain();
    const stereo = context.createChannelMerger(2);
    const destination = context.createMediaStreamDestination();
    const track = destination.stream.getAudioTracks()[0]!;
    tone.frequency.value = frequency;
    level.gain.value = 0;
    tone.connect(level);
    level.connect(stereo, 0, 0);
    level.connect(rightChannel).connect(stereo, 0, 1);
    stereo.connect(destination);
    tone.start();
    return { tone, level, rightChannel, track };
  }
  const sources = [
    createSource(330),
    createSource(440),
    createSource(550),
    createSource(660),
    createSource(880),
  ] as const;
  const [lead, second, third, fourth, screen] = sources;
  screen.rightChannel.gain.value = -1;
  try {
    await context.resume();
    lead.level.gain.value = 0.2;
    graph.attach(lead.track);
    const one = await measure(analysers);
    const detachSecond = graph.attach(second.track);
    const two = await measure(analysers);
    const detachThird = graph.attach(third.track);
    const detachFourth = graph.attach(fourth.track);
    const four = await measure(analysers);

    second.level.gain.value = 0.2;
    const overlap = await measure(analysers);
    screen.level.gain.value = 0.2;
    const detachScreen = graph.attach(screen.track);
    const screenAudio = await measure(analysers);

    for (const { level } of sources) level.gain.value = 0.95;
    const overloadOnset = await measure(analysers, 0);
    const overload = await measure(analysers);
    // All five stereo streams now carry opposite-polarity L/R, including SCREEN_AUDIO.
    for (const { rightChannel } of sources) rightChannel.gain.value = -1;
    const oppositePhase = await measure(analysers);
    detachScreen();
    detachFourth();
    detachThird();
    detachSecond();
    lead.level.gain.value = 0.2;
    lead.rightChannel.gain.value = 1;
    const afterDetach = await measure(analysers, 900);
    const measurements = {
      one,
      two,
      four,
      overlap,
      screenAudio,
      overloadOnset,
      overload,
      oppositePhase,
      afterDetach,
    };
    const checks = {
      silentTracks: [two, four].every(({ rmsDbFS }) => Math.abs(rmsDbFS - one.rmsDbFS) < 0.5),
      afterDetach: Math.abs(afterDetach.rmsDbFS - one.rmsDbFS) < 0.5,
      overlappingAudio: overlap.rmsDbFS > one.rmsDbFS && screenAudio.rmsDbFS > overlap.rmsDbFS,
      capturesOppositePhase:
        oppositePhase.monoPeak < 0.001 &&
        oppositePhase.left.peak > 0.1 &&
        oppositePhase.right.peak > 0.1,
      headroom: Object.values(measurements).every(
        ({ peak, left, right }) => peak < 0.9 && left.clipped === 0 && right.clipped === 0,
      ),
    };
    return {
      browser: navigator.userAgent,
      sampleRate: context.sampleRate,
      ...measurements,
      checks,
    };
  } finally {
    for (const { tone, track } of sources) {
      tone.stop();
      track.stop();
    }
    graph.dispose();
  }
}

function startProbe() {
  start.disabled = true;
  void run().then(
    (measurements) => {
      result.textContent = JSON.stringify(measurements, null, 2);
    },
    (error: unknown) => {
      result.textContent = String(error);
    },
  );
}

start.addEventListener('click', startProbe, { once: true });
if (new URLSearchParams(location.search).has('auto')) startProbe();

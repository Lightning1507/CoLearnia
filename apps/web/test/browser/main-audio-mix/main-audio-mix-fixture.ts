import { AudioGraph } from '../../../src/features/audio/runtime/audioGraph';

const result = document.querySelector<HTMLPreElement>('#result')!;
const start = document.querySelector<HTMLButtonElement>('#start')!;
const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function measure(analyser: AnalyserNode, settlingMs = 450) {
  const samples = new Float32Array(analyser.fftSize);
  let peak = 0;
  let clipped = 0;
  let sumSquares = 0;
  await wait(settlingMs);
  // Each window overlaps the previous one, so the peak also covers the gaps between reads.
  const windows = 12;
  for (let index = 0; index < windows; index++) {
    analyser.getFloatTimeDomainData(samples);
    for (const sample of samples) {
      const amplitude = Math.abs(sample);
      peak = Math.max(peak, amplitude);
      if (amplitude >= 1) clipped++;
      sumSquares += sample * sample;
    }
    await wait(20);
  }
  const rms = Math.sqrt(sumSquares / (windows * samples.length));
  return {
    rmsDbFS: Number((20 * Math.log10(rms)).toFixed(2)),
    peak: Number(peak.toFixed(4)),
    clipped,
  };
}

async function run() {
  const context = new AudioContext({ sampleRate: 48_000 });
  const analyser = context.createAnalyser();
  analyser.fftSize = 4096;
  const silentOutput = context.createGain();
  silentOutput.gain.value = 0;
  analyser.connect(silentOutput).connect(context.destination);
  // Intercept the actual production graph's final output once for measurement.
  // No sound is sent to physical hardware by this fixture.
  Object.defineProperty(context, 'destination', { value: analyser });
  const graph = new AudioGraph(
    () => {},
    () => context,
  );
  function createSource(frequency: number) {
    const tone = context.createOscillator();
    const level = context.createGain();
    const destination = context.createMediaStreamDestination();
    const track = destination.stream.getAudioTracks()[0]!;
    tone.frequency.value = frequency;
    level.gain.value = 0;
    tone.connect(level).connect(destination);
    tone.start();
    return { tone, level, track };
  }
  const sources = [
    createSource(330),
    createSource(440),
    createSource(550),
    createSource(660),
    createSource(880),
  ] as const;
  const [lead, second, third, fourth, screen] = sources;
  try {
    await context.resume();
    lead.level.gain.value = 0.2;
    graph.attach(lead.track);
    const one = await measure(analyser);
    const detachSecond = graph.attach(second.track);
    const two = await measure(analyser);
    const detachThird = graph.attach(third.track);
    const detachFourth = graph.attach(fourth.track);
    const four = await measure(analyser);

    second.level.gain.value = 0.2;
    const overlap = await measure(analyser);
    screen.level.gain.value = 0.2;
    const detachScreen = graph.attach(screen.track);
    const screenAudio = await measure(analyser);

    for (const { level } of sources) level.gain.value = 0.95;
    const overloadOnset = await measure(analyser, 0);
    const overload = await measure(analyser);
    detachScreen();
    detachFourth();
    detachThird();
    detachSecond();
    lead.level.gain.value = 0.2;
    const afterDetach = await measure(analyser, 900);
    const measurements = {
      one,
      two,
      four,
      overlap,
      screenAudio,
      overloadOnset,
      overload,
      afterDetach,
    };
    const checks = {
      silentTracks: [two, four].every(({ rmsDbFS }) => Math.abs(rmsDbFS - one.rmsDbFS) < 0.5),
      afterDetach: Math.abs(afterDetach.rmsDbFS - one.rmsDbFS) < 0.5,
      overlappingAudio: overlap.rmsDbFS > one.rmsDbFS && screenAudio.rmsDbFS > overlap.rmsDbFS,
      headroom: Object.values(measurements).every(
        ({ peak, clipped }) => peak < 0.9 && clipped === 0,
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

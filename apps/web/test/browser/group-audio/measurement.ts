export const NativeAudioContext = window.AudioContext;
let analyser: AnalyserNode | undefined;
export const getAnalyser = () => analyser;
export class MeasuredContext extends NativeAudioContext {
  constructor() {
    super();
    const tap = this.createGain();
    analyser = this.createAnalyser();
    analyser.fftSize = 8192;
    analyser.smoothingTimeConstant = 0;
    const silent = this.createGain();
    silent.gain.value = 0;
    tap.connect(analyser);
    analyser.connect(silent).connect(this.destination);
    Object.defineProperty(this, 'destination', { value: tap });
  }
}

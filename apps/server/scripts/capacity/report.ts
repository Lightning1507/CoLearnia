import { capacitySloMs } from './config.js';
import type { Measurements } from './measure.js';

type Summary = ReturnType<Measurements['summary']>;
export function hasSteadyTelemetry(expectedSamples: number, actualSamples: number) {
  return expectedSamples < 3 || actualSamples >= Math.ceil(expectedSamples * 0.9);
}
export function evaluateRun(input: {
  workload: Summary;
  probes?: Summary;
  invariants?: Record<string, number | boolean>;
  cleanup: { database: boolean; server: boolean };
  aborted: boolean;
  profile: string;
}) {
  const invariantFailures = Object.entries(input.invariants ?? {})
    .filter(([key, value]) => key !== 'unconfirmedCommitted' && Boolean(value))
    .map(([key]) => key);
  const failures = Object.entries(input.workload)
    .filter(
      ([, metric]) =>
        (metric.errorRate !== null && metric.errorRate > 0.01) ||
        metric.outcomes.generator_drop > 0 ||
        metric.slo === 'FAIL',
    )
    .map(([name]) => name);
  const insufficient = Object.entries(input.workload)
    .filter(([, metric]) => metric.slo === 'INSUFFICIENT_SAMPLES')
    .map(([name]) => name);
  const interrupted = input.aborted || !input.cleanup.database || !input.cleanup.server;
  const failedProbes = Object.entries(input.probes ?? {})
    .filter(
      ([, metric]) =>
        metric.outcomes.error > 0 || metric.outcomes.generator_drop > 0 || metric.slo === 'FAIL',
    )
    .map(([name]) => name);
  const status =
    interrupted || invariantFailures.length || failures.length || failedProbes.length
      ? 'FAIL'
      : input.profile === 'login-burst'
        ? 'POLICY_OBSERVED'
        : !Object.keys(input.workload).length || insufficient.length
          ? 'INSUFFICIENT_SAMPLES'
          : 'PASS_CONTROL_ONLY';
  return {
    status,
    capacityQualified: false,
    invariantFailures,
    failedOperations: failures,
    failedProbes,
    insufficientOperations: insufficient,
    reason: 'Local control-plane harness only; no media/combined-load/capacity certification',
    thresholds: { p95Ms: capacitySloMs, errorRate: 0.01, minimumSamplesPerOperation: 20 },
  };
}
export function markdownReport(report: {
  runId: string;
  config: unknown;
  source: unknown;
  evaluation: { status: string; capacityQualified: boolean };
  cleanup: unknown;
  results: { workload: Summary };
  coverage: unknown;
  telemetry: unknown;
  failure?: string;
}) {
  const rows = Object.entries(report.results.workload).map(
    ([name, item]) =>
      '| ' +
      [
        name,
        item.attempts,
        item.outcomes.ok,
        item.outcomes.error,
        item.outcomes.expected_rejection,
        item.latencySloMs.p95?.toFixed(2) ?? 'n/a',
        item.targetMs ?? 'n/a',
        item.slo,
      ].join(' | ') +
      ' |',
  );
  return [
    '# CoLearnia local CAP-01/02',
    '',
    'Run: ' + report.runId,
    '',
    'Status: **' + report.evaluation.status + '**. Capacity qualified: **false**.',
    '',
    'Không phải kết quả staging, browser/RTP, R2, 25/50 người hoặc tải kết hợp.',
    '',
    ...(report.failure ? ['Failure: ' + report.failure, ''] : []),
    '| Operation | Attempts | OK | Errors | Expected rejects | p95 SLO ms | Target ms | SLO |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
    ...rows,
    '',
    'Latency tính cả thời gian trễ từ lịch dispatch; lỗi/timeout/drop được giữ trong mẫu và bộ đếm. Expected rejection có phân phối riêng, không tăng số mẫu hoặc làm giảm p95 SLO. Không dùng optimistic paint làm ACK.',
    '',
    '## Manifest, coverage và cleanup',
    '',
    'Xem report.json cho source/config, probe, invariants, số đo DB và server/generator theo thời gian. Không chứa cookie/token/password/nội dung tin.',
    '',
    'Config: ' + JSON.stringify(report.config),
    '',
    'Source: ' + JSON.stringify(report.source),
    '',
    'Cleanup: ' + JSON.stringify(report.cleanup),
    '',
    'Coverage: ' + JSON.stringify(report.coverage),
    '',
    'Telemetry: ' + JSON.stringify(report.telemetry),
    '',
  ].join('\n');
}

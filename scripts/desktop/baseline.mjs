function metrics(sample) {
  const { enabledMs, readyMs, heapBytes } = sample;
  const heapGrowth = heapBytes.peak - heapBytes.before;
  if (![enabledMs, readyMs, heapGrowth].every(value => Number.isFinite(value) && value > 0)
      || readyMs < enabledMs) throw new Error('Invalid desktop measurement');
  return { enabledMs, readyMs, heapGrowth };
}

function summarize(samples, measure = metrics) {
  if (!samples.length) throw new Error('No desktop samples');
  const rows = samples.map(measure);
  const summary = {};
  for (const key of Object.keys(rows[0])) {
    const values = rows.map(row => row[key]).sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    summary[key] = (values[mid] + values[values.length - 1 - mid]) / 2;
  }
  return summary;
}

export function compare(samples, baseline) {
  const reference = summarize(baseline);
  const summary = summarize(samples);
  const warnings = Object.keys(reference).filter(key => summary[key] > reference[key] * 1.25);
  return { ...summary, warnings };
}

function mixedMetrics(sample) {
  const { rounds, before, histories, turns } = sample;
  if (!sample.done || histories !== 12 || turns !== 100 || rounds?.length !== 3 ||
      !Number.isFinite(before) || before <= 0) throw new Error('Invalid mixed desktop workload');
  for (const round of rounds) {
    if (round.retained !== 6 || round.evicted !== histories - 3 ||
        ![round.peak, round.unloaded, round.collected].every(value => Number.isFinite(value) && value > 0)) {
      throw new Error('Invalid mixed desktop round');
    }
  }
  return {
    sampledGrowth: Math.max(...rounds.map(round => round.peak)) - before,
    unloadedGrowth: rounds.at(-1).unloaded - before,
    retainedBytes: rounds.at(-1).collected - before,
    reloadDelta: rounds.at(-1).collected - rounds[0].collected,
  };
}

export function compareMixed(samples, baseline) {
  const reference = summarize(baseline, mixedMetrics);
  const summary = summarize(samples, mixedMetrics);
  // The reload delta can be small or negative even when total heap usage is large.
  const warnings = Object.keys(reference).filter(key =>
    summary[key] - reference[key] > Math.max(1024 * 1024, Math.abs(reference[key]) * 0.25));
  return { ...summary, warnings };
}

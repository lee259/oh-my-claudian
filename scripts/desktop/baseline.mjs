function metrics(sample) {
  const { enabledMs, readyMs, heapBytes } = sample;
  const heapGrowth = heapBytes.peak - heapBytes.before;
  if (![enabledMs, readyMs, heapGrowth].every(value => Number.isFinite(value) && value > 0)
      || readyMs < enabledMs) throw new Error('Invalid desktop measurement');
  return { enabledMs, readyMs, heapGrowth };
}

function summarize(samples) {
  if (!samples.length) throw new Error('No desktop samples');
  const rows = samples.map(metrics);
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

function inventory(suite) {
  return suite.assertionResults.map(({ fullName, status }) =>
    JSON.stringify([fullName, status === 'failed' ? 'passed' : status])).sort();
}

/** Require a specific assertion to fail, without counting infrastructure or unrelated failures. */
export function verifyMutation(baseline, result, witness) {
  if (JSON.stringify(inventory(baseline)) !== JSON.stringify(inventory(result))) {
    throw new Error('Mutation changed test selection: ' + witness);
  }
  const matches = baseline.assertionResults.filter(item => item.fullName.includes(witness));
  if (matches.length !== 1 || matches[0].status !== 'passed') {
    throw new Error('Missing or ambiguous baseline witness: ' + witness);
  }
  const failures = result.assertionResults.filter(item => item.status === 'failed');
  if (failures.some(item => !item.failureMessages.length ||
      item.failureMessages.some(message => /exceeded timeout|worker process|SIGSEGV/i.test(message)))) {
    throw new Error('Unreliable mutation result: ' + witness);
  }
  const detected = failures.find(item => item.fullName === matches[0].fullName);
  if (!detected) throw new Error('Mutant survived its targeted test: ' + witness);
  if (!detected.failureMessages.some(message => /expect\(/.test(message))) {
    throw new Error('Unreliable failure without a Jest assertion: ' + witness);
  }
  return detected.fullName;
}

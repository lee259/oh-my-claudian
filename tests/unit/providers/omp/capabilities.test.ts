import { OMP_PROVIDER_CAPABILITIES } from '@/providers/omp/capabilities';

it('vetoes streaming side chats without disabling existing idle fork actions', () => {
  expect(OMP_PROVIDER_CAPABILITIES.supportsForkDuringTurn).toBe(false);
  expect(OMP_PROVIDER_CAPABILITIES.supportsFork).toBe(true);
});

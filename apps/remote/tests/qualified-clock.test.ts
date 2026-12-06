import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeLocalBootDeadline,
  createFakeQualifiedClock,
  createLinuxQualifiedClock,
  deadlineHolds,
  isQualifiedSample,
  maxUtcErrorMs,
  samplesContinuous,
  utcUpper,
} from '../src/server/qualified-clock.ts';
import type { QualifiedClockSample } from '../src/server/qualified-clock.ts';

const at = (bootTimeMs: number, utcMs: number, bound = 100): QualifiedClockSample =>
  ({ bootTimeMs, utcMs, utcErrorBoundMs: bound });

test('SAT-04: a qualified sample requires finite values and a bound within MAX_UTC_ERROR_MS', () => {
  assert.equal(isQualifiedSample(at(1_000, 2_000, 100)), true);
  assert.equal(isQualifiedSample(at(1_000, 2_000, maxUtcErrorMs)), true);
  assert.equal(isQualifiedSample(at(1_000, 2_000, maxUtcErrorMs + 1)), false);
  assert.equal(isQualifiedSample({ bootTimeMs: Number.NaN, utcMs: 1, utcErrorBoundMs: 1 }), false);
  assert.equal(isQualifiedSample(null), false);
});

test('SAT-04: the local boot deadline is conservative — rate guard, read guard, UTC upper bound', () => {
  const sample = at(10_000, 1_000_000, 250);
  const deadline = 1_000_000 + 60_000; // D
  const local = computeLocalBootDeadline(sample, deadline);
  // floor((60_000 - 250) * 0.998) - 20 = floor(59_750 * 0.998) - 20 = 59_630 - 20
  assert.equal(local, 10_000 + 59_630 - 20);
  assert.ok(local < sample.bootTimeMs + (deadline - utcUpper(sample)), 'never looser than the UTC upper bound');
  // A deadline already behind the UTC upper bound collapses to the boot time.
  assert.equal(computeLocalBootDeadline(sample, 1_000_000), 10_000);
});

test('SAT-04: a lease holds only while BOTH the UTC upper bound and the boot-time deadline hold', () => {
  const sample = at(10_000, 1_000_000, 250);
  const deadline = 1_060_000;
  const local = computeLocalBootDeadline(sample, deadline);
  assert.equal(deadlineHolds(sample, local, deadline), true);
  // A 4 s suspend advances boot time through suspend: after resume the boot-time check fires.
  const resumed = at(10_000 + 70_000, 1_070_000, 250);
  assert.equal(deadlineHolds(resumed, local, deadline), false);
  // UTC upper bound past the deadline also fails even if boot time has room.
  const skewed = at(10_000, 1_060_100, 250);
  assert.equal(deadlineHolds(skewed, local, deadline), false);
  // A later sample never extends an installed deadline: the installed value is compared, not recomputed.
  assert.equal(deadlineHolds(at(10_000, 1_059_000, 0), local, deadline), true);
});

test('SAT-04: continuity rejects boot regression and UTC/boot discontinuities outside the bounds', () => {
  const base = at(10_000, 1_000_000, 250);
  assert.equal(samplesContinuous(base, at(12_000, 1_002_000, 250)), true, 'steady 2 s tick');
  // A 4 s suspend: boot and UTC both advance 4 s — continuous.
  assert.equal(samplesContinuous(base, at(14_000, 1_004_000, 250)), true, 'suspend is continuous');
  // Boot-time regression (kexec/odd virtualization) is uncertainty.
  assert.equal(samplesContinuous(base, at(9_000, 1_001_000, 250)), false);
  // A forward UTC jump beyond uncertainty + rate guard is a discontinuity.
  assert.equal(samplesContinuous(base, at(12_000, 1_010_000, 250)), false);
  // A backward UTC jump is a discontinuity too.
  assert.equal(samplesContinuous(base, at(12_000, 990_000, 250)), false);
  // Unqualified samples break continuity.
  assert.equal(samplesContinuous(base, null as unknown as QualifiedClockSample), false);
});

test('SAT-04: the Linux adapter refuses when the clocksource is unknown or the bound exceeds the limit', () => {
  const good = createLinuxQualifiedClock({
    readBootMs: () => 5_000, readClockSource: () => 'acpi_pm', now: () => 1_700_000_000_000,
  });
  assert.deepEqual(good.sample(), { bootTimeMs: 5_000, utcMs: 1_700_000_000_000, utcErrorBoundMs: maxUtcErrorMs });
  const badSource = createLinuxQualifiedClock({
    readBootMs: () => 5_000, readClockSource: () => 'tsc', now: () => 1_700_000_000_000,
  });
  assert.equal(badSource.sample(), null, 'tsc alone proves nothing about sync');
  const noSource = createLinuxQualifiedClock({
    readBootMs: () => 5_000, readClockSource: () => null, now: () => 1_700_000_000_000,
  });
  assert.equal(noSource.sample(), null);
  const noBoot = createLinuxQualifiedClock({
    readBootMs: () => null, readClockSource: () => 'hpet', now: () => 1_700_000_000_000,
  });
  assert.equal(noBoot.sample(), null, 'no CLOCK_BOOTTIME — no qualified sample');
  const verified = createLinuxQualifiedClock({
    readBootMs: () => 5_000, readClockSource: () => null, now: () => 1_700_000_000_000,
    verifiedUtcErrorBoundMs: 250,
  });
  assert.ok(verified.sample() !== null, 'an operator-verified bound qualifies the sample');
  const verifiedTooLarge = createLinuxQualifiedClock({
    readBootMs: () => 5_000, readClockSource: () => null, now: () => 1_700_000_000_000,
    verifiedUtcErrorBoundMs: maxUtcErrorMs + 1,
  });
  assert.equal(verifiedTooLarge.sample(), null);
});

test('SAT-04: the fake clock drives scripted samples and then reports unqualified', () => {
  const clock = createFakeQualifiedClock([at(1, 2, 10)]);
  assert.deepEqual(clock.sample(), at(1, 2, 10));
  assert.equal(clock.sample(), null);
  clock.push(at(3, 4, 10));
  assert.deepEqual(clock.sample(), at(3, 4, 10));
});

import { test, expect } from '@playwright/test';

test('passes', async () => {
  expect(1).toBe(1);
});

test('plain assertion', async () => {
  expect(1500).toBe(1501);
});

test('soft assertions', async () => {
  expect.soft(1).toBe(2);
  expect.soft('a').toBe('b');
});

test('failing step', async () => {
  await test.step('submit form', async () => {
    throw new Error('step exploded');
  });
});

test('flaky', async ({}, testInfo) => {
  if (testInfo.retry === 0) throw new Error('ECONNRESET on first attempt');
});

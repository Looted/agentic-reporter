import { test, expect } from '@playwright/test';

// Fails the same way in every project and on every attempt.
test('same everywhere', async () => {
  expect('actual').toBe('expected');
});

// Fails differently on each attempt.
test('different each time', async ({}, testInfo) => {
  throw new Error(`attempt ${testInfo.retry} failed`);
});

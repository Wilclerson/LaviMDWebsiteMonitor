import { expect, test } from '@playwright/test';
import { isAllowedPaymentHost } from '../../helpers/env';

/**
 * The payment-domain allowlist is a security control: it is what stops a
 * hijacked or misconfigured redirect being accepted as a normal handoff.
 * The store's processor rotates its checkout domain, so the list has to admit
 * several hosts without admitting everything.
 */
const allowed = ['driftwellsupply.art', 'pay.processor.com'];

test.describe('isAllowedPaymentHost', () => {
  test('accepts an exact listed host', () => {
    expect(isAllowedPaymentHost('driftwellsupply.art', allowed)).toBe(true);
  });

  test('accepts a subdomain of a listed host', () => {
    expect(isAllowedPaymentHost('checkout.driftwellsupply.art', allowed)).toBe(true);
  });

  test('accepts any host in the list, not just the first', () => {
    expect(isAllowedPaymentHost('pay.processor.com', allowed)).toBe(true);
  });

  test('is case-insensitive', () => {
    expect(isAllowedPaymentHost('DriftwellSupply.ART', allowed)).toBe(true);
  });

  test('rejects an unlisted host', () => {
    expect(isAllowedPaymentHost('evil.example.com', allowed)).toBe(false);
  });

  /*
   * The important one. A suffix match without the dot boundary would accept
   * `notdriftwellsupply.art` — a domain an attacker can register.
   */
  test('rejects a host that merely ends with the domain string', () => {
    expect(isAllowedPaymentHost('notdriftwellsupply.art', allowed)).toBe(false);
  });

  test('rejects a lookalike that embeds the domain elsewhere', () => {
    expect(isAllowedPaymentHost('driftwellsupply.art.evil.com', allowed)).toBe(false);
  });

  test('rejects everything when the allowlist is empty', () => {
    expect(isAllowedPaymentHost('driftwellsupply.art', [])).toBe(false);
  });
});

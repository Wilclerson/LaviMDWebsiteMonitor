import { config } from '../helpers/env';
import { expect, test } from '../helpers/fixtures';
import { monitorStep } from '../helpers/monitor-context';
import { ADMIN_SCREENS, AdminPage } from '../helpers/pages/admin-page';
import { recordMetrics } from '../helpers/performance';

/**
 * ADMIN HEALTH — once every morning
 *
 * The storefront can be perfectly healthy while the back office is broken: a
 * plugin update takes out the Orders screen and nobody can ship, and no
 * customer-facing monitor notices. This is the check for that.
 *
 * **Strictly read-only.** It signs in, opens four screens, and signs out. It
 * never creates, edits, publishes, deletes, or changes a setting — and
 * `AdminPage` exposes no method that could. The one state change is ending its
 * own session on the way out.
 *
 * The monitor skips rather than fails when credentials are absent, so the rest
 * of the suite runs on machines that have no business holding admin passwords.
 */
test.describe('Admin Health', () => {
  test.describe.configure({ mode: 'serial' });

  test('an administrator can sign in and reach every operational screen', async ({
    page,
    diagnostics,
    monitor,
  }, testInfo) => {
    test.skip(
      !config.admin.username || !config.admin.password,
      'WP_ADMIN_USER / WP_ADMIN_PASSWORD are not configured — Admin Health is inactive.',
    );

    const admin = new AdminPage(page);

    await monitorStep(monitor, 'WordPress login page loads', async () => {
      const metrics = await admin.gotoLogin();
      monitor.recordMetrics('admin-login', metrics);
      await recordMetrics(testInfo, 'admin-login', metrics);
    });

    await monitorStep(monitor, 'Login succeeds', async () => {
      await admin.login(config.admin.username, config.admin.password);
    });

    for (const screen of ADMIN_SCREENS) {
      await monitorStep(monitor, `${screen.name} screen loads`, async () => {
        const metrics = await admin.openScreen(screen);
        const label = `admin-${screen.name.toLowerCase()}`;
        monitor.recordMetrics(label, metrics);
        await recordMetrics(testInfo, label, metrics);
      });
    }

    await monitorStep(monitor, 'Admin is free of server errors', async () => {
      expect(diagnostics.serverErrors(), 'wp-admin returned 5xx responses').toEqual([]);
      expect(diagnostics.fatalJsErrors(), 'Uncaught JS errors in wp-admin').toEqual([]);
    });

    /*
     * Sign out in the test body rather than a hook: if an earlier step failed,
     * the session is better left for Playwright's trace to show than cleaned up
     * behind the investigator's back.
     */
    await monitorStep(monitor, 'Sign out', async () => {
      await admin.logout();
    });
  });
});

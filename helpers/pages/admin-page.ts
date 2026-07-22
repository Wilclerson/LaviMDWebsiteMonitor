import { expect, type Locator, type Page } from '@playwright/test';
import { config } from '../env';
import { assertNoWordPressErrors, assertNotBlank, assertNotChallengePage } from '../page-health';
import { navigateAndMeasure, type PerformanceMetrics } from '../performance';

export interface AdminScreen {
  /** Human name used in assertion messages and the alert payload. */
  name: string;
  /** Path relative to `/wp-admin/`. */
  path: string;
  /**
   * Something that only renders when the screen genuinely loaded.
   *
   * Deliberately a heading or landmark rather than a row count: an empty
   * Products list is a valid state, but a missing page heading never is.
   */
  expect: (page: Page) => Locator;
}

/**
 * The WordPress admin, for read-only health checking.
 *
 * Every method here navigates and asserts. Nothing writes, publishes, deletes
 * or changes a setting — the monitor is a reader, and the class exposes no way
 * to be anything else.
 *
 * The screens are the ones whose failure would stop the business operating:
 * if Orders will not load, nobody can ship; if Products will not load, nobody
 * can fix a listing.
 */
export const ADMIN_SCREENS: AdminScreen[] = [
  {
    name: 'Dashboard',
    path: 'index.php',
    expect: (page) => page.getByRole('heading', { name: /^dashboard$/i }).first(),
  },
  {
    name: 'WooCommerce',
    path: 'admin.php?page=wc-admin',
    /*
     * The WooCommerce home screen is a React app; its own header is the first
     * thing it renders and the last thing to disappear if the bundle fails.
     */
    expect: (page) =>
      page.locator('.woocommerce-layout__header, .woocommerce-layout, #woocommerce-layout').first(),
  },
  {
    name: 'Products',
    path: 'edit.php?post_type=product',
    expect: (page) => page.getByRole('heading', { name: /^products$/i }).first(),
  },
  {
    name: 'Orders',
    path: 'admin.php?page=wc-orders',
    expect: (page) => page.getByRole('heading', { name: /^orders$/i }).first(),
  },
];

export class AdminPage {
  readonly loginForm: Locator;
  readonly usernameField: Locator;
  readonly passwordField: Locator;
  readonly submitButton: Locator;
  readonly loginError: Locator;
  readonly adminBar: Locator;

  constructor(private readonly page: Page) {
    this.loginForm = page.locator('#loginform');
    this.usernameField = page.locator('#user_login');
    this.passwordField = page.locator('#user_pass');
    this.submitButton = page.locator('#wp-submit');
    this.loginError = page.locator('#login_error, .login .notice-error');
    this.adminBar = page.locator('#wpadminbar');
  }

  /** Loads `wp-login.php` and asserts the form is usable. */
  async gotoLogin(): Promise<PerformanceMetrics> {
    const { response, metrics } = await navigateAndMeasure(this.page, config.urls.login);

    expect(response?.status(), `Login page status for ${config.urls.login}`).toBe(200);

    await assertNotChallengePage(this.page);
    await assertNotBlank(this.page, 50);
    await assertNoWordPressErrors(this.page);

    await expect(this.loginForm, 'WordPress login form should be present').toBeVisible();
    await expect(this.usernameField, 'Username field').toBeVisible();
    await expect(this.passwordField, 'Password field').toBeVisible();
    await expect(this.submitButton, 'Log In button').toBeEnabled();

    return metrics;
  }

  /**
   * Signs in and confirms WordPress accepted the session.
   *
   * "Logged in" is asserted via the admin bar plus the auth cookie rather than
   * by URL alone: WordPress will happily redirect back to `wp-login.php` with a
   * fresh form on a failed attempt, which a URL check can mistake for success.
   */
  async login(username: string, password: string): Promise<void> {
    await this.usernameField.fill(username);
    await this.passwordField.fill(password);

    await Promise.all([this.page.waitForLoadState('domcontentloaded'), this.submitButton.click()]);

    await this.assertNoLoginChallenge();

    if (
      await this.loginError
        .first()
        .isVisible()
        .catch(() => false)
    ) {
      const message = (await this.loginError.first().innerText()).replace(/\s+/g, ' ').trim();
      throw new Error(
        `WordPress rejected the monitoring login: "${message.slice(0, 200)}". ` +
          'Check WP_ADMIN_USER / WP_ADMIN_PASSWORD, and whether the account is locked out ' +
          'by a security plugin.',
      );
    }

    await expect(
      this.adminBar,
      `Login did not produce an authenticated session (landed on ${this.page.url()})`,
    ).toBeVisible({ timeout: 30_000 });

    const cookies = await this.page.context().cookies();
    const authenticated = cookies.some((c) => c.name.startsWith('wordpress_logged_in_'));
    expect(
      authenticated,
      'No `wordpress_logged_in_` cookie after login — the session was not established.',
    ).toBe(true);
  }

  /**
   * Detects a bot challenge on the login POST and fails with a fix, not a shrug.
   *
   * lavimd.store currently answers `wp-login.php` submissions with a math
   * CAPTCHA ("Please solve this math problem to prove that you are not a
   * bot"). The monitor deliberately does **not** solve it: that control was
   * turned on intentionally, and a monitor that defeats the site's own bot
   * protection is a monitor that has stopped telling the truth about what a
   * user experiences — quite apart from being the wrong thing to automate.
   *
   * The fix belongs in the site's configuration, so the error names it.
   */
  private async assertNoLoginChallenge(): Promise<void> {
    const bodyText = (
      await this.page
        .locator('body')
        .innerText()
        .catch(() => '')
    ).replace(/\s+/g, ' ');

    const challengePatterns = [
      /prove that you are not a bot/i,
      /solve this math problem/i,
      /prove your humanity/i,
      /are you human/i,
      /captcha/i,
      /security question/i,
    ];

    const matched = challengePatterns.find((pattern) => pattern.test(bodyText));
    if (!matched) return;

    throw new Error(
      'The WordPress login is behind a bot challenge, so Admin Health cannot sign in. ' +
        `The login POST returned: "${bodyText.slice(0, 160)}". ` +
        'This monitor will not attempt to solve a CAPTCHA. To enable Admin Health, allow the ' +
        "monitoring source through the security plugin — either allowlist Checkly's runner IP " +
        'ranges (checklyhq.com publishes them) or exempt the monitoring account from the ' +
        'login challenge. Until then, leave WP_ADMIN_USER unset so the monitor skips cleanly.',
    );
  }

  /**
   * Opens an admin screen and asserts it rendered.
   *
   * Also checks for PHP notices, which the admin renders inline and which are
   * the usual first sign of a plugin conflict after an update.
   */
  async openScreen(screen: AdminScreen): Promise<PerformanceMetrics> {
    const url = `${config.urls.admin}${screen.path}`;
    const { response, metrics } = await navigateAndMeasure(this.page, url);

    expect(response?.status(), `${screen.name} status for ${url}`).toBe(200);

    await assertNotChallengePage(this.page);
    await assertNotBlank(this.page, 50);
    await assertNoWordPressErrors(this.page);

    await expect(
      this.adminBar,
      `${screen.name} did not render as an authenticated admin screen (landed on ${this.page.url()})`,
    ).toBeVisible();

    await expect(
      screen.expect(this.page),
      `${screen.name} screen did not render its expected content`,
    ).toBeVisible({ timeout: 45_000 });

    return metrics;
  }

  /**
   * Ends the session.
   *
   * Logging out is the one state change this monitor makes, and it only undoes
   * its own login. Leaving sessions open would accumulate them in any security
   * plugin's active-session list.
   */
  async logout(): Promise<void> {
    const logoutLink = this.page.locator('#wp-admin-bar-logout a').first();

    if (await logoutLink.count()) {
      const href = await logoutLink.getAttribute('href');
      if (href) {
        await this.page.goto(href, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
        return;
      }
    }

    await this.page.context().clearCookies();
  }
}

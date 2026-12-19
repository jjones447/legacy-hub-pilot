import { TEST_INBOX_ORIGIN } from './portal-test-inbox.mjs';
import { isDoubleOptInEnabled } from './newsletter-resend.mjs';

export const NEWSLETTER_QA_PATH = '/api/newsletter/customer-test-qa';
const accessKey = Symbol('verified-newsletter-qa');
const TWO_HOURS_MS = 7200000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SERVICE = /^[a-zA-Z0-9._-]{1,256}$/;

export function newsletterQaServicePin(env, url) {
  const pin = env.NEWSLETTER_CUSTOMER_TEST_QA_SERVICE_TOKEN_COMMON_NAME;
  return url.origin === TEST_INBOX_ORIGIN && env.ENVIRONMENT === 'preview'
    && /^[a-z0-9-]+\.cloudflareaccess\.com$/.test(env.CF_ACCESS_TEAM_DOMAIN ?? '')
    && /^[a-f0-9]{64}$/.test(env.CF_ACCESS_AUD ?? '')
    && typeof pin === 'string' && SERVICE.test(pin) ? pin : null;
}

export function newsletterQaConfiguration(env, url) {
  const staff = env.NEWSLETTER_CUSTOMER_TEST_QA_STAFF_EMAIL;
  const service = newsletterQaServicePin(env, url);
  const subject = env.NEWSLETTER_CUSTOMER_TEST_QA_SERVICE_TOKEN_SUB ?? '';
  const id = env.NEWSLETTER_CUSTOMER_TEST_QA_RUN_ID;
  const until = Date.parse(env.NEWSLETTER_CUSTOMER_TEST_QA_EXPIRES_AT);
  const remaining = until - Date.now();
  if (!service || env.NEWSLETTER_CUSTOMER_TEST_QA_ENABLED !== '1'
    || env.ALLOW_DEV_CONSOLE === '1' || isDoubleOptInEnabled(env)
    || env.NEWSLETTER_TEST_SEND_ENABLED === '1' || !env.LEGACY_DB
    || typeof staff !== 'string' || !/^[a-z0-9._+-]+@customer-test\.test$/.test(staff)
    || service === env.LEGACY_PUBLISHER_CLIENT_ID
    || service === env.PORTAL_CUSTOMER_TEST_QA_SERVICE_TOKEN_COMMON_NAME
    || typeof subject !== 'string' || (subject !== '' && !SERVICE.test(subject))
    || !UUID_V4.test(id ?? '') || !Number.isSafeInteger(until) || remaining <= 0 || remaining > TWO_HOURS_MS) {
    return null;
  }
  return { staff, service, subject, id, until };
}

// Called only by root middleware after the established Cloudflare JWT verifier.
export function setNewsletterQaAccess(data, config, assertion) {
  delete data[accessKey];
  if (!assertion || 'email' in assertion || assertion.common_name !== config.service
    || assertion.sub !== config.subject) return false;
  const expiry = Math.min(assertion.exp * 1000, config.until);
  if (!Number.isSafeInteger(expiry) || expiry <= Date.now()) return false;
  data[accessKey] = { ...config, expiry };
  return true;
}

export function newsletterQaAccess(data, config) {
  const access = data?.[accessKey];
  return access?.expiry > Date.now() && Object.keys(config).every(key => config[key] === access[key])
    ? access : null;
}

import {CheckoutError, openCheckout} from '../../lib/checkout-session';
import {siteCheckoutTransport} from '../../lib/checkout-transport';
import type {StartedCheckout} from '../../lib/types-employer';

/**
 * Opens a listing checkout the SERVER started (post-a-job, renew), without leaving the site
 * (docs/agent/payments.md): the provider's popup or payment window over the dashboard. A form
 * that must sit in the page (`element`, Stripe) opens on the site's checkout page, which loads
 * the provider's script under its own CSP; it comes back to `/dashboard/employer/jobs` paid.
 *
 * Resolves when the checkout is open; `onDismiss` when it ended unpaid (failed, expired, or 30
 * minutes with no payment); `onLost` when the page can no longer see the payment window (closed,
 * or on the provider's own site, which looks the same): still waiting, paid → `returnUrl`.
 */
export async function openListingCheckout(checkout: StartedCheckout, onDismiss: () => void, onLost?: () => void): Promise<void> {
  if (checkout.embedded.kind === 'element') {
    window.location.assign(`/checkout/?id=${encodeURIComponent(checkout.id)}`);
    return;
  }
  try {
    await openCheckout(checkout, {
      onDismiss: () => onDismiss(),
      onLost,
      getStatus: () => siteCheckoutTransport.getStatus(checkout.id),
    });
  } catch (err) {
    throw err instanceof CheckoutError ? err : new Error('The payment window could not be opened. Try again.');
  }
}

/**
 * While the payment window is out of this page's sight. Paying again from here is safe: the server
 * answers the same checkout for the same listing option, never a second charge.
 */
export const PAYING_NOTICE =
  'Finish paying in the payment window: this page goes on by itself once your payment is through. Closed it without paying? Nothing was charged; press the button again to reopen it.';

/** After paying: confirm with the platform (this also records the order, in the Preview too). */
export async function confirmCheckout(id: string): Promise<'paid' | 'open' | 'failed'> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const status = await siteCheckoutTransport.getStatus(id).catch(() => null);
    if (status === 'paid') return 'paid';
    if (status === 'failed' || status === 'expired') return 'failed';
    await new Promise(resolve => window.setTimeout(resolve, 2000));
  }
  return 'open';
}

# Transak wallet checkout

OrahDEX creates a new Transak widget session on the API server for each checkout. Transak's direct hosted URL parameters are deprecated; the API key and secret must be configured for the selected environment. The API secret stays server-side. The API key is sent to Transak's session API, and Transak may include its widget identifier in the one-use URL it returns.

## Administrator setup

In **Admin → Integrations → Fiat On-Ramp Providers**:

1. Add the Transak API key and API secret for the same environment.
2. Keep **Staging** selected until the provider account and domain are approved. Production is an explicit administrator choice.
3. Set the approved Transak domain to the exact OrahDEX website hostname configured in the Transak dashboard.
4. Have Transak enable the API-based widget flow and allowlist the API server's outbound IP as required by the provider.

Checkout remains unavailable when credentials are missing, the current website does not match the approved domain, or a requested asset, fiat, address format, or payment method is unsupported. The destination wallet is validated and locked in Transak's widget session. OrahDEX does not create an exchange deposit address or credit exchange balances from these purchases.

Transak decides which payment methods are available for the visitor's device, account, and region. Apple Pay is not advertised as universally available; Transak may show it in its checkout when its own eligibility checks pass. Final availability, fees, and receive amount are determined by Transak.

OrahDEX's pre-checkout Transak controls offer Card and Google Pay; Apple Pay is not presented as a guaranteed Transak method. The checkout UI explains that Transak determines whether Apple Pay is available for the visitor's account, region, and device.

## Apple Pay availability verification

The app's pre-checkout wording and payment-method controls were reviewed. A live Transak widget comparison on an eligible Apple device/account and an ineligible combination has **not** been performed, so no device/account-specific availability result is recorded. No live card or Apple Pay charge was performed.

Transak's current sandbox guide says Apple Pay testing requires a real iPhone, iPad, or Mac and a Transak-whitelisted Sandbox Apple ID; it says Apple Pay is unavailable in Chrome, Firefox, and on non-Apple devices. The guide recommends the United Kingdom region for sandbox testing. Transak's partner FAQ also says Apple Pay support is subject to device/browser compatibility, and its payment-method coverage varies by region. These are provider-published limits, not results observed in an OrahDEX widget session; production availability may differ.

To complete the no-charge live check, use the Transak staging widget and a Transak-whitelisted Sandbox Apple ID on a supported Apple device, then compare it with an unsupported browser/device or another deliberately ineligible setup. Record whether Apple Pay appears in each widget before payment and exit without submitting a charge. Transak's sandbox instructions are at <https://docs.transak.com/guides/how-to-test-apple-pay-in-sandbox>; device/browser compatibility and regional coverage are described at <https://docs.transak.com/guides/partner-faqs> and <https://transak.com/global-coverage>.

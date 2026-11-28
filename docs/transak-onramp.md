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

No live card or Apple Pay charge was performed as part of implementation or verification.
